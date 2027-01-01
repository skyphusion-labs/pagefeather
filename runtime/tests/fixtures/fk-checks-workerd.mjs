// The object of tests/fk-checks-workerd-test.cjs (pagefeather#5194). It runs the statements of a request through the
// real db-bridge.mjs and undo-log.mjs, as php-message.mjs does, and recovers at its start as PhpRuntime does.
import { DurableObject } from 'cloudflare:workers';
import { createUndoLog } from '../../undo-log.mjs';
import { resettable, txnRecover, sqlStatement, sqlChecksOff, sqlList } from '../../index/db-bridge.mjs';

const starts = new Map(); // object id -> objects started. The isolate stays when an object resets.
const dieAt = new Map(); // object id -> the statement at which the object stops

export class Trial extends DurableObject {
	constructor(ctx, env) {
		super(ctx, env);
		const id = String(ctx.id);
		starts.set(id, (starts.get(id) || 0) + 1);
		this.syncs = 0;
		this.sql = {
			exec: (q, ...p) => {
				const die = dieAt.get(id);
				if (die && die.test(q)) {
					dieAt.delete(id);
					ctx.abort('stopped for the test');
				}
				return ctx.storage.sql.exec(q, ...p);
			},
		};
		this.storage = {
			sql: this.sql,
			sync: () => {
				this.syncs++;
				return ctx.storage.sync();
			},
			transactionSync: (fn) => ctx.storage.transactionSync(fn),
		};
		this.log = createUndoLog({ frames: true, stats: { txnOps: 0, undoRows: 0 }, log: () => {} });
		resettable(this.storage, (why) => ctx.abort(why));
		ctx.blockConcurrencyWhile(() => this.recover());
	}

	recover() {
		return txnRecover(this.sql, this.storage, () => this.log, async () => true);
	}

	// One message of PHP.
	async send(m) {
		const dbState = { sqlDb: this.sql, sqlStorage: this.storage, undoLog: this.log };
		const stats = { calls: 0, ms: 0, log: [], rowsRead: 0, rowsWritten: 0, dbTables: {} };
		const fault = {};
		const failures = [];
		const note = (f) => failures.push(f.error);
		const args = [this.sql, m, dbState, fault, stats, note, () => false];
		let reply;
		if (m.list) reply = await sqlList(...args);
		else reply = m.keysOff ? await sqlChecksOff(...args) : sqlStatement(...args.slice(0, 6));
		return { ...reply, noted: failures.length };
	}

	async fetch(request) {
		const id = String(this.ctx.id);
		const url = new URL(request.url);
		await this.recover();
		const steps = request.method === 'POST' ? await request.json() : [];
		const replies = [];
		for (const step of steps) {
			if (step.raw) this.sql.exec(step.raw).toArray();
			else if (step.sync) await this.storage.sync();
			else if (step.arm) this.log.arm(this.sql, step.arm, this.storage);
			else if (step.end) this.log.end(this.sql, this.storage);
			else if (step.die) dieAt.set(id, new RegExp(step.die));
			else if (step.abort) this.ctx.abort('the isolate died');
			else if (step.fail) {
				if (step.fail !== 'rollback') this.log.rollbackFrame(this.sql, this.storage, { ended: step.fail === 'ended' });
				else replies.push(this.log.txnOp(this.sql, this.storage, { op: 'rollback' }));
			} else if (step.begin) this.log.txnOp(this.sql, this.storage, { op: 'begin' });
			else replies.push(await this.send(step));
		}
		const rows = (q) => [...this.sql.exec(q).raw()];
		const tables = rows("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('par', 'chi', 'lone') ORDER BY name").map((r) => r[0]);
		return Response.json({
			starts: starts.get(id),
			syncs: this.syncs,
			replies,
			keys: rows('PRAGMA foreign_keys')[0][0],
			stranded: this.log.stranded(),
			...Object.fromEntries(tables.map((t) => [t, rows(`SELECT * FROM ${t} ORDER BY 1`)])),
			url: url.pathname,
		});
	}
}

export default {
	async fetch(request, env) {
		const name = new URL(request.url).pathname.split('/')[1];
		return env.DB.get(env.DB.idFromName(name)).fetch(request);
	},
};
