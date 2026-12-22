<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');
require __DIR__ . '/snapshot.php';

$pf_site_path = parse_url(PF_WASI_SITE_URI, PHP_URL_PATH);
$pf_site_query = parse_url(PF_WASI_SITE_URI, PHP_URL_QUERY);
$pf_site_rest = str_starts_with($pf_site_path, '/site/wp-json/');
$pf_site_setup = $pf_site_path === '/site/setup';
$pf_site_cron = $pf_site_path === '/site/wp-cron.php';
$pf_site_job = PF_WASI_SITE_JOBS && $pf_site_path === '/site/fixture-job';
$pf_site_upload = str_starts_with($pf_site_path, '/site/wp-content/uploads/');
$pf_site_login = $pf_site_path === '/site/wp-login.php';
$rehearsal = is_file(__DIR__ . '/wordpress/wp-content/mu-plugins/pf-conformance-throwaway.php');
$ajax = $rehearsal && $pf_site_path === '/site/wp-admin/admin-ajax.php';
$editor = $rehearsal && in_array($pf_site_path, ['/site/wp-admin/post-new.php', '/site/wp-admin/post.php'], true);
$general = $rehearsal && $pf_site_path === '/site/wp-admin/options.php';
$screen = $rehearsal && in_array($pf_site_path, [
    '/site/wp-admin/edit.php', '/site/wp-admin/upload.php',
    '/site/wp-admin/profile.php', '/site/wp-admin/options-general.php',
], true);
$pf_site_admin = $screen || $general || $editor || $ajax || in_array($pf_site_path, ['/site/wp-admin/', '/site/wp-admin/index.php'], true);
$pf_site_host = parse_url(PF_WASI_ORIGIN, PHP_URL_HOST);
$_SERVER['REQUEST_METHOD'] = PF_WASI_SITE_METHOD;
$_SERVER['REQUEST_URI'] = PF_WASI_SITE_URI;
$_SERVER['HTTP_HOST'] = $pf_site_host;
$_SERVER['SERVER_NAME'] = $pf_site_host;
$_SERVER['SERVER_PORT'] = '443';
$_SERVER['HTTPS'] = 'on';
$_SERVER['SCRIPT_NAME'] = $pf_site_admin ? (($screen || $general || $editor || $ajax) ? $pf_site_path : '/site/wp-admin/index.php') : ($pf_site_login ? '/site/wp-login.php' : '/site/index.php');
$_SERVER['PHP_SELF'] = $_SERVER['SCRIPT_NAME'];
$_SERVER['QUERY_STRING'] = $pf_site_query ?? '';
parse_str($_SERVER['QUERY_STRING'], $_GET);
// The router admits the supported REST paths explicitly.
if ($rehearsal) {
    if (str_starts_with(PF_WASI_SITE_URI, '/site/?rest_route=/') && is_string($_GET['rest_route'] ?? null)) {
        $pf_site_path = '/site/wp-json' . $_GET['rest_route'];
        $pf_site_rest = true;
    }
    if (PF_WASI_SITE_NONCE !== '') {
        $_SERVER['HTTP_X_WP_NONCE'] = PF_WASI_SITE_NONCE;
    }
    unset($_SERVER['HTTP_X_PF_CONFORMANCE_RESET'], $_SERVER['HTTP_X_SPIKE_TOKEN']);
}
unset($_GET['rest_route']);
$_COOKIE = [];
foreach (explode(';', PF_WASI_SITE_COOKIE) as $pf_cookie) {
    [$pf_cookie_name, $pf_cookie_value] = array_pad(explode('=', trim($pf_cookie), 2), 2, '');
    if ($pf_cookie_name !== '' && !isset($_COOKIE[$pf_cookie_name])) {
        $_COOKIE[$pf_cookie_name] = rawurldecode($pf_cookie_value);
    }
}
if (($pf_site_login || $general || $ajax || ($rehearsal && $pf_site_path === '/site/wp-admin/options-permalink.php')) && PF_WASI_SITE_METHOD === 'POST' && defined('PF_WASI_UPLOAD')) {
    parse_str(PF_WASI_UPLOAD, $_POST);
}
define('WP_HOME', PF_WASI_ORIGIN . '/site');
define('WP_USE_THEMES', !$pf_site_rest && !$pf_site_setup && !$pf_site_cron && !$pf_site_job && !$pf_site_upload && !$pf_site_login && !$pf_site_admin);
if ($pf_site_cron) {
    define('DOING_CRON', true);
}
if ($pf_site_admin) {
    define('WP_ADMIN', true);
    define('CONCATENATE_SCRIPTS', false);
}

