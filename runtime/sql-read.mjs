// The statement reader of the boot prefetch (runtime/boot-prefetch.mjs, skyphusion-labs/pagefeather#2201): is a statement plainly a read?
// Anything that is not plainly a read is not one; a statement that cannot be read with certainty is a write. Moved here from the
// removed seqlock module (skyphusion-labs/pagefeather#2307); the reader itself is unchanged.
//
// Pure.

export function validPrefix(prefix) {
	return typeof prefix === 'string' && /^[A-Za-z0-9_]{1,20}$/.test(prefix);
}

// ---- the statement reader ------------------------------------------------------------------------------------------
// Tokens outside strings and comments. Returns null when the statement cannot be read with certainty: an unbalanced quote or
// comment, a MySQL conditional comment (/*! ... */ runs as SQL), a second statement.
export function scan(sql) {
	const s = String(sql);
	const toks = [];
	let i = 0;
	const n = s.length;
	let semi = false;
	while (i < n) {
		const c = s[i];
		if (c === '/' && s[i + 1] === '*') {
			if (s[i + 2] === '!') return null;
			const e = s.indexOf('*/', i + 2);
			if (e < 0) return null;
			i = e + 2;
		} else if ((c === '-' && s[i + 1] === '-' && /\s/.test(s[i + 2] || ' ')) || c === '#') {
			const e = s.indexOf('\n', i);
			if (e < 0) { i = n; } else { i = e + 1; }
		} else if (c === "'" || c === '"') {
			let j = i + 1;
			for (;;) {
				if (j >= n) return null;
				if (s[j] === '\\') { j += 2; continue; }
				if (s[j] === c) { if (s[j + 1] === c) { j += 2; continue; } break; }
				j++;
			}
			if (semi) return null;
			toks.push({ t: 'str' });
			i = j + 1;
		} else if (c === '`') {
			let j = i + 1;
			let name = '';
			for (;;) {
				if (j >= n) return null;
				if (s[j] === '`') { if (s[j + 1] === '`') { name += '`'; j += 2; continue; } break; }
				name += s[j++];
			}
			if (semi) return null;
			toks.push({ t: 'id', v: name.toLowerCase() });
			i = j + 1;
		} else if (c === ';') {
			semi = true;
			i++;
		} else if (/[A-Za-z0-9_$]/.test(c)) {
			let j = i;
			while (j < n && /[A-Za-z0-9_$]/.test(s[j])) j++;
			if (semi) return null;
			toks.push({ t: 'w', v: s.slice(i, j).toLowerCase() });
			i = j;
		} else if (/\s/.test(c)) {
			i++;
		} else {
			if (semi) return null;
			toks.push({ t: 'p', v: c });
			i++;
		}
	}
	return toks;
}

const NO_BUMP_FIRST = new Set(['set', 'use', 'start', 'begin', 'commit', 'rollback', 'savepoint', 'release']);
const READ_FIRST = new Set(['select', 'show', 'describe', 'desc', 'explain']);

// -> { kind: 'read' | 'none' | 'write' }
// read: SELECT, SHOW, DESCRIBE, DESC or EXPLAIN with no INTO. none: SET, USE, a transaction word. write: everything else, and
// anything that cannot be read with certainty (unbalanced quote or comment, a conditional comment, a second statement).
export function classify(sql, prefix) {
	const toks = scan(sql);
	if (toks === null || !toks.length) return { kind: 'write' };
	const first = toks[0].t === 'w' ? toks[0].v : toks[0].t === 'p' && toks[0].v === '(' ? 'select' : null;
	if (first === null) return { kind: 'write' };
	if (NO_BUMP_FIRST.has(first)) return { kind: 'none' };
	const hasInto = toks.some((t) => t.t === 'w' && (t.v === 'into'));
	if (READ_FIRST.has(first) && !hasInto) return { kind: 'read' };
	return { kind: 'write' };
}
