// A request path that names a PHP file but is not spelled to end in ".php" must never reach the PHP request
// handler. The handler (@php-wasm/universal, PHPRequestHandler) decodes the path, asks the file system whether it is
// a file, and RUNS it only when the spelled path ends in ".php"; any other existing file is sent back as a static
// file. The file system reads "/wp-config.php/" as the file "/wp-config.php", so a slash after the name (or %2F, a
// backslash, "/." or a NUL byte) made the handler send the PHP SOURCE, wp-runtime.php with the site's keys included.
//
// phpSourcePath(pathname) returns the PHP file such a path names, or null when the path is safe to hand over: it
// names no PHP file, or it ends in ".php" (the handler runs it). It does not ask the file system, so it cannot
// disagree with it: a path of this shape is refused whether or not the file exists. A path that goes on after the
// name ("/index.php/2026/hello/", PATH_INFO) names no PHP file as a whole and is not touched.
//
// The path is decoded more than once on its way to the file system (measured: "/wp-runtime.php%252F" was served),
// so every decoding of it is checked, and one that never settles is refused.
const MAX_DECODES = 6;

// The file a decoded path names, as the file system reads it: a NUL ends the name, a backslash is a separator,
// empty and dot segments go, and a name's trailing dots and spaces go (as some file systems read it).
function namedFile(raw) {
	const nul = raw.indexOf('\0');
	const parts = [];
	for (const seg of (nul < 0 ? raw : raw.slice(0, nul)).replace(/\\/g, '/').split('/')) {
		if (seg === '' || seg === '.') continue;
		if (seg === '..') parts.pop();
		else parts.push(seg.replace(/[. ]+$/, '') || seg);
	}
	return '/' + parts.join('/');
}

export function phpSourcePath(pathname) {
	let raw = String(pathname);
	for (let i = 0; i <= MAX_DECODES; i++) {
		let next;
		try {
			next = decodeURIComponent(raw);
		} catch {
			return null; // not decodable at this depth: a decode on the way throws, and nothing is served
		}
		if (i > 0 || next === raw) {
			// raw is a decoded form (the first pass only decodes; a path with nothing to decode is its own).
			if (!raw.endsWith('.php')) {
				const file = namedFile(raw);
				if (/\.php$/i.test(file)) return file;
			}
		}
		if (next === raw) return null;
		raw = next;
	}
	return '/(a path encoded too many times)';
}

// The second layer, at the file system, for a spelling phpSourcePath does not know. The request handler asks
// php.isFile(path) and then sends the file as static unless the spelled path ends in ".php". strictIsFile wraps
// that question: a path is a file only when it is the file's OWN name, as the file system gives it back. So
// "/wordpress/wp-config.php/" (the file system finds wp-config.php) is not a file, and the handler goes on to its
// other rules, which run PHP or answer 404; it has no bytes to send. A file whose own name ends in .php in another
// letter case is not a file here either: the handler would not run it, so it would send it. A node that says
// pfNotHeld (a file of the read-only site tree whose bytes are not here) has no bytes to send either (#4489). A
// .php file is never asked: PHP fetches its bytes when it opens it.
//   php.isFile = strictIsFile(FS, php.isFile.bind(php));   // index.js, before the handler is made
export function strictIsFile(FS, isFile) {
	return (path) => {
		if (!isFile(path)) return false;
		let node;
		let own;
		try {
			node = FS.lookupPath(path, { follow: true }).node;
			own = FS.getPath(node);
		} catch {
			return false;
		}
		if (own !== path) return false;
		if (own.endsWith('.php')) return true;
		if (/\.php$/i.test(own)) return false;
		return !(typeof node?.pfNotHeld === 'function' && node.pfNotHeld());
	};
}
