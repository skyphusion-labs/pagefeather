<?php
/**
 * Every site build refuses the browser installer and keeps the operator install path.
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
function serve( $docroot, $router = null, $env = null ) {
	$s = stream_socket_server( 'tcp://127.0.0.1:0' );
	$port = (int) substr( strrchr( stream_socket_get_name( $s, false ), ':' ), 1 );
	fclose( $s );
	$command = array( PHP_BINARY, '-S', "127.0.0.1:$port", '-t', $docroot );
	if ( null !== $router ) {
		$command[] = $router;
	}
	$proc = proc_open( $command, array( array( 'file', '/dev/null', 'r' ), array( 'file', '/dev/null', 'w' ), array( 'file', '/dev/null', 'w' ) ), $pipes, null, $env );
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
function request( $port, $method, $path, $body = '', $probe = '' ) {
	$c = @fsockopen( '127.0.0.1', $port, $en, $es, 5 );
	if ( ! $c ) {
		return array( 0, '' );
	}
	$h = "$method $path HTTP/1.0\r\nHost: 127.0.0.1\r\n";
	if ( '' !== $probe ) {
		$h .= "X-Pagefeather-Probe: $probe\r\n";
	}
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
$wasmer = "$research/wasmer-edge/wordpress";
$known = array_map( 'realpath', array_merge( array_column( $configs, 0 ), array( "$wasmer/wp-config.php", "$research/wasi-edge/wordpress/wp-config.php" ) ) );
sort( $known );
ok( 'the repository holds only the wp-config.php files covered by the installer checks (found ' . count( $found ) . ')', $found === $known );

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

// Wasmer refuses the stock installer at the router before WordPress runs.
$router = file_get_contents( "$wasmer/router.php" );
$mutant = str_replace( '$installer || ', '', $router, $gate_count );
ok( 'Wasmer: the mutant removes exactly one installer gate', 1 === $gate_count );
$env = array_merge( getenv(), array( 'PF_PROBE_TOKEN' => 'fixture-probe', 'PF_ORIGIN' => 'http://127.0.0.1', 'PF_PUBLIC_SITE' => '1' ) );
$wasmer_servers = array();
foreach ( array( $router, $mutant ) as $copy ) {
	$directory = tree( "<?php echo \"SETTINGS-LOADED\\n\";\n" );
	$copy = str_replace( "require_once '/pf/mysql.php';", 'require_once __DIR__ . "/mysql-test.php";', $copy, $mount_count );
	ok( 'Wasmer: the test maps the MySQL helper mount', 1 === $mount_count );
	$uploads = "$directory/wp-content/uploads";
	foreach ( array( 'nested', 'woocommerce_uploads', 'wc-logs' ) as $subdirectory ) {
		mkdir( "$uploads/$subdirectory", 0700, true );
	}
	file_put_contents( "$uploads/nested/index.php", '<?php echo "FIXTURE-INDEX";' );
	file_put_contents( "$uploads/nested/index.PHP", 'FIXTURE-STATIC' );
	file_put_contents( "$uploads/nested/example.php", '<?php echo "FIXTURE-EXAMPLE";' );
	file_put_contents( "$uploads/nested/public font.woff2", 'FONT-FIXTURE' );
	file_put_contents( "$uploads/woocommerce_uploads/private.pdf", 'PRIVATE-FIXTURE' );
	file_put_contents( "$uploads/wc-logs/private.log", 'PRIVATE-FIXTURE' );
	file_put_contents( "$directory/.env", 'DOTFILE-FIXTURE' );
	file_put_contents( "$directory/router.php", $copy );
	file_put_contents( "$directory/mysql-test.php", '<?php function pf_azure_check(): array { http_response_code(418); echo "OPERATOR-ROUTE"; exit; }' );
	list( $process, $port ) = serve( $directory, "$directory/router.php", $env );
	$wasmer_servers[] = array( $process, $port, $directory );
}
list( , $wasmer_port ) = $wasmer_servers[0];
list( , $mutant_port ) = $wasmer_servers[1];
foreach ( $installer as list( $method, $path, $payload ) ) {
	list( $status, $body ) = request( $wasmer_port, $method, $path, $payload, 'fixture-probe' );
	ok( "Wasmer: $method $path is refused before WordPress", 404 === $status && false === strpos( $body, 'SCRIPT-RAN' ) );
}
list( $status, $body ) = request( $mutant_port, 'GET', '/wp-admin/install.php', '', 'fixture-probe' );
ok( 'Wasmer: the stock installer runs with the router gate removed', 200 === $status && false !== strpos( $body, 'SCRIPT-RAN' ) );
list( $status ) = request( $wasmer_port, 'POST', '/_pf/install', 'fixture=1' );
ok( 'Wasmer: unauthenticated operator POST is refused', 404 === $status );
list( $status ) = request( $wasmer_port, 'GET', '/_pf/install', '', 'fixture-probe' );
ok( 'Wasmer: authenticated GET cannot install', 405 === $status );
list( $status, $body ) = request( $wasmer_port, 'POST', '/_pf/install', 'fixture=1', 'fixture-probe' );
ok( 'Wasmer: authenticated operator POST reaches the database check', 418 === $status && 'OPERATOR-ROUTE' === $body );
foreach ( array(
	'/wp-content/uploads/nested',
	'/wp-content/uploads/nested/',
	'//wp-content/uploads/nested/',
	'/wp-content%2Fuploads/nested/',
	'/wp-content/uploads/nested/missing/child',
	'/wp-content/uploads/nested/example.php%20',
	'/wp-content/uploads/nested/index.PHP',
	'/wp-content/uploads/woocommerce_uploads/private.pdf',
	'/wp-content/uploads/wc-logs/private.log',
	'/.env',
) as $path ) {
	list( $status, $body ) = request( $wasmer_port, 'GET', $path );
	ok( "Wasmer: public request for $path returns 404 without fixture bytes", 404 === $status && false === stripos( $body, 'fixture-' ) && false === stripos( $body, '-fixture' ) );
}
list( $status, $body ) = request( $wasmer_port, 'GET', '/wp-content/uploads/nested/public%20font.woff2?ver=1' );
ok( 'Wasmer: a regular public upload remains readable', 200 === $status && 'FONT-FIXTURE' === $body );
foreach ( $wasmer_servers as list( $process, , $dir ) ) {
	proc_terminate( $process );
	proc_close( $process );
	rmtree( $dir );
}

// Compile the actual FastEdge route allowlist with the native compiler.
$fastedge = file_get_contents( "$research/wasi-edge/http.c" );
$program = <<<'C'
#include <stdbool.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
typedef struct { const uint8_t *ptr; size_t len; } proxy_string_t;
enum { PF_HTTP_TYPES_METHOD_GET, PF_HTTP_TYPES_METHOD_POST };
C;
foreach ( array( 'matches_route', 'has_path_prefix', 'site_jobs_enabled', 'site_method', 'site_login_budget_applies' ) as $route_function ) {
	preg_match( '/^static [^\n]*\b' . $route_function . '\([^\n]*\)\n\{.*?^\}/ms', $fastedge, $match );
	if ( empty( $match[0] ) ) {
		throw new RuntimeException( "FastEdge router function missing: $route_function" );
	}
	$program .= "
" . $match[0];
}
$program .= <<<'C'

int main(int argc, char **argv) {
    if (argc < 3 || argc > 4) return 2;
    proxy_string_t path = {(const uint8_t *) argv[2], strlen(argv[2])};
    uint8_t method = !strcmp(argv[1], "GET") ? PF_HTTP_TYPES_METHOD_GET : PF_HTTP_TYPES_METHOD_POST;
    if (argc == 4) return site_login_budget_applies(&path, method == PF_HTTP_TYPES_METHOD_POST, argv[3]) ? 0 : 4;
    // The HTTP handler sends a 404 for a /site/ route rejected by site_method.
    return site_method(&path, method) ? 0 : 4;
}
C;
$dir = sys_get_temp_dir() . '/fastedge-installer-gate-' . bin2hex( random_bytes( 6 ) );
mkdir( $dir, 0700 );
$gate = '&& !has_path_prefix(uri, "/site/wp-json/wp/v2/font-families")) {';
$mutant = str_replace( $gate, $gate . " return \"GET\";", $program, $gate_count );
ok( 'FastEdge: mutant bypasses the route allowlist exactly once', 1 === $gate_count );
foreach ( array( 'original' => $program, 'mutant' => $mutant ) as $kind => $source ) {
	file_put_contents( "$dir/$kind.c", $source );
	exec( 'cc -std=c11 -o ' . escapeshellarg( "$dir/$kind" ) . ' ' . escapeshellarg( "$dir/$kind.c" ), $output, $status );
	ok( "FastEdge: $kind route function compiles", 0 === $status );
}
foreach ( array_merge( $installer, array( array( 'GET', '/wp-admin/setup-config.php', '' ), array( 'GET', '/wp-admin/upgrade.php', '' ) ) ) as list( $method, $path ) ) {
	foreach ( array( 'original' => 4, 'mutant' => 0 ) as $kind => $expected ) {
		exec( 'PF_WASI_SITE=1 ' . escapeshellarg( "$dir/$kind" ) . ' ' . escapeshellarg( $method ) . ' ' . escapeshellarg( "/site$path" ), $output, $status );
		ok( "FastEdge $kind: $method $path has the expected route decision", $status === $expected );
	}
}
exec( 'PF_WASI_SITE=1 ' . escapeshellarg( "$dir/original" ) . ' POST /site/setup', $output, $status );
ok( 'FastEdge: the protected setup route still reaches the site handler', 0 === $status );
foreach ( array(
	array( 'GET', '/site/', 'Basic Zml4dHVyZTpwdw==', 4 ),
	array( 'GET', '/site/wp-json/wp/v2/posts', 'x', 4 ),
	array( 'GET', '/site/wp-json/wp/v2/posts', 'Bearer Zml4dHVyZTpwdw==', 4 ),
	array( 'GET', '/site/wp-json/wp/v2/posts', 'Basic not-a-credential', 4 ),
	array( 'GET', '/site/wp-json/wp/v2/posts', 'Basic Zml4dHVy ZTpwdw==', 0 ),
	array( 'GET', '/site/wp-json/wp/v2/posts', 'Basic Zml4dHVyZTpwdw==', 0 ),
	array( 'POST', '/site/wp-login.php', '', 0 ),
) as list( $method, $path, $header, $expected ) ) {
	exec( 'PF_WASI_SITE=1 ' . escapeshellarg( "$dir/original" ) . ' ' . escapeshellarg( $method ) . ' ' . escapeshellarg( $path ) . ' ' . escapeshellarg( $header ), $output, $status );
	ok( "FastEdge: $method $path charges only an applicable login budget", $status === $expected );
}
rmtree( $dir );

$idx = engine_src( $root );
$installer = file_get_contents( $root . '/install-wordpress.mjs' );
ok( 'PHP request: /_install still runs wp_install() from its own code, not the browser installer', false !== strpos( $idx, "import { INSTALL } from '../install-wordpress.mjs';" ) && false !== strpos( $idx, "php.run({ code: INSTALL })" ) && false !== strpos( $installer, "require '/wordpress/wp-load.php';\nrequire_once ABSPATH . 'wp-admin/includes/upgrade.php';\nif ( is_blog_installed() )" ) && false === strpos( $idx, "wp-admin/install.php'" ) );
$c1 = file_get_contents( $research . '/c1-woo-container/php/install.php' );
ok( 'c1: the container installer calls wp_install() itself and does not load the browser installer', false !== strpos( $c1, 'wp_install(' ) && false === strpos( $c1, 'wp-admin/install.php' ) );

echo $fails ? "FAILED: $fails\n" : "all passed\n";
exit( $fails ? 1 : 0 );
