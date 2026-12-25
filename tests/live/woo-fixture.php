<?php
/**
 * #3828. MU plugin for an isolated, private WooCommerce test deployment only.
 * Stage constants outside the document root. No mail provider or live gateways.
 */
namespace Pagefeather\WooTrial;

if ( ! defined( 'PF_WOO_TEST' ) || true !== PF_WOO_TEST ) {
	return;
}
add_filter( 'pre_wp_mail', '__return_true', PHP_INT_MAX );
if ( ! defined( 'PF_WOO_KEY' ) || ! preg_match( '/^[0-9a-f]{64}$/D', PF_WOO_KEY ) ||
	! defined( 'PF_WOO_SINK' ) || ! preg_match( '#^https://[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$#D', PF_WOO_SINK ) ||
	! defined( 'PF_WOO_ORIGIN' ) || ! preg_match( '#^https://[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev$#D', PF_WOO_ORIGIN ) ||
	PF_WOO_ORIGIN === PF_WOO_SINK ) {
	throw new \RuntimeException( 'Invalid Woo test configuration' );
}

// The scheduler clears fetch logs at priority 10 when it cancels a corrupt
// action. Keep only a category until then. Exception text includes payloads.
$fetch_categories = array();
add_action( 'action_scheduler_failed_fetch_action', static function ( $id, $exception = null ) use ( &$fetch_categories ) {
	$category = 'other';
	if ( $exception instanceof \ActionScheduler_InvalidActionException ) {
		$factory = $exception->getTrace()[0]['function'] ?? '';
		if ( 'from_schedule' === $factory ) {
			$category = 'invalid_schedule';
		} elseif ( 'from_decoding_args' === $factory ) {
			$category = 'invalid_arguments';
		}
	}
	$prior = $fetch_categories[ $id ] ?? $category;
	$fetch_categories[ $id ] = $prior === $category ? $category : 'mixed';
}, 20, 2 );
add_action( 'action_scheduler_canceled_corrupted_action', static function ( $id ) use ( &$fetch_categories ) {
	$category = $fetch_categories[ $id ] ?? 'no_failure_hook';
	unset( $fetch_categories[ $id ] );
	try {
		global $wpdb;
		$logger = \ActionScheduler_Logger::instance();
		$logger->log( $id, 'pf-woo-fetch ' . $category );
		// A fresh read after cancellation, never another scheduler fetch.
		$row = $wpdb->get_row( $wpdb->prepare(
			"SELECT schedule, args, extended_args FROM {$wpdb->actionscheduler_actions} WHERE action_id=%d",
			$id
		) );
		if ( $row ) {
			$args = ! empty( $row->extended_args ) ? $row->extended_args : $row->args;
			$valid = is_array( json_decode( (string) $args, true ) ) ? 'valid' : 'invalid';
			$bytes = strlen( (string) $row->schedule );
			$shape = 147 === $bytes ? 'full' : ( 47 === $bytes ? 'prefix' : 'other' );
			$logger->log( $id, 'pf-woo-read ' . $shape . ' ' . $valid );
		}
	} catch ( \Throwable $ignored ) {
		// Missing diagnostic evidence must not interrupt the scheduler.
	}
}, 20, 1 );

function send_event( $run, $kind, $intent, $order ) {
	$response = wp_remote_request( PF_WOO_SINK . "/v1/$run/$kind/$intent/$order", array(
		'method'      => 'reserve-get' === $kind ? 'GET' : 'POST',
		'redirection' => 0,
		'headers'     => array( 'X-PF-Woo-Key' => PF_WOO_KEY, 'Cache-Control' => 'no-store' ),
	) );
	if ( 204 !== wp_remote_retrieve_response_code( $response ) ) {
		throw new \RuntimeException( 'Woo fixture sink refused event' );
	}
}

function identity( $order ) {
	if ( preg_match( '/^pf([a-f0-9]{16})-([1-9][0-9]{0,2})@example\.invalid$/D', $order->get_billing_email(), $m ) ) {
		return array( $m[1], (int) $m[2] );
	}
	return null;
}

