<?php
/**
 * Plugin Name: WooCommerce Admin REST calls, answered in the page (#1078)
 * Description: WooCommerce Admin's app asks the REST API for a dozen things when wc-admin opens (the setup wizard),
 *   and four on the orders screen. On b-dosql ONE PHP runtime answers one request at a time, and each of those
 *   requests pays its own PHP bootstrap (about 0.27 s in the object, measured on bd1201s 2026-12-01; the handler adds
 *   10 to 650 ms), so a screen's calls queue and run one after another: wc-admin's 13 PHP requests added up to 3 to 4 s.
 *   This answers them in the document request instead, the way core preloads the block editor: the answers go to
 *   wp.apiFetch.createPreloadingMiddleware, so the app finds each one before it asks. The app stays ON and asks the same
 *   calls (the ev1130 ruling is that the WooCommerce Admin app is never turned off); a call that is not in the list goes
 *   to the network as before.
 *   Nothing is cached across requests: each answer is read from the database during THIS document request, as the
 *   logged-in user, through rest_preload_api_request (the same REST dispatch, so the same permission checks), and the
 *   middleware uses each answer once.
 *   SCOPE, on purpose small: wc-admin (admin.php?page=wc-admin) and the orders screen (woocommerce_page_wc-orders). The
 *   product list, product edit and product new screens are NOT preloaded: their document request already runs near the
 *   memory limit, and the preload makes wc-route-defer register the WooCommerce route namespaces inside it (+15 to
 *   +19 MiB of wasm in the document, #1078 measurement).
 *   A path that fails or throws is skipped, never an error of the page. The list is tied to WooCommerce 11.2.1's app, the
 *   way wc-route-defer's map is: a path the app no longer asks costs a little CPU and no more; a new call goes to the
 *   network. The filter pf_wc_admin_preload_paths changes the list.
 *   tests/wc-admin-preload-test.php.
 */

/**
 * The REST paths to preload for this admin request, or an empty list.
 *
 * @param string $screen_id The current screen id ('' when there is none).
 * @param string $page      $_GET['page'].
 * @param string $route     $_GET['path'] (the wc-admin route).
 * @return string[]
 */
function pf_wc_admin_preload_paths( $screen_id, $page, $route ) {
	$is_wc_admin = 'wc-admin' === $page;
	$is_orders   = 'woocommerce_page_wc-orders' === $screen_id;
	if ( ! $is_wc_admin && ! $is_orders ) {
		return array();
	}
	// What every WooCommerce Admin screen asks: the tracks queue, the task list, the inbox notes, and the options the
	// header reads (the app asks the three options in more than one order, and the middleware matches the order).
	$paths = array(
		'/wc-admin/options?options=woocommerce_ces_tracks_queue',
		'/wc-admin/onboarding/tasks',
		'/wc-analytics/admin/notes?page=1&per_page=25&type=error,update&status=unactioned',
		'/wc-admin/options?options=woocommerce_admin_transient_notices_queue,woocommerce_admin_install_timestamp',
		'/wc-admin/options?options=woocommerce_allow_tracking,woocommerce_admin_transient_notices_queue,woocommerce_admin_install_timestamp',
		'/wc-admin/options?options=woocommerce_admin_transient_notices_queue,woocommerce_admin_install_timestamp,woocommerce_allow_tracking',
	);
	if ( $is_wc_admin && '/setup-wizard' === $route ) {
		$paths = array_merge( $paths, array(
			'/wc-admin/plugins/active',
			'/wc-admin/plugins/installed',
			'/jetpack/v4/connection',
			'/wc-admin/onboarding/profile',
			'/wc-admin/onboarding/free-extensions',
			'/wc-analytics/settings/general/woocommerce_default_country',
			'/wc-analytics/data/countries',
			'/wc-analytics/settings/advanced/woocommerce_allow_tracking',
			'/wc-admin/onboarding/profile/progress',
			'/wc-admin/options?options=woocommerce_admin_install_timestamp',
		) );
	}
	return $paths;
}

/** Add the preloaded answers to wp-api-fetch for this admin page. */
function pf_wc_admin_preload() {
	if ( ! current_user_can( 'manage_woocommerce' ) ) {
		return;
	}
	$screen = function_exists( 'get_current_screen' ) ? get_current_screen() : null;
	$paths  = pf_wc_admin_preload_paths(
		$screen ? (string) $screen->id : '',
		isset( $_GET['page'] ) ? sanitize_text_field( wp_unslash( $_GET['page'] ) ) : '',
		isset( $_GET['path'] ) ? sanitize_text_field( wp_unslash( $_GET['path'] ) ) : ''
	);
	$paths = apply_filters( 'pf_wc_admin_preload_paths', $paths );
	if ( empty( $paths ) || ! is_array( $paths ) ) {
		return;
	}
	$preload = array();
	foreach ( $paths as $path ) {
		try {
			$preload = rest_preload_api_request( $preload, $path );
		} catch ( \Throwable $e ) {
			continue; // never an error of the page; the app asks this one over the network
		}
	}
	if ( empty( $preload ) ) {
		return;
	}
	wp_add_inline_script(
		'wp-api-fetch',
		'wp.apiFetch.use( wp.apiFetch.createPreloadingMiddleware( ' . wp_json_encode( $preload ) . ' ) );',
		'after'
	);
}
add_action( 'admin_enqueue_scripts', 'pf_wc_admin_preload', 20 );
