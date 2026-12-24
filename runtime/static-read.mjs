// The request handler's static branch reads a file with php.readFileAsBuffer. No PHP runs for that read (#4489).
// tagStaticReads marks a failure of it, and staticReadAnswer turns only a marked error into an answer. Every
// other error keeps its own path.
const EIO = 29; // what a lazy site file answers when its pack is not held (index/packs.mjs)

export function tagStaticReads(read, root) {
	return (path) => {
		try {
			return read(path);
		} catch (e) {
			const errno = e && (e.errno ?? (e.cause && e.cause.errno));
			if (errno === EIO && String(path).startsWith(root + '/')) e.pfStaticRead = true;
			throw e;
		}
	};
}

// The .catch of handler.request. 503 and not 404: the file is there and could not be read this time.
export function staticReadAnswer(e) {
	if (!e || e.pfStaticRead !== true) throw e;
	console.log(JSON.stringify({ m: 'static-read-failed' }));
	const text = 'temporarily unavailable\n';
	return {
		httpStatusCode: 503,
		headers: { 'content-type': ['text/plain; charset=utf-8'], 'cache-control': ['no-store'] },
		bytes: new TextEncoder().encode(text),
		text,
		errors: '',
		exitCode: 0,
	};
}
