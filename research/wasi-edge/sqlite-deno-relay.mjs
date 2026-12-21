// One database file on persistent storage per site. The bridge owns all SQL.
import { timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import worker from './durable-worker.mjs';

export function openRelay(path, secret) {
  if (!path || path === ':memory:' || !/^[a-f0-9]{64}$/.test(secret ?? '')) {
    throw new Error('Supply a persistent SQLite path and private bridge secret');
  }
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS fixture (id INTEGER PRIMARY KEY, snapshot TEXT NOT NULL, revision INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS site_asset (digest TEXT PRIMARY KEY, content BLOB NOT NULL) STRICT;`);
    db.exec(readFileSync(new URL('./site-login-budget.sql', import.meta.url), 'utf8'));
  } catch (error) {
    db.close();
    throw error;
  }

  function prepare(sql, ...args) {
    const statement = db.prepare(sql);
    return {
      bind: (...values) => prepare(sql, ...values),
      first: () => statement.get(...args) ?? null,
      execute: () => ({ results: statement.all(...args) }),
    };
  }

  function batch(statements) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map(statement => statement.execute());
      db.exec('COMMIT');
      return results;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const env = { PF_DURABLE_SECRET: secret, FIXTURE_DB: { prepare, batch } };
  return {
    fetch(request) {
      // This relay has no scheduler. Only expose the site storage API.
      const path = new URL(request.url).pathname;
      if (!/^\/fixture(?:\/login-budget|\/(?:commit|asset)\/[a-f0-9]{64})?$/.test(path)) {
        return new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
      }
      return worker.fetch(request, env, undefined, timingSafeEqual);
    },
    close: () => db.close(),
  };
}

if (import.meta.main) {
  const relay = openRelay(Deno.env.get('PF_SQLITE_PATH'), Deno.env.get('PF_DURABLE_SECRET'));
  Deno.serve({ hostname: '127.0.0.1', onError: () => new Response(null, { status: 500 }) }, relay.fetch);
}
