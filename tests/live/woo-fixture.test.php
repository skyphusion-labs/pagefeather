<?php
// Offline Woo hook/transport control. No wp-load and no network.
define( 'PF_WOO_TEST', true );
define( 'PF_WOO_KEY', bin2hex( random_bytes( 32 ) ) );
define( 'PF_WOO_ORIGIN', 'https://shop.example.workers.dev' );
define( 'PF_WOO_SINK', 'https://ledger.example.workers.dev' );
$hooks = array();
$events = array();
$mode = 'reserve-get';
function add_action( $hook, $fn ) {
	$GLOBALS['hooks'][ $hook ] = $fn;
}
function add_filter( $hook, $fn ) {
	add_action( $hook, $fn );
}
function get_option( $name ) {
	if ( 'pf_woo_ffffffffffffffff' === $name ) {
		return false;
	}
	check( 'pf_woo_0123456789abcdef' === $name );
	return array( 'mode' => $GLOBALS['mode'] );
}
function wp_remote_request( $url, $args ) {
	check( PF_WOO_KEY === $args['headers']['X-PF-Woo-Key'] );
	check( 0 === $args['redirection'] );
	check( ! isset( $args['body'] ) );
	$GLOBALS['events'][] = array( $url, $args['method'] );
	return array( 'status' => 204 );
}
function wp_remote_retrieve_response_code( $response ) {
	return $response['status'];
}
function check( $ok ) {
	if ( ! $ok ) {
		throw new RuntimeException( 'Woo fixture contract failed' );
	}
}
class WC_Order {
	public $email = 'pf0123456789abcdef-7@example.invalid';
	public function get_id() {
		return 9;
	}
	public function get_billing_email() {
		return $this->email;
	}
	public function get_payment_method() {
		return 'cod';
	}
}

require __DIR__ . '/woo-fixture.php';
$order = new WC_Order();
$reserve = $hooks['woocommerce_store_api_checkout_order_processed'];
$reserve( $order );
$mode = 'reserve-post';
$reserve( $order );
$mode = 'plain';
$reserve( $order );
$hooks['woocommerce_order_status_processing']( 9, $order );
$email = (object) array( 'id' => 'customer_processing_order', 'object' => $order );
check( '__return_true' === $hooks['woocommerce_mail_callback']( 'wp_mail', $email ) );
check( '__return_true' === $hooks['pre_wp_mail'] );
check( array( 'cod' => 1 ) === $hooks['woocommerce_available_payment_gateways']( array( 'other' => 1, 'cod' => 1 ) ) );
$order->email = 'unknown@example.invalid';
$hooks['woocommerce_order_status_processing']( 9, $order );
check( '__return_true' === $hooks['woocommerce_mail_callback']( 'wp_mail', $email ) );
$base = PF_WOO_SINK . '/v1/0123456789abcdef/';
check( $events === array(
	array( $base . 'reserve-get/7/9', 'GET' ),
	array( $base . 'reserve-post/7/9', 'POST' ),
	array( $base . 'payment/7/9', 'POST' ),
	array( $base . 'notification/7/9', 'POST' ),
) );

class ActionScheduler_InvalidActionException extends Exception {
	public static function from_schedule() {
		return new self( PF_WOO_KEY );
	}
	public static function from_decoding_args() {
		return new self( PF_WOO_KEY );
	}
}
class ActionScheduler_Logger {
	public static $markers = array();
	public static function instance() {
		return new self();
	}
	public function log( $id, $marker ) {
		self::$markers[] = $marker;
	}
}
$wpdb = new class {
	public $prefix = "wp_";
	public $actionscheduler_actions = 'wp_actionscheduler_actions';
	public function prepare( $sql, $id ) {
		return $sql;
	}
	public function get_row( $sql ) {
		return (object) array( 'schedule' => str_repeat( 'x', 147 ), 'args' => 'hash', 'extended_args' => '[]' );
	}
	public function get_results( $sql ) {
		check( false !== strpos( $sql, "IN ('pending','in-progress','failed','canceled')" ) );
		$other = (object) array( 'hook' => 'other_hook', 'status' => 'failed',
			'scheduled_date_gmt' => '2026-01-10 11:00:00', 'last_attempt_gmt' => '2026-01-10 11:00:03' );
		$unscheduled = (object) array( 'hook' => 'odd <hook>', 'status' => 'canceled',
			'scheduled_date_gmt' => '2026-01-10 11:00:00', 'last_attempt_gmt' => '2026-01-10 11:00:03' );
		$empty = clone $unscheduled;
		$empty->hook = '';
		return array_merge( array( $other, $unscheduled, $unscheduled, $empty ), array_map( static function ( $status ) {
			return (object) array( 'hook' => 'woocommerce_send_queued_transactional_email', 'status' => $status,
				'scheduled_date_gmt' => '2026-01-10 11:00:00', 'last_attempt_gmt' => '2026-01-10 11:00:03' );
		}, array( 'failed', 'canceled', 'canceled', 'complete' ) ) );
	}
	public $failed = array();
	public function get_col( $sql ) {
		check( false !== strpos( $sql, "status = 'failed'" ) );
		return $this->failed;
	}
	public $last_error = '';
};
$failure = $hooks['action_scheduler_failed_fetch_action'];
$cancel = $hooks['action_scheduler_canceled_corrupted_action'];
$failure( 9, ActionScheduler_InvalidActionException::from_schedule() );
$failure( 10, ActionScheduler_InvalidActionException::from_decoding_args() );
$failure( 11, new Exception( PF_WOO_KEY ) );
$failure( 11, ActionScheduler_InvalidActionException::from_schedule() );
check( ! ActionScheduler_Logger::$markers );
foreach ( array( 9 => 'invalid_schedule', 10 => 'invalid_arguments', 11 => 'mixed', 12 => 'no_failure_hook' ) as $id => $type ) {
	$cancel( $id );
	check( array( 'pf-woo-fetch ' . $type, 'pf-woo-read full valid' ) === ActionScheduler_Logger::$markers );
	ActionScheduler_Logger::$markers = array();
}
$q = Pagefeather\WooTrial\queue_state();
check( 1 === $q['failed_emails'] && 2 === $q['canceled_emails'] && 2 === $q['failed_actions'] );
check( array( 'odd??hook?' => 2, '?' => 1, 'woocommerce_send_queued_transactional_email' => 2 ) === (array) $q['canceled_actions'] );

