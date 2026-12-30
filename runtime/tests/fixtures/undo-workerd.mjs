import { DurableObject } from 'cloudflare:workers';
import { createUndoLog } from '../../undo-log.mjs';

const make = () => createUndoLog({ frames: true, stats: { txnOps: 0, undoRows: 0 } });
function check(ok, reason) {
	if (!ok) throw new Error(reason);
}

// Captured from sqlite_master after f0e9f68c armed CREATE TABLE t(v TEXT).
// Run the actual old triggers, including the old names, before upgrading.
function legacy(db) {
	db.exec('CREATE TABLE _wp_undo (seq INTEGER PRIMARY KEY, sql TEXT NOT NULL, req TEXT)');
	db.exec('CREATE TABLE _wp_undo_state (id INTEGER PRIMARY KEY CHECK (id = 1), active INTEGER NOT NULL, req TEXT)');
	db.exec("INSERT INTO _wp_undo_state VALUES (1,1,'legacy')");
	db.exec('CREATE TABLE _wp_frame (req TEXT PRIMARY KEY, state TEXT NOT NULL, points INTEGER NOT NULL, kinds TEXT NOT NULL, undone INTEGER NOT NULL, t INTEGER NOT NULL)');
	db.exec("INSERT INTO _wp_frame VALUES ('legacy','open',0,'',0,1)");
	db.exec(`CREATE TRIGGER _wp_undo_13ab2e43_i AFTER INSERT ON "t" WHEN (SELECT active FROM _wp_undo_state WHERE id = 1) = 1 BEGIN INSERT INTO _wp_undo (sql, req) VALUES ('DELETE FROM "t" WHERE rowid = ' || new.rowid, (SELECT req FROM _wp_undo_state WHERE id = 1)); END`);
	db.exec(`CREATE TRIGGER _wp_undo_b0ba7dee_u AFTER UPDATE ON "t" WHEN (SELECT active FROM _wp_undo_state WHERE id = 1) = 1 BEGIN INSERT INTO _wp_undo (sql, req) VALUES ('UPDATE "t" SET rowid = ' || old.rowid || ', "v" = ' || quote(old."v") || ' WHERE rowid = ' || new.rowid, (SELECT req FROM _wp_undo_state WHERE id = 1)); END`);
	db.exec(`CREATE TRIGGER _wp_undo_c2c58b88_d AFTER DELETE ON "t" WHEN (SELECT active FROM _wp_undo_state WHERE id = 1) = 1 BEGIN INSERT INTO _wp_undo (sql, req) VALUES ('INSERT INTO "t" (rowid, "v") VALUES (' || old.rowid || ', ' || quote(old."v") || ')', (SELECT req FROM _wp_undo_state WHERE id = 1)); END`);
}

