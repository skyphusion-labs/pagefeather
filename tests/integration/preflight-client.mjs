// A client of the served OpenAPI document against a real local service with the packed
// CLI (#3234): capabilities, site list, preflight, and one operation that it submits
// and reads. Each step has an expected value.
//
// Offline (the test runs this): the provider is a fixture. A fetch in the CLI process
// answers each request, so this is no proof for a real Cloudflare account.
//   deno run -A tests/integration/preflight-client.mjs
// Live, with a read-only token on a test account:
//   deno run -A tests/integration/preflight-client.mjs --live --account <32 hex> \
//     --token-file <mode 600 file> --name <new site name>
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { actions } from '../../management/actions.mjs';
import { openapiClient } from './openapi-client.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));

// The variables that a child of this file can get. All others stay here, a provider key above all.
export const childEnv = () => Object.fromEntries(['PATH', 'HOME', 'DENO_DIR', 'npm_config_cache']
  .map(name => [name, Deno.env.get(name)]).filter(([, value]) => value !== undefined));

// env is required: the child gets these variables and no other.
export async function command(name, args, cwd, env) {
  if (!env) throw new TypeError('a child needs its list of variables');
  const out = await new Deno.Command(name, { args, cwd, env, clearEnv: true }).output();
  assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout);
}

// The token is read here and given to the service only. It is never printed.
export async function liveToken(path) {
  const info = await Deno.stat(path);
  assert.equal(info.mode & 0o077, 0, 'The token file must have mode 600');
  const token = (await Deno.readTextFile(path)).trim();
  assert.ok(token && !/\s/.test(token), 'The token file must hold the token only');
  return token;
}

export const port = () => {
  const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const { port } = listener.addr;
  listener.close();
  return port;
};

export async function healthy(base, service) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      const response = await fetch(base + '/api/v1/health');
      await response.body?.cancel();
      if (response.ok) return;
    } catch { /* not listening yet */ }
    let ended = false;
    await Promise.race([service.status.then(() => { ended = true; }), new Promise(resolve => setTimeout(resolve, 50))]);
    assert.equal(ended, false, 'The service stopped at its start');
  }
  assert.fail('The service did not answer');
}

