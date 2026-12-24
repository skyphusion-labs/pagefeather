// The Bunny Database driver. Each method is one HTTP request with one batch of
// the libSQL remote protocol: BEGIN, the statements, then COMMIT or ROLLBACK.
// A step runs only if the step before it succeeded.
import { StoreError, WORK, checkStatement, failureKind, gated } from './store-driver.mjs';

// On, because the live race test passed on Bunny Database (N8):
// https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7941832715
// If that result no longer holds for this driver, set it to false.
export const BUNNY_WRITES_ENABLED = true;

export const bunnyDriver = config => gated(ungatedBunnyDriver(config), BUNNY_WRITES_ENABLED);

const TIMEOUT = 15000;
const ok = step => ({ type: 'ok', step });
const encode = value => value === null ? { type: 'null' }
  : typeof value === 'string' ? { type: 'text', value } : { type: 'integer', value: String(value) };
function decode(cell) {
  if (cell?.type === 'null') return null;
  if (cell?.type === 'text' && typeof cell.value === 'string') return cell.value;
  const value = cell?.type === 'integer' ? Number(cell.value) : NaN;
  if (!Number.isSafeInteger(value)) throw new Error('Invalid SQL value');
  return value;
}
function decodeResult(result) {
  if (!Array.isArray(result?.cols) || !Array.isArray(result.rows) || !Number.isSafeInteger(result.affected_row_count)) {
    throw new Error('Invalid SQL result');
  }
  return {
    rows: result.rows.map(row => Object.fromEntries(result.cols.map((col, i) => [col.name, decode(row[i])]))),
    changes: result.cols.length ? 0 : result.affected_row_count,
  };
}

// For the race test only. A host must use bunnyDriver.
export function ungatedBunnyDriver({ endpoint, token, fetcher = fetch, timeout = TIMEOUT }) {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/v2/pipeline' ||
      !/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(url.hostname) || !token) {
    throw new Error('Invalid Bunny database configuration');
  }
  // begin and end are the control statements. Resolves to the step results and errors.
  async function transaction(begin, statements, end) {
    const steps = [{ stmt: { sql: begin } }];
    for (const { sql, params } of statements) {
      steps.push({ condition: ok(steps.length - 1), stmt: { sql, args: params.map(encode) } });
    }
    const last = steps.length;
    steps.push({ condition: ok(last - 1), stmt: { sql: end } });
    if (end === 'COMMIT') {
      steps.push({ condition: { type: 'and', conds: [ok(0), { type: 'not', cond: ok(last) }] }, stmt: { sql: 'ROLLBACK' } });
    }
    const response = await fetcher(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeout),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ baton: null, requests: [{ type: 'batch', batch: { steps } }, { type: 'close' }] }),
    });
    // The server checks the token before it runs SQL.
    if (response.status === 401 || response.status === 403) throw new StoreError('unavailable');
    if (!response.ok) throw new Error('Database unavailable');
    const data = await response.json();
    const batch = data.results?.[0]?.type === 'ok' && data.results[0].response?.type === 'batch'
      ? data.results[0].response.result : null;
    const { step_results: results, step_errors: errors } = batch ?? {};
    if (results?.length !== steps.length || errors?.length !== steps.length) throw new Error('Invalid SQL result');
    return { results, errors, last };
  }
  return {
    // A primary that fails can lose a confirmed write, so the store takes only the
    // test change here. Another value needs a new threat model (N9).
    work: WORK.testChange,
    async atomic(statements) {
      if (!Array.isArray(statements) || !statements.length) throw new StoreError('unavailable');
      statements.forEach(checkStatement);
      try {
        const { results, errors, last } = await transaction('BEGIN IMMEDIATE', statements, 'COMMIT');
        if (results[last]) return results.slice(1, last).map(decodeResult);
        // COMMIT ran and failed: its effect is not known.
        if (errors[last]) throw new Error('Commit failed');
        const cause = errors.find(Boolean);
        if (!cause) throw new Error('Invalid SQL result');
        // COMMIT did not run, so this request stored nothing.
        throw new StoreError(failureKind('constraint ' + cause.message), { cause });
      } catch (cause) {
        throw cause instanceof StoreError ? cause : new StoreError('unknown', { cause });
      }
    },
    // An explicit transaction goes to the primary (N5). The ROLLBACK means that
    // a read can never store a change.
    async read(statement) {
      checkStatement(statement);
      try {
        const { results, last } = await transaction('BEGIN', [statement], 'ROLLBACK');
        if (!results[1] || !results[last]) throw new Error('Read failed');
        return { rows: decodeResult(results[1]).rows, changes: 0 };
      } catch (cause) {
        throw cause instanceof StoreError ? cause : new StoreError('unavailable', { cause });
      }
    },
  };
}
