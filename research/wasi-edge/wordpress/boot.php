<?php
// This private fixture runs a fresh site in a new database on every request.
$_SERVER['REQUEST_METHOD'] = 'GET';
$_SERVER['REQUEST_URI'] = '/';
$_SERVER['HTTP_HOST'] = 'localhost';
$_SERVER['SERVER_NAME'] = 'localhost';
$_SERVER['SERVER_PORT'] = '80';
$_SERVER['SCRIPT_NAME'] = '/index.php';
$_SERVER['PHP_SELF'] = '/index.php';

define('WP_INSTALLING', true);
define('WP_USE_THEMES', true);
require '/pf-site/wordpress/wp-load.php';
add_filter('pre_wp_mail', '__return_true');
require ABSPATH . 'wp-admin/includes/upgrade.php';
wp_install('Pagefeather WASI fixture', 'fixture', 'fixture@example.invalid', false, '', wp_generate_password(32));
wp_installing(false);
// Bootstrap ran before the installer set the theme options.
wp_set_template_globals();
wp();

if ($pf_wasi_render_page) {
    require ABSPATH . WPINC . '/template-loader.php';
    return;
}

$pf_rest_response = rest_do_request(new WP_REST_Request('GET', '/wp/v2/posts'));
echo wp_json_encode([
    'wordpress' => get_bloginfo('version'),
    'title' => get_bloginfo('name'),
    'post_count' => count($wp_query->posts),
    'first_post' => $wp_query->posts[0]->post_title ?? null,
    'init_count' => did_action('init'),
    'database' => DB_PATH,
    'rest_status' => $pf_rest_response->get_status(),
    'rest_post_title' => $pf_rest_response->get_data()[0]['title']['rendered'] ?? null,
], JSON_THROW_ON_ERROR);
