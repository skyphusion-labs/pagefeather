// node tests/ci/undef/undef-check.mjs [file...]   (#1995, sprint sp1209)
// The undefined-name check: ESLint's no-undef rule and nothing else, as a script. A name that is used and
// declared nowhere (not in the file, not imported, not a global of a Worker) fails. runtime/index.js and
// runtime/index/*.mjs are split by hand; a missed import after a move is a ReferenceError only on the path
// that runs, and node --check does not see it (node cannot import index.js: it loads php-wasm).
// Parser: acorn (ES latest, module). Scopes: eslint-scope, the library ESLint uses. A name that is
// assigned but never declared (implicit global) counts too. Unused names are not this check's business.
// Deps are pinned in tests/ci/undef/package-lock.json; CI runs `npm ci` there. Not shipped.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import * as acorn from 'acorn';
import * as eslintScope from 'eslint-scope';
import globals from 'globals';
import { isMain } from '../../../deploy/provision/is-main.mjs';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', '..');

// The globals a Worker has: the ES builtins, the web worker globals, and the Workers extras that
// `globals` does not list. A name here is a decision: add one only for a real runtime global.
const KNOWN = new Set([
	...Object.keys(globals.builtin),
	...Object.keys(globals.worker),
	...Object.keys(globals.serviceworker),
	'globalThis', 'undefined', 'console', 'crypto', 'caches', 'WebSocketPair', 'HTMLRewriter', 'scheduler',
	'navigator', 'performance', 'structuredClone', 'queueMicrotask', 'setTimeout', 'clearTimeout',
	'setInterval', 'clearInterval', 'fetch', 'Request', 'Response', 'Headers', 'URL', 'URLSearchParams',
	'TextEncoder', 'TextDecoder', 'ReadableStream', 'WritableStream', 'TransformStream',
	'CompressionStream', 'DecompressionStream', 'AbortController', 'AbortSignal', 'Blob', 'File', 'FormData',
	'atob', 'btoa', 'WebAssembly', 'EventTarget', 'Event', 'DOMException', 'FinalizationRegistry', 'WeakRef',
]);

export function undefinedNames(text, file = '<text>') {
	const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: 'module', locations: true, ranges: true, allowHashBang: true });
	const mgr = eslintScope.analyze(ast, { ecmaVersion: 2025, sourceType: 'module', ignoreEval: true });
	const out = [];
	const seen = new Set();
	for (const ref of mgr.globalScope.through) {
		const name = ref.identifier.name;
		if (KNOWN.has(name)) continue;
		const loc = ref.identifier.loc.start;
		const key = name + '@' + loc.line;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(file + ':' + loc.line + ':' + (loc.column + 1) + ' ' + name + ' is not defined');
	}
	return out;
}

function targets(args) {
	if (args.length) return args;
	const list = [join(ROOT, 'runtime', 'index.js')];
	const dir = join(ROOT, 'runtime', 'index');
	if (existsSync(dir)) for (const n of readdirSync(dir).filter((x) => x.endsWith('.mjs')).sort()) list.push(join(dir, n));
	return list;
}

if (isMain(import.meta.url)) {
	const files = targets(process.argv.slice(2));
	let bad = 0;
	for (const f of files) {
		for (const line of undefinedNames(readFileSync(f, 'utf8'), f.startsWith(ROOT) ? f.slice(ROOT.length + 1) : f)) { console.log('  UNDEFINED ' + line); bad++; }
	}
	console.log('undefined-name check: ' + files.length + ' file(s), ' + bad + ' undefined name(s)');
	if (files.length === 0) { console.error('no file checked: the check measured nothing'); process.exit(1); }
	process.exit(bad ? 1 : 0);
}
