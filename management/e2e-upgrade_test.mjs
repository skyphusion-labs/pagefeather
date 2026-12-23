// The checks of the upgrade part of the end-to-end run (tests/management/e2e-upgrade.mjs). In each case the
// upgrade of the simulated provider does one wrong thing, and the named step must be the one that says so.
// The control is the whole order in e2e_test.mjs: with nothing wrong, each of these steps is a pass.
import assert from 'node:assert/strict';
import { fakeCloud, freshOf } from './fixtures/fake-providers.mjs';
import { runE2e } from '../tests/management/e2e.mjs';
import { KEPT, MARKER, PASSKEY_AFTER, UPGRADE, buildPackages } from '../tests/management/e2e-upgrade.mjs';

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

for (const [title, step, reason, wrong, given] of cases) {
  Deno.test('e2e upgrade: ' + title, async () => {
    const report = await run(wrong, given);
    const line = report.split('\n').find(text => text.startsWith('FAIL     ' + step));
    assert.ok(line?.includes(reason), report);
  });
}
