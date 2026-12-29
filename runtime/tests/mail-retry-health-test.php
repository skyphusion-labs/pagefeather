<?php
/**
 * #1057: Site Health shows the dead-lettered emails (php/mail-retry-health.php).
 * Run: php runtime/tests/mail-retry-health-test.php
 */
$fails = 0;
function ok( $label, $cond ) {
	global $fails;
	echo ( $cond ? 'PASS ' : 'FAIL ' ) . $label . "\n";
	if ( ! $cond ) {
		$fails++;
	}
}
$GLOBALS['filters'] = array();
function add_filter( $tag, $cb ) { $GLOBALS['filters'][ $tag ] = $cb; return true; }
function __( $t ) { return $t; }
function esc_html( $t ) { return htmlspecialchars( (string) $t, ENT_QUOTES ); }
function _n( $s, $p, $n ) { return 1 === $n ? $s : $p; }
$GLOBALS['reply'] = '{"ok":true,"dead":0}';
$GLOBALS['sent'] = array();
function post_message_to_js( $m ) { $GLOBALS['sent'][] = $m; return $GLOBALS['reply']; }

ok( 'build.sh copies the mu-plugin', false !== strpos( file_get_contents( dirname( __DIR__ ) . '/build.sh' ), 'php/mail-retry-health.php' ) );
require dirname( __DIR__ ) . '/php/mail-retry-health.php';
ok( 'it registers a Site Health direct test', isset( $GLOBALS['filters']['site_status_tests'] ) );
$tests = call_user_func( $GLOBALS['filters']['site_status_tests'], array( 'direct' => array() ) );
ok( 'the test is pagefeather_mail_dead', isset( $tests['direct']['pagefeather_mail_dead']['test'] ) );
$run = $tests['direct']['pagefeather_mail_dead']['test'];

$r = call_user_func( $run );
ok( 'it asks the Worker for the count (mailDead)', array( '{"mailDead":1}' ) === $GLOBALS['sent'] );
ok( 'no dead mail: good', 'good' === $r['status'] && 'pagefeather_mail_dead' === $r['test'] );

$GLOBALS['reply'] = '{"ok":true,"dead":3}';
$r = call_user_func( $run );
ok( 'dead mail: critical, with the count', 'critical' === $r['status'] && false !== strpos( $r['label'], '3' ) );

$GLOBALS['reply'] = '{"ok":false,"why":"no durable mail store"}';
$r = call_user_func( $run );
ok( 'unknown: recommended (never a silent good)', 'recommended' === $r['status'] );

$GLOBALS['reply'] = 'not json';
$r = call_user_func( $run );
ok( 'a bad answer: recommended', 'recommended' === $r['status'] );

// #4870: a site with no mail sender is critical, whatever the dead count says.
$GLOBALS['reply'] = '{"ok":true,"dead":0,"noSender":true}';
$r = call_user_func( $run );
ok( '#4870 no sender: critical', 'critical' === $r['status'] && 'This site cannot send email' === $r['label'] );
ok( '#4870 it names what the owner can set, and where', false !== strpos( $r['description'], 'MAIL_FROM' ) && false !== strpos( $r['description'], 'Variables and Secrets' ) );
ok( '#4870 it links the guide section', false !== strpos( $r['actions'] ?? '', 'docs/guide/start-here.md#turn-on-email' ) );
ok( '#4870 no dead mail: no dead count is shown', false === strpos( $r['description'], 'never delivered' ) );
ok( '#4870 the guide has that heading', false !== strpos( file_get_contents( dirname( __DIR__, 2 ) . '/docs/guide/start-here.md' ), "\n## Turn on email\n" ) );

$GLOBALS['reply'] = '{"ok":true,"dead":3,"noSender":true}';
$r = call_user_func( $run );
ok( '#4870 no sender with dead mail: still says it cannot send, and counts the dead', 'This site cannot send email' === $r['label'] && false !== strpos( $r['description'], '3 emails were never delivered' ) );

$GLOBALS['reply'] = '{"ok":false,"why":"no durable mail store","noSender":true}';
$r = call_user_func( $run );
ok( '#4870 no sender and no store: critical, not "could not be read"', 'critical' === $r['status'] && 'This site cannot send email' === $r['label'] );

echo $fails . " failing\n";
exit( $fails ? 1 : 0 );
