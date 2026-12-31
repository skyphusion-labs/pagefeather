// The object of tests/undo-recovery-fk-workerd-test.cjs (pagefeather#5194). It recovers at its start as PhpRuntime does
// (txnRecover under blockConcurrencyWhile), and again before each request, as the engine does.
import { DurableObject } from 'cloudflare:workers';
import { createUndoLog } from '../../undo-log.mjs';
import { resettable, txnRecover } from '../../index/db-bridge.mjs';

const starts = new Map(); // object id -> objects started. The isolate stays when an object resets.
const dieAt = new Map(); // object id -> the statement of the next start at which the object stops

export class Trial extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		const id = String(ctx.id);
		starts.set(id, (starts.get(id) || 0) + 1);
		let die = dieAt.get(id);
		dieAt.delete(id);
		const storage = {
			sql: {
				exec: (q, ...p) => {
					if (die && die.test(q)) {
						die = null;
						ctx.abort('stopped for the test');
					}
					return ctx.storage.sql.exec(q, ...p);
				},
			},
			sync: () => ctx.storage.sync(),
			transactionSync: (fn) => ctx.storage.transactionSync(fn),
		};
		this.storage = storage;
		this.lines = [];
		this.log = createUndoLog({ frames: true, stats: { txnOps: 0, undoRows: 0 }, log: (o) => this.lines.push(o.m) });
		resettable(storage, (why) => ctx.abort(why));
		ctx.blockConcurrencyWhile(() => this.recover());
	}

	recover() {
		return txnRecover(this.storage.sql, this.storage, () => this.log, async () => true);
	}

	write(sql) {
		const db = this.storage.sql;
		return this.log.statement(db, this.storage, sql, () => {
			const cur = db.exec(sql);
			cur.toArray();
			this.log.afterStatement(db, sql, cur.rowsWritten);
			return cur;
		}, []);
	}

	async fetch(request) {
		const url = new URL(request.url);
		const [, step] = url.pathname.split('/');
		const how = url.searchParams.get('how');
		const kind = url.searchParams.get('kind');
		const db = this.storage.sql;
		const storage = this.storage;
		const id = String(this.ctx.id);
		await this.recover();
		if (step === 'setup') {
			const action = { setnull: 'ON DELETE SET NULL', update: 'ON UPDATE CASCADE', cascade: 'ON DELETE CASCADE', self: 'ON DELETE CASCADE', replace: 'ON DELETE CASCADE' }[kind];
			db.exec('CREATE TABLE par (id INTEGER PRIMARY KEY)');
			db.exec(`CREATE TABLE chi (id INTEGER PRIMARY KEY, par_id INTEGER REFERENCES par (id) ${action})`);
			db.exec('CREATE TABLE gra (id INTEGER PRIMARY KEY, chi_id INTEGER REFERENCES chi (id) ON DELETE CASCADE)');
			// An ON UPDATE action that comes back to the row of the statement.
			db.exec('CREATE TABLE cat (slug TEXT PRIMARY KEY, parent TEXT REFERENCES cat (slug) ON UPDATE CASCADE, name TEXT)');
			db.exec("INSERT INTO cat VALUES ('root', 'root', 'Root')");
			db.exec("INSERT INTO cat VALUES ('leaf', NULL, 'Leaf')");
			// A table without a rowid, which the writes here do not reach.
			db.exec('CREATE TABLE lone (id INTEGER PRIMARY KEY)');
			db.exec('CREATE TABLE bare (k INTEGER PRIMARY KEY, p INTEGER REFERENCES lone (id) ON DELETE CASCADE) WITHOUT ROWID');
			db.exec('INSERT INTO par VALUES (1)');
			db.exec('INSERT INTO chi VALUES (1, 1)');
			await storage.sync();
			db.exec('PRAGMA foreign_keys = OFF'); // an orphan of an earlier request
			db.exec('INSERT INTO chi VALUES (2, 9)');
			db.exec('INSERT INTO gra VALUES (1, 2)');
			await storage.sync();
			db.exec('PRAGMA foreign_keys = ON');
			return Response.json({ ok: true });
		}
		if (step === 'fail') {
			const req = how === 'cron' ? 'cron-1' : 'req-1';
			const write = { update: 'UPDATE par SET id = 9 WHERE id = 1', self: "UPDATE cat SET slug = 'top', name = 'Top' WHERE slug = 'root'", replace: "UPDATE OR REPLACE cat SET slug = 'leaf' WHERE slug = 'root'" }[kind] || 'INSERT INTO par VALUES (9)';
			this.log.arm(db, req, storage);
			if (how === 'rollback') this.log.txnOp(db, storage, { op: 'begin' });
			this.write(write);
			// The write commits, as at each await of a real request.
			await storage.sync();
			if (how === 'rollback') {
				const reply = this.log.txnOp(db, storage, { op: 'rollback' });
				this.log.end(db, storage);
				return Response.json({ answered: reply.ok });
			}
			if (how === 'dead') {
				const at = url.searchParams.get('die');
				if (at) dieAt.set(id, at === 'replay' ? /^DELETE FROM _wp_undo/ : /foreign_keys = ON/);
				this.ctx.abort('the isolate died');
			}
			this.log.rollbackFrame(db, storage, { ended: how === 'ended' });
			return Response.json({ answered: true });
		}
		const rows = (q) => [...db.exec(q).raw()];
		return Response.json({
			starts: starts.get(id),
			cat: rows('SELECT slug, parent, name FROM cat ORDER BY slug'),
			// The pragma that says which tables have no rowid: workerd must allow it.
			bare: rows('PRAGMA table_list').filter((r) => r[0] === 'main' && r[4]).map((r) => r[1]),
			par: rows('SELECT id FROM par ORDER BY id'),
			chi: rows('SELECT id, par_id FROM chi ORDER BY id'),
			gra: rows('SELECT id, chi_id FROM gra ORDER BY id'),
			log: rows('SELECT COUNT(*) FROM _wp_undo')[0][0],
			keys: rows('PRAGMA foreign_keys')[0][0],
			stranded: this.log.stranded(),
			notRepaired: this.lines.includes('replay-actions-not-repaired'),
		});
	}
}

export default {
	async fetch(request, env) {
		const name = new URL(request.url).pathname.split('/')[2];
		return env.DB.get(env.DB.idFromName(name)).fetch(request);
	},
};
