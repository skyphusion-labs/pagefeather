// The D1 driver. It takes the binding as an argument, so only the Cloudflare
// host file names a binding (N10). It never uses the Sessions API, because D1
// then sends each query to the primary (N5).
import { StoreError, WORK, checkStatement, failureKind, gated } from './store-driver.mjs';

// On, because the live race test passed on D1 (N8):
// https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7938120804
// If that result no longer holds for this driver, set it to false.
export const D1_WRITES_ENABLED = true;

export const d1Driver = binding => gated(ungatedD1Driver(binding), D1_WRITES_ENABLED);

// A call of the binding has no time limit of its own.
const TIMEOUT = 15000;
async function inTime(call, ms) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('D1 gave no reply in time')), ms); });
  try { return await Promise.race([call, late]); } finally { clearTimeout(timer); }
}

// For the race test only. A host must use d1Driver.
export function ungatedD1Driver(binding, timeout = TIMEOUT) {
  const prepare = statement => {
    const { sql, params } = checkStatement(statement);
    return binding.prepare(sql).bind(...params);
  };
  const result = reply => {
    if (reply?.success !== true || !Array.isArray(reply.results) || !Number.isSafeInteger(reply.meta?.changes)) {
      throw new Error('Invalid D1 result');
    }
    return { rows: reply.results.map(row => ({ ...row })), changes: reply.meta.changes };
  };
  return {
    work: WORK.any,
    async atomic(statements) {
      if (!Array.isArray(statements) || !statements.length) throw new StoreError('unavailable');
      let prepared;
      try { prepared = statements.map(prepare); }
      catch (cause) { throw new StoreError('unavailable', { cause }); }
      try {
        const replies = await inTime(binding.batch(prepared), timeout);
        if (replies.length !== statements.length) throw new Error('Invalid D1 result');
        return replies.map(result);
      } catch (cause) {
        throw new StoreError(failureKind(String(cause?.message)), { cause });
      }
    },
    // D1 has no read-only call: all() stores the change of a statement that
    // writes. The gate refuses such a statement by its text. If one gets past it,
    // this check of the reply stops the caller, but the change is stored then.
    async read(statement) {
      let reply;
      try { reply = await inTime(prepare(statement).all(), timeout); }
      catch (cause) { throw new StoreError('unavailable', { cause }); }
      if (reply?.meta?.changed_db !== false || reply.meta.rows_written !== 0) {
        throw new StoreError('unknown', { cause: new Error('D1 does not report this as a read') });
      }
      try { return { rows: result(reply).rows, changes: 0 }; }
      catch (cause) { throw new StoreError('unavailable', { cause }); }
    },
  };
}
