// The preflight with the packed CLI (#3232, P7 of TM-MS1223). The provider is a
// fixture: a fetch in the child answers each request and writes it in a log. No
// request leaves this computer, so this is not proof for a real Cloudflare account.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PREFLIGHT_COMMAND, commandService } from './commands.mjs';
import { nodePath } from './fixtures/command-fixture.mjs';

const node = await nodePath();
const root = fileURLToPath(new URL('../', import.meta.url));

async function command(name, args, cwd) {
  const out = await new Deno.Command(name, { args, cwd }).output();
  assert.equal(out.success, true, new TextDecoder().decode(out.stderr));
  return new TextDecoder().decode(out.stdout);
}

async function packed(body) {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'pf-packed-preflight-' }));
  try {
    const [{ filename }] = JSON.parse(await command('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', dir], root));
    await command('tar', ['-xzf', join(dir, filename), '-C', dir]);
    const packageRoot = join(dir, 'package'), stateDir = join(dir, 'state'), work = join(dir, 'work'), temp = join(dir, 'tmp');
    for (const path of [join(stateDir, 'sites'), work, temp]) await Deno.mkdir(path, { recursive: true, mode: 0o700 });
    await Deno.chmod(stateDir, 0o700);
    const shim = join(dir, 'shim.mjs'), requests = join(dir, 'requests');
    await Deno.writeTextFile(shim, `
import { appendFileSync, existsSync } from 'node:fs';
process.env.TMPDIR = ${JSON.stringify(temp)};
globalThis.fetch = async (input, options = {}) => {
  const url = new URL(input);
  appendFileSync(${JSON.stringify(requests)}, (options.method ?? 'GET') + ' ' + url.origin + url.pathname + '\\n');
  if (existsSync(${JSON.stringify(join(dir, 'deny'))})) return Response.json({ success: false, errors: [{ code: 10000, message: 'canary' }] }, { status: 403 });
  return Response.json({ success: true, errors: [], result: { subdomain: 'fixture-canary' } });
};
`);
    // Node passes NODE_OPTIONS to the supervisor and to the CLI. Only this test sets it.
    const wrapper = join(dir, 'node.sh');
    await Deno.writeTextFile(wrapper, '#!/bin/sh\nNODE_OPTIONS="--import=' + pathToFileURL(shim).href + '" exec "' + node + '" "$@"\n');
    await Deno.chmod(wrapper, 0o700);
    const { version } = JSON.parse(await Deno.readTextFile(join(packageRoot, 'package.json')));
    const profile = { tenant: 'a', accountId: 'a'.repeat(32), tokenEnv: 'TOKEN_A', stateDir };
    const logged = [];
    const service = await commandService({ packageRoot, version, node: wrapper, workDir: work, preflight: true,
      profiles: [profile], sites: [], environment: { TOKEN_A: 'offline-token' }, log: line => logged.push(line) });
    await body({ dir, stateDir, work, temp, requests, logged,
      preflight: () => service.run(PREFLIGHT_COMMAND, 'a', { name: 'blog' }) });
  } finally { await Deno.remove(dir, { recursive: true }); }
}

// Name, type, size, mode and change times of each entry of a tree.
async function tree(path, found = []) {
  const info = await Deno.lstat(path);
  found.push([path, info.isDirectory, info.size, info.mode, info.mtime?.getTime(), info.ctime?.getTime()].join(' '));
  if (info.isDirectory) {
    const names = [];
    for await (const entry of Deno.readDir(path)) names.push(entry.name);
    for (const name of names.sort()) await tree(join(path, name), found);
  }
  return found;
}

const ready = { kind: 'preflight', result: { site: 'blog', state: 'ready', checks: [{ id: 'workers-subdomain', state: 'verified' }] } };

Deno.test('P7 a preflight of the packed CLI sends GET requests only and writes nothing, with and without a held lock', () =>
  packed(async f => {
    for (const held of [false, true]) {
      if (held) await Deno.writeTextFile(join(f.stateDir, 'sites', 'blog.lock'), Deno.pid + '\nstart\ntoken\n', { mode: 0o600 });
      const read = async () => [await tree(f.stateDir), await tree(f.work), await tree(f.temp)];
      const before = await read();
      assert.ok(before[0].length >= 2);
      assert.deepEqual(await f.preflight(), ready, held ? 'held lock' : 'no lock');
      assert.deepEqual(await read(), before);
    }
    const requests = (await Deno.readTextFile(f.requests)).trim().split('\n');
    assert.deepEqual(requests.filter(line => !line.startsWith('GET https://api.cloudflare.com/')), []);
    assert.equal(requests.length, 2);
    assert.deepEqual(f.logged, []);
  }));

Deno.test('P8 the projector takes the refusal of the packed CLI', () => packed(async f => {
  await Deno.writeTextFile(join(f.dir, 'deny'), '');
  const result = await f.preflight();
  assert.deepEqual(result, { kind: 'preflight', result: { site: 'blog', state: 'permission-denied',
    checks: [{ id: 'workers-subdomain', state: 'permission-denied' }] } });
}));
