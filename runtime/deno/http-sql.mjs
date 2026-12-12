import { quoteId } from '../index/pure.mjs';
import { parseMessage } from '../runtime-guards.mjs';
import { createSchemaPrefetch } from './schema-prefetch.mjs';

const close = { type: 'close' };
const execute = (sql, args = []) => ({ type: 'execute', stmt: { sql, args } });
const transactionSql = new Map([
	['commit', 'COMMIT'], ['ddl', 'COMMIT'], ['rollback', 'ROLLBACK'],
	['savepoint', 'SAVEPOINT'], ['rollback_to', 'ROLLBACK TO'], ['release', 'RELEASE'],
]);

function argument(value) {
	if (value === null) return { type: 'null' };
	if (typeof value === 'boolean') return { type: 'integer', value: value ? '1' : '0' };
	if (typeof value === 'number' && Number.isFinite(value)) {
		return Number.isSafeInteger(value) ? { type: 'integer', value: String(value) } : { type: 'float', value };
	}
	if (typeof value === 'string') return { type: 'text', value };
	if (typeof value?.$b === 'string') return { type: 'blob', base64: value.$b };
	throw new Error('Unsupported SQL parameter');
}

function sqlReply(result) {
	let blob = false;
	const rows = result.rows.map((row) => row.map((cell) => {
		switch (cell.type) {
			case 'null': return null;
			case 'integer': {
				const number = Number(cell.value);
				return Number.isSafeInteger(number) ? number : cell.value;
			}
			case 'float':
			case 'text': return cell.value;
			case 'blob':
				blob = true;
				return { $b: cell.base64 };
			default: throw new Error('Unsupported SQL result type');
		}
	}));
	return {
		ok: true, rows, columns: result.cols.map((column) => column.name), blob,
		changes: result.affected_row_count, last_row_id: result.last_insert_rowid ?? 0,
	};
}

export function connectLocalHttpSql(endpoint, fetcher = fetch, { prefetchSchema = false, token } = {}) {
	const url = new URL(endpoint);
	if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/v2/pipeline' ||
		url.username || url.password || url.search || url.hash) {
		throw new Error('The local SQL endpoint must be http://127.0.0.1:<port>/v2/pipeline');
	}

	const headers = { 'content-type': 'application/json' };
	if (token) headers.authorization = 'Bearer ' + token;
	let baton = null;
	let transactionOpen = false;
	let failure = null;
	let calls = 0;

	async function pipeline(requests, closing = false, optionalStatements = false) {
		let payload;
		try {
			calls++;
			const response = await fetcher(url, {
				method: 'POST', headers, redirect: 'error',
				body: JSON.stringify({ baton, requests }), signal: AbortSignal.timeout(5000),
			});
			if (!response.ok) throw new Error('SQL endpoint returned HTTP ' + response.status);
			payload = await response.json();
			if (typeof payload.baton !== 'string' && payload.baton !== null) throw new Error('Invalid SQL session');
			if (payload.baton === '') throw new Error('Invalid SQL session');
			baton = payload.baton;
			if ((!closing && baton === null) || (closing && baton !== null)) {
				throw new Error('Unexpected SQL session state');
			}
			if (payload.base_url != null && new URL(payload.base_url).origin !== url.origin) {
				throw new Error('SQL endpoint attempted to move the session to another origin');
			}
			if (!Array.isArray(payload.results) || payload.results.length !== requests.length ||
				payload.results.some((result, index) => result?.type !== 'error' &&
					(result?.type !== 'ok' || result.response?.type !== requests[index].type))) {
				throw new Error('Invalid SQL pipeline response');
			}
		} catch (error) {
			failure ||= error;
			throw error;
		}
		return payload.results.map((result) => {
			if (result.type !== 'ok') {
				if (optionalStatements) return null;
				throw new Error(result.error?.message || 'SQL statement failed');
			}
			return result.response.result;
		});
	}

	async function closeSession() {
		try {
			await pipeline(transactionOpen ? [execute('ROLLBACK'), close] : [close], true);
		} catch (error) {
			if (baton) {
				try {
					await pipeline([close], true);
				} catch {
					// Preserve the original failure even when cleanup also fails.
				}
			}
			throw error;
		}
	}

	const schema = prefetchSchema ? createSchemaPrefetch(
		(statements) => pipeline(statements.map(([sql, params]) => execute(sql, params.map(argument))), false, true)
	) : null;

	async function transaction({ op, name }) {
		schema?.invalidate();
		if (op === 'begin') {
			if (transactionOpen) {
				await pipeline([execute('COMMIT')]);
				transactionOpen = false;
			}
			await pipeline([execute('BEGIN IMMEDIATE')]);
			transactionOpen = true;
			return;
		}
		const sql = transactionSql.get(op);
		if (!sql) throw new Error('Unknown transaction operation');
		if (!transactionOpen) return;
		if (op === 'savepoint' || op === 'rollback_to' || op === 'release') {
			if (typeof name !== 'string' || !/^\w+$/.test(name)) throw new Error('Invalid savepoint name');
			await pipeline([execute(sql + ' ' + quoteId(name))]);
			return;
		}
		await pipeline([execute(sql)]);
		transactionOpen = false;
	}

	return {
		async message(raw, localMessage) {
			const parsed = parseMessage(raw);
			if (!parsed.ok) return JSON.stringify(parsed);
			const m = parsed.m;
			if (m.r2) return localMessage(raw);
			if (m.report) return '{}';
			try {
				if (failure) throw failure;
				if (m.txn) {
					try {
						await transaction(m.txn);
					} catch (error) {
						failure ||= error;
						throw error;
					}
					return '{"ok":true}';
				}
				if (m.dbSize) {
					const [size] = await pipeline([execute('SELECT page_count * page_size FROM pragma_page_count(), pragma_page_size()')]);
					return JSON.stringify({ ok: true, bytes: Number(size.rows[0][0].value) });
				}
				if (typeof m.sql === 'string') {
					const params = m.params ?? [];
					if (schema) {
						const sql = m.sql.trim().replace(/\s+/g, ' ');
						schema.beforeStatement(sql);
						const prefetched = await schema.read(sql, params);
						if (prefetched) return JSON.stringify(sqlReply(prefetched));
					}
					const [result] = await pipeline([execute(m.sql, params.map(argument))]);
					return JSON.stringify(sqlReply(result));
				}
				return localMessage(raw);
			} catch (error) {
				return JSON.stringify({ ok: false, error: error.message });
			}
		},
		async endRequest() {
			try {
				if (baton) await closeSession();
				if (failure) throw failure;
				return calls;
			} finally {
				baton = null;
				transactionOpen = false;
				failure = null;
				calls = 0;
				schema?.reset();
			}
		},
	};
}