function trial(storage, phase, value, operation, path) {
	const db = storage.sql;
	const u = make();
	const write = sql => u.statement(db, storage, sql, () => {
		const cur = db.exec(sql);
		cur.toArray();
		u.afterStatement(db, sql, cur.rowsWritten);
		return cur;
	}, []);
	const txn = op => {
		const result = u.txnOp(db, storage, { op, name: 'p' });
		check(result.ok, op === 'rollback_to' ? 'savepoint rollback' : op);
		return result;
	};
	const width = value === 'grow' ? 48 : value.startsWith('wide') ? Number(value.slice(4)) : 1;
	const extra = Array.from({ length: width - 1 }, (_, i) => 'c' + i);
	const bytes = value.endsWith('1m') ? 1000000 : value === 'nearLimit' ? 2000000 :
		value.endsWith('150k') || ['upgradeBlocked', 'upgradeEmpty'].includes(value) ? 150000 : 147;
	const prefix = "start', (" + (value.startsWith('nul') || value === 'wide100' ? '\0' : '');
	const literal = prefix.padEnd(bytes - 3, 'x') + 'end';
	// Never convert invalid UTF-8 to a JS string. Compare the exact stored
	// bytes and type in SQLite, including data past the first NUL.
	const expr = value === 'invalid' ? "CAST(X'61FF62' AS TEXT)" :
		value === 'invalidNul' ? "CAST(X'61FF0062' AS TEXT)" : '?';
	const params = expr === '?' ? [literal] : [];
	const mutation = operation === 'delete' ? 'DELETE FROM t' :
		operation === 'move' ? "UPDATE t SET rowid=2, v='changed'" :
		"UPDATE t SET v='changed'" + extra.map(c => ', ' + c + '=0').join('');
	const unchanged = () => {
		check(db.exec("SELECT count(*) n FROM t WHERE rowid=1 AND typeof(v)='text' AND CAST(v AS BLOB)=CAST(" + expr + ' AS BLOB)', ...params).one().n === 1, 'value mismatch');
		if (value === 'nearLimit') {
			check(db.exec("SELECT count(*) n FROM t WHERE rowid=0 AND v='first'").one().n === 1, 'partial write');
		}
		if (value === 'upgradeEmpty') {
			check(db.exec("SELECT count(*) n FROM t WHERE e='' AND b=X'' AND typeof(e)='text' AND typeof(b)='blob'").one().n === 1, 'empty types');
		}
		if (extra.length) {
			const row = db.exec('SELECT * FROM t').one();
			check(extra.every((c, i) => row[c] === i + 1), 'wide mismatch');
		}
	};
	const restarted = phase === 'recover';
	if (restarted) {
		const recovered = u.recover(db, storage);
		if (value !== 'nearLimit') check(recovered?.undone === 1, 'restart count');
	} else {
		db.exec('CREATE TABLE probe (n INTEGER)');
		db.exec('CREATE TABLE t(v TEXT' + (value === 'grow' ? '' : extra.map(c => ', ' + c).join('')) + ')');
		if (value === 'grow') {
			u.arm(db, 'schema');
			write('INSERT INTO probe VALUES (0)');
			u.end(db, storage);
			check(db.exec('PRAGMA table_info(_wp_undo)').toArray().length === 4, 'early value columns');
			db.exec('CREATE TABLE plugin (a, b, c)');
			u.arm(db, 'plugin');
			write('INSERT INTO probe VALUES (4)');
			u.end(db, storage);
			check(db.exec('PRAGMA table_info(_wp_undo)').toArray().length === 6, 'plugin width');
			for (const c of extra) db.exec('ALTER TABLE t ADD COLUMN ' + c);
		}
		db.exec('INSERT INTO t VALUES (' + expr + extra.map((_, i) => ', ' + (i + 1)).join('') + ')', ...params);
		if (value === 'nearLimit') db.exec("INSERT INTO t (rowid,v) VALUES (0,'first')");
		if (value === 'upgradeEmpty') {
			db.exec("ALTER TABLE t ADD COLUMN e TEXT NOT NULL DEFAULT ''");
			db.exec("ALTER TABLE t ADD COLUMN b BLOB NOT NULL DEFAULT X''");
		}
		unchanged();
		if (value.startsWith('upgrade')) {
			legacy(db);
			if (value === 'upgradeEmpty') {
				db.exec('DROP TRIGGER _wp_undo_c2c58b88_d');
				db.exec(`CREATE TRIGGER _wp_undo_c2c58b88_d AFTER DELETE ON "t"
					WHEN (SELECT active FROM _wp_undo_state WHERE id = 1) = 1 BEGIN
					INSERT INTO _wp_undo (sql, req) VALUES ('INSERT INTO "t" (rowid, "v", "e", "b") VALUES (' ||
						old.rowid || ', ' || quote(old.v) || ', ' || quote(old.e) || ', ' || quote(old.b) || ')', 'legacy');
				END`);
			}
			db.exec(mutation);
			const size = db.exec('SELECT length(sql) n FROM _wp_undo').one().n;
			check((size > 100000) === (['upgradeBlocked', 'upgradeEmpty'].includes(value)), 'legacy size');
			return;
		}
		u.arm(db, 'probe');
		write('INSERT INTO probe VALUES (1)');
		u.end(db, storage);
		if (value === 'grow') {
			const slots = db.exec('PRAGMA table_info(_wp_undo)').toArray().slice(3);
			check(slots.length === width && slots.every((c, i) => c.name === 'v' + i && !c.type), 'value column growth');
		}
		u.arm(db, 'edit');
		if (path !== 'restart') txn('begin');
		if (path === 'savepoint') {
			write('INSERT INTO probe VALUES (2)');
			txn('savepoint');
		}
		if (value === 'nearLimit') {
			let refused = false;
			try { write(mutation); } catch (e) { refused = /undo row too large/i.test(e.message); }
			check(refused, 'missing size refusal');
			unchanged();
			return;
		}
		write(mutation);
		if (operation === 'move') check(db.exec('SELECT rowid FROM t').one().rowid === 2, 'rowid unchanged');
		check(db.exec("SELECT count(*) n FROM t WHERE v='changed'").one().n === (operation === 'delete' ? 0 : 1), 'write missing');
		if (operation === 'delete') check(db.exec('SELECT count(*) n FROM t').one().n === 0, 'delete missing');
		if (path === 'restart') return;
		check(txn(path === 'savepoint' ? 'rollback_to' : 'rollback').undone === 1, 'rollback count');
		if (path === 'savepoint') {
			check(db.exec('SELECT count(*) n FROM probe WHERE n=2').one().n === 1, 'earlier write lost');
			txn('commit');
		}
		u.end(db, storage);
	}
	unchanged();
	check(make().recover(db, storage) === null, 'second recovery');
	u.arm(db, 'follow');
	write('INSERT INTO probe VALUES (3)');
	write("INSERT INTO t (v) VALUES ('follow')");
	u.end(db, storage);
	check(db.exec("SELECT count(*) n FROM t WHERE v='follow'").one().n === 1, 'followup missing');
	check(db.exec('SELECT count(*) n FROM probe WHERE n=3').one().n === 1, 'other write missing');
	check(db.exec('SELECT count(*) n FROM _wp_undo').one().n === 0, 'undo retained');
	if (value.startsWith('upgrade')) {
		check(db.exec("SELECT count(*) n FROM sqlite_master WHERE name IN ('_wp_undo_b0ba7dee_u','_wp_undo_c2c58b88_d')").one().n === 0, 'old trigger remains');
	}
}

