import { join } from 'node:path';
import { openDatabase } from '../../runtime/deno/sqlite.mjs';
import { INSTALL } from '../../runtime/install-wordpress.mjs';
import { boot, config, verifyAsset } from './site.mjs';

import wooFixture from './woo-fixture.php';

const [directory, passwordFile, profile] = Deno.args;
if (Deno.args.length < 2 || Deno.args.length > 3 || (profile && profile !== '--woo')) {
	throw new Error('Usage: prepare-fixture.mjs <private-fixture-directory> <admin-password-file> [--woo]');
}
const info = await Deno.lstat(directory);
if (!info.isDirectory || info.mode === null || (info.mode & 0o077)) {
	throw new Error('Use a fixture directory with mode 0700');
}
const appPasswordPath = join(directory, 'wp-password');
try {
	await Deno.lstat(appPasswordPath);
	throw new Error('A prepared fixture already exists in this directory');
} catch (error) {
	if (!(error instanceof Deno.errors.NotFound)) throw error;
}

const settings = config();
if (settings.engineOnly) throw new Error('Fixture preparation needs the full runtime');
const password = (await Deno.readTextFile(passwordFile)).trim();
if (password.length < 12) throw new Error('Use a disposable WordPress password of at least 12 characters');

const sqlitePath = join(directory, 'wordpress.sqlite');
let database;
let localSql;
if (settings.backend === 'sqlite') {
	const file = await Deno.open(sqlitePath, { write: true, create: true, mode: 0o600 });
	file.close();
	database = openDatabase(sqlitePath);
	localSql = { beginRequest() {}, message: database.message, endRequest: database.endRequest };
}

try {
	const { php, sql } = await boot({ ...settings, media: null, redis: null }, { assets: 0 }, {
		sqlOverride: localSql,
		readAsset: async (_origin, path, hash) => verifyAsset(await Deno.readFile(join(directory, path.slice(1))), hash),
	});
	async function run(code, step) {
		sql.beginRequest('POST');
		const result = await php.run({ code }).finally(() => sql.endRequest());
		if (result.exitCode !== 0) throw new Error(step + ' failed in PHP');
		try { return JSON.parse(result.text); } catch { throw new Error(step + ' returned an invalid reply'); }
	}

	php.writeFile('/tmp/admin-password', password);
	php.writeFile('/tmp/admin-email', 'admin@example.com');
	php.writeFile('/tmp/site-title', 'Pagefeather Bunny research');
	php.writeFile('/tmp/site-timezone', 'UTC');
	const installed = await run(INSTALL, 'WordPress install');
	if (![true, 'already'].includes(installed.installed)) throw new Error('WordPress install did not complete');
	console.log('WordPress fixture ready.');

	if (profile === '--woo') {
		const woo = await run(wooFixture, 'WooCommerce fixture');
		if (!woo.id || !woo.checkout_page || woo.hpos) throw new Error('WooCommerce fixture is incomplete');
		await Deno.writeTextFile(join(directory, 'product.json'), JSON.stringify(woo), { mode: 0o600 });
		console.log('WooCommerce fixture ready.');
	}

	const app = await run(`<?php
	require '/wordpress/wp-load.php';
	$user = get_user_by( 'login', 'admin' );
	if ( ! $user ) { exit( 1 ); }
	$result = WP_Application_Passwords::create_new_application_password( $user->ID, array( 'name' => 'Bunny research fixture' ) );
	if ( is_wp_error( $result ) ) { exit( 1 ); }
	echo json_encode( array( 'password' => $result[0] ) );
	`, 'Application password');
	if (!app.password) throw new Error('Application password was empty');
	await Deno.writeTextFile(appPasswordPath, app.password, { createNew: true, mode: 0o600 });
	console.log('Disposable application password saved in the fixture directory.');
} finally {
	database?.close();
}
