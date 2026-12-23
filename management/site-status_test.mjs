import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { managementHandler } from './http.mjs';
import { issueToken } from './auth.mjs';
import { STATUS_EXECUTION_LIMIT, STATUS_TENANT_LIMIT, siteStatusService } from './site-status.mjs';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function fixture() {
  const dir = await Deno.makeTempDir({ prefix: 'pf-status-test-' });
  await Deno.mkdir(join(dir, 'deploy/provision'), { recursive: true });
  await Deno.writeTextFile(join(dir, 'package.json'), JSON.stringify({ name: 'pagefeather', version: '0.6.0', bin: { pagefeather: 'bin/pagefeather.mjs' } }));
  await Deno.writeTextFile(join(dir, 'deploy/provision/grammar.mjs'), "export const SITE_VERBS = ['status']; export const WRITE_VERBS = [];");
  await Deno.writeTextFile(join(dir, 'deploy/provision/cloudflare-edges.mjs'), "export const cloudflare = { verbs: { status: true } };");
  await Deno.writeTextFile(join(dir, 'deploy/provision/discovery.mjs'), "export async function metadataDocument() { return { commands: [{ id: 'site status', exposure: 'remote', capability: { variants: [{ edge: 'cloudflare', exposure: 'remote' }] } }] }; }");
  const node = (await new Deno.Command('node', { args: ['-p', 'process.execPath'] }).output());
  assert.equal(node.success, true);
  const executable = new TextDecoder().decode(node.stdout).trim();
  const wrapper = join(dir, 'runner.sh');
  const log = join(dir, 'starts');
  const gate = join(dir, 'release');
  const fail = join(dir, 'fail');
  const ignoreTerm = join(dir, 'ignore-term');
  const termSeen = join(dir, 'term-seen');
  await Deno.copyFile(new URL('./fixtures/status-runner.sh', import.meta.url), wrapper);
  await Deno.copyFile(new URL('./fixtures/status-runner.mjs', import.meta.url), join(dir, 'status-runner.mjs'));
  await Deno.mkdir(join(dir, 'bin'));
  await Deno.symlink(join(dir, 'status-runner.mjs'), join(dir, 'bin/pagefeather.mjs'));
  await Deno.symlink(executable, join(dir, 'node'));
  await Deno.chmod(wrapper, 0o700);
  const sites = ['a', 'b', 'c', 'd', 'e'].flatMap(tenant =>
    ['s', 's2', 's3'].map(id => ({ tenant, id, name: 'site', edge: 'cloudflare', stateDir: dir,
      tokenEnv: 'TOKEN', accountId: 'a'.repeat(32) })));
  const siteStatus = await siteStatusService({ packageRoot: dir, version: '0.6.0',
    node: wrapper, sites, environment: { TOKEN: 'offline' } });
  const tokens = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(tenant => [tenant, issueToken()]));
  let lookups = 0;
  const auth = { lookup: digest => {
    lookups++;
    const tenant = Object.keys(tokens).find(key => tokens[key].digest === digest);
    return tenant ? { tenant, principal: 'p', revokedAt: null, expiresAt: Date.now() + 60000,
      grants: ['s', 's2', 's3'].map(site => ({ site, action: 'sites.read' })) } : null;
  } };
  const handler = managementHandler({ auth, siteStatus });
  const request = (tenant = 'a', bearer = tokens[tenant].token, signal, site = 's') => handler(new Request(
    'http://localhost/api/v1/tenants/' + tenant + '/sites/' + site + '/status',
    { headers: { authorization: 'Bearer ' + bearer }, signal }));
  const starts = async () => {
    try { return (await Deno.readTextFile(log)).trim().split('\n').filter(Boolean).length; }
    catch (error) { if (error instanceof Deno.errors.NotFound) return 0; throw error; }
  };
  const pids = async () => (await Deno.readTextFile(log)).trim().split('\n').map(line => Number(line.split(' ')[1]));
  const waitFor = async condition => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await sleep(10);
    }
    assert.fail('timed out waiting for test barrier');
  };
  return { dir, gate, fail, ignoreTerm, termSeen, tokens, handler, request, starts, pids, waitFor, lookups: () => lookups };
}

