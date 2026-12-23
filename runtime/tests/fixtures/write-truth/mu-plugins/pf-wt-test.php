<?php
// bd1201 (#1575 item 2) test fixture, an e2e build only (tests/write-truth-e2e.sh). One table, driven by request headers.
// The writes are plain $wpdb queries on wp_pf_wt, so the first statement that contains "wp_pf_wt" is the write the seam fails.
add_action( 'pf_wt_cron', function () { global $wpdb; if ( '1' === (string) $wpdb->get_var( "SELECT v FROM wp_pf_wt WHERE k = 'slowleg'" ) ) { for ( $i = 0; $i < 8; $i++ ) { wp_remote_get( 'https://api.wordpress.org/core/version-check/1.7/' ); } } $wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('cron', 'ran')" ); } );
if ( empty( $_SERVER['HTTP_X_PF_WT'] ) ) { return; }
add_action( 'init', function () {
	global $wpdb;
	$op = $_SERVER['HTTP_X_PF_WT'];
	$k  = preg_replace( '/[^a-z0-9_]/', '', (string) ( $_SERVER['HTTP_X_PF_K'] ?? 'k' ) );
	$v  = preg_replace( '/[^a-z0-9_]/', '', (string) ( $_SERVER['HTTP_X_PF_V'] ?? 'v' ) );
	$out = function ( $s ) { header( 'content-type: text/plain' ); echo $s; exit; };
	if ( 'setup' === $op ) { $wpdb->query( 'CREATE TABLE IF NOT EXISTS wp_pf_wt (k VARCHAR(40) NOT NULL PRIMARY KEY, v VARCHAR(100))' ); $out( 'setup' ); }
	if ( 'get' === $op ) { $out( 'v=' . (string) $wpdb->get_var( $wpdb->prepare( 'SELECT v FROM wp_pf_wt WHERE k = %s', $k ) ) ); }
	if ( 'put' === $op ) { $wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('$k', '$v')" ); $out( 'put' ); }
	// #4164: a parent row that a child row references. 'fkbad' writes a child with no parent: the foreign key must refuse it.
	if ( 'fksetup' === $op ) {
		$wpdb->query( 'CREATE TABLE wp_pf_fkp (id INT NOT NULL PRIMARY KEY, v VARCHAR(100))' );
		$wpdb->query( 'CREATE TABLE wp_pf_fkc (id INT NOT NULL PRIMARY KEY, p INT, FOREIGN KEY (p) REFERENCES wp_pf_fkp (id))' );
		$wpdb->query( "INSERT INTO wp_pf_fkp (id, v) VALUES (1, 'before')" );
		$wpdb->query( 'INSERT INTO wp_pf_fkc (id, p) VALUES (10, 1)' );
		$out( 'fksetup' );
	}
	if ( 'fkbad' === $op ) { $wpdb->suppress_errors( true ); $out( 'bad=' . var_export( $wpdb->query( 'INSERT INTO wp_pf_fkc (id, p) VALUES (11, 99)' ), true ) ); }
	if ( 'fkput' === $op ) { $wpdb->query( "REPLACE INTO wp_pf_fkp (id, v) VALUES (1, '$v')" ); $out( 'fkput' ); }
	if ( 'fkget' === $op ) { $out( 'v=' . (string) $wpdb->get_var( 'SELECT v FROM wp_pf_fkp WHERE id = 1' ) . ' child=' . (string) $wpdb->get_var( 'SELECT p FROM wp_pf_fkc WHERE id = 10' ) ); }
	if ( 'commit' === $op ) { $wpdb->query( 'START TRANSACTION' ); $wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('$k', '$v')" ); $wpdb->query( 'COMMIT' ); $out( 'committed' ); }
	if ( 'getwrites' === $op ) {
		// A GET that writes, with a commit point (the DDL) between its two writes: g1 is kept at the point, g2 is not.
		$n = (int) $wpdb->get_var( "SELECT v FROM wp_pf_wt WHERE k = 'g1'" );
		$wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('g1', '" . ( $n + 1 ) . "')" );
		$wpdb->query( 'CREATE TABLE IF NOT EXISTS wp_pf_wt_ddl (a INT)' );
		$wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('g2', 'written')" );
		$out( 'getwrites' );
	}
	if ( 'twowrites' === $op ) {
		$wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('h1', 'written')" );
		$wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('h2', 'written')" );
		// #1571: what an ENDED run sends LATER: a plain bridge message (a log line when it is accepted) and one more write.
		if ( function_exists( 'post_message_to_js' ) ) { post_message_to_js( json_encode( array( 'memMark' => 'pf1571late' ) ) ); }
		$wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('h3', 'written')" );
		$out( 'twowrites' );
	}
	if ( 'txn2' === $op ) { $wpdb->query( 'START TRANSACTION' ); $wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('txna', 'written')" ); $wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('txnb', 'written')" ); $wpdb->query( 'COMMIT' ); $out( 'txn2' ); }
	if ( 'twowrites2' === $op ) { $wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('m1', 'written')" ); $wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('m2', 'written')" ); $out( 'twowrites2' ); }
	if ( 'savepoint' === $op ) { $wpdb->query( 'START TRANSACTION' ); $wpdb->query( 'ROLLBACK TO SAVEPOINT nope' ); $wpdb->query( 'COMMIT' ); $wpdb->query( "REPLACE INTO wp_pf_wt (k, v) VALUES ('$k', '$v')" ); $out( 'savepoint' ); }
	if ( 'cronsched' === $op ) {
		wp_schedule_single_event( 1000, 'pf_wt_cron' );
		$out( false === wp_next_scheduled( 'pf_wt_cron' ) ? 'scheduled=0' : 'scheduled=1' );
	}
	if ( 'cronstate' === $op ) { $out( 'scheduled=' . ( false === wp_next_scheduled( 'pf_wt_cron' ) ? '0' : '1' ) . ' ran=' . (string) $wpdb->get_var( "SELECT v FROM wp_pf_wt WHERE k = 'cron'" ) ); }
} );
