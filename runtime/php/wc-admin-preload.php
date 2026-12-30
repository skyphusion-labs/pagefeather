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
 *   SCOPE, on purpose small: wc-admin (admin.php?page=wc-admin: the setup wizard route and the home dashboard) and the orders screen (woocommerce_page_wc-orders). The
 *   product list, product edit and product new screens are NOT preloaded: their document request already runs near the
 *   memory limit, and the preload makes wc-route-defer register the WooCommerce route namespaces inside it (+15 to
 *   +19 MiB of wasm in the document, #1078 measurement).
 *   A path that fails or throws is skipped, never an error of the page. The list was traced with WooCommerce 11.2.3's app
 *   (in 11.4.2 the build still finds the routes; the app's requests were not traced again). It is tied to the app the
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
 * @param int    $now       The time (a parameter so the test can fix it).
 * @return string[]
 */
function pf_wc_admin_preload_paths( $screen_id, $page, $route, $now = 0 ) {
	$is_wc_admin = 'wc-admin' === $page;
	$is_orders   = 'woocommerce_page_wc-orders' === $screen_id;
	// Every list below is what the app CONSUMED at load on that screen (measured 2026-12-01 on bd1201s with a middleware
	// wrapper that logs which preloaded answers were used): a path the screen never asks is not preloaded, because it
	// costs a REST dispatch in the document request for nothing.
	$ces       = '/wc-admin/options?options=woocommerce_ces_tracks_queue';
	$notes_25  = '/wc-analytics/admin/notes?page=1&per_page=25&type=error,update&status=unactioned';
	$notice_ts = '/wc-admin/options?options=woocommerce_admin_transient_notices_queue,woocommerce_admin_install_timestamp';
	if ( $is_orders && ! $is_wc_admin ) {
		return array( $ces, $notes_25, $notice_ts );
	}
	if ( ! $is_wc_admin ) {
		return array();
	}
	if ( '/setup-wizard' === $route ) {
		return array(
			$ces,
			$notice_ts,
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
		);
	}
	// The real home dashboard (wc-admin with no route, or "/"): the calls a configured store makes. Each path is EXACT:
	// the middleware matches the path and its normalised query, so a call whose query differs is not served from here.
	// NOT preloaded on purpose: the performance-indicators call for TODAY ("before" is the browser's clock to the second):
	// it can never match, and serving a window other than the one asked would be stale data. Also not preloaded: the
	// inbox call with per_page=100 (the dashboard asks it after load, and it went to the network in every run).
	// Any other wc-admin route (analytics, marketing, and so on) is not measured, so it preloads nothing.
	if ( '' === $route || '/' === $route ) {
		$notes_fields = '&_fields[0]=id&_fields[1]=name&_fields[2]=title&_fields[3]=content&_fields[4]=type&_fields[5]=status&_fields[6]=actions&_fields[7]=date_created&_fields[8]=date_created_gmt&_fields[9]=layout&_fields[10]=image&_fields[11]=is_deleted&_fields[12]=is_read&_fields[13]=locale';
		$notes_head   = '&status=unactioned&type[0]=info&type[1]=marketing&type[2]=survey&type[3]=warning&orderby=date&order=desc';
		$win          = pf_wc_admin_yesterday_window( $now ? $now : time() );
		return array(
			$ces,
			'/wc-admin/onboarding/tasks',
			$notes_25,
			'/wc-admin/plugins/active',
			'/wc-admin/plugins/installed',
			'/jetpack/v4/connection',
			'/wc-admin/onboarding/profile',
			'/wc/v3/orders?_fields[0]=id&page=1&per_page=1',
			'/wc/v3/products?status=publish&_fields[0]=id&page=1&per_page=1',
			'/wc-analytics/activity-panel/counts',
			'/wc-analytics/admin/notes?page=1&per_page=5' . $notes_head . $notes_fields,
			'/wc-admin/options?options=woocommerce_coming_soon,woocommerce_store_pages_only,woocommerce_private_link,woocommerce_share_key,woocommerce_admin_transient_notices_queue,woocommerce_admin_install_timestamp',
			'/wc-admin/options?options=woocommerce_show_lys_tour',
			// The app also reads four of those options one at a time.
			'/wc-admin/options?options=woocommerce_store_pages_only',
			'/wc-admin/options?options=woocommerce_private_link',
			'/wc-admin/options?options=woocommerce_share_key',
			'/wc-admin/options?options=woocommerce_admin_install_timestamp',
			// Yesterday's whole window, which the dashboard asks for as a pair with today's: the window is in the key, so an
			// answer is only ever used for the exact window it was read for.
			'/wc-analytics/reports/performance-indicators?after=' . $win[0] . '&before=' . $win[1] . '&stats=revenue/total_sales,orders/orders_count',
		);
	}
	return array();
}

/** Yesterday, in the site's time zone: the start and the end second, as the dashboard writes them. */
function pf_wc_admin_yesterday_window( $now ) {
	$tz = function_exists( 'wp_timezone' ) ? wp_timezone() : new DateTimeZone( 'UTC' );
	$d  = ( new DateTimeImmutable( '@' . (int) $now ) )->setTimezone( $tz )->modify( '-1 day' );
	return array( $d->format( 'Y-m-d\T00:00:00' ), $d->format( 'Y-m-d\T23:59:59' ) );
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
	// JSON_HEX_TAG and JSON_HEX_AMP: an inbox note embeds third-party HTML, and a comment opener followed by a script opener
	// in the JSON would end the inline script early and break the admin page.
	wp_add_inline_script(
		'wp-api-fetch',
		'wp.apiFetch.use( wp.apiFetch.createPreloadingMiddleware( ' . wp_json_encode( $preload, JSON_HEX_TAG | JSON_HEX_AMP ) . ' ) );',
		'after'
	);
}
add_action( 'admin_enqueue_scripts', 'pf_wc_admin_preload', 20 );
