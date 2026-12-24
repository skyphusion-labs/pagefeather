// A client of the served OpenAPI document that adds one site through a real local service
// with the packed CLI (#4332): capabilities, preflight, submit, approve, look up, hand over.
// Each step has an expected value.
//
// After the add it reads the front page and the login page of the site. Each create is in
// resources.json in the run folder, and --cleanup deletes from that file only.
//
// Offline (the test runs this): the provider and the site are a stand-in in the CLI
// process (site-add-provider.mjs), and the bundle is a file of one line. So this is no
// proof for a real account, a real bundle or the pin check.
//   deno run -A tests/integration/site-add-client.mjs [--fault kill-after-upload|refuse-reserve]
// Live. It makes a real Worker and a real bucket, and the run does not delete them. Use it only
// under a change request (#4387). --package is an npm tarball with a written bundle pin.
// --dir is a new folder: the store, the write root and the secrets of the site stay there.
//   deno run -A tests/integration/site-add-client.mjs --live --account <32 hex> \
//     --read-token-file <mode 600 file> --write-token-file <mode 600 file> \
//     --name <new site name> --package <tgz> --dir <new folder> [--fault <word>]
// Then, also after a run that ended red. --control-bucket is a bucket that the run did not
// make and that must stay:
//   deno run -A tests/integration/site-add-client.mjs --cleanup --dir <run folder> \
//     --write-token-file <mode 600 file> --control-bucket <name>
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeStatic } from '../../deploy/provision/tests/static-fixture.mjs';
import { actions } from '../../management/actions.mjs';
import { openapiClient } from './openapi-client.mjs';
import { childEnv, command, healthy, liveToken, port } from './preflight-client.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const provider = fileURLToPath(new URL('site-add-provider.mjs', import.meta.url));
const resourcesTool = fileURLToPath(new URL('site-add-resources.mjs', import.meta.url));
const faults = ['kill-after-upload', 'refuse-reserve'];
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

// The pids of the two processes that the fault kills. Both must be gone.
async function gone(pids) {
  for (const end = Date.now() + 10000; ; await new Promise(resolve => setTimeout(resolve, 100))) {
    const found = await new Deno.Command('/bin/ps', { args: ['-o', 'pid=', '-p', pids.join(',')] }).output();
    if (!new TextDecoder().decode(found.stdout).trim()) return;
    assert.ok(Date.now() < end, 'A killed process is still there');
  }
}

// node: the node of the run. It prints one JSON line and fails when a check did not hold.
async function tool(node, token, args) {
  const done = await new Deno.Command(node, { args: [resourcesTool, ...args], clearEnv: true,
    env: { ...childEnv(), PF_CLIENT_TOKEN: token }, stdout: 'piped', stderr: 'inherit' }).output();
  return { good: done.success, line: JSON.parse(new TextDecoder().decode(done.stdout)) };
}

// An offline run folder has a stand-in, and its node.sh is the only way to it.
export async function cleanup({ dir, token, control }) {
  const offline = await Deno.stat(join(dir, 'provider.json')).then(() => true, () => false);
  return tool(offline ? join(dir, 'node.sh') : 'node', token, ['cleanup', join(dir, 'resources.json'), control]);
}

