// The two hosted databases on SQLite, for the shipped drivers in a test. calls
// gets each request that a driver sends.
// A D1 binding on SQLite. It has no withSession, so a driver that calls it fails.
export function fakeD1(db, calls = []) {
  const statement = (sql, params = []) => ({ sql, params, bind: (...params) => statement(sql, params), all: async () => { calls.push('all'); return run(sql, params); } });
  const total = () => db.prepare('SELECT total_changes() AS n').get().n;
  const run = (sql, params) => {
    const prepared = db.prepare(sql), before = total();
    const results = prepared.columns().length ? prepared.all(...params) : [], changes = results.length ? 0 : Number(prepared.columns().length ? 0 : prepared.run(...params).changes);
    return { success: true, results, meta: { changes, changed_db: total() !== before, rows_written: total() - before } };
  };
  return { prepare: sql => statement(sql), async batch(list) {
    calls.push(['batch', list.map(({ sql, params }) => ({ sql, params }))]);
    db.exec('BEGIN');
    try { const replies = list.map(({ sql, params }) => run(sql, params)); db.exec('COMMIT'); return replies; }
    catch (error) { db.exec('ROLLBACK'); throw new Error('D1_ERROR: ' + error.message + ((error.errcode & 255) === 19 ? ': SQLITE_CONSTRAINT' : '')); }
  } };
}
// A database that runs the batch of the libSQL protocol, with its conditions.
export function fakePipeline(db, calls = []) {
  const holds = (condition, state) => !condition ? true : condition.type === 'ok' ? state.results[condition.step] !== null
    : condition.type === 'not' ? !holds(condition.cond, state) : condition.conds.every(c => holds(c, state));
  const value = arg => arg.type === 'null' ? null : arg.type === 'integer' ? BigInt(arg.value) : arg.value;
  const cell = v => v === null ? { type: 'null' } : typeof v === 'string' ? { type: 'text', value: v } : { type: 'integer', value: String(v) };
  return async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), init, body });
    const state = { results: [], errors: [] };
    for (const { condition, stmt } of body.requests[0].batch.steps) {
      let result = null, error = null;
      if (holds(condition, state)) {
        try {
          const prepared = db.prepare(stmt.sql), args = (stmt.args ?? []).map(value), cols = prepared.columns();
          result = cols.length ? { cols: cols.map(({ name }) => ({ name })), affected_row_count: 0,
            rows: prepared.all(...args).map(row => cols.map(({ name }) => cell(row[name]))) }
            : { cols: [], rows: [], affected_row_count: Number(prepared.run(...args).changes) };
        } catch (e) { error = { message: e.message }; }
      }
      state.results.push(result); state.errors.push(error);
    }
    return Response.json({ baton: null, results: [{ type: 'ok', response: { type: 'batch', result: { step_results: state.results, step_errors: state.errors } } },
      { type: 'ok', response: { type: 'close' } }] });
  };
}

// The HTTP calls that the shipped hosted store makes, for D1 and for Bunny Database, on one SQLite database.
export function fakeHostedFetch(db, calls = []) {
  const d1 = fakeD1(db), pipeline = fakePipeline(db);
  return async (input, init) => {
    const url = new URL(input);
    calls.push(`${init.method ?? 'GET'} ${url.hostname} ${url.pathname.split('/').at(-1)}`);
    if (url.hostname === 'api.cloudflare.com') {
      const body = JSON.parse(init.body);
      const statement = ({ sql, params }) => d1.prepare(sql).bind(...params);
      try {
        const result = body.batch ? await d1.batch(body.batch.map(statement)) : [await statement(body).all()];
        return Response.json({ success: true, result });
      } catch (error) { return Response.json({ success: false, errors: [{ message: error.message }] }, { status: 400 }); }
    }
    if (url.hostname === 'api.bunny.net') {
      return Response.json(url.pathname.endsWith('/auth/generate') ? { token: 'fixture-token' }
        : { db: { url: 'libsql://fixture.lite.bunnydb.net/' } });
    }
    return pipeline(input, init);
  };
}