// No other payment gateway can run on this site. COD records a simulated
// payment decision, never a charge. Virtual products require no shipping.
add_filter( 'woocommerce_available_payment_gateways', static function ( $gateways ) {
	return array_intersect_key( $gateways, array( 'cod' => true ) );
}, PHP_INT_MAX );
add_filter( 'default_option_woocommerce_cod_settings', static function () {
	return array( 'enabled' => 'yes', 'enable_for_virtual' => 'yes' );
} );
add_filter( 'option_woocommerce_cod_settings', static function ( $settings ) {
	return array_merge( (array) $settings, array( 'enabled' => 'yes', 'enable_for_virtual' => 'yes' ) );
} );

add_action( 'woocommerce_store_api_checkout_order_processed', static function ( $order ) {
	$id = identity( $order );
	if ( ! $id ) {
		return;
	}
	$config = get_option( 'pf_woo_' . $id[0] );
	if ( $config && in_array( $config['mode'], array( 'reserve-get', 'reserve-post' ), true ) ) {
		send_event( $id[0], $config['mode'], $id[1], $order->get_id() );
	}
} );

add_action( 'woocommerce_order_status_processing', static function ( $oid, $order ) {
	$id = identity( $order );
	if ( $id && 'cod' === $order->get_payment_method() ) {
		send_event( $id[0], 'payment', $id[1], $oid );
	}
}, 10, 2 );

// Observe the real processing-order email, even if it runs on a later tick.
// Never pass a recipient, subject or message into the external sink.
add_filter( 'woocommerce_mail_callback', static function ( $callback, $email ) {
	if ( 'customer_processing_order' === $email->id && $email->object instanceof \WC_Order ) {
		$id = identity( $email->object );
		if ( $id ) {
			send_event( $id[0], 'notification', $id[1], $email->object->get_id() );
		}
	}
	return '__return_true';
}, PHP_INT_MAX, 2 );

function group( $run ) {
	return 'pf-woo-' . $run;
}

// Keep the failed attempt and its replacement as separate scheduler records.
add_action( 'pf_trial_job', static function ( $run, $task, $attempt ) {
	if ( 'kill-before' === $task || 'kill-after' === $task ) {
		// The private Worker aborts on the sink's first 205 acknowledgement.
		// A subsequent execution leaves another marker and must fail the grade.
		if ( 'kill-after' === $task ) {
			send_event( $run, 'job', 1, 1 );
		}
		send_event( $run, 'kill', 1, 1 );
		if ( 'kill-before' === $task ) {
			send_event( $run, 'job', 1, 1 );
		}
		return;
	}
	if ( 'retry' === $task && 1 === $attempt ) {
		if ( ! as_schedule_single_action( time(), 'pf_trial_job', array( $run, $task, 2 ), group( $run ) ) ) {
			throw new \RuntimeException( 'Could not enqueue retry' );
		}
		throw new \RuntimeException( 'Expected synthetic first attempt failure' );
	}
	send_event( $run, 'job', 'retry' === $task ? 2 : 1, $attempt );
}, 10, 3 );