if ($pf_site_rest) {
    define('REST_REQUEST', true);
    if (str_starts_with(PF_WASI_SITE_AUTHORIZATION, 'Basic ')) {
        $decoded = base64_decode(substr(PF_WASI_SITE_AUTHORIZATION, 6), true);
        if ($decoded !== false && str_contains($decoded, ':')) {
            [$_SERVER['PHP_AUTH_USER'], $_SERVER['PHP_AUTH_PW']] = explode(':', $decoded, 2);
        }
    }
}

if ($ajax) {
    define('DOING_AJAX', true);
}
require __DIR__ . '/wordpress/wp-load.php';
add_filter('pre_wp_mail', '__return_true');
if (PF_WASI_SITE_JOBS) {
    require __DIR__ . '/site-jobs.php';
}
if ($pf_site_job) {
    pf_wasi_schedule_site_job();
    return;
}
require __DIR__ . '/site-media.php';
require __DIR__ . '/media-types.php';
if ($pf_site_upload) {
    pf_wasi_site_media_download($pf_site_path);
    return;
}

if ($pf_site_setup) {
    if (!defined('PF_WASI_SNAPSHOT')) {
        $input = json_decode(PF_WASI_UPLOAD, true);
        $login_hash = $input['login_hash'] ?? null;
        $application_password = $input['application_password'] ?? null;
        if ($application_password !== null && (!is_string($application_password)
            || !preg_match('/^[a-zA-Z0-9]{24}$/D', $application_password))) {
            http_response_code(400);
            header('Content-Type: application/json; charset=utf-8');
            echo wp_json_encode(['code' => 'invalid_application_password'], JSON_THROW_ON_ERROR);
            return;
        }
        if ($login_hash !== null && (!is_string($login_hash) || !preg_match('~^\$wp\$2y\$1[2-4]\$[./A-Za-z0-9]{53}$~D', $login_hash))) {
            http_response_code(400);
            header('Content-Type: application/json; charset=utf-8');
            echo wp_json_encode(['code' => 'invalid_login_hash'], JSON_THROW_ON_ERROR);
            return;
        }
        // The CLI journals a random password before POST so it can verify a lost setup response.
        $supply_password = static fn () => $application_password;
        if ($application_password !== null) {
            add_filter('random_password', $supply_password);
        }
        try {
            $created = WP_Application_Passwords::create_new_application_password(1, ['name' => 'FastEdge operator']);
        } finally {
            remove_filter('random_password', $supply_password);
        }
        if (is_wp_error($created)) {
            throw new RuntimeException('WordPress could not provision an application password');
        }
        [$password] = $created;
        if ($application_password !== null && !hash_equals($application_password, $password)) {
            throw new RuntimeException('WordPress generated a different application password');
        }
        $user = get_userdata(1);
        $credentials = ['username' => $user->user_login, 'password' => $password];
        if ($login_hash === null) {
            $login_password = wp_generate_password(32, false);
            wp_set_password($login_password, 1);
            $credentials['login_password'] = $login_password;
        } else {
            $user_data = $user->to_array();
            $user_data['user_pass'] = $login_hash;
            $updated = wp_insert_user(wp_slash($user_data));
            if (is_wp_error($updated)) {
                throw new RuntimeException('WordPress could not save the login hash');
            }
        }
        foreach (['auth', 'secure_auth', 'logged_in', 'nonce'] as $scheme) {
            wp_salt($scheme);
        }
        pf_wasi_commit_site_snapshot(pf_wasi_export_snapshot($GLOBALS['@pdo']));
        http_response_code(201);
        header('Content-Type: application/json; charset=utf-8');
        echo wp_json_encode($credentials, JSON_THROW_ON_ERROR);
        return;
    }

    http_response_code(409);
    header('Content-Type: application/json; charset=utf-8');
    echo wp_json_encode(['code' => 'site_already_initialized'], JSON_THROW_ON_ERROR);
    return;
}

