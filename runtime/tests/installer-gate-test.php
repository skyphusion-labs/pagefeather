<?php
/**
 * The browser installer is refused by every wp-config.php a build ships, and the operator's install is not.
 *
 * Each real wp-config.php is copied into a small tree with stub scripts, and PHP's built-in server serves it. Each
 * stub loads wp-config.php the way the real script does and then prints a marker. The same requests are sent to a
 * second tree whose wp-config.php has the gate cut out (the mutant): there the installer must RUN, or this test
 * could not see a missing gate.
 *
 * Run: php runtime/tests/installer-gate-test.php
 */

$fails = 0;
function ok( $label, $cond ) {
	global $fails;
	echo ( $cond ? 'PASS ' : 'FAIL ' ) . $label . "\n";
	if ( ! $cond ) {
		$fails++;
	}
}

function tree( $config ) {
	$t = sys_get_temp_dir() . '/installer-gate-' . bin2hex( random_bytes( 6 ) );
	mkdir( "$t/wp-admin", 0700, true );
	mkdir( "$t/internal", 0700, true );
	file_put_contents( "$t/wp-config.php", $config );
	file_put_contents( "$t/wp-settings.php", "<?php echo \"SETTINGS-LOADED\\n\";\n" );
	$stub = "<?php define( 'WP_INSTALLING', true ); require dirname( __DIR__ ) . '/wp-config.php'; echo \"SCRIPT-RAN\\n\";\n";
	file_put_contents( "$t/wp-admin/install.php", $stub );         // the browser installer
	file_put_contents( "$t/wp-admin/plugin-install.php", $stub );  // a name that ends the same way
	file_put_contents( "$t/wp-admin/upgrade.php", $stub );
	file_put_contents( "$t/internal/eval.php", $stub );            // the shape of /_install: code run from /internal/eval.php
	file_put_contents( "$t/install.php", "<?php define( 'WP_INSTALLING', true ); require __DIR__ . '/wp-config.php'; echo \"SCRIPT-RAN\\n\";\n" ); // the container's own installer
	return $t;
}
function rmtree( $d ) {
	foreach ( scandir( $d ) as $f ) {
		if ( '.' === $f || '..' === $f ) {
			continue;
		}
		is_dir( "$d/$f" ) ? rmtree( "$d/$f" ) : unlink( "$d/$f" );
	}
	rmdir( $d );
}
function serve( $docroot ) {
	$s = stream_socket_server( 'tcp://127.0.0.1:0' );
	$port = (int) substr( strrchr( stream_socket_get_name( $s, false ), ':' ), 1 );
	fclose( $s );
	$proc = proc_open( array( PHP_BINARY, '-S', "127.0.0.1:$port", '-t', $docroot ), array( array( 'file', '/dev/null', 'r' ), array( 'file', '/dev/null', 'w' ), array( 'file', '/dev/null', 'w' ) ), $pipes );
	for ( $i = 0; $i < 100; $i++ ) {
		$c = @fsockopen( '127.0.0.1', $port, $en, $es, 0.1 );
		if ( $c ) {
			fclose( $c );
			return array( $proc, $port );
		}
		usleep( 50000 );
	}
	return array( $proc, 0 );
}
// One request, sent raw so the path is not changed on the way. Returns array( status, body ).
function request( $port, $method, $path, $body = '' ) {
	$c = @fsockopen( '127.0.0.1', $port, $en, $es, 5 );
	if ( ! $c ) {
		return array( 0, '' );
	}
	$h = "$method $path HTTP/1.0\r\nHost: 127.0.0.1\r\n";
	if ( '' !== $body ) {
		$h .= "Content-Type: application/x-www-form-urlencoded\r\nContent-Length: " . strlen( $body ) . "\r\n";
	}
	fwrite( $c, $h . "\r\n" . $body );
	$raw = stream_get_contents( $c );
	fclose( $c );
	$parts = explode( "\r\n\r\n", $raw, 2 );
	return array( (int) substr( $raw, 9, 3 ), $parts[1] ?? '' );
}
function cli( $script ) {
	return (string) shell_exec( escapeshellarg( PHP_BINARY ) . ' ' . escapeshellarg( $script ) . ' 2>&1' );
}

$root   = dirname( __DIR__ );
require_once __DIR__ . '/engine-src.php';
$repo   = dirname( $root );
$research = $repo . "/research";
// Every wp-config.php a build ships. b-dosql, approach A and the Workers for Platforms kinds all take the first one
// from runtime/build.sh; the container has its own. A new one must be added here, with the gate.
$configs = array(
	'b2' => array( $root . '/php/wp-config.php', $root . '/build.sh' ),
	'c1' => array( $research . '/c1-woo-container/php/wp-config.php', $research . '/c1-woo-container/build.sh' ),
);
$found = array();
$it    = new RecursiveIteratorIterator( new RecursiveDirectoryIterator( $repo, FilesystemIterator::SKIP_DOTS ) );
foreach ( $it as $f ) {
	$p = $f->getPathname();
	if ( 'wp-config.php' === $f->getFilename() && false === strpos( $p, '/build/' ) && false === strpos( $p, '/node_modules/' ) && false === strpos( $p, '/.git/' ) && false === strpos( $p, '/.wrangler/' ) ) {
		$found[] = realpath( $p );
	}
}
sort( $found );
$known = array_map( 'realpath', array_column( $configs, 0 ) );
sort( $known );
ok( 'the repository holds no wp-config.php other than the two tested here (found ' . count( $found ) . ')', $found === $known );

