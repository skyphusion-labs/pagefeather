<?php
/**
 * Prime post taxonomy relationships before serializing a core REST response.
 * Mounted only for the opt-in Deno HTTP SQL experiment.
 */

class Pagefeather_Deno_REST_Posts_Controller extends WP_REST_Posts_Controller {
	public function prepare_item_for_response( $item, $request ) {
		if ( $this->can_prime_terms( $request ) ) {
			update_object_term_cache( array( $item->ID ), 'post' );
		}
		return parent::prepare_item_for_response( $item, $request );
	}

	private function can_prime_terms( $request ) {
		$route  = $request->get_route();
		$method = $request->get_method();
		if ( 'embed' === $request['context'] ||
			! ( ( 'POST' === $method && '/wp/v2/posts' === $route ) ||
				( in_array( $method, array( 'GET', 'POST', 'PUT', 'PATCH' ), true ) && preg_match( '#^/wp/v2/posts/[0-9]+$#D', $route ) ) ) ) {
			return false;
		}
		$fields = wp_parse_list( $request['_fields'] ?? array() );
		if ( $fields && ( ! in_array( 'categories', $fields, true ) || ! in_array( 'tags', $fields, true ) ) ) {
			return false;
		}

		$taxonomies = get_object_taxonomies( 'post', 'objects' );
		if ( ! isset( $taxonomies['category'], $taxonomies['post_tag'] ) ) {
			return false;
		}
		foreach ( $taxonomies as $name => $taxonomy ) {
			if ( ! in_array( $name, array( 'category', 'post_tag', 'post_format' ), true ) || ! empty( $taxonomy->args ) ) {
				return false;
			}
		}
		foreach ( array( 'category' => 'categories', 'post_tag' => 'tags' ) as $name => $field ) {
			if ( ! $taxonomies[ $name ]->show_in_rest || $field !== $taxonomies[ $name ]->rest_base ) {
				return false;
			}
		}

		// Cache priming uses a different term query shape. Preserve the separate
		// lookups when plugins change term queries or filter their results.
		global $wp_filter;
		$allowed = array(
			'get_terms'           => '_post_format_get_terms',
			'wp_get_object_terms' => '_post_format_wp_get_object_terms',
		);
		$hooks = array(
			'wp_get_object_terms_args', 'get_object_terms', 'wp_get_object_terms', 'get_terms',
			'get_terms_defaults', 'parse_term_query', 'pre_get_terms', 'get_terms_args',
			'list_terms_exclusions', 'get_terms_fields', 'terms_clauses', 'terms_pre_query', 'get_terms_orderby',
			'rest_post_item_schema',
		);
		foreach ( $hooks as $hook ) {
			foreach ( $wp_filter[ $hook ]->callbacks ?? array() as $callbacks ) {
				foreach ( $callbacks as $callback ) {
					if ( $callback['function'] !== ( $allowed[ $hook ] ?? null ) ) {
						return false;
					}
				}
			}
		}
		return true;
	}
}

add_filter(
	'register_post_type_args',
	static function ( $args, $post_type ) {
		if ( 'post' === $post_type && WP_REST_Posts_Controller::class === ( $args['rest_controller_class'] ?? null ) ) {
			$args['rest_controller_class'] = Pagefeather_Deno_REST_Posts_Controller::class;
		}
		return $args;
	},
	PHP_INT_MAX,
	2
);
