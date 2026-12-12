<?php
/**
 * Prime core options that otherwise fall through to individual SQL calls.
 * This must-use plugin is mounted only for the Deno HTTP SQL host.
 */

add_action(
	'muplugins_loaded',
	static function () {
		if ( wp_installing() ) {
			return;
		}

		$options = array(
			'WPLANG',
			'current_theme',
			'theme_switched',
			'medium_crop',
			'medium_large_crop',
			'large_crop',
			'fresh_site',
			'wp_calendar_block_has_published_posts',
		);

		// Use the already loaded theme name when available. Looking it up
		// separately could add another SQL call before the prime.
		$autoloaded = wp_load_alloptions();
		if ( isset( $autoloaded['stylesheet'] ) && is_string( $autoloaded['stylesheet'] ) && '' !== $autoloaded['stylesheet'] ) {
			$options[] = 'theme_mods_' . $autoloaded['stylesheet'];
		}

		wp_prime_option_caches( $options );
	},
	0
);
