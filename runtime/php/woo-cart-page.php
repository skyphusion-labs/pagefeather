<?php
/**
 * Plugin Name: WooCommerce cart page, found on SQLite
 * Description: WooCommerce finds the store's existing cart page instead of making a second one (#744).
 *
 * wc_create_page (Status > Tools > "Create default WooCommerce pages", a first install, one database update routine)
 * looks for an existing page before it makes one. Read in the pinned WooCommerce 11.4.2 (WOO_VERSION in build.sh):
 *   - a live page: by the block's opening marker, escaped (cart 27 bytes, checkout 31 bytes). This is under the
 *     50-byte LIKE limit of the Durable Object's SQLite, so WooCommerce finds the page itself. Before 11.4.2 it
 *     asked with the whole page (about 5 KB), found nothing, and made a second Cart page.
 *   - a trashed page: still by the whole page (cart 4768 bytes, checkout 4081 bytes). php/d1-dialect.php rewrites
 *     that LIKE to an exact search (#836), so it matches only a page whose content is not changed.
 *
 * This answers WooCommerce's own filter, woocommerce_create_page_id, which it applies between the two probes, for the
 * cart only (the content decides: the cart block's opening marker, so a translated slug still counts):
 *   - WooCommerce found a page: kept as is;
 *   - else the oldest live page with the cart block's opening marker (WooCommerce 11.4.2 does this too);
 *   - else the oldest trashed one with the marker, also when the merchant changed it, restored as WooCommerce
 *     restores a trashed page (wp_update_post, publish);
 *   - else nothing, and WooCommerce goes on as before.
 * Test: tests/woo-cart-page-test.php.
 */

add_filter(
	'woocommerce_create_page_id',
	static function ( $found, $slug, $page_content ) {
		$marker = '<!-- wp:woocommerce/cart ';
		if ( $found || false === strpos( (string) $page_content, $marker ) ) {
			return $found;
		}
		global $wpdb;
		$like = '%' . $wpdb->esc_like( $marker ) . '%';
		$live = $wpdb->get_var( $wpdb->prepare( "SELECT ID FROM $wpdb->posts WHERE post_type = 'page' AND post_status NOT IN ( 'pending', 'trash', 'future', 'auto-draft' ) AND post_content LIKE %s ORDER BY ID ASC LIMIT 1", $like ) );
		if ( $live ) {
			return (int) $live;
		}
		$trashed = $wpdb->get_var( $wpdb->prepare( "SELECT ID FROM $wpdb->posts WHERE post_type = 'page' AND post_status = 'trash' AND post_content LIKE %s ORDER BY ID ASC LIMIT 1", $like ) );
		if ( $trashed ) {
			wp_update_post( array( 'ID' => (int) $trashed, 'post_status' => 'publish' ) );
			return (int) $trashed;
		}
		return $found;
	},
	10,
	3
);

/**
 * A stored shop, cart, checkout, or my-account id can point at a deleted post (#936).
 * WooCommerce then sends /checkout/ and /cart/ to the home page.
 * This asks WooCommerce to create the missing page.
 * Missing uses the rule of WooCommerce 11.4.2 wc_create_page (#1006): an id above 0 whose post is gone, is not a
 * page, or is pending, trash, future or auto-draft. 0 or unset is the merchant's "none" and is left alone.
 * A private or draft page is valid, as WooCommerce keeps it.
 * A healthy store compares an autoloaded stamp and does not read the posts.
 * A failed create waits one minute, then tries again.
 * Trashing or deleting one of the four pages clears the stamp.
 */

if ( ! function_exists( 'skyphusion_wc_page_is_valid' ) ) {
	/** True when WooCommerce wc_create_page keeps the row as the store page. */
	function skyphusion_wc_page_is_valid( $post ) {
		if ( ! is_object( $post ) ) {
			return false;
		}
		$type   = isset( $post->post_type ) ? (string) $post->post_type : '';
		$status = isset( $post->post_status ) ? (string) $post->post_status : '';
		return 'page' === $type && ! in_array( $status, array( 'pending', 'trash', 'future', 'auto-draft' ), true );
	}
}

if ( ! function_exists( 'skyphusion_wc_pages_stamp_matches' ) ) {
	/** True when the stored stamp is the same four page ids, in shop, cart, checkout, my-account order. */
	function skyphusion_wc_pages_stamp_matches( $stamp, $ids ) {
		$parts = array();
		foreach ( $ids as $id ) {
			$parts[] = (string) (int) $id;
		}
		return (string) $stamp === implode( ',', $parts );
	}
}

