import { quoteId } from '../index/pure.mjs';
import { parseMessage } from '../runtime-guards.mjs';
import { createSchemaPrefetch } from './schema-prefetch.mjs';

const close = { type: 'close' };
const execute = (sql, args = []) => ({ type: 'execute', stmt: { sql, args } });
const foreignKeysOn = 'PRAGMA foreign_keys = ON';
const foreignKeysOff = 'PRAGMA foreign_keys = OFF';
const statementTimeoutMs = 5000;
// pagefeather#5264: one batch is a whole table change.
const batchTimeoutMs = 30000;
// php/patch-plan.py reads this text.
const unknownResult = 'pf: the result is not known';
const driverVersionSql = 'SELECT value FROM `_wp_sqlite_global_variables` WHERE name = ?';
const driverVersionKey = '_wp_sqlite_driver_version';
const sqlModeColumn = '@@SESSION.sql_mode';
const sqlModeProjection = /^SELECT '((?:[A-Z][A-Z0-9_]*(?:,[A-Z][A-Z0-9_]*)*)?)' AS `@@SESSION\.sql_mode`$/;
const foundRowsProjection = /^SELECT (0|[1-9][0-9]*) AS `FOUND_ROWS\(\)`$/;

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

export function connectLocalHttpSql(endpoint, fetcher = fetch, options = {}) {
	const url = new URL(endpoint);
	if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !isPipelineUrl(url)) {
		throw new Error('The local SQL endpoint must be http://127.0.0.1:<port>/v2/pipeline');
	}
	return connectHttpSql(url, fetcher, options);
}

export function connectBunnyHttpSql(endpoint, fetcher = fetch, options = {}) {
	const url = new URL(endpoint);
	if (url.protocol !== 'https:' || url.port || !/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(url.hostname) ||
		!isPipelineUrl(url) || !options.token) {
		throw new Error('Expected an authenticated Bunny SQL pipeline endpoint');
	}
	// Bunny routes interactive batons through the configured database URL.
	// The regional base_url can vary by caller. Keep the bearer on the
	// configured origin even when the server returns a regional URL.
	return connectHttpSql(url, fetcher, options, true);
}

function isPipelineUrl(url) {
	return url.pathname === '/v2/pipeline' && !url.username && !url.password && !url.search && !url.hash;
}

