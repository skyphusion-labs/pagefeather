<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');
require __DIR__ . '/request.php';
require __DIR__ . '/snapshot.php';
require __DIR__ . '/wordpress/wp-load.php';

if ($pf_durable_write) {
    $marker = bin2hex(random_bytes(12));
    $id = wp_insert_post([
        'post_title' => 'Pagefeather durable post',
        'post_name' => 'pagefeather-durable-post-' . $marker,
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

$ids = get_posts([
    'fields' => 'ids',
    'meta_key' => 'pf_wasi_marker',
    'orderby' => 'ID',
    'order' => 'ASC',
    'numberposts' => 100,
]);
if (!$ids) {
    throw new RuntimeException('WordPress could not load the restored posts');
}
$request = new WP_REST_Request('GET', '/wp/v2/posts');
$request->set_query_params(['include' => $ids, 'orderby' => 'include', 'per_page' => count($ids)]);
$response = rest_do_request($request);
$data = $response->get_data();
if ($response->get_status() !== 200 || array_column($data, 'id') !== $ids) {
    throw new RuntimeException('WordPress REST did not return the restored posts');
}
$posts = array_map(static function (array $post): array {
    return [
        'id' => $post['id'],
        'title' => $post['title']['rendered'],
        'marker' => get_post_meta($post['id'], 'pf_wasi_marker', true),
    ];
}, $data);
echo wp_json_encode(['posts' => $posts, 'rest_status' => $response->get_status()], JSON_THROW_ON_ERROR);
