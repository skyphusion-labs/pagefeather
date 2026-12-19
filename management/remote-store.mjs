import { authStore } from './sql-store.mjs';

export function d1Store({ account, database, token, fetcher = fetch }) {
  if (!/^[a-f0-9]{32}$/i.test(account) || !/^[a-f0-9-]{36}$/i.test(database) || !token) {
    throw new Error('Invalid D1 configuration');
  }
  const url = 'https://api.cloudflare.com/client/v4/accounts/' + account + '/d1/database/' + database + '/query';
  return authStore(async (sql, params) => {
    const response = await fetcher(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ sql, params }),
    });
    if (!response.ok) throw new Error('Database unavailable');
    const data = await response.json();
    if (data.success !== true || data.result?.[0]?.success !== true ||
        !Array.isArray(data.result[0].results)) throw new Error('Database unavailable');
    return data.result[0].results;
  });
}

export function bunnyStore({ endpoint, token, fetcher = fetch }) {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.port || url.username || url.password ||
      url.search || url.hash || url.pathname !== '/v2/pipeline' ||
      !/^[a-z0-9-]+\.lite\.bunnydb\.net$/.test(url.hostname) || !token) {
    throw new Error('Invalid Bunny database configuration');
  }
  return authStore(async (sql, params) => {
    const args = params.map(value => ({ type: 'text', value }));
    const response = await fetcher(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ baton: null, requests: [
        { type: 'execute', stmt: { sql, args } }, { type: 'close' },
      ] }),
    });
    if (!response.ok) throw new Error('Database unavailable');
    const data = await response.json();
    const result = data.results?.[0]?.response?.result;
    if (data.baton !== null || data.results?.length !== 2 ||
        data.results[0].type !== 'ok' || data.results[0].response.type !== 'execute' ||
        data.results[1].type !== 'ok' || data.results[1].response.type !== 'close' ||
        !Array.isArray(result?.cols) || !Array.isArray(result.rows)) {
      throw new Error('Database unavailable');
    }
    return result.rows.map(row => Object.fromEntries(result.cols.map((col, i) => {
      const cell = row[i];
      if (!cell || !['null', 'text', 'integer'].includes(cell.type)) throw new Error('Invalid SQL result');
      const value = cell.type === 'null' ? null : cell.type === 'integer' ? Number(cell.value) : cell.value;
      if (cell.type === 'integer' && !Number.isSafeInteger(value)) throw new Error('Invalid SQL integer');
      return [col.name, value];
    })));
  });
}