test('parallel authorized status reads share one process', async () => {
  const f = await fixture();
  const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, f.handler);
  const url = 'http://127.0.0.1:' + server.addr.port + '/api/v1/tenants/a/sites/s/status';
  const pending = Array.from({ length: 20 }, () => fetch(url, {
    headers: { authorization: 'Bearer ' + f.tokens.a.token },
  }));
  try {
    await f.waitFor(() => f.lookups() === 20);
    await f.waitFor(async () => await f.starts() > 0);
    await sleep(100);
    const count = await f.starts();
    await Deno.writeTextFile(f.gate, '');
    const results = await Promise.all(pending);
    assert.equal(count, 1);
    assert.ok(results.every(response => response.status === 200));
    await Promise.all(results.map(response => response.body?.cancel()));
  } finally {
    await Deno.writeTextFile(f.gate, '');
    await Promise.allSettled(pending);
    await server.shutdown();
    await Deno.remove(f.dir, { recursive: true });
  }
});

test('status limit isolates tenants and joins existing work when full', async () => {
  const f = await fixture();
  const pending = ['a', 'b', 'c', 'd'].map(tenant => f.request(tenant));
  try {
    await f.waitFor(async () => await f.starts() === 4);
    const busy = await f.request('e');
    assert.equal(busy.status, 503);
    assert.equal((await busy.json()).error.kind, 'busy');
    const denied = await f.request('b', f.tokens.a.token);
    assert.equal(denied.status, 403);
    const joined = f.request('a');
    await f.waitFor(() => f.lookups() === 7);
    await sleep(50);
    assert.equal(await f.starts(), 4);
    await Deno.writeTextFile(f.gate, '');
    const responses = await Promise.all([...pending, joined]);
    assert.ok(responses.every(response => response.status === 200));
    assert.equal((await f.request('e')).status, 200);
    assert.equal(await f.starts(), 5);
  } finally {
    await Deno.writeTextFile(f.gate, '');
    await Promise.allSettled(pending);
    await Deno.remove(f.dir, { recursive: true });
  }
});

test('one tenant at its status limit leaves a slot for another tenant', async () => {
  assert.ok(STATUS_TENANT_LIMIT < STATUS_EXECUTION_LIMIT);
  const f = await fixture();
  const read = (tenant, site) => f.request(tenant, f.tokens[tenant].token, undefined, site);
  const pending = [read('a', 's'), read('a', 's2')];
  try {
    assert.equal(pending.length, STATUS_TENANT_LIMIT);
    await f.waitFor(async () => await f.starts() === STATUS_TENANT_LIMIT);
    const over = await read('a', 's3');
    assert.equal(over.status, 503);
    assert.equal((await over.json()).error.kind, 'busy');
    assert.equal(await f.starts(), STATUS_TENANT_LIMIT, 'a refused read started a process');
    pending.push(read('b', 's'));
    await f.waitFor(async () => await f.starts() === STATUS_TENANT_LIMIT + 1);
    await Deno.writeTextFile(f.gate, '');
    for (const response of await Promise.all(pending)) assert.equal(response.status, 200);
    assert.equal((await read('a', 's3')).status, 200, 'the tenant gets its slots back');
  } finally {
    await Deno.writeTextFile(f.gate, '');
    await Promise.allSettled(pending);
    await Deno.remove(f.dir, { recursive: true });
  }
});

test('failed status execution releases its flight and capacity', async () => {
  const f = await fixture();
  try {
    await Deno.writeTextFile(f.gate, '');
    await Deno.writeTextFile(f.fail, '');
    const failed = await f.request();
    assert.equal(failed.status, 503);
    assert.equal((await failed.json()).error.kind, 'unknown');
    await Deno.remove(f.fail);
    const retry = await f.request();
    assert.equal(retry.status, 200);
    assert.equal(await f.starts(), 2);
  } finally {
    await Deno.remove(f.dir, { recursive: true });
  }
});

test('disconnect cancels only after the last status caller leaves', async () => {
  const f = await fixture();
  const first = new AbortController(), second = new AbortController();
  const a = f.request('a', f.tokens.a.token, first.signal);
  const b = f.request('a', f.tokens.a.token, second.signal);
  try {
    await f.waitFor(async () => await f.starts() === 1);
    const [pid] = await f.pids();
    first.abort();
    assert.equal((await a).status, 503);
    assert.doesNotThrow(() => process.kill(pid, 0));
    second.abort();
    assert.equal((await b).status, 503);
    await f.waitFor(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    });
    await Deno.writeTextFile(f.gate, '');
    await f.waitFor(async () => {
      const result = await f.request();
      return result.status === 200;
    });
    assert.equal(await f.starts(), 2);
  } finally {
    first.abort();
    second.abort();
    await Deno.writeTextFile(f.gate, '');
    await Promise.allSettled([a, b]);
    await Deno.remove(f.dir, { recursive: true });
  }
});

