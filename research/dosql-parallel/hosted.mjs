// Disposable synthetic site. Only the operator can seed or change the fixture.
import { Probe } from './worker.mjs';

export class Reader extends Probe {
  // The test site does not run cron. Keep the synthetic fixture fixed during load.
  async alarm() {}
  async fetch() { return new Response(null, { status: 404 }); }
  async run(action) {
    // Hold the hook for one PHP turn. Keep the existing PHP lock inside that turn.
    const previous = this.pending;
    let release;
    this.pending = new Promise(resolve => { release = resolve; });
    try {
      await previous;
      return await this.test(action);
    } finally {
      release();
    }
  }
}

export default {
  async fetch(req, env) {
    const key = req.headers.get('authorization');
    const admin = env.SPIKE_TOKEN && key === 'Bearer ' + env.SPIKE_TOKEN;
    const load = env.LOAD_KEY && key === 'Bearer ' + env.LOAD_KEY;
    const refuse = () => new Response(null, { status: 404 });
    if (!admin && !load) return refuse();
    const [, action, id, extra] = new URL(req.url).pathname.split('/');
    if (extra !== undefined || !/^(0|[1-9]|1[0-6])$/.test(id)) return refuse();
    const primary = id === '0';
    const render = primary ? action === 'warm-home' : ['rpc-home', 'sync-home'].includes(action);
    const ops = primary ? ['install', 'warm', 'rollback', 'abort', 'reject', 'gap', 'commit'] : ['copy', 'local', 'sync', 'rpc'];
    if (render ? req.method !== 'GET' : !admin || req.method !== 'POST' || !ops.includes(action)) return refuse();
    try {
      const stub = env.PRIMARY.getByName('php-' + id, { locationHint: 'enam' });
      const result = await stub.run(action);
      if (!render) return Response.json(result);
      if (!result.html || result.writes || (!primary && !result.queries)) return new Response('invalid render', { status: 502 });
      return new Response(result.body, { headers: { 'content-type': 'text/html; charset=UTF-8',
        'cache-control': 'no-store', 'x-reader': id, 'x-queries': String(result.queries), 'x-remote': String(result.remote) } });
    } catch (err) {
      const reason = err.overloaded ? 'overload' : err.retryable ? 'retryable' : 'failure';
      return new Response(admin ? String(err.message).slice(0, 150) : reason, { status: 503 });
    }
  }
};
