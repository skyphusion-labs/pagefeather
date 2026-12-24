// The checks of the upgrade part of the end-to-end run (tests/management/e2e-upgrade.mjs). In each case the
// upgrade of the simulated provider does one wrong thing, and the named step must be the one that says so.
// The control is the whole order in e2e_test.mjs: with nothing wrong, each of these steps is a pass.
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fakeCloud, freshOf } from './fixtures/fake-providers.mjs';
import { runE2e } from '../tests/management/e2e.mjs';
import { INSTALLER_LINE, KEPT, MARKER, PASSKEY_AFTER, UPGRADE, buildPackages } from '../tests/management/e2e-upgrade.mjs';

const built = await Deno.makeTempDir({ prefix: 'pf-build-' });
const packages = buildPackages(built);
globalThis.addEventListener('unload', () => Deno.removeSync(built, { recursive: true }));

// wrong: called one time with the store, when the code of the second package is uploaded.
async function run(wrong, given = packages) {
  const work = await Deno.makeTempDir(), lines = [], cloud = fakeCloud({ app: true });
  let done = false;
  const fetchImpl = async (url, init = {}) => {
    if (!done && init.method === 'PUT' && init.body instanceof FormData &&
        (await init.body.get('service.mjs')?.text())?.includes(MARKER)) {
      done = true;
      wrong([...cloud.state.databases.values()][0].db);
    }
    return cloud.fetchImpl(url, init);
  };
  try {
    await runE2e({ provider: 'cloudflare', work, expiryWait: 0, waits: async () => {}, fetchImpl,
      freshImpl: freshOf(fetchImpl), env: { CLOUDFLARE_API_TOKEN: 'fixture', CLOUDFLARE_ACCOUNT_ID: 'fixture-account' },
      extra: { store: cloud.store, sleep: async () => {}, lossWindow: 0 }, packages: given, out: line => lines.push(line) });
    return lines.join('\n');
  } finally { await Deno.remove(work, { recursive: true }); }
}

// A change of one audit row. The rules of the store stay.
const changedAudit = db => {
  const rule = db.prepare("SELECT sql FROM sqlite_master WHERE name = 'audit_update'").get().sql;
  db.exec("DROP TRIGGER audit_update; UPDATE audit SET actor = 'x' WHERE seq = 2");
  db.exec(rule);
};
const cases = [
  ['the second package is the first one', UPGRADE, 'the served code is not the bundle of the second package',
    () => {}, { ...packages, to: packages.from }],
  ['an audit row changes', KEPT, 'the history changed', changedAudit],
  ['a grant is gone', KEPT, 'the enrollment, a grant, a passkey or a token is not as it was',
    db => db.exec("DELETE FROM grants WHERE action = 'operations.read'")],
  ['the passkey is revoked', PASSKEY_AFTER, 'confirm with the passkey', db => db.exec('UPDATE passkeys SET enabled = 0')],
];

// The children that build the packages get a fixed list of variables, so no provider key (M1 of the review
// of PR 4245). The shims write down what each child got, then run the real program.
Deno.test('e2e upgrade: no child of the package build gets a variable of the run', async () => {
  const folder = await Deno.makeTempDir(), path = Deno.env.get('PATH');
  const real = path.split(':').map(item => item + '/npm').find(item => existsSync(item));
  const shim = async (name, program) => {
    await Deno.writeTextFile(`${folder}/${name}`,
      `#!/bin/sh\nenv > "${folder}/${name}-$$.env"\nexec "${program}" "$@"\n`, { mode: 0o755 });
    return `${folder}/${name}`;
  };
  try {
    await shim('npm', real);
    const deno = await shim('deno', Deno.execPath());
    Deno.env.set('CLOUDFLARE_API_TOKEN', 'dummy-key-of-this-test');
    Deno.env.set('PATH', folder + ':' + path);
    await Deno.mkdir(folder + '/built');
    buildPackages(folder + '/built', { deno });
    const seen = [...Deno.readDirSync(folder)].map(entry => entry.name).filter(name => name.endsWith('.env')).sort();
    // The control: both pack calls and the build went through a shim.
    assert.deepEqual(seen.map(name => name.split('-')[0]), ['deno', 'npm', 'npm']);
    const got = seen.filter(name => readFileSync(`${folder}/${name}`, 'utf8').includes('dummy-key-of-this-test'));
    assert.deepEqual(got.map(name => name.split('-')[0]), [], 'children that got the key');
  } finally {
    Deno.env.set('PATH', path);
    Deno.env.delete('CLOUDFLARE_API_TOKEN');
    await Deno.remove(folder, { recursive: true });
  }
});

// The second package with the bundle of the second and the installer of the first (S3 of #4261).
Deno.test('e2e upgrade: an upgrade by the installer of the first package is red', async () => {
  const folder = await Deno.makeTempDir();
  const tar = (...args) => assert.ok(new Deno.Command('tar', { args, cwd: folder }).outputSync().success);
  try {
    tar('-xzf', packages.to);
    const installer = folder + '/package/management/install/command.mjs';
    const lines = (await Deno.readTextFile(installer)).split('\n');
    const kept = lines.filter(line => !line.includes(INSTALLER_LINE));
    assert.equal(kept.length, lines.length - 1);
    await Deno.writeTextFile(installer, kept.join('\n'));
    tar('-czf', 'old-installer.tgz', 'package');
    const report = await run(() => {}, { ...packages, to: folder + '/old-installer.tgz' });
    const line = report.split('\n').find(text => text.startsWith('FAIL     ' + UPGRADE));
    assert.ok(line?.includes('the upgrade was not run by the installer of the second package'), report);
  } finally { await Deno.remove(folder, { recursive: true }); }
});

for (const [title, step, reason, wrong, given] of cases) {
  Deno.test('e2e upgrade: ' + title, async () => {
    const report = await run(wrong, given);
    const line = report.split('\n').find(text => text.startsWith('FAIL     ' + step));
    assert.ok(line?.includes(reason), report);
  });
}
