import { constants, DatabaseSync } from 'node:sqlite';
import { createDbState, createFaultState, sqlStatement } from '../index/db-bridge.mjs';
import { r2op } from '../index/r2-ops.mjs';
import { newStats, quoteId } from '../index/pure.mjs';
import { parseMessage } from '../runtime-guards.mjs';
import { sqliteMedia } from './media.mjs';

export function openDatabase(path) {
	const database = new DatabaseSync(path, { enableForeignKeyConstraints: false });
	database.exec('PRAGMA busy_timeout = 5000');
	// SQL sent by PHP must stay on this connection's database.
	database.setAuthorizer((operation) => (
		operation === constants.SQLITE_ATTACH || operation === constants.SQLITE_DETACH
			? constants.SQLITE_DENY : constants.SQLITE_OK
	));
	const db = {
		exec(sql, ...params) {
			const statement = database.prepare(sql);
			const values = params.map((value) => value instanceof ArrayBuffer ? new Uint8Array(value) : value);
			const columnNames = statement.columns().map((column) => column.name);
			if (columnNames.length) {
				statement.setReturnArrays(true);
				const rows = statement.all(...values);
				return { columnNames, rowsRead: rows.length, rowsWritten: 0, raw: () => rows.values(), toArray: () => rows };
			}
			const { changes } = statement.run(...values);
			return { columnNames, rowsRead: 0, rowsWritten: changes, raw: () => [].values(), toArray: () => [] };
		},
	};
	const state = createDbState();
	state.sqlDb = db;
	const media = sqliteMedia(database);
	const fault = createFaultState();
	let stats = newStats();

	function transaction({ op, name }) {
		if (op === 'begin') {
			if (database.isTransaction) database.exec('COMMIT');
			database.exec('BEGIN IMMEDIATE');
		} else if (database.isTransaction) {
			switch (op) {
				case 'commit':
				case 'ddl':
					database.exec('COMMIT');
					break;
				case 'rollback':
					database.exec('ROLLBACK');
					break;
				case 'savepoint':
				case 'rollback_to':
				case 'release': {
					const command = { savepoint: 'SAVEPOINT', rollback_to: 'ROLLBACK TO', release: 'RELEASE' }[op];
					if (typeof name !== 'string' || !/^\w+$/.test(name)) throw new Error('Invalid savepoint name');
					database.exec(command + ' ' + quoteId(name));
					break;
				}
				default:
					throw new Error('Unknown transaction operation');
			}
		}
		return { ok: true };
	}

	return {
		media,
		async message(raw) {
			const parsed = parseMessage(raw);
			if (!parsed.ok) return JSON.stringify(parsed);
			const m = parsed.m;
			try {
				if (m.r2) return JSON.stringify(await r2op(m.r2, { dbState: state, env: { MEDIA: media }, stats }));
				if (m.txn) return JSON.stringify(transaction(m.txn));
				if (m.dbSize) {
					const pages = database.prepare('PRAGMA page_count').get().page_count;
					const size = database.prepare('PRAGMA page_size').get().page_size;
					return JSON.stringify({ ok: true, bytes: pages * size });
				}
				if (m.report) return '{}';
				if (typeof m.sql === 'string') {
					return JSON.stringify(sqlStatement(db, m, state, fault, stats, () => {}));
				}
				return JSON.stringify({ ok: false, error: 'This PHP operation is unavailable on Deno' });
			} catch (error) {
				return JSON.stringify({ ok: false, error: error.message });
			}
		},
		endRequest() {
			if (database.isTransaction) database.exec('ROLLBACK');
			stats = newStats();
		},
		close() {
			database.close();
		},
	};
}
