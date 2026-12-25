// "manage upgrade" and "manage restore --from file" on the local D1 of Wrangler (#4692). The other tests use
// SQLite in Node, and D1 gives some replies another form. No account and no network. An offline pass says
// nothing about Time Travel.
//   node tests/management/store-d1-drill.mjs [the package.json of an installed Wrangler]
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { copiesFolder, copyName, headParts, recordedCopy, tableDigests } from '../../management/install/store-copy.mjs';
import { newRecord, saveRecord } from '../../management/install/record.mjs';
import { hostedRestore, restoreStore } from '../../management/install/store-restore.mjs';
import { upgradeStore, versionOf } from '../../management/install/store-upgrade.mjs';
import { connect } from '../../management/race/connect.mjs';
import { localD1 } from '../../management/race/rehearse.mjs';
import { schemaStatements, storeHead } from '../../management/schema.mjs';
import { managementStore, newClaimId } from '../../management/store.mjs';

const wrangler = resolve(process.argv[2] ?? join(import.meta.dirname, '../../deploy/tools/package.json'));
const oldSchema = version => readFileSync(new URL(`../../management/fixtures/schema-v${version}.sql`, import.meta.url), 'utf8');
const TOKEN = 'a'.repeat(64);
const claim = () => ({ claimId: newClaimId(), actor: 'drill' });

for (const version of [1, 2, 3]) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'pf-d1-drill-'))), recordPath = join(folder, 'record.json');
  const base = await localD1(wrangler), { driver, close } = connect(base.target);
  const record = newRecord({ provider: 'cloudflare', account: 'local', origin: 'https://drill.example' });
  const save = () => saveRecord(recordPath, record), said = [], out = line => said.push(line);
  const rows = async sql => (await driver.read({ sql, params: [] })).rows;
  try {
    save();
    await driver.atomic(schemaStatements(oldSchema(version)));
    if (version > 1) assert.ok(await managementStore(driver, record).writers.initialize(claim()));
    await driver.atomic([
      { sql: "INSERT INTO tenants VALUES ('t')", params: [] },
      { sql: "INSERT INTO principals VALUES ('t', 'p')", params: [] },
      { sql: "INSERT INTO sites (tenant, id) VALUES ('t', 's')", params: [] },
      { sql: 'INSERT INTO tokens (digest, tenant, principal, expires_at) VALUES (?, ?, ?, ?)', params: [TOKEN, 't', 'p', 9999999999999] },
      { sql: "INSERT INTO grants VALUES ('t', 'p', 's', 'sites.read')", params: [] },
    ]);
    const before = await tableDigests(driver);
    const upgrade = () => upgradeStore(driver, { owner: { record, save }, provider: 'cloudflare', options: { confirmStoreVersion: '4' },
      folder: copiesFolder(recordPath), stopped() {}, copy: from => recordedCopy(driver, { record, recordPath, from, out }), out });
    await upgrade();
    assert.equal(await versionOf(driver), 4);
    // The point of this drill: this text differs from that of the copy file, and the parts are equal.
    assert.ok(Array.isArray(JSON.parse(await storeHead(driver))[2]), 'D1 gives the writer rows as a list');
    assert.ok(await managementStore(driver, record).tokens.revoke({ ...claim(), tenant: 't', digest: TOKEN }));
    const count = version === 1 ? 'unknown' : 1;
    const open = async () => driver;
    assert.equal(await restoreStore({ record, path: "/drill/record.json", save, out,
      options: { copy: copyName(record.copies[0]), from: 'file', confirmLostWrites: String(count) },
      host: { stopped() {}, live: async () => ({ driver }), ...hostedRestore({ open, travel() { throw new Error('no Time Travel here'); }, settled() {} }) } }), 0);
    const after = await tableDigests(driver);
    if (version === 1) assert.deepEqual(after, before);
    else {
      assert.deepEqual({ ...after, writer_authority: 0 }, { ...before, writer_authority: 0 });
      assert.deepEqual(headParts(await storeHead(driver)).writers, [[record.storeId, 2, 'active']]);
      assert.ok(said.some(line => line.includes(TOKEN)), 'the lost revoke is printed');
    }
    assert.equal((await rows('SELECT revoked_at FROM tokens'))[0].revoked_at, null);
    // The name of a copy has the second in it.
    await new Promise(done => setTimeout(done, 1100));
    await upgrade();
    assert.deepEqual([await versionOf(driver), headParts(await storeHead(driver)).writers], [4, [[record.storeId, 2, 'active']]]);
    console.log(`local D1: a version ${version} store was moved, restored and moved again`);
  } finally {
    close();
    await base.close();
    rmSync(folder, { recursive: true, force: true });
  }
}
