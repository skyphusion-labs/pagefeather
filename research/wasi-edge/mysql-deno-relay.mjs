import { timingSafeEqual } from 'node:crypto';
import { mysqlConfig, openMysql } from '../bunny-edge/mysql.mjs';
import { mysqlRelay } from './mysql-bridge.mjs';

const encoder = new TextEncoder();

export function buildHandler(env) {
  const token = env.get('PF_DURABLE_SECRET');
  if (!/^[a-f0-9]{64}$/.test(token ?? '')) throw new Error('Supply a private MySQL relay token');
  const expected = encoder.encode('Bearer ' + token);
  const settings = mysqlConfig(env);
  return async (request) => {
    const result = await mysqlRelay(request, {
      open: () => openMysql(settings),
      authenticate(value) {
        const supplied = encoder.encode(value);
        return supplied.length === expected.length && timingSafeEqual(supplied, expected);
      },
      transactions: env.get('PF_MYSQL_TRANSACTION_FIXTURE') === '1',
    });
    return result ?? new Response(null, { status: 404, headers: { 'Cache-Control': 'private, no-store' } });
  };
}

if (import.meta.main) Deno.serve({ hostname: '127.0.0.1' }, buildHandler(Deno.env));
