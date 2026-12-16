<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');
require __DIR__ . '/request.php';
require __DIR__ . '/snapshot.php';
require __DIR__ . '/wordpress/wp-load.php';

$slug = 'pagefeather-durable-post';
if ($pf_durable_write) {
    $marker = bin2hex(random_bytes(12));
    $id = wp_insert_post([
        'post_title' => 'Pagefeather durable post',
        'post_name' => $slug,
        'post_content' => 'Created by WordPress on FastEdge.',
        'post_status' => 'publish',
        'post_author' => 1,
        'meta_input' => ['pf_wasi_marker' => $marker],
    ], true);
    if (is_wp_error($id) || get_post_meta($id, 'pf_wasi_marker', true) !== $marker) {
        throw new RuntimeException('WordPress did not create the fixture post');
    }
    echo pf_wasi_export_snapshot($GLOBALS['@pdo']);
    return;
}

$post = get_page_by_path($slug, OBJECT, 'post');
if (!$post instanceof WP_Post) {
    throw new RuntimeException('WordPress could not load the restored post');
}
$response = rest_do_request(new WP_REST_Request('GET', '/wp/v2/posts/' . $post->ID));
$data = $response->get_data();
echo wp_json_encode([
    'post' => [
        'id' => $data['id'] ?? null,
        'title' => $data['title']['rendered'] ?? null,
        'marker' => get_post_meta($post->ID, 'pf_wasi_marker', true),
    ],
    'rest_status' => $response->get_status(),
], JSON_THROW_ON_ERROR);
