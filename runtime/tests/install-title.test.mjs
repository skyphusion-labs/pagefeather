// #1098: a new install takes the site title from SITE_TITLE, else the site name, else the hostname.
// An installed site is not touched: blogname stays whatever the owner set in WordPress.
//   node --test runtime/tests/install-title.test.mjs
import { INSTALL as install } from '../install-wordpress.mjs';
import { WP_SQL_MODE } from '../../deploy/provision/provider-caps.mjs';

// pagefeather#4514: the three failure texts of the schema check.
const FIRST = 'WordPress core tables are incomplete or could not be read. ';
const FIX = `set HYPERDRIVE_SQL_MODE=${WP_SQL_MODE}`;
const SCHEMA_TEXT = {
	read: `${FIRST}The table check failed: check the database connection, then deploy again.`,
	fresh: `${FIRST}A strict sql_mode can be the cause: ${FIX} and install again with a new, empty database.`,
	repeat: `${FIRST}Do not delete a database that has data. If this is a first install that failed before, a strict sql_mode can be the cause: ${FIX} and use a new, empty database.`,
};
import { engineSrc } from './engine-src.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const indexSrc = engineSrc();
const installHandler = indexSrc.slice(indexSrc.indexOf("if (url.pathname === '/_install') {"), indexSrc.indexOf('return Response.json({ bootMs', indexSrc.indexOf("if (url.pathname === '/_install') {")));

test('#1098 an install with no title gives the site name, and one with a title gives that title', async () => {
	const { installSiteTitle, hostFromOrigin } = await import('../install-title.mjs');
	assert.equal(
		installSiteTitle({ title: '', siteName: 'cf759hx', host: 'wp-cf759hx.sub.workers.dev' }),
		'cf759hx',
	);
	assert.equal(
		installSiteTitle({ title: '   ', siteName: 'mystore', host: 'mystore.example' }),
		'mystore',
	);
	assert.equal(
		installSiteTitle({ title: 'North Shop', siteName: 'cf759hx', host: 'wp-cf759hx.sub.workers.dev' }),
		'North Shop',
	);
	assert.equal(installSiteTitle({ title: '', siteName: '', host: 'shop.example.co' }), 'shop.example.co');
	assert.equal(installSiteTitle({ title: '', siteName: '', host: 'localhost' }), 'localhost');
	assert.equal(installSiteTitle({}), '');
	assert.equal(hostFromOrigin('https://internal'), '');
	assert.equal(hostFromOrigin('http://127.0.0.1:8787'), '127.0.0.1');
	assert.notEqual(installSiteTitle({ siteName: 'cf759hx', host: 'wp-cf759hx.sub.workers.dev' }), 'WordPress on D1');
});

