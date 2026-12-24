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
const ROOT_FILES = new Set(['/readme.html', '/license.txt']);
const CHARS = /^\/[A-Za-z0-9._@,~+()/-]{1,500}$/;
const PHP_NAME = /\.(php[0-9]?|phtml|phar|phps|phpt)($|[.~])/i;

// The content type of a public static file at this URL path, or null when the path is not one.
export function staticContentType(path) {
  if (typeof path !== 'string' || !CHARS.test(path)) return null;
  const parts = path.slice(1).split('/');
  if (parts.some((p) => p === '' || p.startsWith('.') || PHP_NAME.test(p))) return null;
  if (!ROOT_FILES.has(path)) {
    if (parts.length < 2 || !ROOTS.has(parts[0])) return null;
    if (parts[0] === 'wp-content' && /^(uploads|database)$/i.test(parts[1])) return null; // site data
  }
  const name = parts[parts.length - 1];
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return Object.hasOwn(TYPES, ext) ? TYPES[ext] : null;
}