export class Trial extends DurableObject {
	fetch(req) {
		try {
			trial(this.ctx.storage, ...new URL(req.url).pathname.slice(1).split('/'));
			return new Response('ok');
		} catch (e) {
			return new Response(/statement too long/i.test(e.message) ? 'statement too long' :
				/expression tree/i.test(e.message) ? 'expression depth' : e.message, { status: 500 });
		}
	}
}

// #4573: a site near its storage limit. The limit is workerd's own page limit (setMaxPageCountForTest), so a full
// database fails as it does in a Durable Object: a write can take the whole transaction with it and reset the object,
// which node:sqlite does not show.
export class Full extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		this.logs = [];
		this.undo = createUndoLog({ frames: true, stats: { txnOps: 0, undoRows: 0 }, log: (line) => this.logs.push(line) });
	}
	async fetch(req) {
		const url = new URL(req.url);
		const q = url.searchParams;
		const action = url.pathname.split('/')[3];
		const storage = this.ctx.storage;
		const db = storage.sql;
		const u = this.undo;
		const pages = () => db.databaseSize / 4096;
		const write = (sql) => u.statement(db, storage, sql, () => {
			const cur = db.exec(sql);
			cur.toArray();
			u.afterStatement(db, sql, cur.rowsWritten);
			return cur;
		}, []);
		// Every row's id, size and first letter, so "the same site" is not a row count only.
		const site = () => {
			let rows = 0;
			let sum = 0;
			for (const [id, v] of db.exec('SELECT id, v FROM t WHERE id < 10000 ORDER BY id').raw()) {
				rows++;
				sum = (sum * 31 + id * 7 + v.length + v.charCodeAt(0)) >>> 0;
			}
			return rows + ':' + sum;
		};
		if (action === 'seed') {
			// The same pseudo-random row sizes on every run.
			let x = Number(q.get('salt') || 1);
			const size = (lo, hi) => lo + ((x = (x * 1103515245 + 12345) % 2147483648) % (hi - lo + 1));
			db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
			for (let i = 1; i <= Number(q.get('rows')); i++) {
				db.exec('INSERT INTO t VALUES (?, ?)', i, String(i % 10).repeat(size(Number(q.get('lo')), Number(q.get('hi')))));
			}
			// One finished request, which leaves the undo tables and triggers. With no storage at its end it makes no
			// reserve: a site as an older build left it.
			u.arm(db, 'prime', storage);
			write("INSERT INTO t VALUES (20000, 'prime')");
			u.end(db, q.has('reserve') ? storage : undefined);
			db.exec('DELETE FROM t WHERE id = 20000');
			return Response.json({ site: site() });
		}
		// The limit is this many pages over the size at the first request with one, for the life of this object.
		if (!this.max) {
			this.max = pages() + Number(q.get('free'));
			db.setMaxPageCountForTest(this.max);
		}
		if (action === 'kill') {
			// A request that dies with its frame open. The test ends the whole process after it.
			u.arm(db, 'killed', storage);
			write(q.get('sql'));
			await storage.sync();
			return Response.json({ undo: db.exec('SELECT count(*) n FROM _wp_undo').one().n });
		}
		// One ordinary request, with no await from the recovery to the close, as PHP runs: what ends the transaction
		// takes all of it.
		try {
			u.recover(db, storage);
		} catch (e) {
			return Response.json({ recoverError: /full/i.test(e.message) ? 'full' : 'other' });
		}
		u.arm(db, 'r' + q.get('id'), storage);
		write('INSERT INTO t VALUES (' + Number(q.get('id')) + ", '" + 'x'.repeat(Number(q.get('bytes') || 1)) + "')");
		u.end(db, storage);
		return Response.json({
			site: site(),
			after: db.exec('SELECT count(*) n FROM t WHERE id >= 10000').one().n,
			active: db.exec('SELECT active FROM _wp_undo_state').one().active,
			reserve: db.exec("SELECT count(*) n FROM sqlite_master WHERE name = '_wp_undo_reserve'").one().n,
			failed: this.logs.filter((l) => l.m === 'undo-reserve-failed').map((l) => l.code),
		});
	}
}

export default {
	fetch(req, env) {
		const parts = new URL(req.url).pathname.split('/');
		if (parts[1] === 'full') return env.FULL.get(env.FULL.idFromName(parts[2])).fetch(req);
		const key = parts.slice(2).join('/');
		return env.DB.get(env.DB.idFromName(key)).fetch(req);
	},
};