// Mirror WooCommerce's DraftOrders cleanup control. Only a disposable store
// with no expired draft at setup may run the native deletion hook.
function draft_controls( $run ) {
	$filter = array(
		'status' => 'wc-checkout-draft', 'return' => 'ids', 'type' => 'shop_order',
		'date_modified' => '<=' . strtotime( '-1 DAY' ), 'limit' => -1,
	);
	if ( wc_get_orders( $filter ) || false === has_action( 'woocommerce_cleanup_draft_orders' ) ) {
		throw new \RuntimeException( 'Unexpected draft state' );
	}
	$ids = array();
	foreach ( array( 'old', 'fresh' ) as $age ) {
		$draft = new \WC_Order();
		$draft->set_status( 'checkout-draft' );
		$draft->set_created_via( 'store-api' );
		$ids[ $age ] = $draft->save();
	}
	// WooCommerce's CPT data store overwrites the modification time on save.
	// Mirror its DraftOrders test, limited to the exact disposable draft.
	global $wpdb;
	$then = time() - 2 * DAY_IN_SECONDS;
	if ( 'yes' === get_option( 'woocommerce_custom_orders_table_enabled' ) ) {
		$changed = $wpdb->update(
			$wpdb->prefix . 'wc_orders',
			array( 'date_updated_gmt' => gmdate( 'Y-m-d H:i:s', $then ) ),
			array( 'id' => $ids['old'], 'status' => 'wc-checkout-draft', 'type' => 'shop_order' )
		);
	} else {
		$changed = $wpdb->update(
			$wpdb->posts,
			array( 'post_modified_gmt' => gmdate( 'Y-m-d H:i:s', $then ), 'post_modified' => wp_date( 'Y-m-d H:i:s', $then ) ),
			array( 'ID' => $ids['old'], 'post_status' => 'wc-checkout-draft', 'post_type' => 'shop_order' )
		);
		clean_post_cache( $ids['old'] );
	}
	if ( 1 !== $changed ) {
		throw new \RuntimeException( 'Draft control did not match exactly one row' );
	}

	if ( ! $ids['fresh'] || ! $ids['old'] || array_map( 'intval', wc_get_orders( $filter ) ) !== array( $ids['old'] ) ) {
		throw new \RuntimeException( 'Draft aging failed' );
	}
	if ( ! as_schedule_single_action( time(), 'woocommerce_cleanup_draft_orders', array(), group( $run ) ) ) {
		throw new \RuntimeException( 'Draft task failed' );
	}
	return $ids;
}

// Hook names go into operator messages and result files. Keep them to names.
function hook_name( $hook ) {
	if ( '' === (string) $hook ) {
		return '?';
	}
	return substr( preg_replace( '/[^A-Za-z0-9_.:\/-]/', '?', (string) $hook ), 0, 191 );
}

// The hooks that already have a failed action. Any one would fail the run at
// its end, so the start refuses.
function failed_hooks() {
	global $wpdb;
	$table = $wpdb->prefix . 'actionscheduler_actions';
	$hooks = $wpdb->get_col( "SELECT DISTINCT hook FROM {$table} WHERE status = 'failed' LIMIT 100" );
	if ( ! is_array( $hooks ) || $wpdb->last_error ) {
		throw new \RuntimeException( 'Missing queue evidence' );
	}
	return array_values( array_unique( array_map( __NAMESPACE__ . '\\hook_name', $hooks ) ) );
}

// One store per case. Count all due work conservatively, including core
// tasks competing for a leg. Future recurring actions are reported separately.
function queue_state() {
	global $wpdb;
	$table = $wpdb->prefix . 'actionscheduler_actions';
	$rows = $wpdb->get_results( "SELECT status, scheduled_date_gmt, last_attempt_gmt, hook FROM {$table} WHERE status IN ('pending','in-progress','failed','canceled') OR hook = 'woocommerce_send_queued_transactional_email'" );
	if ( ! is_array( $rows ) || $wpdb->last_error ) {
		throw new \RuntimeException( 'Missing queue evidence' );
	}
	$now = time();
	$q = array( 'due' => 0, 'running' => 0, 'future' => 0, 'oldest_s' => 0, 'email_wait_s' => 0, 'failed_emails' => 0, 'canceled_emails' => 0, 'failed_actions' => 0 );
	$canceled = array();
	foreach ( $rows as $row ) {
		$when = strtotime( $row->scheduled_date_gmt . ' UTC' );
		if ( false === $when ) {
			throw new \RuntimeException( 'Invalid action date' );
		}
		if ( 'pending' === $row->status ) {
			if ( $when > $now ) {
				++$q['future'];
			} else {
				++$q['due'];
				$q['oldest_s'] = max( $q['oldest_s'], $now - $when );
			}
		} elseif ( 'in-progress' === $row->status ) {
			++$q['running'];
		} elseif ( 'failed' === $row->status ) {
			++$q['failed_actions'];
		} elseif ( 'canceled' === $row->status ) {
			$name = hook_name( $row->hook );
			$canceled[ $name ] = ( $canceled[ $name ] ?? 0 ) + 1;
		}
		if ( 'woocommerce_send_queued_transactional_email' === $row->hook ) {
			$end = 'pending' === $row->status ? $now : strtotime( $row->last_attempt_gmt . ' UTC' );
			$q['email_wait_s'] = max( $q['email_wait_s'], $end - $when );
			if ( 'failed' === $row->status ) {
				++$q['failed_emails'];
			} elseif ( 'canceled' === $row->status ) {
				++$q['canceled_emails'];
			}
		}
	}
	// Reported, not graded. An object, so that no entry encodes as {}.
	$q['canceled_actions'] = (object) $canceled;
	return $q;
}