$installer = array(
	array( 'GET', '/wp-admin/install.php', '' ),
	array( 'GET', '/wp-admin/install.php?step=1', '' ),
	array( 'POST', '/wp-admin/install.php?step=2', 'weblog_title=x&user_name=someone&admin_password=a-long-test-password&admin_password2=a-long-test-password&admin_email=a%40example.com' ),
	array( 'GET', '/wp-admin/install.php/extra', '' ),
	array( 'GET', '/wp-admin/%69nstall.php', '' ),
	array( 'GET', '/wp-admin/install%2Ephp', '' ),
	array( 'GET', '/wp-admin/./install.php', '' ),
	array( 'GET', '/wp-admin/x/../install.php', '' ),
	array( 'GET', '/wp-admin//install.php', '' ),
);

foreach ( $configs as $which => $pair ) {
	list( $config_path, $build_path ) = $pair;
	$config = file_get_contents( $config_path );
	ok( "$which: its build script copies this file into the site, once", 1 === substr_count( file_get_contents( $build_path ), 'cp php/wp-config.php "$wp/"' ) );
	$begin = strpos( $config, "// installer-gate:begin\n" );
	$end   = strpos( $config, "// installer-gate:end\n" );
	ok( "$which: wp-config.php has the gate, between its two markers", false !== $begin && false !== $end && $begin < $end );
	ok( "$which: the gate is before the first define, so nothing runs ahead of it", false !== $begin && $begin < strpos( $config, 'define(' ) );
	$mutant = ( false !== $begin && false !== $end ) ? substr( $config, 0, $begin ) . substr( $config, $end ) : $config;

	$good = tree( $config );
	$bad  = tree( $mutant );
	list( $gp, $gport ) = serve( $good );
	list( $bp, $bport ) = serve( $bad );
	ok( "$which: both test servers started", $gport > 0 && $bport > 0 );

	foreach ( $installer as $r ) {
		list( $st, $body )   = request( $gport, $r[0], $r[1], $r[2] );
		list( $mst, $mbody ) = request( $bport, $r[0], $r[1], $r[2] );
		if ( false !== strpos( $mbody, 'SCRIPT-RAN' ) ) {
			ok( "$which: $r[0] $r[1]: refused with 403, and neither the script nor WordPress ran (status $st)", 403 === $st && false === strpos( $body, 'SCRIPT-RAN' ) && false === strpos( $body, 'SETTINGS-LOADED' ) );
		} else {
			// This server does not send this spelling to the script, so it tests nothing here. It must still not run it.
			ok( "$which: $r[0] $r[1]: not routed to the script by the test server (mutant status $mst), and not run (status $st)", false === strpos( $body, 'SCRIPT-RAN' ) );
		}
	}
	list( $mst, $mbody ) = request( $bport, 'GET', '/wp-admin/install.php' );
	ok( "$which: mutant control: with the gate cut out, the installer RUNS (status $mst)", 200 === $mst && false !== strpos( $mbody, 'SCRIPT-RAN' ) && false !== strpos( $mbody, 'SETTINGS-LOADED' ) );
	list( $mst, $mbody ) = request( $bport, 'POST', '/wp-admin/install.php?step=2', 'user_name=someone' );
	ok( "$which: mutant control: with the gate cut out, a step 2 POST RUNS (status $mst)", 200 === $mst && false !== strpos( $mbody, 'SCRIPT-RAN' ) );

	foreach ( array( '/wp-admin/plugin-install.php', '/wp-admin/upgrade.php', '/install.php', '/internal/eval.php' ) as $path ) {
		list( $st, $body ) = request( $gport, 'GET', $path );
		ok( "$which: GET $path is not refused: it is not the browser installer (status $st)", 200 === $st && false !== strpos( $body, 'SCRIPT-RAN' ) && false !== strpos( $body, 'SETTINGS-LOADED' ) );
	}

	// The command line, as build tools and the container's entrypoint run PHP: only wp-admin/install.php is refused.
	ok( "$which: command line: wp-admin/install.php is refused", false === strpos( cli( "$good/wp-admin/install.php" ), 'SCRIPT-RAN' ) );
	ok( "$which: command line: internal/eval.php (the /_install shape) runs", false !== strpos( cli( "$good/internal/eval.php" ), 'SCRIPT-RAN' ) );
	ok( "$which: command line: install.php at the site root (the container's installer) runs", false !== strpos( cli( "$good/install.php" ), 'SCRIPT-RAN' ) );
	ok( "$which: command line mutant control: wp-admin/install.php runs with the gate cut out", false !== strpos( cli( "$bad/wp-admin/install.php" ), 'SCRIPT-RAN' ) );

	foreach ( array( $gp, $bp ) as $p ) {
		proc_terminate( $p );
		proc_close( $p );
	}
	rmtree( $good );
	rmtree( $bad );
}

$idx = engine_src( $root );
$installer = file_get_contents( $root . '/install-wordpress.mjs' );
ok( 'PHP request: /_install still runs wp_install() from its own code, not the browser installer', false !== strpos( $idx, "import { INSTALL } from '../install-wordpress.mjs';" ) && false !== strpos( $idx, "php.run({ code: INSTALL })" ) && false !== strpos( $installer, "require '/wordpress/wp-load.php';\nrequire_once ABSPATH . 'wp-admin/includes/upgrade.php';\nif ( is_blog_installed() )" ) && false === strpos( $idx, "wp-admin/install.php'" ) );
$c1 = file_get_contents( $research . '/c1-woo-container/php/install.php' );
ok( 'c1: the container installer calls wp_install() itself and does not load the browser installer', false !== strpos( $c1, 'wp_install(' ) && false === strpos( $c1, 'wp-admin/install.php' ) );

echo $fails ? "FAILED: $fails\n" : "all passed\n";
exit( $fails ? 1 : 0 );
