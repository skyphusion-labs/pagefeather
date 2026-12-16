<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');
require __DIR__ . '/request.php';
require __DIR__ . '/snapshot.php';
if ($pf_cron_action === 'tick') {
    define('DOING_CRON', true);
}
require __DIR__ . '/wordpress/wp-load.php';
add_filter('pre_wp_mail', '__return_true');

$hook = 'pf_wasi_publish_fixture';
$option = 'pf_wasi_cron_post_id';
$post_id = (int) get_option($option, 0);
if ($pf_cron_action === 'schedule') {
    if ($post_id !== 0) {
        echo 'null';
        return;
    }
    $post_id = wp_insert_post([
        'post_title' => 'Pagefeather cron fixture post',
        'post_content' => 'Published by a WordPress cron event.',
        'post_status' => 'pending',
        'post_author' => 1,
    ], true);
    if (is_wp_error($post_id)
        || true !== wp_schedule_single_event(time() + 20, $hook, [$post_id], true)
        || !add_option($option, $post_id)) {
        throw new RuntimeException('Could not schedule the WordPress fixture event');
    }
    echo pf_wasi_export_snapshot($GLOBALS['@pdo']);
    return;
}

if ($pf_cron_action === 'tick') {
    // Only run the synthetic hook. Its changes go into the same revision
    // as the unscheduled event, so the snapshot stores both or neither.
    add_action($hook, static function (int $id): void {
        wp_publish_post($id);
        $count = (int) get_post_meta($id, 'pf_wasi_cron_runs', true);
        if (get_post_status($id) !== 'publish' || !update_post_meta($id, 'pf_wasi_cron_runs', $count + 1)) {
            throw new RuntimeException('WordPress did not publish the cron fixture');
        }
    });
    foreach (wp_get_ready_cron_jobs() as $timestamp => $hooks) {
        foreach ($hooks[$hook] ?? [] as $event) {
            if ($post_id === 0 || $event['args'] !== [$post_id]) {
                continue;
            }
            if (true !== wp_unschedule_event($timestamp, $hook, $event['args'], true)) {
                throw new RuntimeException('Could not unschedule the due WordPress fixture event');
            }
            do_action_ref_array($hook, $event['args']);
            echo pf_wasi_export_snapshot($GLOBALS['@pdo']);
            return;
        }
    }
    echo 'null';
    return;
}

$status = $post_id ? get_post_status($post_id) : false;
$next = $post_id ? wp_next_scheduled($hook, [$post_id]) : false;
$rest = $status === 'publish'
    ? rest_do_request(new WP_REST_Request('GET', '/wp/v2/posts/' . $post_id))
    : null;
echo wp_json_encode([
    'post_id' => $post_id ?: null,
    'post_status' => $status ?: null,
    'next_run' => $next ?: null,
    'runs' => $post_id ? (int) get_post_meta($post_id, 'pf_wasi_cron_runs', true) : 0,
    'rest_status' => $rest?->get_status(),
], JSON_THROW_ON_ERROR);