function snapshot( $run, $config ) {
	$sku = $config['sku'];
	$product = wc_get_product( $sku );
	if ( ! $product || ! $product->managing_stock() || $product->backorders_allowed() ) {
		throw new \RuntimeException( 'Invalid stock control' );
	}
	$rows = array();
	$old = $config['drafts'] && wc_get_order( $config['drafts']['old'] );
	$fresh = $config['drafts'] ? wc_get_order( $config['drafts']['fresh'] ) : false;
	// Enumerate orders independently of any successful client response or
	// matching billing address or line item. Only the two draft controls are
	// left out, by ID. A missing correlation must fail reconciliation.
	$controls = $config['drafts'] ? array_map( 'intval', array_values( $config['drafts'] ) ) : array();
	$orders = wc_get_orders( array(
		'limit' => -1, 'return' => 'objects', 'type' => 'shop_order',
		'status' => array_unique( array_merge( array_keys( wc_get_order_statuses() ), array( 'wc-checkout-draft', 'trash' ) ) ),
	) );
	foreach ( $orders as $order ) {
		if ( in_array( (int) $order->get_id(), $controls, true ) ) {
			continue;
		}
		$items = $order->get_items();
		// The trial product only if every line is that product. No line is 0.
		$product_id = $items ? $sku : 0;
		$quantity = 0;
		foreach ( $items as $item ) {
			$quantity += $item->get_quantity();
			if ( $sku !== $item->get_product_id() ) {
				$product_id = $item->get_product_id();
			}
		}
		$id = identity( $order );
		$rows[] = array(
			'order' => $order->get_id(), 'sku' => $product_id, 'status' => $order->get_status(),
			'quantity' => $quantity, 'lines' => count( $items ),
			'intent' => $id && $run === $id[0] ? $id[1] : 0,
			'cod' => 'cod' === $order->get_payment_method(),
		);
	}
	$store = \ActionScheduler::store();
	$jobs = array();
	foreach ( $store->query_actions( array( 'group' => group( $run ), 'per_page' => -1 ) ) as $action_id ) {
		$action = $store->fetch_action( $action_id );
		$args = $action->get_args();
		if ( 'woocommerce_cleanup_draft_orders' === $action->get_hook() ) {
			$args = array( $run, 'cleanup', 1 );
		}
		global $wpdb;
		$attempts = $wpdb->get_var( $wpdb->prepare( "SELECT attempts FROM {$wpdb->prefix}actionscheduler_actions WHERE action_id = %d", $action_id ) );
		if ( null === $attempts ) {
			throw new \RuntimeException( 'Missing attempt count' );
		}
		$jobs[] = array(
			'attempts' => (int) $attempts,
			'id' => (int) $action_id, 'task' => $args[1], 'attempt' => $args[2],
			'status' => $store->get_status( $action_id ), 'claim' => (int) $store->get_claim_id( $action_id ),
		);
	}
	return array(
		'run' => $run, 'sku' => $sku, 'stock' => $product->get_stock_quantity(),
		'orders' => $rows, 'jobs' => $jobs, 'queue' => queue_state(), 'mode' => $config['mode'],
		'expired_present' => (bool) $old,
		'fresh_present' => $fresh && $fresh->has_status( 'checkout-draft' ),
	);
}

