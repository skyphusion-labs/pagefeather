// Implements the object operations used by the uploads bridge on the site's
// SQLite connection. An open SQLite transaction covers both rows and media.
// The text R2 throws for this, so serveUpload answers both the same way (#4968).
const unsatisfiable = () => new Error('get: The requested range is not satisfiable (10039)');

function byteRange(request, size) {
	const match = /^bytes=(\d*)-(\d*)$/.exec(request);
	if (!match || (!match[1] && !match[2]) || !size) throw unsatisfiable();
	const offset = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
	const end = !match[1] || !match[2] ? size : Math.min(size, Number(match[2]) + 1);
	if (offset >= end) throw unsatisfiable();
	return { offset, length: end - offset };
}

// #4969: R2 reads the whole object for a Range header that is malformed or names several ranges. byteRange gets only one
// range that can be read; one that it can read and cannot serve is still an error.
function isOneRange(header) {
	const match = /^bytes=(\d*)-(\d*)$/.exec(header);
	if (!match || (!match[1] && !match[2])) return false;
	return !match[1] || !match[2] || Number(match[1]) <= Number(match[2]);
}

function matchesEtag(header, etag) {
	return header?.split(',').some((item) => {
		const tag = item.trim().replace(/^W\//, '');
		return tag === '*' || tag === etag;
	});
}

export function sqliteMedia(database) {
	database.exec(`CREATE TABLE IF NOT EXISTS _pf_deno_media (
		key TEXT PRIMARY KEY,
		body BLOB NOT NULL,
		content_type TEXT NOT NULL,
		uploaded INTEGER NOT NULL,
		etag TEXT NOT NULL
	)`);
	const metadata = database.prepare('SELECT content_type, uploaded, etag, length(body) AS size FROM _pf_deno_media WHERE key = ?');
	const read = database.prepare('SELECT substr(body, ?, ?) AS body FROM _pf_deno_media WHERE key = ?');
	const write = database.prepare(`INSERT OR REPLACE INTO _pf_deno_media
		(key, body, content_type, uploaded, etag) VALUES (?, coalesce(?, CASE WHEN ? THEN zeroblob(0) END), ?, ?, ?)`);
	const remove = database.prepare('DELETE FROM _pf_deno_media WHERE key = ?');
	const list = database.prepare('SELECT key FROM _pf_deno_media WHERE substr(key, 1, length(?)) = ? ORDER BY key');

	function head(key) {
		const row = metadata.get(key);
		if (!row) return null;
		return {
			size: row.size,
			uploaded: new Date(row.uploaded),
			httpEtag: row.etag,
			httpMetadata: { contentType: row.content_type },
			writeHttpMetadata(headers) { headers.set('content-type', row.content_type); },
		};
	}

	return {
		head,
		get(key, { range, onlyIf } = {}) {
			const object = head(key);
			if (!object) return null;
			if (matchesEtag(onlyIf?.get('if-none-match'), object.httpEtag)) return object;
			let offset = 0;
			let length = object.size;
			if (range instanceof Headers) {
				const header = range.get('range');
				const ifRange = range.get('if-range');
				if (header && isOneRange(header) && (!ifRange || ifRange === object.httpEtag)) {
					object.range = byteRange(header, object.size);
					({ offset, length } = object.range);
				}
			} else if (range) {
				offset = range.offset ?? 0;
				length = range.length;
			}
			const { body } = read.get(offset + 1, length, key);
			// substr of an empty blob can be NULL.
			return { ...object, body: body ?? new Uint8Array(0), arrayBuffer: () => new Uint8Array(body).buffer };
		},
		put(key, body, { httpMetadata } = {}) {
			const type = httpMetadata?.contentType || 'application/octet-stream';
			// node:sqlite on Node 22.24.0 binds some empty arrays as NULL. Only a body of 0 bytes becomes an empty file; no
			// body at all is still refused by NOT NULL.
			write.run(key, body, body?.byteLength === 0 ? 1 : 0, type, Date.now(), '"' + crypto.randomUUID() + '"');
		},
		delete(key) {
			remove.run(key);
		},
		list({ prefix, delimiter, limit }) {
			const objects = [];
			const prefixes = new Set();
			for (const { key } of list.iterate(prefix, prefix)) {
				const child = key.indexOf(delimiter, prefix.length);
				const group = child === -1 ? null : key.slice(0, child + 1);
				if (prefixes.has(group)) continue;
				if (objects.length + prefixes.size >= limit) {
					return { objects, delimitedPrefixes: [...prefixes], truncated: true };
				}
				if (group) prefixes.add(group);
				else objects.push({ key });
			}
			return { objects, delimitedPrefixes: [...prefixes], truncated: false };
		},
	};
}