test('#1098 INSTALL uses that title and does not hard-code the old project name', () => {
	assert.equal(install.includes('WordPress on D1'), false);
	assert.match(install, /\/tmp\/site-title/);
	assert.match(install, /wp_install\(\s*\$title,/);
	assert.match(install, /is_blog_installed\(\)/);
	const already = install.indexOf('is_blog_installed()');
	const call = install.indexOf('wp_install(');
	assert.ok(already !== -1 && call !== -1 && already < call, 'an installed site returns before wp_install');
	assert.equal(install.includes("update_option( 'blogname'"), false);
});

test('#1098 /_install passes SITE_TITLE, the site name, and the origin host', () => {
	assert.match(indexSrc, /import \{ INSTALL \} from '\.\.\/install-wordpress\.mjs';/);
	assert.match(installHandler, /php\.run\(\{ code: INSTALL \}\)/);
	assert.match(installHandler, /installSiteTitle/);
	assert.match(installHandler, /x-site-title/);
	assert.match(installHandler, /env\.SITE_TITLE/);
	assert.match(installHandler, /x-site-name/);
	assert.match(installHandler, /env\.SITE_NAME/);
	assert.match(installHandler, /hostFromOrigin\(env\.SITE_ORIGIN\)/);
	assert.match(installHandler, /hostFromOrigin\(url\.origin\)/);
	assert.match(installHandler, /\/tmp\/site-title/);
});

test('#1098 each variant can carry the site name, and SITE_TITLE is a recorded setting', () => {
	const lib = readFileSync(join(root, 'deploy/wfp/lib.sh'), 'utf8');
	// #328 PR 2: b-dosql SITE_NAME is emitted by wranglerToml; render_user is a thin call.
	const wranglerToml = readFileSync(join(root, 'deploy/provision/wrangler-toml.mjs'), 'utf8');
	const settings = readFileSync(join(root, 'deploy/wfp/site_settings.py'), 'utf8');
	const site = readFileSync(join(root, 'deploy/wfp/site'), 'utf8');
	const render = readFileSync(join(root, 'deploy/render-conf.sh'), 'utf8');
	const recorded = readFileSync(join(root, 'deploy/lib/recorded-inputs.sh'), 'utf8');
	const wp = readFileSync(join(root, 'deploy/provision/wp-site-config.mjs'), 'utf8');
	const server = readFileSync(join(root, 'deploy/provision/server-config.mjs'), 'utf8');
	const ops = readFileSync(join(root, 'deploy/provision/ops.mjs'), 'utf8');
	const provision = readFileSync(join(root, 'deploy/provision/provision.mjs'), 'utf8');
	const deploySh = readFileSync(join(root, 'deploy/deploy.sh'), 'utf8');
	const vendorServer = readFileSync(join(root, 'deploy/oneclick/vendor/provision/server-config.mjs'), 'utf8');
	const vendorOps = readFileSync(join(root, 'deploy/oneclick/vendor/provision/ops.mjs'), 'utf8');
	assert.match(wranglerToml, /SITE_NAME = "\$\{parts\.site\}"/);
	assert.match(lib, /wrangler-toml\.mjs/);
	assert.match(lib, /SITE_TITLE/);
	assert.match(settings, /"SITE_TITLE"/);
	assert.match(site, /SITE_TITLE="\$\{SITE_TITLE:-\}"/);
	assert.match(render, /SITE_NAME/);
	assert.match(render, /SITE_TITLE/);
	assert.match(recorded, /SITE_TITLE/);
	assert.match(wp, /SITE_NAME/);
	assert.match(wp, /SITE_TITLE/);
	assert.match(server, /siteName: name/);
	assert.match(ops, /x-site-title/);
	assert.match(ops, /x-site-name/);
	assert.match(ops, /\\u0000-\\u001F/);
	assert.match(provision, /siteName: cfg\.name/);
	assert.match(vendorServer, /siteName: name/);
	assert.match(vendorOps, /x-site-name/);
	const early = deploySh.indexOf('install-title.mjs');
	const recordedAt = deploySh.indexOf('inputs_check');
	assert.ok(early !== -1 && recordedAt !== -1 && early < recordedAt, 'deploy.sh checks SITE_TITLE before it records inputs');
});

test('#1098 SITE_TITLE toml line escapes a quote and refuses a control character', () => {
	const bin = join(here, '..', 'install-title.mjs');
	const ok = spawnSync(process.execPath, [bin, '--toml'], { env: { ...process.env, SITE_TITLE: 'North "Shop"' } });
	assert.equal(ok.status, 0);
	assert.equal(ok.stdout.toString(), 'SITE_TITLE = "North \\"Shop\\""\n');
	const bad = spawnSync(process.execPath, [bin, '--toml'], { env: { ...process.env, SITE_TITLE: 'a\nb' } });
	assert.equal(bad.status, 1);
	assert.match(bad.stderr.toString(), /SITE_TITLE must be one line/);
});

// Exercise the shipped installer on both branches without touching host /tmp.
for (const existing of [false, true]) {
	for (const [label, prefix, mode, partial, accepted, failure] of [
		// Only an empty difference proves completeness. A failed read gives null.
		['#3806 no required tables', 'shop_', null, false, false, 'empty'],
		['#3806 null table list', 'shop_', null, false, false, 'null'],
		['#3806 false table list', 'shop_', null, false, false, 'false'],
		['#4514 failed table query', 'shop_', null, false, false, 'query'],
		['#4514 failed mode query', 'Shop_', '1', true, false, 'modequery'],
		['#3798 complete', 'shop_', null, false, true],
		['#3798 incomplete', 'shop_', '1', true, false],
		['#3804 folded names', 'Shop_', '1', false, true],
		['#3804 case insensitive', 'Shop_', '2', false, true],
		['#3804 case sensitive', 'Shop_', '0', false, false],
		['#3804 unreadable mode', 'Shop_', null, false, false],
		['#3804 incomplete despite folding', 'Shop_', '1', true, false],
	]) {
		for (const matches of existing ? [true] : [true, false]) test(`${label} existing=${existing} passwordMatches=${matches}`, () => {
			const php = install.replace(/^require.*$/gm, '')
				.replaceAll('@file_get_contents', 'fixture_input')
				.replaceAll('@unlink', 'fixture_unlink');
			const fixture = `<?php
class Hyperdrive_WPDB {
	public $last_error = '';
	function tables() {
		${failure === 'empty' ? 'return array();' : ''}
		return array('posts'=>'${prefix}posts', 'users'=>'${prefix}users', 'options'=>'${prefix}options'); }
	function get_var($sql) {
		if ($sql !== 'SELECT @@lower_case_table_names') exit(13);
		${failure === 'modequery' ? "$this->last_error = 'gone';" : ''}
		return ${JSON.stringify(mode)};
	}
	function get_col($sql) {
		if ($sql !== 'SHOW TABLES') exit(11);
		${failure === 'query' ? "$this->last_error = 'gone'; return array();" : ''}
		${failure === 'null' || failure === 'false' ? 'return ' + failure + ';' : ''}
		return ${partial ? "array('shop_options','wp_posts','wp_users')" : "array('shop_options','shop_posts','shop_users')"};
	}
}
$wpdb = new Hyperdrive_WPDB();
function is_blog_installed() { return ${existing}; }
function wp_install(...$args) { if (is_blog_installed()) exit(12); return array('user_id'=>1); }
function fixture_input($file) { return 'fixture-test-input'; }
function fixture_unlink($file) {}
function is_email($email) { return false; }
function update_option(...$args) {}
function get_option($name) { return 'America/Detroit'; }
function get_userdata($id) { return (object) array('ID'=>$id, 'user_pass'=>'stored'); }
function wp_check_password($pw, $hash, $id) { return ${matches}; }
?>`;
			const run = spawnSync('php', [], { input: fixture + php, encoding: 'utf8' });
			assert.equal(run.status, 0, run.stderr);
			const result = JSON.parse(run.stdout);
			// pagefeather#4032: the answer says if the stored admin password is this request's.
			if (result.installed === true) assert.equal(result.password_set, matches);
			assert.equal(result.installed, !accepted ? false : existing ? 'already' : true);
			if (!accepted) {
				// A read that failed says nothing about sql_mode. The unreadable mode of #3804 is one.
				const unread = failure !== undefined || (partial === false && mode === null);
				const kind = unread ? 'read' : existing ? 'repeat' : 'fresh';
				assert.equal(result.error, SCHEMA_TEXT[kind]);
				assert.equal(result.new_install, kind === 'fresh');
				assert.ok(result.error.length <= 300, `${result.error.length} characters`);
			}
		});
	}
}
