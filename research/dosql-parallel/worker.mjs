// Test harness for one synthetic WordPress site. No user-provided requests reach PHP or SQL.
import { PhpRuntime } from '../../runtime/index.js';
import { sqlRun } from '../../runtime/index/db-bridge.mjs';
import { newStats, sqlParams } from '../../runtime/index/pure.mjs';
import { createUndoLog } from '../../runtime/undo-log.mjs';

const quote = name => '"' + name.replaceAll('"', '""') + '"';

export class Probe extends PhpRuntime {
  // The primary is quiescent throughout the reader tests. Copy only the fixture's
  // tables and indexes. Each reader gets its own storage and its own PHP isolate.
  snapshot() {
    const db = this.ctx.storage.sql;
    return db.exec("SELECT type,name,sql FROM sqlite_master WHERE type IN ('table','index') AND sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '__miniflare_*' AND name NOT GLOB '_cf_*' AND name NOT GLOB '_wp_undo*' ORDER BY type DESC").toArray()
      .map(({ type, name, sql }) => ({ name, sql, rows: type === 'table' ? [...db.exec('SELECT * FROM ' + quote(name)).raw()] : [] }));
  }

  read(m) {
    const storage = this.ctx.storage;
    return storage.transactionSync(() => {
      const { reply, rowsWritten } = sqlRun(storage.sql, m, sqlParams(m.params), {}, newStats());
      if (rowsWritten) throw new Error('read changed storage');
      return reply;
    });
  }

  rollback() {
    const storage = this.ctx.storage;
    const db = storage.sql;
    const log = createUndoLog({ stats: newStats() });
    const title = () => db.exec('SELECT post_title FROM wp_posts WHERE ID=1').one().post_title;
    const before = title();
    const begin = log.txnOp(db, storage, { op: 'begin' });
    if (!begin.ok) throw new Error(begin.error);
    db.exec("UPDATE wp_posts SET post_title='temporary' WHERE ID=1");
    const during = title();
    const result = log.txnOp(db, storage, { op: 'rollback' });
    return { before, during, after: title(), undone: result.undone };
  }

  // One controlled write shape only. Keep its after-image and version in
  // the same SQLite transaction as the update, including on each reader.
  apply(change, abort = false) {
    const storage = this.ctx.storage;
    return storage.transactionSync(() => {
      const previous = storage.kv.get('post')?.version ?? 0;
      if (change.version !== previous + 1) throw new Error('version gap');
      storage.sql.exec('UPDATE wp_posts SET post_title=? WHERE ID=1', change.title);
      if (storage.sql.exec('SELECT changes() AS n').one().n !== 1) throw new Error('missing post');
      storage.kv.put('post', change);
      if (abort) throw new Error('abort after publication');
      return change;
    });
  }

  latest() {
    return this.ctx.storage.kv.get('post') ?? { version: 0 };
  }

  async test(action) {
    const home = action.endsWith('-home');
    if (home) action = action.slice(0, -5);
    const primary = this.env.PRIMARY.getByName('php-0');
    if (action === 'abort' || action === 'gap' || action === 'reject') {
      try {
        if (action === 'reject') this.read({ sql: "UPDATE wp_posts SET post_title='bad' WHERE ID=1" });
        else this.apply({ version: action === 'gap' ? 2 : 1, title: 'bad' }, action === 'abort');
      } catch (error) {
        return { reason: error.message, version: this.latest().version,
          title: this.ctx.storage.sql.exec('SELECT post_title FROM wp_posts WHERE ID=1').one().post_title };
      }
      throw new Error('negative control failed');
    }
    if (action === 'commit') return this.apply({ title: 'Committed', version: 1 });
    if (action === 'local' || action === 'sync') {
      const latest = await primary.latest();
      if (this.latest().version !== latest.version) {
        if (action === 'local') return { refused: true };
        this.apply(latest);
      }
    }
    if (action === 'rollback') return this.rollback();
    if (action === 'copy') {
      const tables = await primary.snapshot();
      const db = this.ctx.storage.sql;
      this.ctx.storage.transactionSync(() => {
        for (const { name, sql, rows } of tables) {
          db.exec(sql);
          for (const row of rows) db.exec('INSERT INTO ' + quote(name) + ' VALUES (' + row.map(() => '?').join(',') + ')', ...row);
        }
      });
      return { copied: tables.length };
    }
    if (!['warm', 'install', 'local', 'rpc', 'sync'].includes(action)) throw new Error('unknown experiment');
    const install = action === 'install';
    const counts = { queries: 0, remote: 0, writes: 0 };
    if (['rpc', 'local', 'sync'].includes(action)) {
      globalThis.readers ??= new WeakMap();
      globalThis.readers.set(this.ctx.storage.sql, async m => {
        if (++counts.queries === 1) {
          const gate = await this.env.BARRIER.fetch('https://gate.invalid/' + this.env.ROLE);
          if (!gate.ok) throw new Error('overlap check failed');
        }
        if (!/^\s*(SELECT\b|PRAGMA\s+(foreign_keys|table_info|index_list|index_info)\b)/i.test(m.sql)) {
          counts.writes++;
          return { ok: false, error: 'read-only fixture' };
        }
        if (action !== 'rpc') return this.read(m);
        counts.remote++;
        return primary.read(m);
      });
    }
    try {
      const response = await super.fetch(new Request('https://site.invalid' + (install ? '/_install' : home ? '/' : '/wp-json/wp/v2/posts/1'), {
        headers: { 'x-wp-public-origin': this.env.SITE_ORIGIN, 'x-spike-token': this.env.SPIKE_TOKEN,
          'x-admin-password': crypto.randomUUID() }
      }));
      const result = await response.text();
      if (response.status !== 200) throw new Error(response.status + ' ' + result.slice(0, 200));
      if (install) return { installed: JSON.parse(result).out.includes('"installed":true') };
      if (home) return { html: result.includes('<html') && result.includes('wp-block-post-title'), original: result.includes('Hello world!'), changed: result.includes('Committed'), ...counts };
      const post = JSON.parse(result);
      return { title: post.title.rendered, id: post.id, body: post.content.rendered, ...counts };
    } finally {
      globalThis.readers?.delete(this.ctx.storage.sql);
    }
  }
}

export default {
  async fetch(req, env) {
    if (req.headers.get('x-spike-token') !== env.SPIKE_TOKEN) return new Response(null, { status: 403 });
    return Response.json(await env.PHP_RUNTIME.getByName('php-0').test(new URL(req.url).pathname.slice(1)));
  }
};
