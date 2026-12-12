<?php
// The experiment primes relationships before the stock controller builds a response.
$calls = array();
$taxonomies = array(
	'category' => (object) array( 'show_in_rest' => true, 'rest_base' => 'categories' ),
	'post_tag' => (object) array( 'show_in_rest' => true, 'rest_base' => 'tags' ),
);
$wp_filter = array();

class WP_REST_Posts_Controller {
	public function prepare_item_for_response( $item, $request ) {
		$GLOBALS['calls'][] = array( 'response', $item->ID );
		return 'core response';
	}
}

class Test_Request extends ArrayObject {
	public $method = 'GET';
	public $route = '/wp/v2/posts/42';

	public function get_method() {
		return $this->method;
	}

	public function get_route() {
		return $this->route;
	}
}

function add_filter( $name, $callback, $priority, $accepted_args ) {
	if ( 'register_post_type_args' !== $name || 2 !== $accepted_args ) {
		throw new RuntimeException( 'Expected the post type registration filter.' );
	}
	$GLOBALS['controller_filter'] = $callback;
}

function wp_parse_list( $list ) {
	return is_array( $list ) ? $list : explode( ',', $list );
}

function get_object_taxonomies( $type, $output ) {
	return $GLOBALS['taxonomies'];
}

function update_object_term_cache( $ids, $type ) {
	$GLOBALS['calls'][] = array( 'prime', $ids, $type );
}

require __DIR__ . '/../deno/prime-rest-terms.php';

$original = array( 'rest_controller_class' => 'WP_REST_Posts_Controller' );
$configured = $controller_filter( $original, 'post' );
$custom = array( 'rest_controller_class' => 'Custom_Posts_Controller' );
if ( $controller_filter( $original, 'page' ) !== $original || $controller_filter( $custom, 'post' ) !== $custom ) {
	throw new RuntimeException( 'Only the stock post controller can be replaced.' );
}
$controller = new $configured['rest_controller_class']();
$item = (object) array( 'ID' => 42 );
$response_only = array( array( 'response', 42 ) );
$primed = array( array( 'prime', array( 42 ), 'post' ), array( 'response', 42 ) );

$assert_response = static function ( $request, $expected ) use ( $controller, $item ) {
	$GLOBALS['calls'] = array();
	if ( 'core response' !== $controller->prepare_item_for_response( $item, $request ) || $expected !== $GLOBALS['calls'] ) {
		throw new RuntimeException( 'Unexpected cache or controller call sequence' );
	}
};

$assert_response( new Test_Request(), $primed );
$assert_response( new Test_Request( array( '_fields' => 'categories,tags' ) ), $primed );
$assert_response( new Test_Request( array( '_fields' => 'tags' ) ), $response_only );
$assert_response( new Test_Request( array( 'context' => 'embed' ) ), $response_only );
$request = new Test_Request();
$request->method = 'HEAD';
$assert_response( $request, $response_only );
$request->method = 'POST';
$request->route = '/wp/v2/posts';
$assert_response( $request, $primed );
$request->method = 'GET';
$assert_response( $request, $response_only );

$wp_filter['wp_get_object_terms'] = (object) array(
	'callbacks' => array( 10 => array( array( 'function' => '_post_format_wp_get_object_terms' ) ) ),
);
$assert_response( new Test_Request(), $primed );
$wp_filter['get_object_terms'] = (object) array(
	'callbacks' => array( 10 => array( array( 'function' => 'plugin_terms_filter' ) ) ),
);
$assert_response( new Test_Request(), $response_only );
unset( $wp_filter['get_object_terms'] );
$taxonomies['custom'] = (object) array();
$assert_response( new Test_Request(), $response_only );

echo "Deno REST term priming checks passed.\n";
