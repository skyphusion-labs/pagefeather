// #4911: the /_install reply is the JSON alone. WordPress can print database error HTML while it loads and while it
// installs (WP_DEBUG is true in a local `wrangler dev` with no WP_SALT), and that text came before the JSON. This
// runs the real INSTALL text in native PHP against a stub WordPress that prints at each of those points.
import { INSTALL } from '../install-wordpress.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const php = spawnSync('php', ['-v']).status === 0;
const skip = !php && !process.env.CI && 'php CLI not found';

const STUB = `<?php
$case = getenv( 'CASE' );
function noise( $where ) { echo '<div id="error"><p class="wpdberror">' . $where . '</p></div>'; }
class Hyperdrive_WPDB {
	public $last_error = '';
	public function tables() { return array( 'wp_options', 'wp_posts' ); }
	public function get_col( $q ) { noise( 'get_col' ); return in_array( getenv( 'CASE' ), array( 'failed', 'broken-old' ), true ) ? array( 'wp_options' ) : $this->tables(); }
	public function get_var( $q ) { return '0'; }
}
$GLOBALS['wpdb'] = new Hyperdrive_WPDB();
define( 'ABSPATH', getenv( 'ROOT' ) . '/' );
noise( 'wp-load' );
ob_start();
noise( 'a buffer that a plugin left open' );
if ( 'fatal' === $case ) { throw new RuntimeException( 'the load failed' ); }
function is_blog_installed() { noise( 'is_blog_installed' ); return in_array( getenv( 'CASE' ), array( 'already', 'broken-old' ), true ); }
function is_email( $e ) { return $e; }
function wp_install() { noise( 'wp_install' ); return array( 'user_id' => 1 ); }
function update_option() { noise( 'update_option' ); }
function get_option() { return 'America/Detroit'; }
function get_userdata() { return (object) array( 'ID' => 1, 'user_pass' => 'x' ); }
function wp_check_password() { return true; }
`;

function run(name, files = { password: 'local-test-password', title: 'A site' }) {
	const root = mkdtempSync(join(tmpdir(), 'pf-install-reply-'));
	try {
		mkdirSync(join(root, 'wp-admin/includes'), { recursive: true });
		writeFileSync(join(root, 'wp-load.php'), STUB);
		writeFileSync(join(root, 'wp-admin/includes/upgrade.php'), '<?php\n');
		for (const [k, v] of Object.entries({ password: 'admin-password', email: 'admin-email', title: 'site-title' })) {
			if (files[k]) writeFileSync(join(root, v), files[k]);
		}
		const script = join(root, 'install.php');
		writeFileSync(script, INSTALL.replace("'/wordpress/wp-load.php'", "getenv( 'ROOT' ) . '/wp-load.php'").replaceAll("'/tmp/", "getenv( 'ROOT' ) . '/"));
		return spawnSync('php', ['-n', '-d', 'display_errors=1', script], { env: { ...process.env, CASE: name, ROOT: root }, encoding: 'utf8' });
	} finally {
		// spawnSync has returned, so the child is done with the directory.
		rmSync(root, { recursive: true, force: true });
	}
}

const replies = [
	['a first install with missing tables', 'failed', undefined, { installed: false, new_install: true }],
	['an installed site with missing tables', 'broken-old', undefined, { installed: false, new_install: false }],
	['an installed site', 'already', undefined, { installed: 'already' }],
	['a new install', 'new', undefined, { installed: true, user_id: 1, password_set: true }],
	['a short password', 'new', { password: 'short', title: 'A site' }, { installed: false, error: 'admin password missing or shorter than 12' }],
	['a missing title', 'new', { password: 'local-test-password' }, { installed: false, error: 'site title missing' }],
];

for (const [label, name, files, want] of replies) {
	test(`#4911 ${label}: the reply is the JSON alone`, { skip }, () => {
		const r = run(name, files);
		assert.equal(r.status, 0, r.stderr + r.stdout);
		assert.equal(r.stdout[0], '{', r.stdout);
		const got = JSON.parse(r.stdout);
		for (const [k, v] of Object.entries(want)) assert.equal(got[k], v, `${k} in ${r.stdout}`);
	});
}

test('#4911 a fatal error while WordPress loads still shows what was printed', { skip }, () => {
	const r = run('fatal');
	assert.notEqual(r.status, 0);
	assert.match(r.stdout, /class="wpdberror">wp-load</);
	assert.match(r.stdout, /the load failed/);
});
