import { connect } from 'cloudflare:sockets';
import { LeanMysql } from '../../runtime/mysql-lean.js';
import durable from './durable-worker.mjs';
import { mysqlRelay } from './mysql-bridge.mjs';

const encoder = new TextEncoder();

export default {
  scheduled: durable.scheduled,
  async fetch(request, env) {
    const result = await mysqlRelay(request, {
      open: () => LeanMysql.connect(env.MYSQL, connect),
      authenticate(value) {
        if (!env.PF_DURABLE_SECRET) return false;
        const supplied = encoder.encode(value);
        const expected = encoder.encode('Bearer ' + env.PF_DURABLE_SECRET);
        return supplied.length === expected.length && crypto.subtle.timingSafeEqual(supplied, expected);
      },
      transactions: env.PF_MYSQL_TRANSACTION_FIXTURE === '1',
    });
    return result ?? (env.FIXTURE_DB ? durable.fetch(request, env)
      : new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } }));
  },
};
