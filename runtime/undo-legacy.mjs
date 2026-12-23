// #4339. An older trigger could store a valid inverse longer than the
// statement limit. Parse only the two forms emitted by those triggers.
// Read sql as a BLOB so invalid UTF-8 in quoted TEXT survives the trip.
export function replayLegacyUndo(db, sql) {
	const fail = () => { throw new Error('Invalid legacy undo row'); };
	const bytes = typeof sql === 'string' ? new TextEncoder().encode(sql)
		: sql instanceof ArrayBuffer ? new Uint8Array(sql) : sql;
	if (!(bytes instanceof Uint8Array) || bytes.includes(0)) fail();
	const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
	const bindings = [];
	let pos = 0;

	function take(token) {
		for (let i = 0; i < token.length; i++) {
			if (bytes[pos + i] !== token.charCodeAt(i)) return false;
		}
		pos += token.length;
		return true;
	}
	function expect(token) {
		if (!take(token)) fail();
	}
	// Scan doubled quotes iteratively. A large serialized value may have
	// hundreds of thousands of them. Never decode the contents as JS text.
	function quoted(mark) {
		const start = pos;
		let escapes = 0;
		for (;;) {
			pos = bytes.indexOf(mark, pos);
			if (pos < 0) fail();
			pos++;
			if (bytes[pos] !== mark) break;
			escapes++;
			pos++;
		}
		const out = new Uint8Array(pos - 1 - start - escapes);
		for (let i = start, j = 0; i < pos - 1; i++) {
			out[j++] = bytes[i];
			if (bytes[i] === mark) i++;
		}
		return out;
	}
	function identifier() {
		expect('"');
		const name = decoder.decode(quoted(34));
		return '"' + name.replaceAll('"', '""') + '"';
	}
	// Keep integers and reals in SQLite's notation. JS numbers would round
	// 64-bit rowids. The longest quote(REAL) is well below 32 bytes.
	function number(integer) {
		const start = pos;
		while (pos < bytes.length && bytes[pos] !== 32 && bytes[pos] !== 44 && bytes[pos] !== 41) {
			if (++pos - start > 32) fail();
		}
		const text = decoder.decode(bytes.subarray(start, pos));
		if (!/^-?(0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?$/.test(text)) fail();
		if (integer && /[.eE]/.test(text)) fail();
		return text;
	}
	function digit(n) {
		if (n >= 48 && n <= 57) return n - 48;
		if (n >= 65 && n <= 70) return n - 55;
		fail();
	}
	function value() {
		if (take('NULL')) return 'NULL';
		if (take("'")) {
			// Node 24 SQLite binds an empty ArrayBuffer as NULL.
			const text = quoted(39);
			if (!text.length) return "''";
			bindings.push(text.buffer);
			return 'CAST(? AS TEXT)';
		}
		// 8087bb18 also emitted CAST(X'...' AS TEXT) for embedded NUL.
		const cast = take('CAST(');
		if (take("X'")) {
			const end = bytes.indexOf(39, pos);
			if (end < 0 || (end - pos) % 2) fail();
			const blob = new Uint8Array((end - pos) / 2);
			for (let i = 0; i < blob.length; i++) blob[i] = digit(bytes[pos++]) * 16 + digit(bytes[pos++]);
			pos++;
			if (cast) expect(' AS TEXT)');
			if (!blob.length) return cast ? "''" : "X''";
			bindings.push(blob.buffer);
			return cast ? 'CAST(? AS TEXT)' : '?';
		}
		if (cast) fail();
		return number(false);
	}

	const update = take('UPDATE ');
	if (!update) expect('INSERT INTO ');
	const table = identifier();
	if (/^"(?:sqlite_|_cf_|_wp_(?:undo|undo_state|frame|plugin_hold|frame_r2)"$)/i.test(table)) fail();
	const columns = [];
	const values = [];
	let statement;
	if (update) {
		expect(' SET rowid = ');
		const old = number(true);
		do {
			expect(', ');
			const column = identifier();
			expect(' = ');
			columns.push(column + ' = ' + value());
			if (columns.length > 100) fail();
		} while (bytes[pos] === 44);
		expect(' WHERE rowid = ');
		statement = `UPDATE ${table} SET rowid = ${old}, ${columns.join(', ')} WHERE rowid = ${number(true)}`;
	} else {
		expect(' (rowid');
		do {
			expect(', ');
			columns.push(identifier());
			if (columns.length > 100) fail();
		} while (bytes[pos] === 44);
		expect(') VALUES (');
		const old = number(true);
		for (let i = 0; i < columns.length; i++) {
			expect(', ');
			values.push(value());
		}
		expect(')');
		statement = `INSERT INTO ${table} (rowid, ${columns.join(', ')}) VALUES (${old}, ${values.join(', ')})`;
	}
	if (pos !== bytes.length) fail();
	return db.exec(statement, ...bindings);
}
