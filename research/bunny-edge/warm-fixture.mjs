import { join } from 'node:path';
import { boot } from '../../runtime/deno/serve.mjs';
import { openDatabase } from '../../runtime/deno/sqlite.mjs';

const [directory, address] = Deno.args;
if (Deno.args.length !== 2) throw new Error('Expected a disposable site directory and Bunny origin');
const url = new URL(address);
if (!/^[a-z0-9-]+\.bunny\.run$/.test(url.hostname) || url.href !== url.origin + '/' || url.protocol !== 'https:' || url.port) {
	throw new Error('Expected the disposable script HTTPS origin');
}
const salt = await Deno.readTextFile(join(directory, 'salt'));
if (!/^[a-f0-9]{64}$/.test(salt)) throw new Error('Expected a disposable site salt');
const database = openDatabase(join(directory, 'wordpress.sqlite'));
try {
	const { handler } = await boot(url.origin, salt, database.message, [], (php) => {
		const config = '/wordpress/wp-runtime.php';
		php.writeFile(config, php.readFileAsText(config) +
			`define( 'WP_SITEURL', '${url.origin}' );\n\$_SERVER['HTTPS'] = 'on';\n`);
	});
	const home = await handler.request({ url: url.href, method: 'GET' }).finally(() => database.endRequest());
	if (home.httpStatusCode !== 200 || !home.text.includes('Hello world!')) {
		throw new Error('The installed synthetic home page did not render');
	}
	console.log('Rendered the synthetic home page for the Bunny origin.');
} finally {
	database.close();
}