export async function run({ live, fault, keep, step = () => {}, inspect = () => {} } = {}) {
  if (fault !== undefined) assert.ok(faults.includes(fault), 'Unknown fault');
  let dir;
  if (live) {
    await Deno.mkdir(live.dir, { mode: 0o700 });
    dir = await Deno.realPath(live.dir);
  } else dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-add-client-' }));
  let service;
  const stop = async signal => {
    if (!service) return;
    try { service.kill(signal); } catch { /* already ended */ }
    await service.status;
    service = undefined;
  };
  try {
    const [stateDir, work, var_, writeRoot, bundle] = ['state', 'work', 'var', 'write', 'bundle'].map(name => join(dir, name));
    for (const path of [stateDir, work, var_, writeRoot, bundle]) await Deno.mkdir(path, { mode: 0o700 });
    const tarball = live?.packageFile ?? join(dir, JSON.parse(await command('npm',
      ['pack', '--json', '--ignore-scripts', '--pack-destination', dir], root, childEnv()))[0].filename);
    await command('tar', ['-xzf', tarball, '-C', dir], undefined, childEnv());
    const packageRoot = join(dir, 'package');
    const { version } = JSON.parse(await Deno.readTextFile(join(packageRoot, 'package.json')));
    const account = live?.account ?? 'a'.repeat(32), name = live?.name ?? 'pf-client-add';

    // The node of the service and of the operator. It sets what the stand-in and a fault need.
    let node = (await command('node', ['-p', 'process.execPath'], undefined, childEnv())).trim();
    const state = join(dir, 'provider.json'), pidFile = join(dir, 'service.pid');
    const resources = join(dir, 'resources.json');
    await Deno.writeTextFile(resources, JSON.stringify({ resources: [] }), { mode: 0o600 });
    const set = { PF_CLIENT_RESOURCES: resources };
    if (!live) {
      // A clone has a placeholder pin, and the add needs a pin of its own version. The CLI
      // takes the local bundle, so no byte is checked against this pin.
      await Deno.writeTextFile(join(packageRoot, 'deploy/provision/bundle-pin.json'),
        JSON.stringify({ tag: 'v' + version, sha256: '0'.repeat(64), sha256Wp: '0'.repeat(64) }));
      await Deno.writeTextFile(join(bundle, 'index.js'), 'export default {};\n');
      writeStatic(join(dir, 'release'), ''); // the static files of the local bundle (pagefeather#4489)
      await Deno.writeTextFile(state, JSON.stringify({ workers: {}, scripts: {}, buckets: [] }));
      Object.assign(set, { PF_CLIENT_PROVIDER: state, BDOSQL_BUNDLE_DIR: bundle });
    }
    if (fault) Object.assign(set, { PF_CLIENT_FAULT: fault, PF_CLIENT_SERVICE_PID: pidFile });
    set.NODE_OPTIONS = '--import=' + pathToFileURL(provider).href;
    const wrapper = join(dir, 'node.sh');
    await Deno.writeTextFile(wrapper, '#!/bin/sh\n' + Object.entries(set)
      .map(([key, value]) => key + '=' + quote(value) + ' ').join('') + 'export ' + Object.keys(set).join(' ') +
      '\nexec ' + quote(node) + ' "$@"\n');
    await Deno.chmod(wrapper, 0o700);
    node = wrapper;

    const readToken = live ? await liveToken(live.readTokenFile) : 'offline-read-token';
    const writeToken = live ? await liveToken(live.writeTokenFile) : 'offline-write-token';

    // The operator commands of the packed CLI make the store and give each grant.
    // client asks, lead approves, and both are of tenant a. other is of tenant b.
    const storeFile = join(var_, 'auth.db'), record = join(dir, 'record.json'), listen = port();
    const cli = (args, env = {}) => command(node, [join(packageRoot, 'bin/pagefeather.mjs'), 'manage', ...args,
      '--provider', 'local'], packageRoot, { ...childEnv(), ...env });
    const manage = (...args) => cli([...args, '--record', record]);
    await manage('install', '--port', String(listen), '--store', storeFile);
    for (const [tenant, principal, ...held] of [['a', 'client', actions.siteAdd, actions.preflight, actions.siteRead],
      ['a', 'lead', actions.siteAddApprove], ['b', 'other', actions.siteAdd, actions.siteAddApprove, actions.preflight]]) {
      if (principal !== 'lead') await manage('tenant', 'add', '--tenant', tenant);
      await manage('principal', 'add', '--tenant', tenant, '--principal', principal);
      for (const action of held) {
        await manage('grant', 'add', '--tenant', tenant, '--principal', principal, '--tenant-only', '--action', action);
      }
    }
    // Each token is used here and is never printed.
    const issue = async (tenant, principal) => (await manage('rotate', '--tenant', tenant, '--principal', principal,
      '--print-secret')).match(/valid \d+ days\): (\S+)/)[1];
    const tokens = [await issue('a', 'client'), await issue('a', 'lead'), await issue('b', 'other')];
    const { storeId, generation } = JSON.parse(await Deno.readTextFile(record));

    const configPath = join(dir, 'status.json');
    const profile = { tenant: 'a', accountId: account, stateDir };
    await Deno.writeTextFile(configPath, JSON.stringify({ packageRoot, version, node, preflight: true, workDir: work,
      sites: [], profiles: [{ ...profile, tokenEnv: 'PF_CLIENT_READ' }],
      addProfiles: [{ ...profile, tokenEnv: 'PF_CLIENT_WRITE', writeRoot }] }));

    // The permissions are those of management/README.md.
    const base = 'http://127.0.0.1:' + listen;
    const start = async () => {
      service = new Deno.Command(Deno.execPath(), {
        args: ['run', '--no-prompt', '--allow-sys=uid,gid,userInfo',
          '--allow-env=PF_MANAGEMENT_SQLITE,PF_MANAGEMENT_PORT,PF_MANAGEMENT_STATUS_CONFIG,PF_MANAGEMENT_ORIGIN,PF_MANAGEMENT_STORE_ID,PF_MANAGEMENT_GENERATION,PF_MANAGEMENT_WRITES,PF_MANAGEMENT_SITE_ADD,PF_CLIENT_READ,PF_CLIENT_WRITE',
          '--allow-read=' + [var_, configPath, packageRoot, stateDir, work, writeRoot].join(','),
          '--allow-write=' + [var_, writeRoot].join(','),
          '--allow-run=' + node, '--allow-net=127.0.0.1:' + listen, join(root, 'management/serve.mjs')],
        cwd: root, clearEnv: true, stdout: 'null', stderr: 'inherit',
        env: { PF_MANAGEMENT_SQLITE: storeFile, PF_MANAGEMENT_PORT: String(listen),
          PF_MANAGEMENT_STATUS_CONFIG: configPath, PF_MANAGEMENT_STORE_ID: storeId,
          PF_MANAGEMENT_GENERATION: String(generation), PF_MANAGEMENT_WRITES: 'test-change',
          PF_MANAGEMENT_SITE_ADD: 'site-add', PF_CLIENT_READ: readToken, PF_CLIENT_WRITE: writeToken },
      }).spawn();
      await Deno.writeTextFile(pidFile, String(service.pid));
      await healthy(base, service);
    };
    await start();

    const clients = [];
    for (const token of tokens) clients.push(await openapiClient(base, token));
    const [client, lead, other] = clients.map(one => one.operations);
    assert.equal(clients[0].document.openapi, '3.1.0');
    const tenant = { tenant: 'a' };

    const capabilities = await client.listCapabilities({ path: tenant });
    step('capabilities', capabilities.body);
    assert.equal(capabilities.status, 200);
    assert.deepEqual(capabilities.body.capabilities.map(item => [item.capability, item.support]), [
      ['site.add', 'available'], ['site.add.preflight', 'available'], ['sites.list', 'available'],
      ['site.status', 'unavailable']]);

    const preflight = await client.preflightSiteAdd({ path: tenant, body: { name } });
    step('preflight', preflight.body);
    assert.deepEqual(preflight, { status: 200, body: { kind: 'preflight', site: name, state: 'ready',
      checks: [{ id: 'workers-subdomain', state: 'verified' }] } });

    const before = await client.listSites({ path: tenant });
    step('sites before', before.body);
    assert.deepEqual(before, { status: 200, body: { sites: [] } });

    const submit = () => ({ path: tenant, body: { name }, headers: { 'Idempotency-Key': 'client-add' } });
    const refused = await other.submitSiteAdd(submit());
    step('submit by a second tenant', refused.body);
    assert.deepEqual(refused, { status: 403, body: { error: { kind: 'forbidden' } } });

    const submitted = await client.submitSiteAdd(submit());
    step('submit', submitted.body);
    assert.deepEqual([submitted.status, submitted.body.kind, submitted.body.state], [201, 'submitted', 'queued']);
    const path = { tenant: 'a', operationId: submitted.body.operationId };
    const approval = { path, body: { digest: submitted.body.digest } };

    const own = await client.approveSiteAdd(approval);
    step('approve by the requester', own.body);
    assert.equal(own.status, 404);
    const stranger = await other.approveSiteAdd(approval);
    const peek = await other.getSiteAdd({ path });
    step('approve and look up by a second tenant', [stranger.body, peek.body]);
    assert.deepEqual([stranger.status, peek.status], [404, 404]);
    const queued = await lead.getSiteAdd({ path });
    step('look up before the approval', queued.body);
    assert.deepEqual([queued.status, queued.body.state, queued.body.site, queued.body.steps], [200, 'queued', name, []]);

    const approved = await lead.approveSiteAdd(approval);
    step('approve', approved.body);
    assert.deepEqual([approved.status, approved.body.kind], [202, 'started']);

    if (fault === 'kill-after-upload') {
      // The CLI kills the service and its supervisor. A new start sets the add to unknown.
      await service.status;
      service = undefined;
      const killed = JSON.parse(await Deno.readTextFile(pidFile + '.killed'));
      await gone([killed.supervisor, killed.cli]);
      step('killed by the fault', { supervisor: 'gone', cli: 'gone' });
      await start();
    }
    const ended = async () => {
      for (const end = Date.now() + (live ? 2500000 : 60000); Date.now() < end;) {
        const read = await client.getSiteAdd({ path });
        assert.equal(read.status, 200);
        if (read.body.state !== 'running') return read.body;
        await new Promise(resolve => setTimeout(resolve, live ? 10000 : 100));
      }
      assert.fail('The add is still running');
    };
    const result = await ended();
    step('add result', result);
    if (!live) {
      // A route that the stand-in does not have would make a step pass for a wrong reason.
      const asked = await Deno.readTextFile(state + '.requests');
      assert.deepEqual(asked.split('\n').filter(line => line.startsWith('UNKNOWN')), []);
    }
    inspect({ state: live ? undefined : JSON.parse(await Deno.readTextFile(state)) });

    const operator = (verb, ...args) => cli(['add', verb, '--tenant', 'a', '--site', name, '--operation',
      path.operationId, '--config', configPath, '--record', record, ...args], { PF_CLIENT_WRITE: writeToken });
    if (fault === 'kill-after-upload') {
      assert.equal(result.state, 'unknown');
      step('operator inspect', await operator('inspect'));
      step('operator finish', await operator('finish', '--yes'));
      step('operator settle', await operator('settle', '--state', 'completed', '--evidence', 'site_answers'));
      assert.equal((await ended()).state, 'completed');
    } else {
      assert.equal(result.state, 'completed', 'The add did not complete');
    }

    const answers = await tool(node, readToken, ['answers', account, name, live ? '300000' : '2000']);
    step('site answers', answers.line);
    assert.ok(answers.good, 'The site does not answer');

    const after = await client.listSites({ path: tenant });
    step('sites after', after.body);
    assert.deepEqual(after, { status: 200, body: { sites: [{ siteId: name, state: 'active' }] } });

    const secrets = join(dir, 'site-secrets');
    await operator('hand-over', '--out', secrets);
    const given = await Deno.stat(secrets);
    assert.equal(given.mode & 0o777, 0o600);
    assert.ok(given.size > 0, 'The hand over gave nothing');
    assert.deepEqual(await Array.fromAsync(Deno.readDir(writeRoot)), [], 'A private folder of the add stayed');
    step('hand over', { file: secrets });
  } finally {
    await stop('SIGTERM');
    if (!live && !keep) await Deno.remove(dir, { recursive: true });
  }
  return { dir };
}

if (import.meta.main) {
  const flag = name => Deno.args.includes(name) ? Deno.args[Deno.args.indexOf(name) + 1] : assert.fail('Give ' + name);
  if (Deno.args.includes('--cleanup')) {
    const done = await cleanup({ dir: await Deno.realPath(flag('--dir')),
      token: await liveToken(flag('--write-token-file')), control: flag('--control-bucket') });
    for (const line of done.line) console.log(line);
    Deno.exit(done.good ? 0 : 1);
  }
  const live = Deno.args.includes('--live')
    ? { account: flag('--account'), readTokenFile: flag('--read-token-file'), writeTokenFile: flag('--write-token-file'),
      name: flag('--name'), packageFile: flag('--package'), dir: flag('--dir') } : undefined;
  const fault = Deno.args.includes('--fault') ? flag('--fault') : undefined;
  await run({ live, fault, step: (name, body) => console.log(name + ': ' + JSON.stringify(body)) });
  console.log(live ? 'passed, live provider' : 'passed, fixture provider');
}
