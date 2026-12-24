// The rule of which static files may be public (pagefeather#4489), on the packaged copy (PKG_ROOT), so the mutation
// list can prove each part of it. Offline.
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.env.PKG_ROOT || join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { staticContentType } = await import(pathToFileURL(join(root, 'deploy/provision/static-paths.mjs')));

let failed = 0;
const ok = (name, cond) => { console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}`); if (!cond) failed++; };
for (const p of [
  '/src/a.css', '/wp-content/settings.json', '/wp-content/cache/page.html', '/wp-content/uploads/a.png', '/wp-content/index.css',
  '/wp-content/themes/t/.nvmrc', '/wp-content/themes/t/.env.json', '/wp-content/plugins/.git/a.css', '/wp-includes/a.php.txt', '/wp-includes/a.php-old.txt', '/wp-includes/a.pht.txt', '/wp-includes/a.inc.txt', '/_pf/BID/a.json',
]) ok(`not public: ${p}`, staticContentType(p) === null);
for (const p of ['/wp-admin/css/a.css', '/wp-includes/js/a.min.js', '/wp-content/plugins/p/a.css', '/wp-content/themes/t/a.png', '/wp-content/mu-plugins/m/a.js', '/readme.html']) {
  ok(`public: ${p}`, staticContentType(p) !== null);
}
if (failed) process.exit(1);
console.log('static rule: all checks passed');