if ($pf_site_cron) {
    if (PF_WASI_SITE_JOBS && pf_wasi_run_site_job()) {
        return;
    }
    $hook = 'publish_future_post';
    foreach (wp_get_ready_cron_jobs() as $timestamp => $hooks) {
        foreach ($hooks[$hook] ?? [] as $event) {
            $id = (int) ($event['args'][0] ?? 0);
            if (!$id || true !== wp_unschedule_event($timestamp, $hook, $event['args'], true)) {
                throw new RuntimeException('Could not unschedule a due WordPress publication');
            }
            do_action_ref_array($hook, $event['args']);
            pf_wasi_commit_site_snapshot(pf_wasi_export_snapshot($GLOBALS['@pdo']));
            header('Content-Type: application/json; charset=utf-8');
            echo wp_json_encode(['post_id' => $id, 'status' => get_post_status($id)], JSON_THROW_ON_ERROR);
            return;
        }
    }
    http_response_code(204);
    echo 'No scheduled publication.';
    return;
}

if ($pf_site_login) {
    if (PF_WASI_SITE_METHOD === 'POST') {
        $user = wp_signon([], true);
        if (!is_wp_error($user)) {
            pf_wasi_commit_site_snapshot(pf_wasi_export_snapshot($GLOBALS['@pdo']));
            wp_safe_redirect(admin_url());
            echo 'Signed in.';
            return;
        }
        http_response_code(401);
    }
    header('Content-Type: text/html; charset=utf-8');
    echo '<!doctype html><html><head><title>WordPress login</title></head><body>';
    wp_login_form(['redirect' => admin_url()]);
    echo '</body></html>';
    return;
}