function control( $request ) {
	$run = $request['run'];
	$name = 'pf_woo_' . $run;
	$config = get_option( $name );
	if ( untrailingslashit( home_url() ) !== PF_WOO_ORIGIN || ! function_exists( 'wc_get_product' ) ) {
		return new \WP_Error( 'wrong_site', 'Wrong site', array( 'status' => 409 ) );
	}
	if ( 'POST' === $request->get_method() ) {
		$body = $request->get_json_params();
		if ( $config || ! is_int( $body['stock'] ?? null ) || $body['stock'] < 1 || $body['stock'] > 100 ||
			! in_array( $body['mode'] ?? null, array( 'plain', 'contention', 'lost', 'reserve-get', 'reserve-post', 'claimed', 'kill-before', 'kill-after' ), true ) ) {
			return new \WP_Error( 'invalid_trial', 'Invalid cohort', array( 'status' => 409 ) );
		}
		// Before anything is created, so the planned failure cannot be among them.
		$failed = failed_hooks();
		if ( $failed ) {
			return new \WP_Error( 'failed_actions', 'The store already has failed actions: ' . implode( ', ', $failed ), array( 'status' => 409, 'hooks' => $failed ) );
		}
		if ( ! add_option( 'pf_woo_single_trial', $run, '', false ) ) {
			return new \WP_Error( 'invalid_trial', 'Invalid cohort', array( 'status' => 409 ) );
		}
		$product = new \WC_Product_Simple();
		$product->set_name( 'Trial ' . $run );
		$product->set_sku( 'trial-' . $run );
		$product->set_status( 'publish' );
		$product->set_virtual( true );
		$product->set_regular_price( '10' );
		$product->set_manage_stock( true );
		$product->set_backorders( 'no' );
		$product->set_stock_quantity( $body['stock'] );
		$isolated = in_array( $body['mode'], array( 'claimed', 'kill-before', 'kill-after' ), true );
		$config = array( 'sku' => $product->save(), 'mode' => $body['mode'], 'drafts' => $isolated ? null : draft_controls( $run ) );
		if ( ! $config['sku'] || ! add_option( $name, $config, '', false ) ) {
			throw new \RuntimeException( 'Fixture creation failed' );
		}
		$task = $isolated ? ( 'claimed' === $body['mode'] ? 'held' : $body['mode'] ) : 'retry';
		$id = as_schedule_single_action( time(), 'pf_trial_job', array( $run, $task, 1 ), group( $run ) );
		if ( ! $id ) {
			throw new \RuntimeException( 'Could not enqueue trial job' );
		}
		if ( 'held' === $task ) {
			// HybridStore also consults a legacy table without the new group.
			// Claim by hook and verify the exact ID. Leave recovery to native cron.
			$claim = \ActionScheduler::store()->stake_claim( 1, null, array( 'pf_trial_job' ) );
			if ( array( (int) $id ) !== array_map( 'intval', $claim->get_actions() ) ) {
				throw new \RuntimeException( 'Wrong trial action claimed' );
			}
		}
	}
	if ( ! $config ) {
		return new \WP_Error( 'unknown_run', 'Unknown run', array( 'status' => 404 ) );
	}
	$response = new \WP_REST_Response( snapshot( $run, $config ) );
	$response->header( 'Cache-Control', 'private, no-store' );
	return $response;
}

add_action( 'rest_api_init', static function () {
	register_rest_route( 'pf-woo/v1', '/run/(?P<run>[0-9a-f]{16})', array(
		'methods' => array( 'GET', 'POST' ),
		'permission_callback' => static function ( $request ) {
			return hash_equals( PF_WOO_KEY, (string) $request->get_header( 'x-pf-woo-key' ) );
		},
		'callback' => __NAMESPACE__ . '\\control',
	) );
} );