if ( ! function_exists( 'skyphusion_wc_store_page_ids' ) ) {
	/** The four WooCommerce page ids. A missing option is -1. */
	function skyphusion_wc_store_page_ids() {
		$ids = array();
		foreach ( array( 'shop', 'cart', 'checkout', 'myaccount' ) as $key ) {
			$ids[] = (int) wc_get_page_id( $key );
		}
		return $ids;
	}
}

if ( ! function_exists( 'skyphusion_wc_store_pages_missing' ) ) {
	/** True when any id above 0 is not a valid store page. An id of 0 or -1 is "none". */
	function skyphusion_wc_store_pages_missing( $ids ) {
		return array() !== skyphusion_wc_store_pages_missing_keys( $ids );
	}
}

if ( ! function_exists( 'skyphusion_wc_store_pages_missing_keys' ) ) {
	/** The create_pages keys (shop, cart, checkout, myaccount) whose id is above 0 and not a valid page. */
	function skyphusion_wc_store_pages_missing_keys( $ids ) {
		$keys = array( 'shop', 'cart', 'checkout', 'myaccount' );
		$out  = array();
		foreach ( array_values( $ids ) as $i => $id ) {
			if ( ! isset( $keys[ $i ] ) || (int) $id <= 0 ) {
				continue;
			}
			if ( ! skyphusion_wc_page_is_valid( get_post( (int) $id ) ) ) {
				$out[] = $keys[ $i ];
			}
		}
		return $out;
	}
}

if ( ! function_exists( 'skyphusion_wc_pages_keep_only' ) ) {
	/** The woocommerce_create_pages list cut to the given keys. Anything else passes through. */
	function skyphusion_wc_pages_keep_only( $pages, $keys ) {
		if ( ! is_array( $pages ) ) {
			return $pages;
		}
		return array_intersect_key( $pages, array_flip( $keys ) );
	}
}

if ( ! function_exists( 'skyphusion_wc_pages_repair' ) ) {
	/** Create missing WooCommerce pages, then remember the ids. */
	function skyphusion_wc_pages_repair() {
		if ( ! class_exists( 'WC_Install' ) || ! function_exists( 'wc_get_page_id' ) ) {
			return;
		}
		$ids = skyphusion_wc_store_page_ids();
		if ( skyphusion_wc_pages_stamp_matches( get_option( 'skyphusion_wc_pages_stamp' ), $ids ) ) {
			return;
		}
		if ( get_transient( 'skyphusion_wc_pages_retry' ) ) {
			return;
		}
		$missing = skyphusion_wc_store_pages_missing_keys( $ids );
		if ( $missing ) {
			// Only the dead pages: a page the merchant set to none, and the refund page, stay as they are.
			$only = static function ( $pages ) use ( $missing ) {
				return skyphusion_wc_pages_keep_only( $pages, $missing );
			};
			add_filter( 'woocommerce_create_pages', $only, PHP_INT_MAX );
			WC_Install::create_pages();
			remove_filter( 'woocommerce_create_pages', $only, PHP_INT_MAX );
			$ids = skyphusion_wc_store_page_ids();
			if ( skyphusion_wc_store_pages_missing( $ids ) ) {
				set_transient( 'skyphusion_wc_pages_retry', '1', MINUTE_IN_SECONDS );
				return;
			}
		}
		delete_transient( 'skyphusion_wc_pages_retry' );
		update_option( 'skyphusion_wc_pages_stamp', implode( ',', array_map( 'strval', array_map( 'intval', $ids ) ) ), true );
	}
}

if ( ! function_exists( 'skyphusion_wc_pages_forget' ) ) {
	/** Drop the stamp when one of the four pages is trashed or deleted. */
	function skyphusion_wc_pages_forget( $post_id ) {
		$stamp = (string) get_option( 'skyphusion_wc_pages_stamp' );
		if ( '' === $stamp ) {
			return;
		}
		$ids = array_map( 'intval', explode( ',', $stamp ) );
		if ( ! in_array( (int) $post_id, $ids, true ) ) {
			return;
		}
		delete_option( 'skyphusion_wc_pages_stamp' );
		delete_transient( 'skyphusion_wc_pages_retry' );
	}
}

if ( function_exists( 'add_action' ) ) {
	add_action( 'init', 'skyphusion_wc_pages_repair', 20 );
	add_action( 'before_delete_post', 'skyphusion_wc_pages_forget' );
	add_action( 'wp_trash_post', 'skyphusion_wc_pages_forget' );
}