if ($ajax) {
    if (!is_user_logged_in()) {
        http_response_code(403);
        echo 'Forbidden';
        return;
    }
    $is_post = PF_WASI_SITE_METHOD === 'POST';
    $action = $is_post ? ($_POST['action'] ?? '') : ($_GET['action'] ?? '');
    if (!$is_post && $action === 'rest-nonce') {
        echo wp_create_nonce('wp_rest');
        return;
    }
    $allowed = $is_post ? ['get-community-events', 'heartbeat', 'query-attachments'] : ['dashboard-widgets'];
    if (!in_array($action, $allowed, true) || ($is_post && isset($_GET['action']))) {
        http_response_code(400);
        echo 'Unsupported action';
        return;
    }
    require_once ABSPATH . 'wp-admin/includes/admin.php';
    require_once ABSPATH . 'wp-admin/includes/ajax-actions.php';
    do_action('admin_init');
    // PHP embed treats exit as a failed evaluation. Let core emit its normal
    // status, headers and body, then return control for snapshot persistence.
    final class PF_Ajax_Complete extends Exception {}
    add_filter('wp_die_ajax_handler', static function () {
        return static function ($message, $title, $args) {
            $exit = $args['exit'] ?? true;
            $args['exit'] = false;
            _ajax_wp_die_handler($message, $title, $args);
            if ($exit) {
                throw new PF_Ajax_Complete();
            }
        };
    });
    add_action('wp_ajax_' . $action, 'wp_ajax_' . str_replace('-', '_', $action), 1);
    try {
        do_action('wp_ajax_' . $action);
    } catch (PF_Ajax_Complete $done) {
        if ($is_post && http_response_code() < 300) {
            pf_wasi_commit_site_snapshot(pf_wasi_export_snapshot($GLOBALS['@pdo']));
        }
    }
    return;
}
if ($general || ($rehearsal && in_array($pf_site_path, ['/site/wp-admin/options-permalink.php', '/site/wp-admin/themes.php'], true))) {
    if (!current_user_can('manage_options')) {
        http_response_code(403);
        echo 'Forbidden';
        return;
    }
    if ($general) {
        if (($_POST['action'] ?? '') !== 'update' || ($_POST['option_page'] ?? '') !== 'general'
            || !is_string($_POST['_wpnonce'] ?? null)) {
            http_response_code(400);
            echo 'Invalid settings form.';
            return;
        }
        // Restrict the core redirect to the form served by this fixture.
        $_REQUEST['_wp_http_referer'] = '/site/wp-admin/options-general.php';
    }
    $activate = $pf_site_path === '/site/wp-admin/themes.php' && isset($_GET['action']);
    if ($activate && (($_GET['action'] ?? '') !== 'activate'
        || !in_array($_GET['stylesheet'] ?? '', ['twentytwentyone', 'pagefeather-wasi-fixture'], true)
        || !is_string($_GET['_wpnonce'] ?? null))) {
        http_response_code(400);
        echo 'Invalid theme activation.';
        return;
    }
    // Keep core's permission and nonce checks. Its successful redirect normally
    // exits PHP before the embedding host can persist the changed database.
    if ($activate || PF_WASI_SITE_METHOD === 'POST') {
        final class PF_Settings_Saved extends Exception {}
        $settings = $general ? 'options-general.php' : 'options-permalink.php';
        $target = admin_url($activate ? 'themes.php?activated=true' : $settings . '?settings-updated=true');
        add_filter('x_redirect_by', static function ($by, $status, $location) use ($target) {
            if ($status === 302 && ($location === $target || $location === substr($target, strlen(PF_WASI_ORIGIN)))) {
                throw new PF_Settings_Saved($target);
            }
            return $by;
        }, PHP_INT_MAX, 3);
    }
    try {
        require ABSPATH . 'wp-admin/' . basename($pf_site_path);
    } catch (PF_Settings_Saved $done) {
        pf_wasi_commit_site_snapshot(pf_wasi_export_snapshot($GLOBALS['@pdo']));
        header('Location: ' . $done->getMessage(), true, 302);
        echo 'Settings saved.';
    }
    return;
}
if ($pf_site_admin) {
    if (!is_user_logged_in()) {
        wp_safe_redirect(wp_login_url(admin_url()));
        echo 'Sign in to WordPress.';
        return;
    }
    if ($screen) {
        if (array_diff(array_keys($_GET), $pf_site_path === '/site/wp-admin/edit.php' ? ['s', 'post_status', 'post_type', 'paged'] : ['settings-updated'])) {
            http_response_code(400);
            echo 'Unsupported screen query.';
            return;
        }
        chdir(ABSPATH . 'wp-admin');
        require ABSPATH . 'wp-admin/' . basename($pf_site_path);
        return;
    }
    if ($editor) {
        // A preference update and a draft save share one SQLite revision.
        // Sequence editor writes in this document. Independent clients still
        // race at the relay and receive a conflict on a stale snapshot.
        add_action('admin_enqueue_scripts', static function () {
            wp_add_inline_script('wp-api-fetch', <<<'PF_EDITOR_WRITES'
(() => {
    let pending = Promise.resolve();
    wp.apiFetch.use((options, next) => {
        const method = (options.method || 'GET').toUpperCase();
        if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return next(options);
        const result = pending.then(() => next(options));
        pending = result.then(() => undefined, () => undefined);
        return result;
    });
})();
PF_EDITOR_WRITES
            );
        });
        chdir(ABSPATH . 'wp-admin');
        require ABSPATH . 'wp-admin/' . basename($pf_site_path);
        if ($pf_site_path === '/site/wp-admin/post-new.php') {
            pf_wasi_commit_site_snapshot(pf_wasi_export_snapshot($GLOBALS['@pdo']));
        }
        return;
    }
    require ABSPATH . 'wp-admin/index.php';
    return;
}

if ($pf_site_rest) {
    pf_wasi_register_site_media();
    $request = new WP_REST_Request(PF_WASI_SITE_METHOD, substr($pf_site_path, strlen('/site/wp-json')));
    $request->set_query_params(wp_unslash($_GET));
    if (defined('PF_WASI_UPLOAD')) {
        $request->set_header('Content-Type', PF_WASI_SITE_CONTENT_TYPE ?: 'application/json');
        if (PF_WASI_SITE_CONTENT_DISPOSITION !== '') {
            $request->set_header('Content-Disposition', PF_WASI_SITE_CONTENT_DISPOSITION);
        }
        $request->set_body(PF_WASI_UPLOAD);
    }
    pf_wasi_prepare_site_font($request);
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
if (PF_WASI_SITE_CACHE_CANDIDATE && is_home() && !is_user_logged_in() && !is_preview()) {
    $response_headers = array_map(static fn ($header) => strtolower(strtok($header, ':')), headers_list());
    if (!in_array('cache-control', $response_headers, true)) {
        header('Cache-Control: public, max-age=10');
    }
    if (!in_array('content-type', $response_headers, true)) {
        header('Content-Type: text/html; charset=utf-8');
    }
}
require ABSPATH . WPINC . '/template-loader.php';