export async function run({ live, step = () => {} } = {}) {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-preflight-client-' }));
  let service;
  try {
    const [{ filename }] = JSON.parse(await command('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', dir], root, childEnv()));
    await command('tar', ['-xzf', join(dir, filename), '-C', dir], undefined, childEnv());
    const packageRoot = join(dir, 'package');
    const { version } = JSON.parse(await Deno.readTextFile(join(packageRoot, 'package.json')));
    const stateDir = join(dir, 'state'), otherState = join(dir, 'other-state'), work = join(dir, 'work'), var_ = join(dir, 'var');
    for (const path of [stateDir, otherState, work, var_]) await Deno.mkdir(path, { mode: 0o700 });

    let node = (await command('node', ['-p', 'process.execPath'], undefined, childEnv())).trim();
    const requests = join(dir, 'requests');
    if (!live) {
      const shim = join(dir, 'shim.mjs');
      await Deno.writeTextFile(shim, `
import { appendFileSync } from 'node:fs';
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  appendFileSync(${JSON.stringify(requests)}, (options.method ?? 'GET') + ' ' + url.origin + url.pathname + '\\n');
  return Response.json({ success: true, errors: [], result: { subdomain: 'fixture' } });
};
`);
      const wrapper = join(dir, 'node.sh');
      await Deno.writeTextFile(wrapper, '#!/bin/sh\nNODE_OPTIONS="--import=' + pathToFileURL(shim).href + '" exec "' + node + '" "$@"\n');
      await Deno.chmod(wrapper, 0o700);
      node = wrapper;
    }

    // The operator commands of the packed CLI make the store and give each grant.
    // Tenant a has the site and the grants of this client. Tenant b is another tenant.
    const storeFile = join(var_, 'auth.db'), record = join(dir, 'record.json'), listen = port();
    const manage = (...args) => command(node, [join(packageRoot, 'bin/pagefeather.mjs'), 'manage', ...args,
      '--provider', 'local', '--record', record], packageRoot, childEnv());
    await manage('install', '--port', String(listen), '--store', storeFile);
    const site = ['--tenant', 'a', '--site', 'blog'], mine = ['--tenant', 'a', '--principal', 'client'];
    await manage('tenant', 'add', '--tenant', 'a');
    await manage('principal', 'add', ...mine);
    await manage('site', 'add', ...site);
    await manage('enroll', ...site, '--admin-origin', 'https://wp.example');
    await manage('policy', ...site, '--self-confirm', 'yes');
    await manage('grant', 'add', ...site, '--principal', 'client', '--action', actions.testChange);
    for (const action of [actions.siteRead, actions.preflight]) {
      await manage('grant', 'add', ...mine, '--tenant-only', '--action', action);
    }
    await manage('tenant', 'add', '--tenant', 'b');
    await manage('principal', 'add', '--tenant', 'b', '--principal', 'other');
    await manage('grant', 'add', '--tenant', 'b', '--principal', 'other', '--tenant-only', '--action', actions.preflight);
    // The token is used here and is never printed.
    const issue = async (tenant, principal) => (await manage('rotate', '--tenant', tenant, '--principal', principal,
      '--print-secret')).match(/valid \d+ days\): (\S+)/)[1];
    const token = await issue('a', 'client'), otherToken = await issue('b', 'other');
    const { storeId, generation } = JSON.parse(await Deno.readTextFile(record));

    const account = live?.account ?? 'a'.repeat(32), name = live?.name ?? 'pf-client-check';
    const configPath = join(dir, 'status.json');
    await Deno.writeTextFile(configPath, JSON.stringify({ packageRoot, version, node, preflight: true, workDir: work,
      sites: [{ tenant: 'a', id: 'blog', name: 'blog', edge: 'cloudflare', stateDir, tokenEnv: 'PF_CLIENT_TOKEN', accountId: account }],
      profiles: [{ tenant: 'a', accountId: account, tokenEnv: 'PF_CLIENT_TOKEN', stateDir }] }));

    // The permissions are those of management/README.md.
    const base = 'http://127.0.0.1:' + listen;
    service = new Deno.Command(Deno.execPath(), {
      args: ['run', '--no-prompt', '--allow-sys=uid',
        '--allow-env=PF_MANAGEMENT_SQLITE,PF_MANAGEMENT_PORT,PF_MANAGEMENT_STATUS_CONFIG,PF_MANAGEMENT_ORIGIN,PF_MANAGEMENT_STORE_ID,PF_MANAGEMENT_GENERATION,PF_MANAGEMENT_WRITES,PF_CLIENT_TOKEN',
        '--allow-read=' + [var_, configPath, packageRoot, stateDir, work].join(','), '--allow-write=' + var_,
        '--allow-run=' + node, '--allow-net=127.0.0.1:' + listen, join(root, 'management/serve.mjs')],
      cwd: root, clearEnv: true, stdout: 'null', stderr: 'inherit',
      env: { PF_MANAGEMENT_SQLITE: storeFile, PF_MANAGEMENT_PORT: String(listen), PF_MANAGEMENT_STATUS_CONFIG: configPath,
        PF_MANAGEMENT_STORE_ID: storeId, PF_MANAGEMENT_GENERATION: String(generation), PF_MANAGEMENT_WRITES: 'test-change',
        PF_CLIENT_TOKEN: live ? await liveToken(live.tokenFile) : 'offline-token' },
    }).spawn();
    await healthy(base, service);

    const { document, operations } = await openapiClient(base, token);
    assert.equal(document.openapi, '3.1.0');

    const capabilities = await operations.listCapabilities({ path: { tenant: 'a' } });
    assert.equal(capabilities.status, 200);
    assert.deepEqual(capabilities.body.capabilities.map(item => [item.capability, item.support]), [
      ['operations.test_change', 'available'], ['site.add.preflight', 'available'],
      ['sites.list', 'available'], ['site.status', 'unavailable']]);
    step('capabilities', capabilities.body);

    const sites = await operations.listSites({ path: { tenant: 'a' } });
    assert.deepEqual(sites, { status: 200, body: { sites: [{ siteId: 'blog', state: 'active' }] } });
    step('site list', sites.body);

    const preflight = await operations.preflightSiteAdd({ path: { tenant: 'a' }, body: { name } });
    step('preflight', preflight.body);
    assert.deepEqual(preflight, { status: 200, body: { kind: 'preflight', site: name, state: 'ready',
      checks: [{ id: 'workers-subdomain', state: 'verified' }] } });

    const change = await operations.submitOperation({ path: { tenant: 'a', site: 'blog' }, body: { command: 'test-change' },
      headers: { 'Idempotency-Key': 'client-check' } });
    assert.equal(change.status, 201);
    assert.equal(change.body.state, 'queued');
    const read = await operations.getOperation({ path: { tenant: 'a', site: 'blog', id: change.body.operationId } });
    assert.equal(read.status, 200);
    assert.deepEqual([read.body.operationId, read.body.state], [change.body.operationId, 'queued']);
    step('operation', read.body);

    const stranger = (await openapiClient(base, otherToken)).operations;
    const refused = await stranger.preflightSiteAdd({ path: { tenant: 'a' }, body: { name } });
    assert.deepEqual(refused, { status: 403, body: { error: { kind: 'forbidden' } } });
    step('second tenant', refused.body);

    if (!live) {
      assert.deepEqual((await Deno.readTextFile(requests)).trim().split('\n'),
        ['GET https://api.cloudflare.com/client/v4/accounts/' + account + '/workers/subdomain']);
    }
  } finally {
    if (service) {
      try { service.kill('SIGTERM'); } catch { /* already ended */ }
      await service.status;
    }
    await Deno.remove(dir, { recursive: true });
  }
}

if (import.meta.main) {
  const flag = name => Deno.args.includes(name) ? Deno.args[Deno.args.indexOf(name) + 1] : assert.fail('Give ' + name);
  const live = Deno.args.includes('--live')
    ? { account: flag('--account'), tokenFile: flag('--token-file'), name: flag('--name') } : undefined;
  await run({ live, step: (name, body) => console.log(name + ': ' + JSON.stringify(body)) });
  console.log(live ? 'passed, live provider' : 'passed, fixture provider');
}
