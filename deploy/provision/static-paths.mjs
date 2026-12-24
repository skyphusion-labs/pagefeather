// Which files of wordpress-static.tar.gz a site may publish, and as what type (pagefeather#4489). Pure: no fs, so the
// Worker copy of ops.mjs can import it. The archive reader (static-files.mjs) and the uploader (ops.mjs) both use it, so
// one rule decides what can be a public asset. It is an allow list: a path or a type that is not named here is not published.
const TYPES = Object.freeze({
  css: 'text/css; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  json: 'application/json', map: 'application/json', xml: 'application/xml', wasm: 'application/wasm', pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8', html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8',
  svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp',
  woff: 'font/woff', woff2: 'font/woff2', ttf: 'font/ttf', otf: 'font/otf', eot: 'application/vnd.ms-fontobject',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', ogg: 'audio/ogg', wav: 'audio/wav', mp4: 'video/mp4', webm: 'video/webm',
});
const ROOTS = new Set(['wp-admin', 'wp-includes', 'wp-content']);
// Under wp-content, only the folders the build puts there, and no file directly in wp-content. Everything else in it
// (uploads, the database, caches, backups, upgrade folders, settings files) is site data.
const CONTENT_DIRS = new Set(['plugins', 'themes', 'mu-plugins']);
const ROOT_FILES = new Set(['/readme.html', '/license.txt']);
const CHARS = /^\/[A-Za-z0-9._@,~+()/-]{1,500}$/;
// A name is PHP source when any part after its first dot starts like a PHP file type: a.php, a.php~, a.php-old.txt,
// a.php_bak.txt, a.php55.txt, a.pht.txt, a.inc.txt.
const PHP_PART = /^(php[0-9]*|phtml|phar|phps|phpt|pht|inc)([^A-Za-z0-9]|$)/i;
const phpName = (name) => name.split('.').slice(1).some((part) => PHP_PART.test(part));

// The content type of a public static file at this URL path, or null when the path is not one.
export function staticContentType(path) {
  if (typeof path !== 'string' || !CHARS.test(path)) return null;
  const parts = path.slice(1).split('/');
  if (parts.some((p) => p === '' || p.startsWith('.') || phpName(p))) return null;
  if (!ROOT_FILES.has(path)) {
    if (parts.length < 2 || !ROOTS.has(parts[0])) return null;
    if (parts[0] === 'wp-content' && !(parts.length > 2 && CONTENT_DIRS.has(parts[1]))) return null;
  }
  const name = parts[parts.length - 1];
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return Object.hasOwn(TYPES, ext) ? TYPES[ext] : null;
}

// True when the name ends in a type this module serves: a file with it that staticContentType refuses is missing on
// the site, so the reader names it (static-files.mjs).
export function hasStaticType(path) {
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
  return Object.hasOwn(TYPES, ext);
}
