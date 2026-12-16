<?php
// Local-only experiment. The build includes this file only when explicitly requested.
if (!defined('PF_PLUGIN_SQLITE_PROBE') || !PF_PLUGIN_SQLITE_PROBE) {
    return;
}
add_filter('map_meta_cap', static function ($caps, $cap) {
    if (in_array($cap, ['update_core', 'install_themes', 'update_themes', 'upload_themes', 'delete_themes', 'edit_plugins', 'edit_themes'], true)) {
        return ['do_not_allow'];
    }
    return $caps;
}, PHP_INT_MAX, 2);
add_filter('plugins_auto_update_enabled', '__return_false');
add_filter('pre_unzip_file', static function ($result, $file, $to, $dirs, $required) {
    if ($result === null && str_starts_with($to, WP_CONTENT_DIR . '/upgrade/')
        && (filesize($file) > 16 * MB_IN_BYTES || $required > 2.1 * 32 * MB_IN_BYTES)) {
        return new WP_Error('pf_plugin_probe', 'The package exceeds the plugin ZIP size limit.');
    }
    return $result;
}, 10, 5);


function pf_plugin_probe_change($action, $slug, $source = '') {
    $answer = json_decode(skyphusion_worker_call(wp_json_encode([
        'pluginProbe' => ['action' => $action, 'slug' => $slug, 'source' => $source],
    ])), true);
    return !empty($answer['ok']) ? true : new WP_Error('pf_plugin_probe', $answer['error'] ?? 'Plugin storage was refused.');
}

add_filter('upgrader_source_selection', static function ($source, $remote, $upgrader, $options) {
    if (is_wp_error($source) || ($options['type'] ?? '') !== 'plugin') {
        return $source;
    }
    $cap = ($options['action'] ?? '') === 'update' ? 'update_plugins' : 'install_plugins';
    if (!current_user_can($cap)) {
        return new WP_Error('pf_plugin_probe', 'Plugin installation requires a site administrator.');
    }
    $path = untrailingslashit($source);
    $result = pf_plugin_probe_change('prepare', basename($path), $path);
    return is_wp_error($result) ? $result : $source;
}, PHP_INT_MAX, 4);

add_filter('upgrader_post_install', static function ($ok, $options, $result) {
    if (is_wp_error($ok) || ($options['type'] ?? '') !== 'plugin') {
        return $ok;
    }
    return pf_plugin_probe_change('save', basename(untrailingslashit($result['destination'])));
}, PHP_INT_MAX, 3);

function pf_plugin_probe_check_delete($file) {
    $ok = current_user_can('delete_plugins') ? pf_plugin_probe_change('check-delete', explode('/', $file)[0]) : false;
    if ($ok !== true) {
        wp_die(esc_html(is_wp_error($ok) ? $ok->get_error_message() : 'Plugin deletion was refused.'), '', ['response' => 403]);
    }
}
add_action('pre_uninstall_plugin', 'pf_plugin_probe_check_delete', 0);
add_action('delete_plugin', 'pf_plugin_probe_check_delete', 0);
add_action('deleted_plugin', static function ($file, $ok) {
    if ($ok) {
        $result = pf_plugin_probe_change('delete', explode('/', $file)[0]);
        if (is_wp_error($result)) {
            wp_die(esc_html($result->get_error_message()), '', ['response' => 500]);
        }
    }
}, 10, 2);
