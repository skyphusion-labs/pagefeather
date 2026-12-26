import process from 'node:process';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { sqliteDriver, sqliteStore } from './sqlite.mjs';
import { migrateStore } from './schema.mjs';
import { checkedCopy } from './fixtures/checked-copy.mjs';
import { execute } from './execution.mjs';

async function nodePath() {
  const result = await new Deno.Command('node', { args: ['-p', 'process.execPath'] }).output();
  assert.equal(result.success, true);
  return new TextDecoder().decode(result.stdout).trim();
}

Deno.test('only server-approved names reach a CLI entry', async () => {
  const cwd = await Deno.makeTempDir();
  try {
    const node = await nodePath();
    const entry = join(cwd, 'entry.mjs');
    const config = { node, entry, cwd, args: [], env: {} };
    await Deno.writeTextFile(entry, `
      console.log(JSON.stringify({schema:1, code:0, ok:true, command:'status',
        result: [process.env.CLOUDFLARE_ACCOUNT_ID, process.env.CLOUDFLARE_API_TOKEN, process.env.PATH, process.env.HOME]}));
    `);
    for (const key of ['NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS', 'NODE_USE_ENV_PROXY',
      'HTTPS_PROXY', 'NODE_DEBUG', 'ARBITRARY', 'cloudflare_account_id']) {
      const result = await execute({ ...config, env: { [key]: 'x' }, allowedEnv: [key] });
      assert.equal(result.kind, 'invalid_configuration', key);
    }
    const env = { CLOUDFLARE_ACCOUNT_ID: 'account', CLOUDFLARE_API_TOKEN: 'fixture' };
    assert.deepEqual((await execute({ ...config, env })).result.result, ['account', 'fixture', null, null]);
    const offline = await execute({ ...config, env: { HOME: cwd } });
    assert.equal(offline.kind, 'result');
    assert.deepEqual(offline.result.result, [null, null, null, cwd]);
    for (const invalid of [{ HOME: '/' }, { ...env, HOME: cwd }]) {
      assert.equal((await execute({ ...config, env: invalid, allowedEnv: ['HOME'] })).kind, 'invalid_configuration');
    }
  } finally {
    await Deno.remove(cwd, { recursive: true });
  }
});

Deno.test('provider values must be strings before launch', async () => {
  const node = await nodePath();
  const cwd = Deno.cwd();
  const entry = join(cwd, 'unused-' + crypto.randomUUID());
  const config = { node, cwd, entry, args: [] };
  const valid = { CLOUDFLARE_ACCOUNT_ID: 'account', CLOUDFLARE_API_TOKEN: 'fixture' };
  // Valid strings reach the entry check. Invalid values must stop earlier.
  assert.equal((await execute({ ...config, env: valid })).kind, 'spawn_failed');
  for (const key of Object.keys(valid)) {
    for (const value of [42, null, { toString: () => 'fixture' }]) {
      const env = { ...valid, [key]: value };
      const result = await execute({ ...config, env });
      assert.equal(result.kind, 'invalid_configuration', key + ' accepted ' + typeof value);
    }
  }
});

Deno.test('missing entry fails before starting Node', async () => {
  const cwd = Deno.cwd();
  const node = await nodePath();
  const entry = join(cwd, 'missing-' + crypto.randomUUID());
  assert.equal((await execute({ node, entry, cwd, args: [], env: {} })).kind, 'spawn_failed');
});

Deno.test('startup refuses each store that is not the current version and never migrates it', async () => {
  const dir = await Deno.makeTempDir();
  const path = join(dir, 'auth.db');
  const store = sqliteStore(path);
  const objects = () => JSON.stringify(store.db.prepare('SELECT name, sql FROM sqlite_master ORDER BY name').all());
  const start = async () => {
    const before = objects();
    const { code, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ['run', '--no-prompt', '--allow-env=PF_MANAGEMENT_SQLITE,PF_MANAGEMENT_PORT,PF_MANAGEMENT_STATUS_CONFIG,PF_MANAGEMENT_ORIGIN,' +
          'PF_MANAGEMENT_STORE_ID,PF_MANAGEMENT_GENERATION',
        '--allow-read=' + dir, '--allow-write=' + dir, 'management/serve.mjs'],
      clearEnv: true, env: { PF_MANAGEMENT_SQLITE: path, PF_MANAGEMENT_STORE_ID: 'store-1', PF_MANAGEMENT_GENERATION: '1' },
    }).output();
    assert.notEqual(code, 0);
    assert.equal(objects(), before, 'startup changed the schema');
    return new TextDecoder().decode(stderr);
  };
  try {
    assert.match(await start(), /Unsupported management schema/);
    store.db.exec(readFileSync('management/fixtures/schema-v1.sql', 'utf8'));
    assert.match(await start(), /Expected version 4\. For a store of an older version, .*"pagefeather manage upgrade --provider local".* with no install record: .*run management\/migrate\.mjs/);
    const old = sqliteDriver(store.db);
    await migrateStore(old, readFileSync('management/schema.sql', 'utf8'), await checkedCopy(old));
    store.db.exec("INSERT INTO writer_authority VALUES (1, 'store-1', 1, 'active')");
    // No network grant. Only a supported schema and the named store may reach the bind attempt.
    assert.match(await start(), /Requires net access/);
    store.db.exec('DROP INDEX operations_active');
    assert.match(await start(), /Unsupported management schema/);
    store.db.exec(readFileSync('management/schema.sql', 'utf8'));
    assert.match(await start(), /Requires net access/);
    store.db.exec('INSERT INTO schema_version VALUES (5)');
    assert.match(await start(), /Unsupported management schema/);
    store.db.exec('DELETE FROM schema_version');
    assert.match(await start(), /Unsupported management schema/);
  } finally {
    store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('normal CLI exit stops a live background process in the same group', async () => {
  const node = await nodePath();
  const cwd = Deno.cwd();
  const entry = join(cwd, 'management/fixtures/runtime-exit.mjs');
  const execution = await execute({ node, entry, cwd, args: [], env: {}, timeout: 5000 });
  assert.equal(execution.kind, 'result');
  assert.equal(execution.result.code, 0);
  const { pid } = execution.result.result;
  assert.ok(Number.isSafeInteger(pid) && pid > 1);

  // Allow time for reaping. The fixture self-exits after eight seconds
  // even if cleanup breaks. Never send a terminating signal to a reused PID.
  const start = performance.now();
  for (;;) {
    try { process.kill(pid, 0); }
    catch (error) {
      if (error.code !== 'ESRCH') throw error;
      break;
    }
    assert.ok(performance.now() - start < 2000, 'background process survived normal CLI exit');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
});