// A store with a failed action of any hook is refused before anything is made.
function untrailingslashit( $url ) {
	return rtrim( $url, '/' );
}
function home_url() {
	return PF_WOO_ORIGIN . '/';
}
function add_option() {
	++$GLOBALS['added'];
	return false;
}
class WP_Error {
	public function __construct( public $code, public $message, public $data ) {}
}
$start = new class implements ArrayAccess {
	public function get_method() {
		return 'POST';
	}
	public function get_json_params() {
		return array( 'stock' => 2, 'mode' => 'plain' );
	}
	public function offsetExists( $key ): bool {
		return 'run' === $key;
	}
	public function offsetGet( $key ): mixed {
		return 'ffffffffffffffff';
	}
	public function offsetSet( $key, $value ): void {}
	public function offsetUnset( $key ): void {}
};
function wc_get_product() {
	return new class {
		public function managing_stock() {
			return true;
		}
		public function backorders_allowed() {
			return false;
		}
		public function get_stock_quantity() {
			return 1;
		}
	};
}
$added = 0;
$wpdb->failed = array( 'other_hook', 'second_hook', '' );
$refused = Pagefeather\WooTrial\control( $start );
check( 'failed_actions' === $refused->code && array( 'other_hook', 'second_hook', '?' ) === $refused->data['hooks'] );
check( 'The store already has failed actions: other_hook, second_hook, ?' === $refused->message );
check( 0 === $added );
$wpdb->failed = array();
check( 'invalid_trial' === Pagefeather\WooTrial\control( $start )->code && 1 === $added );

// Every order is listed once, whatever its lines. Only the draft controls are not.
class Stub_Order {
	public function __construct( private $id, private $status, private $products ) {}
	public function get_id() {
		return $this->id;
	}
	public function get_status() {
		return $this->status;
	}
	public function has_status( $status ) {
		return $status === $this->status;
	}
	public function get_billing_email() {
		return '';
	}
	public function get_payment_method() {
		return 'cod';
	}
	public function get_items() {
		return array_map( static function ( $product ) {
			return new class( $product ) {
				public function __construct( private $product ) {}
				public function get_product_id() {
					return $this->product;
				}
				public function get_quantity() {
					return 1;
				}
			};
		}, $this->products );
	}
}
$stored = array(
	1 => new Stub_Order( 1, 'checkout-draft', array() ),
	2 => new Stub_Order( 2, 'checkout-draft', array() ),
	3 => new Stub_Order( 3, 'processing', array( 23 ) ),
	4 => new Stub_Order( 4, 'processing', array() ),
	5 => new Stub_Order( 5, 'processing', array( 24 ) ),
	6 => new Stub_Order( 6, 'trash', array( 23 ) ),
	7 => new Stub_Order( 7, 'processing', array( 24, 23 ) ),
);
function wc_get_order( $id ) {
	return $GLOBALS['stored'][ $id ] ?? false;
}
function wc_get_order_statuses() {
	return array( 'wc-processing' => 'Processing' );
}
function wc_get_orders( $query ) {
	$wanted = str_replace( 'wc-', '', $query['status'] );
	return array_values( array_filter( $GLOBALS['stored'], static function ( $order ) use ( $wanted ) {
		return in_array( $order->get_status(), $wanted, true );
	} ) );
}
class ActionScheduler {
	public static function store() {
		return new class {
			public function query_actions() {
				return array();
			}
		};
	}
}
$rows = Pagefeather\WooTrial\snapshot( '0123456789abcdef', array( 'sku' => 23, 'mode' => 'plain',
	'drafts' => array( 'old' => 1, 'fresh' => 2 ) ) )['orders'];
check( array( array( 3, 23, 1 ), array( 4, 0, 0 ), array( 5, 24, 1 ), array( 6, 23, 1 ), array( 7, 24, 2 ) ) ===
	array_map( static function ( $row ) {
		return array( $row['order'], $row['sku'], $row['lines'] );
	}, $rows ) );
echo "WooCommerce isolated hook controls passed\n";
