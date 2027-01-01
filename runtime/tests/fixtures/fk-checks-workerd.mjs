// The object of tests/fk-checks-workerd-test.cjs (pagefeather#5194). It runs the statements of a request through the
// real db-bridge.mjs and undo-log.mjs, as php-message.mjs and php-request.mjs do, and recovers at its start as
// PhpRuntime does.
import { DurableObject } from 'cloudflare:workers';
import { createUndoLog } from '../../undo-log.mjs';
import { resettable, resetIfForeignKeysOff, txnRecover, txnOp, txnEnd, undoOnceMore, sqlStatement, sqlChecksOff, sqlList } from '../../index/db-bridge.mjs';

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
			sync: async () => {
				this.syncs++;
				await ctx.storage.sync();
				const hook = this.onSync;
				if (!hook) return;
				this.onSync = null;
				await hook();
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

	// The frame rollback of php-request.mjs, and of cron.mjs.
	async rollback(options) {
		let out = undoOnceMore(this.sql, this.storage, (retry) => this.log.rollbackFrame(this.sql, this.storage, { ...options, retry }));
		if (out?.then) out = await out;
		return out;
	}

	// As abandonRun (index.js): the lock ends the run, which has no retry.
	abandon() {
		try { this.log.rollbackFrame(this.sql, this.storage, { ended: true }); } catch { /* a refused undo strands */ }
		resetIfForeignKeysOff(this.storage);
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
			else if (step.arm) {
				try { this.log.arm(this.sql, step.arm, this.storage); } catch (e) { replies.push({ ok: false, error: e.message }); }
			} else if (step.end) await txnEnd(this.sql, this.storage, () => this.log, {});
			else if (step.die) dieAt.set(id, new RegExp(step.die));
			else if (step.abort) this.ctx.abort('the isolate died');
			else if (step.point) this.log.commitPoint(this.sql, step.point);
			else if (step.unreachable) replies.push({ ok: true, unreachable: this.log.unreachable(this.sql) });
			else if (step.txn) replies.push((await txnOp(this.sql, this.storage, step.txn, () => this.log)) ?? { ok: true, ended: true });
			else if (step.fail === 'ended') this.abandon();
			else if (step.fail) replies.push({ ok: true, out: !!(await this.rollback({ keepOnFailure: step.fail === 'keep' })) });
			// While the next wait for the storage is out: the lock ends the run, and the next run recovers and writes.
			else if (step.endInWait) {
				this.onSync = async () => {
					this.abandon();
					await this.recover();
					this.log.arm(this.sql, 'req-2', this.storage);
					await this.send(step.endInWait);
				};
			}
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
