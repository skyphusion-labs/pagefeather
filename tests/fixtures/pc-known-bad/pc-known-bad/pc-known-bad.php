<?php
/**
 * Plugin Name: PC Known Bad (TEST FIXTURE, FATALS ON PURPOSE)
 * Description: The known-bad control of sprint pc1202 (#1649, item 2). THIS IS A TEST FIXTURE. It fatals on purpose
 *   when it is activated, and it must never be in a real site. It acts only in its activation hook: it writes no
 *   option and no file, and makes no outbound call. Order: (1) one READ-ONLY statement that SQLite cannot run
 *   (INET_ATON of a COLUMN: the b-dosql dialect refuses a non-constant argument, d1-dialect.php:792) and that MySQL runs without harm, so the same file is a control on both tiers;
 *   (2) a call to a function that does not exist, which is a PHP fatal. Expected result per tier is in
 *   ../EXPECTED.json, written before any run. It is built in only by tests/plugins/pc-fixture.sh (PC_FIXTURE=1,
 *   THROWAWAY=1, never a live site).
 * Version: 1.0.0
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

register_activation_hook(
	__FILE__,
	function () {
		global $wpdb;
		// Read only: a SELECT of a MySQL function. No DDL, no DML, no table touched.
		$wpdb->get_var( "SELECT INET_ATON(option_name) FROM {$wpdb->options} LIMIT 1" );
		// The fatal: this function does not exist (Error: Call to undefined function).
		pc_known_bad_this_function_does_not_exist();
	}
);
