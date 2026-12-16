import { lazyFile } from './lazy-fs.mjs';

const root = '/wordpress/wp-content/plugins';
const chunkBytes = 1024 * 1024;
const maxPackage = 32 * chunkBytes;
const maxSite = 64 * chunkBytes;
const maxEntries = 4096;
const validSlug = (slug) => typeof slug === 'string' && /^[a-z0-9][a-z0-9_-]{0,99}$/.test(slug);

export function pluginProbeOn(env) {
	return env?.DEV_LOCAL === '1' && env.DB_IN_DO === 'on' && env.PLUGIN_SQLITE_PROBE === 'on' && env.CODE_LOCK === 'off' && env.DEMO_LOCK !== 'on';
}

function initialize(sql) {
	sql.exec('CREATE TABLE IF NOT EXISTS _pf_probe_plugin (slug TEXT PRIMARY KEY, manifest TEXT NOT NULL, bytes INTEGER NOT NULL)');
	sql.exec('CREATE TABLE IF NOT EXISTS _pf_probe_parts (slug TEXT, path TEXT, part INTEGER, bytes BLOB, PRIMARY KEY (slug, path, part))');
}

export function mountProbePlugins(FS, sql, lfs, stats) {
	initialize(sql);
	for (const { slug, manifest } of sql.exec('SELECT slug, manifest FROM _pf_probe_plugin').toArray()) {
		if (FS.analyzePath(root + '/' + slug).exists) continue;
		for (const { path, size } of JSON.parse(manifest)) {
			const file = root + '/' + slug + '/' + path;
			FS.mkdirTree(size === null ? file : file.slice(0, file.lastIndexOf('/')));
			if (size === null) continue;
			lazyFile(FS, file, {
				size,
				data(allocate) {
					const bytes = allocate?.(size) ?? new Uint8Array(size);
					let offset = 0;
					for (const row of sql.exec('SELECT bytes FROM _pf_probe_parts WHERE slug = ? AND path = ? ORDER BY part', slug, path)) {
						const part = new Uint8Array(row.bytes);
						bytes.set(part, offset);
						offset += part.length;
					}
					if (offset !== size) throw new Error('Incomplete installed plugin file');
					return bytes;
				},
			}, 'installed-plugin', lfs, stats);
		}
	}
}

function scan(FS, dir) {
	const manifest = [];
	let bytes = 0;
	function walk(prefix) {
		for (const name of FS.readdir(dir + prefix)) {
			if (name === '.' || name === '..') continue;
			const path = prefix + '/' + name;
			if (/[^A-Za-z0-9._@+ /-]/.test(path) || path.length > 512 || manifest.length >= maxEntries) throw new Error('Plugin file limit or path restriction');
			const node = FS.lookupPath(dir + path, { follow: false }).node;
			if (FS.isDir(node.mode)) {
				manifest.push({ path: path.slice(1), size: null });
				walk(path);
			} else if (FS.isFile(node.mode)) {
				bytes += node.usedBytes;
				if (bytes > maxPackage) throw new Error('Plugin exceeds the unpacked size limit');
				manifest.push({ path: path.slice(1), size: node.usedBytes });
			} else throw new Error('Unsupported plugin filesystem entry');
		}
	}
	walk('');
	if (!manifest.some(({ size }) => size !== null)) throw new Error('Plugin directory is empty');
	return { manifest, bytes };
}

export function pluginProbeChange(FS, sql, storage, { action, slug, source }, failSave = false) {
	if (!validSlug(slug)) throw new Error('A directory-based plugin is required');
	const installed = sql.exec('SELECT 1 FROM _pf_probe_plugin WHERE slug = ?', slug).toArray().length > 0;
	const dir = root + '/' + slug;
	if (action === 'check-delete' || action === 'delete') {
		if (!installed) throw new Error('Only plugins installed by the experiment can be deleted');
		if (action === 'check-delete') return;
		storage.transactionSync(() => {
			sql.exec('DELETE FROM _pf_probe_parts WHERE slug = ?', slug);
			sql.exec('DELETE FROM _pf_probe_plugin WHERE slug = ?', slug);
		});
		return;
	}
	if (action === 'prepare' && !installed && FS.analyzePath(dir).exists) throw new Error('This plugin belongs to the build');
	if (action !== 'prepare' && action !== 'save') throw new Error('Unknown plugin action');
	const staging = '/wordpress/wp-content/upgrade/';
	if (action === 'prepare' && (typeof source !== 'string' || !source.startsWith(staging) ||
		source.slice(staging.length).split('/').some((part) => !part || part === '.' || part === '..') ||
		source.split('/').at(-1) !== slug)) throw new Error('Invalid staging directory');
	const { manifest, bytes } = scan(FS, action === 'prepare' ? source : dir);
	const total = sql.exec('SELECT COALESCE(SUM(bytes), 0) AS total FROM _pf_probe_plugin WHERE slug != ?', slug).one().total;
	if (total + bytes > maxSite) throw new Error('Installed plugin byte quota exceeded');
	if (action === 'prepare') return;
	storage.transactionSync(() => {
		sql.exec('DELETE FROM _pf_probe_parts WHERE slug = ?', slug);
		if (failSave) throw new Error('prototype storage fault');
		for (const { path, size } of manifest) {
			if (!size) continue;
			const data = FS.readFile(dir + '/' + path);
			if (data.length !== size) throw new Error('Plugin changed while being saved');
			for (let at = 0; at < size; at += chunkBytes) {
				sql.exec('INSERT INTO _pf_probe_parts VALUES (?, ?, ?, ?)', slug, path, at / chunkBytes, data.subarray(at, at + chunkBytes));
			}
		}
		sql.exec('INSERT OR REPLACE INTO _pf_probe_plugin VALUES (?, ?, ?)', slug, JSON.stringify(manifest), bytes);
	});
}