function connectHttpSql(url, fetcher, { prefetchSchema = false, prefetchDriverVersion = false, startupSchema, localSqlMode = false, localFoundRows = false, token }, bunny = false) {
	const headers = { 'content-type': 'application/json' };
	if (token) headers.authorization = 'Bearer ' + token;
	let baton = null;
	let transactionOpen = false;
	let failure = null;
	let calls = 0;
	let driverVersion = null;
	let prefetchOnStartup = false;

	async function pipeline(requests, closing = false, requiredStatements = requests.length, timeoutMs = statementTimeoutMs) {
		let payload;
		try {
			calls++;
			const response = await fetcher(url, {
				method: 'POST', headers, redirect: 'error',
				body: JSON.stringify({ baton, requests }), signal: AbortSignal.timeout(timeoutMs),
			});
			if (!response.ok) throw new Error('SQL endpoint returned HTTP ' + response.status);
			payload = await response.json();
			if (typeof payload.baton !== 'string' && payload.baton !== null) throw new Error('Invalid SQL session');
			if (payload.baton === '') throw new Error('Invalid SQL session');
			baton = payload.baton;
			if ((!closing && baton === null) || (closing && baton !== null)) {
				throw new Error('Unexpected SQL session state');
			}
			if (!bunny && payload.base_url != null && new URL(payload.base_url).origin !== url.origin) {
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
		return payload.results.map((result, index) => {
			if (result.type !== 'ok') {
				if (index >= requiredStatements) return null;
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
		(statements) => pipeline(statements.map(([sql, params]) => execute(sql, params.map(argument))), false, 0)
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

	// pagefeather#5264: the writes of one ALTER TABLE, as one Hrana batch. Each step runs only after a good step before it.
	// BEGIN and COMMIT as plain `execute` requests do not do: the requests after an error still run, and COMMIT saves them.
	async function runList({ list, turnKeysOff }) {
		schema?.invalidate();
		// As MySQL, a table change commits first. Inside a transaction, foreign keys cannot be turned off.
		try {
			await transaction({ op: 'ddl' });
		} catch (error) {
			failure ||= error;
			throw error;
		}
		const steps = [];
		const ok = (step) => ({ type: 'ok', step });
		const add = (sql, args = [], condition) => steps.push({ stmt: { sql, args }, ...(condition && { condition }) });
		if (turnKeysOff) add(foreignKeysOff);
		const begin = steps.length;
		add('BEGIN IMMEDIATE', [], turnKeysOff ? ok(0) : undefined);
		for (const { sql, params } of list) add(sql, params.map(argument), ok(steps.length - 1));
		const commit = steps.length;
		add('COMMIT', [], ok(commit - 1));
		const rollback = steps.length;
		add('ROLLBACK', [], { type: 'and', conds: [ok(begin), { type: 'not', cond: ok(commit) }] });
		if (turnKeysOff) add(foreignKeysOn);

		let done;
		let errors;
		try {
			const [result] = await pipeline([{ type: 'batch', batch: { steps } }], false, 1, batchTimeoutMs);
			({ step_results: done, step_errors: errors } = result);
			if (done?.length !== steps.length || errors?.length !== steps.length) throw new Error('Invalid SQL batch response');
		} catch (error) {
			// The batch can be done, also after an HTTP error (measured). It is not sent again, and this request sends no other statement.
			failure ||= error;
			throw new Error(unknownResult + ': ' + error.message);
		}
		// A stream that can be inside the transaction, or can have the keys off, takes no further statement.
		if (errors[rollback] || (turnKeysOff && !done.at(-1))) failure ||= new Error('The SQL session could not be restored');
		if (done[commit]) return { ok: true };
		const at = errors.findIndex(Boolean);
		if (at === -1) {
			const unknown = new Error(unknownResult);
			failure ||= unknown;
			throw unknown;
		}
		const index = at - begin - 1;
		return { ok: false, error: errors[at].message, ...(index >= 0 && index < list.length && { at: index }) };
	}

	return {
		// research/bunny-edge/site.mjs tells PHP. The local bridge of Deno keeps one statement at a time.
		takesBatch: bunny,
		async batchStatements(statements) {
			const results = await pipeline(statements.map((sql) => execute(sql)));
			return results.map(sqlReply);
		},
		beginRequest(method) {
			prefetchOnStartup = startupSchema && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
		},
		async message(raw, localMessage) {
			const parsed = parseMessage(raw);
			if (!parsed.ok) return JSON.stringify(parsed);
			const m = parsed.m;
			if (m.r2) return localMessage(raw);
			if (m.report) return '{}';
			// Only the next database operation can consume this speculative read.
			const prefetchedVersion = driverVersion;
			driverVersion = null;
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
				if (bunny && m.list !== undefined) return JSON.stringify(await runList(m));
				if (typeof m.sql === 'string') {
					const params = m.params ?? [];
					if (prefetchedVersion && m.sql === driverVersionSql && params.length === 1 && params[0] === driverVersionKey) {
						return JSON.stringify(sqlReply(prefetchedVersion));
					}
					if (prefetchDriverVersion && calls === 0 && m.sql === foreignKeysOn && params.length === 0) {
						// The pinned translator reads its saved version after this PRAGMA.
						// If the version table is absent, let the original read report the error.
						const statements = prefetchOnStartup ? schema?.startupStatements(startupSchema) ?? [] : [];
						const [result, version, ...schemaResults] = await pipeline([
							execute(foreignKeysOn), execute(driverVersionSql, [argument(driverVersionKey)]),
							...statements.map(([sql, args]) => execute(sql, args.map(argument))),
						], false, 1);
						driverVersion = version;
						schema?.prime(startupSchema, schemaResults);
						return JSON.stringify(sqlReply(result));
					}
					const mode = localSqlMode && baton && params.length === 0 ? sqlModeProjection.exec(m.sql) : null;
					if (mode) {
						// The translator already resolved its session mode. This
						// projection reads only the literal supplied by the translator.
						return JSON.stringify(sqlReply({
							rows: [[argument(mode[1])]], cols: [{ name: sqlModeColumn }], affected_row_count: 0,
						}));
					}
					const count = localFoundRows && baton && params.length === 0 ? foundRowsProjection.exec(m.sql) : null;
					if (count && Number.isSafeInteger(Number(count[1]))) {
						return JSON.stringify(sqlReply({
							rows: [[argument(Number(count[1]))]], cols: [{ name: 'FOUND_ROWS()' }], affected_row_count: 0,
						}));
					}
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
				driverVersion = null;
				prefetchOnStartup = false;
				schema?.reset();
			}
		},
	};
}
