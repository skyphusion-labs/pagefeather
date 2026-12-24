// The engine source as TEXT, for the tests that assert a pattern in it (sp1209, #1994).
// runtime/index.js cannot be imported under node (it loads php-wasm), so those tests read it as text.
// The engine is being split into modules under runtime/index/ (#1320). A test that read index.js
// alone would go red when text moves out of it, with no change in behaviour. So every such test
// reads the engine through this one function: runtime/index.js, then each runtime/index/*.mjs in
// sorted name order (plain code-unit order, the same as `LC_ALL=C sort`), joined with a newline.
// A missing or empty runtime/index/ is fine: the answer is index.js, byte for byte.
// Same contract: runtime/tests/engine-src.sh (shell) and runtime/tests/engine-src.php (PHP).
// tests/ci/engine-src-guard-test.sh fails when a test reads index.js directly instead.
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const HERE = fileURLToPath(new URL('.', import.meta.url));

// runtimeDir: the directory holding index.js (default: this repo's runtime/). The argument is for
// the helper's own test, which builds a temp tree.
export function engineSrc(runtimeDir = join(HERE, '..')) {
	const parts = [readFileSync(join(runtimeDir, 'index.js'), 'utf8')];
	let names = [];
	try {
		names = readdirSync(join(runtimeDir, 'index')).filter((n) => n.endsWith('.mjs')).sort();
	} catch (e) {
		if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
	}
	for (const n of names) parts.push(readFileSync(join(runtimeDir, 'index', n), 'utf8'));
	return parts.join('\n');
}

export function engineModuleSrc(name) {
	return readFileSync(join(HERE, '..', 'index', name + '.mjs'), 'utf8');
}

// Constructor tests execute the entry module with its real imports. The
// concatenated text from engineSrc() is only suitable for source checks.
export const engineEntryUrl = new URL('../index.js', import.meta.url).href;
