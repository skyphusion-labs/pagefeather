import { connect } from 'cloudflare:sockets';
import { LeanMysql } from '../../runtime/mysql-lean.js';
import durable, { readLimitedBody } from './durable-worker.mjs';
import { updateFixturePost } from './mysql-transaction.mjs';

const headers = { 'Cache-Control': 'private, no-store' };
const decoder = new TextDecoder();

function resultRows(result) {
  const binary = result.columns.map(column => column.characterSet === 63);
  return result.rows.map(row => row.map((value, index) => {
    if (value === null) return null;
    if (binary[index]) return { $b: value.toBase64() };
    return decoder.decode(value);
  }));
}

// The bridge serves the fixture homepage and fixed transaction endpoint.
function fixtureSelect(sql, limit) {
  if (typeof sql !== 'string' || sql.length > limit || !/^\s*SELECT\s/i.test(sql)
    || /[\\\x00]/.test(sql)) return false;
  // Mask quoted values, but keep non-ASCII identifiers visible to the guard.
  // A double-quoted identifier may be callable under ANSI_QUOTES.
  const nonAscii = /[^\x00-\x7f]/;
  const tokens = sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`/g, (quoted, offset) => {
    const callable = quoted[0] !== "'" && /^\s*\(/.test(sql.slice(offset + quoted.length));
    if ((quoted[0] === '`' || callable) && nonAscii.test(quoted)) return quoted;
    if (!callable) return ' ';
    // Keep the recovered name separate from any adjacent SQL token.
    return ` ${quoted.slice(1, -1).replace(/[^a-zA-Z0-9_$]/g, ' ')} `;
  });
  return !nonAscii.test(tokens) && !/[;'"\x60]|\/\*|--|#|\b(?:SLEEP|BENCHMARK|GET_LOCK|RELEASE_LOCK|RELEASE_ALL_LOCKS|LOAD_FILE|SOURCE_POS_WAIT|MASTER_POS_WAIT|WAIT_FOR_EXECUTED_GTID_SET|WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS)\b|\b(?:INTO|FOR\s+(?:UPDATE|SHARE)|LOCK\s+IN)\b|:=/i.test(tokens);
}

async function fixtureReadBatch(reads, config) {
  if (!Array.isArray(reads) || !reads.length || reads.length > 32
    || reads.some(sql => !fixtureSelect(sql, 4096))
    || /^\s*SELECT\s+FOUND_ROWS\(/i.test(reads[0])) {
    return new Response(null, { status: 400, headers });
  }
  // This experiment uses a quiescent fixture. Each group has a separate snapshot.
  const groups = Array.from({ length: 4 }, () => []);
  let group = -1;
  for (const [index, sql] of reads.entries()) {
    if (!/^\s*SELECT\s+FOUND_ROWS\(\)/i.test(sql)) group = (group + 1) % groups.length;
    groups[group].push([index, sql]);
  }
  try {
    const items = [];
    await Promise.all(groups.filter(group => group.length).map(async group => {
      const connection = await LeanMysql.connect(config, connect);
      try {
        await connection.query('START TRANSACTION READ ONLY');
        for (const [index, sql] of group) {
          const hinted = sql.replace(/^(\s*SELECT)\s/i, "$1 /*+ MAX_EXECUTION_TIME(500) SET_VAR(sql_mode='NO_ENGINE_SUBSTITUTION') */ ");
          const result = await connection.query(hinted);
          items[index] = {
            ok: true,
            columns: result.columns.map(column => column.name),
            rows: resultRows(result),
          };
        }
        await connection.query('COMMIT');
      } finally {
        connection.destroy();
      }
    }));
    const payload = JSON.stringify(items);
    if (new TextEncoder().encode(payload).length > 240 * 1024) return new Response(null, { status: 413, headers });
    return new Response(payload, { headers: { ...headers, 'Content-Type': 'application/json' } });
  } catch (error) {
    return Response.json({ ok: false, errno: Number(error?.errno) || 2000 }, { headers });
  }
}

export default {
  scheduled: durable.scheduled,
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    const transaction = path === '/fixture/mysql/transaction';
    if (transaction && env.PF_MYSQL_TRANSACTION_FIXTURE !== '1') {
      return new Response(null, { status: 404, headers });
    }
    if (path !== '/fixture/mysql' && !transaction) {
      return env.FIXTURE_DB ? durable.fetch(request, env) : new Response(null, { status: 404, headers });
    }
    if (request.method !== 'POST') {
      return new Response(null, { status: 404, headers });
    }
    const claimed = new TextEncoder().encode(request.headers.get('Authorization') || '');
    const expected = new TextEncoder().encode('Bearer ' + env.PF_DURABLE_SECRET);
    if (!env.PF_DURABLE_SECRET || claimed.length !== expected.length || !crypto.subtle.timingSafeEqual(claimed, expected)) {
      return new Response(null, { status: 404, headers });
    }

    // The WASI bridge caps the entire JSON request at 64 KiB.
    const body = await readLimitedBody(request, 64 * 1024);
    if (!body) {
      return new Response(null, { status: 413, headers });
    }
    let input;
    try {
      input = JSON.parse(decoder.decode(body));
    } catch {
      return Response.json({ ok: false, error: 'Invalid query request' }, { status: 400, headers });
    }
    if (transaction) {
      const { result, status } = await updateFixturePost(input, () => LeanMysql.connect(env.MYSQL, connect));
      return Response.json(result, { status, headers });
    }
    if (Object.hasOwn(input ?? {}, 'readBatch')) {
      return fixtureReadBatch(input.readBatch, env.MYSQL);
    }
    const sql = input?.mysql;
    if (!fixtureSelect(sql, 65536)) {
      return Response.json({ ok: false, error: 'Only fixture reads are accepted on this route' }, { status: 400, headers });
    }

    let connection;
    try {
      connection = await LeanMysql.connect(env.MYSQL, connect);
      const result = await connection.query(sql.replace(/^(\s*SELECT)\s/i, "$1 /*+ MAX_EXECUTION_TIME(500) */ "));
      if (result.kind === 'ok') {
        return Response.json({ ok: true, affected: result.affectedRows, insert_id: result.insertId }, { headers });
      }
      const columns = result.columns.map(column => column.name);
      const rows = resultRows(result);
      const payload = JSON.stringify({ ok: true, columns, rows });
      if (new TextEncoder().encode(payload).length > 240 * 1024) {
        return Response.json({ ok: false, error: 'MySQL reply exceeds the fixture limit' }, { headers });
      }
      return new Response(payload, { headers: { ...headers, 'Content-Type': 'application/json' } });
    } catch (error) {
      return Response.json({ ok: false, error: 'MySQL query failed', errno: Number(error?.errno) || 2000 }, { headers });
    } finally {
      connection?.destroy();
    }
  },
};
