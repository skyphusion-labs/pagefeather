<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');
require __DIR__ . '/snapshot.php';

$pf_site_path = parse_url(PF_WASI_SITE_URI, PHP_URL_PATH);
$pf_site_query = parse_url(PF_WASI_SITE_URI, PHP_URL_QUERY);
$pf_site_rest = str_starts_with($pf_site_path, '/site/wp-json/');
$pf_site_setup = $pf_site_path === '/site/setup';
$pf_site_host = parse_url(PF_WASI_ORIGIN, PHP_URL_HOST);
$_SERVER['REQUEST_METHOD'] = PF_WASI_SITE_METHOD;
$_SERVER['REQUEST_URI'] = PF_WASI_SITE_URI;
$_SERVER['HTTP_HOST'] = $pf_site_host;
$_SERVER['SERVER_NAME'] = $pf_site_host;
$_SERVER['SERVER_PORT'] = '443';
$_SERVER['HTTPS'] = 'on';
$_SERVER['SCRIPT_NAME'] = '/site/index.php';
$_SERVER['PHP_SELF'] = $_SERVER['SCRIPT_NAME'];
$_SERVER['QUERY_STRING'] = $pf_site_query ?? '';
parse_str($_SERVER['QUERY_STRING'], $_GET);
define('WP_HOME', PF_WASI_ORIGIN . '/site');
define('WP_USE_THEMES', !$pf_site_rest && !$pf_site_setup);

if ($pf_site_rest) {
    define('REST_REQUEST', true);
    if (str_starts_with(PF_WASI_SITE_AUTHORIZATION, 'Basic ')) {
        $decoded = base64_decode(substr(PF_WASI_SITE_AUTHORIZATION, 6), true);
        if ($decoded !== false && str_contains($decoded, ':')) {
            [$_SERVER['PHP_AUTH_USER'], $_SERVER['PHP_AUTH_PW']] = explode(':', $decoded, 2);
        }
    }
}

require __DIR__ . '/wordpress/wp-load.php';
add_filter('pre_wp_mail', '__return_true');

if ($pf_site_setup) {
    if (!defined('PF_WASI_SNAPSHOT')) {
        $created = WP_Application_Passwords::create_new_application_password(1, ['name' => 'FastEdge operator']);
        if (is_wp_error($created)) {
            throw new RuntimeException('WordPress could not provision an application password');
        }
        [$password] = $created;
        pf_wasi_commit_site_snapshot(pf_wasi_export_snapshot($GLOBALS['@pdo']));
        http_response_code(201);
        header('Content-Type: application/json; charset=utf-8');
        echo wp_json_encode(['username' => get_userdata(1)->user_login, 'password' => $password], JSON_THROW_ON_ERROR);
        return;
    }

    http_response_code(409);
    header('Content-Type: application/json; charset=utf-8');
    echo wp_json_encode(['code' => 'site_already_initialized'], JSON_THROW_ON_ERROR);
    return;
}

if ($pf_site_rest) {
    $request = new WP_REST_Request(PF_WASI_SITE_METHOD, substr($pf_site_path, strlen('/site/wp-json')));
    $request->set_query_params($_GET);
    if (defined('PF_WASI_UPLOAD')) {
        $request->set_header('Content-Type', 'application/json');
        $request->set_body(PF_WASI_UPLOAD);
    }
    $server = rest_get_server();
    $authentication = $server->check_authentication();
    $response = is_wp_error($authentication) ? rest_convert_error_to_response($authentication) : $server->dispatch($request);
    $status = $response->get_status();
    if (PF_WASI_SITE_METHOD !== 'GET' && $status >= 200 && $status < 300) {
        pf_wasi_commit_site_snapshot(pf_wasi_export_snapshot($GLOBALS['@pdo']));
    }
    http_response_code($status);
    header('Content-Type: application/json; charset=utf-8');
    echo wp_json_encode($server->response_to_data($response, false), JSON_THROW_ON_ERROR);
    return;
}

wp();
require ABSPATH . WPINC . '/template-loader.php';