test('a disconnected HTTP client stops its unshared status process', async () => {
  const f = await fixture();
  const server = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, f.handler);
  const controller = new AbortController();
  const response = fetch('http://127.0.0.1:' + server.addr.port + '/api/v1/tenants/a/sites/s/status', {
    headers: { authorization: 'Bearer ' + f.tokens.a.token }, signal: controller.signal,
  }).catch(() => null);
  try {
    await f.waitFor(async () => await f.starts() === 1);
    const [pid] = await f.pids();
    controller.abort();
    await response;
    await f.waitFor(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    });
  } finally {
    controller.abort();
    await Deno.writeTextFile(f.gate, '');
    await response;
    await server.shutdown();
    await Deno.remove(f.dir, { recursive: true });
  }
});

test('a remaining caller receives the shared result after another disconnects', async () => {
  const f = await fixture();
  const first = new AbortController();
  const a = f.request('a', f.tokens.a.token, first.signal);
  const b = f.request();
  try {
    await f.waitFor(async () => await f.starts() === 1);
    first.abort();
    assert.equal((await a).status, 503);
    await sleep(100);
    await Deno.writeTextFile(f.gate, '');
    const response = await b;
    assert.equal(response.status, 200);
    assert.equal((await response.json()).outcome, 'completed');
    assert.equal(await f.starts(), 1);
  } finally {
    first.abort();
    await Deno.writeTextFile(f.gate, '');
    await Promise.allSettled([a, b]);
    await Deno.remove(f.dir, { recursive: true });
  }
});

test('a cancelling flight holds its slot until the supervisor exits', async () => {
  const f = await fixture();
  const caller = new AbortController();
  await Deno.writeTextFile(f.ignoreTerm, '');
  const pending = f.request('a', f.tokens.a.token, caller.signal);
  let next;
  try {
    await f.waitFor(async () => await f.starts() === 1);
    const [pid] = await f.pids();
    caller.abort();
    assert.equal((await pending).status, 503);
    // Wait for the supervisor to acknowledge SIGTERM without exiting.
    await f.waitFor(async () => {
      try { await Deno.stat(f.termSeen); return true; }
      catch (error) { if (error instanceof Deno.errors.NotFound) return false; throw error; }
    });
    assert.doesNotThrow(() => process.kill(pid, 0));
    next = f.request();
    const response = await Promise.race([next, sleep(400).then(() => null)]);
    assert.ok(response, 'a cancelling flight must return busy without starting again');
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error.kind, 'busy');
    assert.doesNotThrow(() => process.kill(pid, 0));
    assert.equal(await f.starts(), 1);
    await f.waitFor(() => {
      try { process.kill(pid, 0); return false; } catch { return true; }
    });
    await Deno.remove(f.ignoreTerm);
    await Deno.writeTextFile(f.gate, '');
    await f.waitFor(async () => (await f.request()).status === 200);
    assert.equal(await f.starts(), 2);
  } finally {
    caller.abort();
    await Deno.writeTextFile(f.gate, '');
    await Promise.allSettled([pending, ...(next ? [next] : [])]);
    await Deno.remove(f.dir, { recursive: true });
  }
});

test('the published state is read from result.report and nothing else of the report is published', async () => {
  const f = await fixture();
  try {
    await Deno.writeTextFile(f.gate, '');
    const response = await f.request();
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.equal(JSON.parse(text).cli.state, 'present');
    assert.ok(!text.includes('private-account-detail'));
  } finally {
    await Deno.remove(f.dir, { recursive: true });
  }
});

test('local status rejects inconsistent CLI results and strips unlisted report state', async () => {
  const f = await fixture();
  try {
    await Deno.writeTextFile(f.gate, '');
    const call = async fields => {
      await Deno.writeTextFile(join(f.dir, 'response.json'), JSON.stringify({
        schema: 1, command: 'site status', code: 0, ok: true, error: null, ...fields,
      }));
      const response = await f.request();
      return [response.status, await response.json()];
    };
    for (const fields of [
      { code: 1, ok: false, error: { kind: 'private-detail' } },
      { error: { kind: 'provider' } },
      { command: null, code: 2, ok: false, error: { kind: 'usage' } },
    ]) assert.deepEqual(await call(fields), [503, { error: { kind: 'unknown' } }]);
    const [code, body] = await call({ result: { report: { state: 'private-detail' } } });
    assert.equal(code, 200);
    assert.equal(Object.hasOwn(body.cli, 'state'), false);
    const refusal = { schema: 1, command: null, code: 2, ok: false, error: { kind: 'refused' } };
    assert.deepEqual(await call(refusal), [200, { kind: 'status', siteId: 's', outcome: 'refused', cli: refusal }]);
  } finally {
    await Deno.remove(f.dir, { recursive: true });
  }
});
