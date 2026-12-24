// Connect a process to one target and count the rows that it writes.
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ungatedBunnyDriver } from '../bunny-driver.mjs';
import { sqliteDriver } from '../sqlite.mjs';
import { StoreError, WORK, checkStatement } from '../store-driver.mjs';
import { callStore, MARK } from './call.mjs';
import { answerOrLost, failure, NoReply, NOT_OURS, request, watched } from './noreply.mjs';

// The database rows that one changed row costs: the row and one entry for each
// index of its table. Used when a reply does not give the rows that it wrote.
const MOST_ENTRIES = 7;
let entries;
export function rowsOf(sql, changes) {
  if (!changes || !/^\s*(?:INSERT|REPLACE|UPDATE|DELETE)\b/i.test(sql)) return 0;
  if (!entries) {
    const db = new DatabaseSync(':memory:');
    db.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
    entries = new Map(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      .map(({ name }) => [name, 1 + db.prepare('PRAGMA index_list(' + name + ')').all().length]));
    db.close();
  }
  const table = /^\s*(?:INSERT INTO|UPDATE|DELETE FROM)\s+(\w+)/i.exec(sql)?.[1];
  return changes * (entries.get(table) ?? MOST_ENTRIES);
}
// Counted for a request that failed, because its rows are not reported.
export const FAILED_REQUEST_ROWS = 30;

// target: { kind: 'sqlite', path } | { kind: 'worker', url, key }
//   | { kind: 'bunny', endpoint, token, local }  local is a loopback URL for the offline test.
export function connect(target) {
  let written = 0, requests = 0, driver;
  const counted = driver => ({ work: driver.work, ...Object.fromEntries(['atomic', 'read'].map(name => [name, async input => {
    requests++;
    try { return await driver[name](input); }
    catch (error) { written += FAILED_REQUEST_ROWS; throw error; }
  }])) });
  const usage = () => ({ written, requests });
  // The failures of the store calls since the last take(). A reply that the test drops is not one.
  let failures = [];
  const sink = found => { if (found && !lose) failures.push(found); };
  const take = () => { const list = failures; failures = []; return list; };
  let lose = false;
  // Drop one reply after the database stored the write.
  const call = async body => {
    lose = body.lose === true;
    try { return await callStore(watched(driver, sink), body); } finally { lose = false; }
  };

  if (target.kind === 'sqlite') {
    const db = new DatabaseSync(target.path);
    const inner = sqliteDriver(db);
    driver = counted({ work: inner.work, read: inner.read, async atomic(statements) {
      const results = await inner.atomic(statements);
      results.forEach(({ changes }, i) => { written += rowsOf(statements[i].sql, changes); });
      if (lose) throw new StoreError('unknown');
      return results;
    } });
    return { driver, call, usage, take, close: () => db.close() };
  }

  if (target.kind === 'worker') {
    const send = async (op, body) => {
      let reply, ms;
      try {
        const response = await request(target.url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
          headers: { authorization: 'Bearer ' + target.key, 'content-type': 'application/json' },
          body: JSON.stringify({ op, body }) });
        const ours = response.headers.get(MARK) === '1';
        // Late 404s without our Worker were seen in live runs, after the readiness check had passed. Such a
        // request did not reach the Worker, so nothing was stored, and no rule was tested.
        if (response.status === 404 && !ours) throw new NoReply(NOT_OURS, response.ms);
        if (!response.ok) throw new Error('Worker status ' + response.status + (ours ? '' : ', not from the test Worker'));
        reply = JSON.parse(response.text);
        ms = response.ms;
      } catch (cause) { throw new StoreError('unknown', { cause }); }
      written += reply.written;
      if (!body?.lose) for (const message of reply.causes ?? []) sink(failure(answerOrLost(message, ms)));
      if (!reply.ok) throw new StoreError(reply.kind, { cause: answerOrLost(reply.message, ms) });
      return reply.value;
    };
    driver = counted({
      work: WORK.any,
      // Check here too: JSON would turn a bad parameter into null.
      atomic: async statements => send('atomic', statements.map(checkStatement)),
      read: async statement => send('read', checkStatement(statement)),
    });
    const call = async body => {
      requests++;
      try { return await send('store', body); } catch (error) { if (!body.lose) sink(failure(error)); throw error; }
    };
    return { driver, call, info: () => send('info'), usage, take, close() {} };
  }

  if (target.kind !== 'bunny') throw new Error('Unknown target');
  // The driver keeps its rule for the endpoint. Only this fetcher knows the loopback address.
  const fetcher = async (url, options) => {
    const response = await request(target.local ?? url, options), { text } = response;
    if (response.ok) {
      const { steps } = JSON.parse(options.body).requests[0].batch;
      (JSON.parse(text).results[0]?.response?.result?.step_results ?? []).forEach((result, i) => {
        written += result?.rows_written ?? rowsOf(steps[i].stmt.sql, result?.affected_row_count);
      });
    }
    if (lose && JSON.parse(text).results[0].response.result.step_results.at(-2)) throw new Error('The test dropped this reply');
    return new Response(text, { status: response.status });
  };
  driver = counted(ungatedBunnyDriver({ ...target, fetcher }));
  return {
    driver, call, usage, take, close() {},
    // A read with no transaction. A replica can answer it. It shows whether the
    // stale read test could see a stale answer at all.
    async plain(sql, value) {
      const response = await request(target.local ?? target.endpoint, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
        headers: { authorization: 'Bearer ' + target.token, 'content-type': 'application/json' },
        body: JSON.stringify({ baton: null, requests: [{ type: 'execute', stmt: { sql, args: [{ type: 'text', value }] } }, { type: 'close' }] }) });
      return JSON.parse(response.text).results[0].response.result.rows.length;
    },
  };
}
