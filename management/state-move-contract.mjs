// The cases of a state move. They use only drivers, so each provider can be one
// side: moveCases[name](open). open(role) resolves to { driver } on a new, empty
// database that has schema.sql. role is source, copy or third.
import assert from 'node:assert/strict';
import { actions, siteAddRequest } from './actions.mjs';
import { issueToken } from './auth.mjs';
import { approved, confirmable, everyWrite, everything, id, kind, raw, registerPasskey, rows, setup, site,
  submitWrite, digestOf, TTL, writeRequest } from './store-contract.mjs';
import { STATE_TABLES, StateTransferError, canonical, readSnapshot, stageSnapshot, validateSnapshot, verifyStaged } from './state-snapshot.mjs';
import { activateMove, cancelMove, pauseSource, previewMove, resumeSource } from './state-move.mjs';
import { HOST_CHANGE_MARGIN, managementStore, moveSteps } from './store.mjs';
import { StoreError, WORK } from './store-driver.mjs';

export const HOST = 'manage.example';
const PRIVATE = 'PRIVATE-MARKER';
export const bindings = [['t', 's'], ['t', 's2'], ['u', 's'], ['v', 's']].map(([tenant, name]) => ({ tenant, site: name, ready: true }));
const op = () => ({ claimId: id(), actor: 'op' });
export const sideOf = ({ driver }, storeId, lossWindow = 0) => ({ driver, storeId, host: HOST, lossWindow });
const refusedWith = async (promise, code, message = /./) => {
  const error = await promise.then(() => null, e => e);
  assert.ok(error instanceof StateTransferError, 'expected ' + code + ', got ' + (error ?? 'no error'));
  assert.equal(error.code, code, error.message);
  assert.match(error.message, message);
  assert.doesNotMatch(error.message, new RegExp(PRIVATE + '|store-1|wp\\.example'));
  return error;
};
const audits = async f => (await rows(f, 'SELECT count(*) AS n FROM audit'))[0].n;
const writerOf = async ({ driver }) => (await driver.read({ sql: 'SELECT store_id, generation, phase FROM writer_authority', params: [] })).rows[0];

// A store with one of each kind of write in its history, and with open work.
export async function usedStore(host) {
  const f = await setup(host);
  await everyWrite(f, (name, send) => kind(send({ claimId: id() }), 'won', name));
  // Finish the run that the last confirmation started.
  for (const { id: operationId } of await rows(f, "SELECT id FROM operations WHERE state = 'running'")) {
    await kind(f.store.operations.recover({ ...op(), ...site, operationId }), 'won');
    await kind(f.store.operations.settle({ ...op(), ...site, operationId, state: 'failed' }), 'won');
  }
  const open = {};
  open.request = JSON.stringify({ command: 'write', value: PRIVATE });
  open.queued = await submitWrite(f, 'queued', { request: open.request });
  open.approval = await approved(f, 'approved');
  const lost = await approved(f, 'lost');
  await kind(f.store.operations.claim({ claimId: id(), ...lost }), 'won');
  await kind(f.store.operations.recover({ ...op(), ...site, operationId: lost.operationId }), 'won');
  open.unknown = lost.operationId;
  open.confirm = await confirmable(f, 'open');
  open.link = digestOf();
  await kind(f.store.passkeys.issueLink({ ...op(), ...site, principal: 'dev', digest: open.link, ttl: TTL }), 'won');
  open.pending = await registerPasskey(f, 'dev', 'cred_pending');
  await raw(f, "UPDATE operations SET result = ? WHERE state = 'completed'",
    JSON.stringify({ code: 1, ok: false, error: { kind: 'provider', detail: PRIVATE }, path: '/home/' + PRIVATE }));
  return Object.assign(f, { open });
}

// The steps of the operator, up to and with the copy.
export async function stagedMove(source, destination, generation = 1) {
  const paused = await pauseSource({ source, generation, ...op() });
  assert.equal(paused.generation, generation + 1);
  const snapshot = JSON.parse(JSON.stringify(await readSnapshot(source)));
  await stageSnapshot(destination, snapshot, { expectedStoreId: destination.storeId, claimId: id() });
  return snapshot;
}
export const claims = () => ({ retire: id(), open: id(), abandon: id(), reclaim: id() });
export const activation = (source, destination, snapshot, claimIds = claims()) =>
  ({ source, destination, snapshot, bindings, claimIds, actor: 'op' });
const begin = async open => {
  const f = await usedStore(await open('source'));
  const source = sideOf(f, 'store-1'), copy = await open('copy'), destination = sideOf(copy, 'store-2');
  return { f, source, copy, destination };
};
// Unknown work blocks its site until the operator settles it.
const settle = ({ store }, f) => kind(store.operations.settle({ ...op(), ...site, operationId: f.open.unknown, state: 'failed' }), 'won');
const storeAt = (host, storeId, generation) => managementStore(host.driver, { storeId, generation });

// The service that has the settings of the old writer, with its tokens back.
async function oldWriter(f, storeId, generation, create) {
  assert.notDeepEqual(await writerOf(f), { store_id: storeId, generation, phase: 'active' }, 'this is the current writer');
  await raw(f, "UPDATE tokens SET revoked_at = NULL WHERE digest IN (?, ?)", f.dev.digest, f.lead.digest);
  return { ...f, store: create(f.driver, { storeId, generation, commands: ['site-add'] }) };
}
const refusesOldWriter = (name, send) => kind(send({ claimId: id() }), 'refused', name);
// The number of names that everyWrite gives.
export const WRITE_KINDS = 30;

// Each kind of write from a service that has the settings of the old writer. The
// store must not change. Then the control: the same write wins if this database
// has the old writer row again. So each refusal came from the writer row.
export async function oldWriterChangesNothing(f, storeId, generation, create = managementStore) {
  const now = await writerOf(f);
  const set = row => raw(f, 'UPDATE writer_authority SET generation = ?, phase = ?', row.generation, row.phase);
  const old = await oldWriter(f, storeId, generation, create);
  const kinds = new Set();
  await everyWrite(old, async (name, send) => {
    const before = await everything(f);
    await refusesOldWriter(name, send);
    assert.equal(await everything(f), before, name + ' of the old writer changed the store');
    await set({ generation, phase: 'active' });
    await kind(send({ claimId: id() }), 'won', name + ' control');
    await set(now);
    kinds.add(name);
  });
  return kinds.size;
}
// The control of this check, for a store that does not look at the writer row.
// It runs each kind, and gives the names for which the check is red because the
// old writer won. Kinds that do not need each other run at the same time.
export async function oldWriterWins(f, storeId, generation, create) {
  const red = new Set(), notRed = new Set();
  await everyWrite(await oldWriter(f, storeId, generation, create), async (name, send) => {
    const error = await refusesOldWriter(name, send).then(() => null, e => e);
    if (error && error.code !== 'ERR_ASSERTION') throw error;
    (error?.actual === 'won' ? red : notRed).add(name);
  }, { together: true });
  return { red: [...red].filter(name => !notRed.has(name)), notRed: [...notRed] };
}

// A driver that loses one request. With arrived, the store has it, and only the
// answer is lost.
export const losing = (driver, method, at, arrived) => {
  let n = 0;
  const next = (name, run) => async input => {
    if (name !== method || ++n !== at) return run(input);
    if (arrived) await run(input);
    throw new StoreError('unknown');
  };
  return { ...driver, read: next('read', s => driver.read(s)), atomic: next('atomic', s => driver.atomic(s)), calls: () => n };
};
export const activeCount = async sides => (await Promise.all(sides.map(writerOf))).filter(row => row?.phase === 'active').length;

export const moveCases = {
  async 'the copy keeps the history, and repeats nothing'(open) {
    const { f, source, copy, destination } = await begin(open);
    const preview = await previewMove({ source, destination, bindings });
    assert.equal(preview.canPause, true);
    assert.deepEqual([preview.running, preview.willBeCancelled, preview.notKnown, preview.passkeysToEnableAgain], [0, 3, 1, 1]);
    assert.ok(Object.values(preview.notCopied).every(n => n > 0), JSON.stringify(preview.notCopied));
    const snapshot = await stagedMove(source, destination);
    const before = await f.store.audit.verify();
    const { generation } = await activateMove(activation(source, destination, snapshot));
    assert.equal(generation, 4);
    const store = storeAt(copy, 'store-2', generation), g = { ...f, driver: copy.driver, store };
    assert.equal(before.ok, true);
    assert.equal((await store.audit.verify()).ok, true);
    // The last row of before is the pause, or the retirement of the source.
    assert.equal((await store.audit.verify({ count: snapshot.audit.count })).full, snapshot.audit.full);
    for (const name of ['tenants', 'principals', 'sites', 'grants', 'grant_actions']) {
      const list = 'SELECT * FROM ' + name + ' ORDER BY ' + Object.keys(STATE_TABLES[name]).join(', ');
      assert.deepEqual(await rows(g, list), await rows(f, list), name);
    }
    const states = 'SELECT id, key, digest, change_id, created, state, run_claim FROM operations ORDER BY id';
    assert.deepEqual(await rows(g, states), (await rows(f, states)).map(row => row.state === 'queued' ? { ...row, state: 'cancelled' } : row));
    assert.deepEqual(await rows(g, "SELECT DISTINCT request FROM operations"), [{ request: '' }]);
    assert.deepEqual(await rows(g, "SELECT DISTINCT result FROM operations WHERE state = 'completed'"),
      [{ result: '{"code":1,"ok":false,"error":{"kind":"provider"}}' }]);
    const revision = 'SELECT tenant, site, revision FROM ';
    for (const name of ['enrollments', 'policies']) {
      assert.deepEqual(await rows(g, revision + name + ' ORDER BY tenant, site'),
        (await rows(f, revision + name + ' ORDER BY tenant, site')).map(row => ({ ...row, revision: row.revision + 1 })), name);
    }

    const approvals = host => rows(host, 'SELECT id, consumed_at, expires_at FROM approvals ORDER BY id');
    const expected = (await approvals(f)).map(row => row.consumed_at === null ? { ...row, expires_at: 0 } : row);
    assert.ok(expected.some(row => row.expires_at === 0) && expected.some(row => row.expires_at > 0), 'control');
    assert.deepEqual(await approvals(g), expected);

    // Nothing that was open works, also not with the tokens and passkeys back.
    const { open: old } = f;
    assert.deepEqual(await rows(g, 'SELECT count(*) AS n FROM tokens WHERE revoked_at IS NULL'), [{ n: 0 }]);
    await kind(store.operations.submit({ claimId: id(), ...site, key: 'new', request: writeRequest, action: actions.write,
      requesterDigest: f.dev.digest, ttl: TTL }), 'refused', 'an old token');
    await raw(g, 'UPDATE tokens SET revoked_at = NULL');
    await raw(g, 'UPDATE passkeys SET enabled = 1');
    await settle(g, f);
    for (const [name, send] of Object.entries({
      'an approval that was not used': () => store.operations.claim({ claimId: id(), ...old.approval }),
      'a queued operation': () => store.approvals.issue({ claimId: id(), ...site, operationId: old.queued,
        approverDigest: f.lead.digest, configRevision: 'c1', ttl: TTL }),
      'a confirmation': () => store.challenges.confirm({ claimId: id(), ...old.confirm }),
      'an enrollment link': () => store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'register',
        digest: digestOf(), linkDigest: old.link, ttl: TTL }),
      'a pending registration': () => store.passkeys.accept({ ...op(), ...site, pendingId: old.pending.pendingId, code: old.pending.code }),
    })) await kind(send(), 'refused', name);
    // The approval stays refused if its operation is put back in the queue.
    await raw(g, "UPDATE operations SET state = 'queued', expires_at = 9999999999999 WHERE id = ?", old.approval.operationId);
    await kind(store.operations.claim({ claimId: id(), ...old.approval }), 'refused', 'an old approval alone');
    // A retry key of the source does not start its operation again.
    const again = await store.operations.submit({ claimId: id(), ...site, key: 'queued', request: old.request,
      action: actions.write, requesterDigest: f.dev.digest, ttl: TTL });
    assert.notEqual(again.kind, 'won');
    // The control: new authority and new work are accepted.
    await kind(store.operations.claim({ claimId: id(), ...await approved(g, 'after the move') }), 'won', 'control');
  },

  async 'after the move no kind of write from the old writer changes a store'(open) {
    const { f, source, copy, destination } = await begin(open);
    const snapshot = await stagedMove(source, destination);
    await activateMove(activation(source, destination, snapshot));
    assert.deepEqual(await writerOf(source), { store_id: 'store-1', generation: 3, phase: 'paused' });
    assert.deepEqual(await writerOf(destination), { store_id: 'store-2', generation: 4, phase: 'active' });
    assert.deepEqual(await rows(f, 'SELECT count(*) AS n FROM tokens WHERE revoked_at IS NULL'), [{ n: 0 }]);
    // No change of phase wakes the source, and the old settings do not fit the copy.
    for (const generation of [1, 2, 3]) for (const phase of ['active', 'paused']) {
      await kind(storeAt(f, 'store-1', generation).writers.advance({ ...op(), phase }), 'refused', phase + generation);
      await kind(storeAt(copy, 'store-1', generation).tenants.add({ ...op(), tenant: 'x' }), 'refused', 'the copy');
    }
    await refusedWith(resumeSource({ source, generation: 3, ...op() }), 'authority');
    await refusedWith(readSnapshot(source), 'authority', /was moved/);
    const mine = await everything({ driver: copy.driver });
    // everyWrite adds the tenant v and other rows, so remove the ones of usedStore.
    assert.equal(await oldWriterChangesNothing(await freshNames(f), 'store-1', 1), WRITE_KINDS);
    assert.equal(await everything({ driver: copy.driver }), mine);
    await kind(storeAt(copy, 'store-2', 4).tenants.add({ ...op(), tenant: 'x' }), 'won', 'control');
  },

  async 'a passkey of the source is refused after the move, until the operator enables it'(open) {
    const { f, source, copy, destination } = await begin(open);
    const snapshot = await stagedMove(source, destination);
    const { generation } = await activateMove(activation(source, destination, snapshot));
    const g = await newTokens(f, copy, generation);
    await settle(g, f);
    const input = await freshChange(g, f.open.confirm.credentialId);
    await kind(g.store.challenges.confirm({ claimId: id(), ...input }), 'refused');
    const enable = (more, store = g.store) => store.passkeys.enable({ ...op(), ...site, credentialId: input.credentialId, host: HOST, ...more });
    await kind(enable({ host: 'other.example' }), 'refused', 'another host name');
    await kind(enable({ site: 's2' }), 'refused', 'another site');
    await kind(enable({ credentialId: 'two' }), 'refused', 'an operator disabled it before the move');
    await kind(enable({}, storeAt(copy, 'store-2', generation - 1)), 'refused', 'an old generation');
    await kind(enable({}, storeAt(f, 'store-1', 1)), 'refused', 'the old writer');
    for (const host of [undefined, '', 'Manage.example', 'https://manage.example']) assert.throws(() => enable({ host }), /Invalid store input: host/);
    await kind(g.store.challenges.confirm({ claimId: id(), ...input }), 'refused', 'after the refusals');
    await raw(g, "UPDATE sites SET state = 'removed' WHERE tenant = 't' AND id = 's'");
    await kind(enable(), 'refused', 'a removed site');
    await raw(g, "UPDATE sites SET state = 'active' WHERE tenant = 't' AND id = 's'");
    await kind(enable(), 'won');
    const on = await rows(g, 'SELECT credential_id FROM passkeys WHERE enabled = 1');
    assert.deepEqual(on, [{ credential_id: input.credentialId }], 'only the passkey that the operator named');
    await kind(enable(), 'refused', 'it is on');
    await kind(g.store.challenges.confirm({ claimId: id(), ...input }), 'won');
    await kind(g.store.passkeys.disable({ ...op(), ...site, credentialId: input.credentialId }), 'won');
    await kind(enable(), 'refused', 'an operator disabled it after the move');
    assert.equal((await g.store.audit.verify()).ok, true);
  },

  async 'a passkey that the move turned off can be revoked, one time, and then no operator enables it'(open) {
    const { f, source, copy, destination } = await begin(open);
    const { generation } = await activateMove(activation(source, destination, await stagedMove(source, destination)));
    const { passkeys, audit } = storeAt(copy, 'store-2', generation), { credentialId } = f.open.confirm;
    assert.equal((await passkeys.get(site.tenant, site.site, credentialId)).enabled, 0);
    await kind(passkeys.disable({ ...op(), ...site, credentialId: 'no-such-passkey' }), 'refused');
    await kind(passkeys.disable({ ...op(), ...site, credentialId }), 'won');
    await kind(passkeys.disable({ ...op(), ...site, credentialId }), 'refused', 'a second time');
    await kind(passkeys.enable({ ...op(), ...site, credentialId, host: HOST }), 'refused', 'it was revoked');
    assert.equal((await audit.verify()).ok, true);
  },

  async 'a passkey stays off after a move from another host name'(open) {
    const { f, source, copy, destination } = await begin(open);
    const first = await stagedMove(source, destination);
    const { generation } = await activateMove(activation(source, destination, first));
    // The copy works under another name. One passkey is registered there.
    const renamed = { ...destination, host: 'other.example' };
    const middle = { ...f, driver: copy.driver, store: storeAt(copy, 'store-2', generation) };
    const { pendingId, code } = await registerPasskey(middle, 'dev', 'cred_new');
    await kind(middle.store.passkeys.accept({ ...op(), ...site, pendingId, code }), 'won');
    const back = await open('third'), third = { ...sideOf(back, 'store-3'), host: 'other.example' };
    const second = await stagedMove(renamed, third, generation);
    const { generation: last } = await activateMove(activation(renamed, third, second));
    const enable = (credentialId, host) => storeAt(back, 'store-3', last).passkeys.enable({ ...op(), ...site, credentialId, host });
    for (const host of ['other.example', HOST]) await kind(enable(f.open.confirm.credentialId, host), 'refused', host);
    // Two databases can have different clocks, so a passkey of the first day stays off.
    await kind(enable('cred_new', 'other.example'), 'refused', 'near the change of the name');
    await raw(back, "UPDATE passkeys SET created = created + ? WHERE credential_id = 'cred_new'", HOST_CHANGE_MARGIN + 3600000);
    await kind(enable('cred_new', HOST), 'refused');
    await kind(enable('cred_new', 'other.example'), 'won', 'control');
  },

  async 'the snapshot has no secret, and a changed or cut one is refused'(open) {
    const { f, source, destination } = await begin(open);
    await pauseSource({ source, generation: 1, ...op() });
    const snapshot = await readSnapshot(source);
    const text = JSON.stringify(snapshot);
    for (const secret of [PRIVATE, f.dev.token, f.lead.token, 'key_cred_pending']) {
      assert.equal(text.includes(secret), false);
    }
    assert.ok(text.includes(f.dev.digest) && text.includes('key_cred_open'), 'control');
    assert.deepEqual(Object.keys(snapshot.tables), Object.keys(STATE_TABLES));
    const empty = await everything(destination);
    const change = edit => { const copy = structuredClone(snapshot); edit(copy); return copy; };
    const cut = list => { list.splice(-1); };
    const bad = {
      'a cut table': change(s => cut(s.tables.grants)),
      'a cut table with its count': change(s => { cut(s.tables.grants); s.counts.grants--; }),
      'a cut audit log': change(s => { cut(s.tables.audit); s.counts.audit--; }),
      'a changed grant': change(s => { s.tables.grants[0].action = 'sites.write'; s.tables.grants[0].principal = 'dev'; }),
      'a changed host': change(s => { s.host = 'other.example'; }),
      'a changed phase': change(s => { s.cutoff.phase = 'active'; }),
      'an unknown table': change(s => { s.tables.challenges = []; }),
      'an unknown column': change(s => { s.tables.tokens[0].token = 'x'; }),
      'another version': change(s => { s.version = 1; }),
      'an unknown field': change(s => { s.extra = 1; }),
      'half a file': null,
    };
    for (const [name, value] of Object.entries(bad)) {
      const error = await stageSnapshot(destination, value, { expectedStoreId: 'store-2' }).then(() => null, e => e);
      assert.ok(error instanceof StateTransferError, name + ': ' + error);
      assert.equal(await everything(destination), empty, name);
    }
    // A party that also makes a new digest cannot change or cut the audit log alone.
    for (const [name, edit] of Object.entries({
      'an audit row': s => { s.tables.audit[3].actor = 'operator:x'; },
      'the last audit row': s => { cut(s.tables.audit); s.counts.audit--; },
      'an audit row in the middle': s => { s.tables.audit.splice(3, 1); s.counts.audit--; },
      'a private request': s => { s.tables.operations[0].request = PRIVATE; },
      'a private result': s => { s.tables.operations.find(row => row.result).result = JSON.stringify({ code: 0, ok: true, x: PRIVATE }); },
      'a table that was never there': s => { s.tables.challenges = []; },
    })) await assert.rejects(validateSnapshot(await sealed(change(edit))), StateTransferError, name);
    await validateSnapshot(await sealed(snapshot));
    await stageSnapshot(destination, snapshot, { expectedStoreId: 'store-2' });
    // If it changes another table, activation finds the difference to the source.
    const third = sideOf(await open('third'), 'store-3');
    const more = await sealed(change(s => { s.tables.grants = s.tables.grants.slice(1); s.counts.grants--; }));
    await stageSnapshot(third, more, { expectedStoreId: 'store-3' });
    await refusedWith(activateMove(activation(source, third, more)), 'reconcile', /not equal to the snapshot/);
    assert.equal((await writerOf(third)).phase, 'paused');
    await activateMove(activation(source, destination, snapshot));
  },

  async 'the snapshot keeps the Worker of a site, and refuses site rows that cannot be true'(open) {
    const { f, source, destination } = await begin(open);
    const hex = c => c.repeat(32);
    await raw(f, "UPDATE sites SET account_id = ?, worker_name = 'w-one', worker_id = ?, nonce = ? WHERE tenant = 't' AND id = 's'",
      hex('a'), hex('b'), 'c'.repeat(20));
    await pauseSource({ source, generation: 1, ...op() });
    const snapshot = await readSnapshot(source);
    // The rows are sorted again, so only the changed value can be the reason of a refusal.
    const checked = s => {
      for (const [table, list] of Object.entries(s.tables)) {
        if (table !== 'audit') list.sort((a, b) => canonical(a) < canonical(b) ? -1 : 1);
      }
      return sealed(s).then(validateSnapshot);
    };
    const at = (s, tenant, name) => s.tables.sites.find(row => row.tenant === tenant && row.id === name);
    const sites = snapshot.tables.sites;
    assert.deepEqual([at(snapshot, 't', 's').worker_id, at(snapshot, 't', 's2').worker_id], [hex('b'), null]);
    const twin = { account_id: hex('a'), worker_name: 'w-two', worker_id: hex('d') };
    const write = snapshot.tables.operations.find(row => row.required_action === actions.write && row.site === 's');
    const edits = {
      'half of an identity': s => { at(s, 't', 's').worker_id = null; },
      'a Worker with no name': s => { at(s, 't', 's').worker_name = null; },
      'a nonce with no Worker': s => { at(s, 't', 's2').nonce = 'c'.repeat(20); },
      'an account that is not an id': s => { at(s, 't', 's').account_id = 'x'; },
      'a Worker name that is not a name': s => { at(s, 't', 's').worker_name = 'A b'; },
      'one Worker id for two sites': s => { Object.assign(at(s, 't', 's2'), twin, { worker_id: hex('b') }); },
      'one Worker name for two sites': s => { Object.assign(at(s, 't', 's2'), twin, { worker_name: 'w-one' }); },
      'an add that is not there': s => { at(s, 't', 's2').add_id = id(); },
      'an add that is another command': s => { at(s, 't', 's').add_id = write.id; },
      'an unknown state': s => { at(s, 't', 's').state = 'gone'; },
      'a removed site with rights': s => { at(s, 't', 's').state = 'removed'; },
      'a reserved word in a grant': s => { s.tables.grants.find(row => row.site === 's').action = 'sites.update'; },
    };
    for (const [name, edit] of Object.entries(edits)) {
      const copy = structuredClone(snapshot);
      edit(copy);
      await refusedWith(checked(copy), 'incompatible');
    }
    // The controls: two Workers, and a removed site that kept only history.
    const good = structuredClone(snapshot);
    Object.assign(at(good, 't', 's2'), twin);
    await checked(good);
    // Each part that is left on a removed site is refused alone.
    const bare = structuredClone(snapshot), mine = row => row.tenant === 't' && row.site === 's';
    at(bare, 't', 's').state = 'removed';
    const t = bare.tables;
    t.grants = t.grants.filter(row => !mine(row) || row.action === actions.operationsRead);
    bare.counts.grants = t.grants.length;
    for (const row of t.passkeys.filter(mine)) row.enabled = 0;
    for (const row of t.enrollments.filter(mine)) row.state = 'paused';
    for (const row of t.operations.filter(mine)) if (row.state === 'queued') row.state = 'cancelled';
    await checked(bare);
    // A removed site keeps its Worker values, and a live site can have the same Worker.
    const reused = structuredClone(bare);
    Object.assign(at(reused, 't', 's2'), { account_id: hex('a'), worker_name: 'w-one', worker_id: hex('b') });
    await checked(reused);
    for (const [name, edit] of Object.entries({
      grant: s => { s.tables.grants.find(row => mine(row)).action = actions.write; },
      passkey: s => { s.tables.passkeys.find(row => mine(row)).enabled = 1; },
      enrollment: s => { s.tables.enrollments.find(row => mine(row)).state = 'active'; },
      operation: s => { s.tables.operations.find(row => mine(row) && row.state === 'cancelled').state = 'queued'; },
    })) {
      const copy = structuredClone(bare);
      edit(copy);
      await refusedWith(checked(copy), 'incompatible');
    }
    await stageSnapshot(destination, snapshot, { expectedStoreId: 'store-2' });
    await activateMove(activation(source, destination, snapshot));
    assert.deepEqual(await rows({ driver: destination.driver }, 'SELECT * FROM sites ORDER BY tenant, id'),
      await rows(f, 'SELECT * FROM sites ORDER BY tenant, id'));
    assert.equal(sites.length, (await rows(f, 'SELECT id FROM sites')).length);
  },

  // Each add_id here is of a real sites.add. Only the site or only the tenant of it is wrong.
  async 'the snapshot refuses a site with the add of another site'(open) {
    const { f, source } = await begin(open);
    const store = managementStore({ ...f.driver, work: WORK.any }, { storeId: 'store-1', generation: 1, commands: ['site-add'] });
    const add = async (tenant, name, principal, token) => {
      // The used store can have this grant already.
      if (!(await rows(f, 'SELECT 1 FROM grants WHERE tenant = ? AND principal = ? AND site IS NULL AND action = ?',
        tenant, principal, actions.siteAdd)).length) {
        await kind(store.grants.add({ ...op(), tenant, principal, site: null, action: actions.siteAdd }), 'won', 'grant');
      }
      const claimId = id();
      await kind(store.operations.submit({ claimId, tenant, site: name, key: 'add-' + name, request: siteAddRequest(name),
        action: actions.siteAdd, requesterDigest: token.digest, ttl: TTL }), 'won', 'submit ' + tenant + '/' + name);
      return claimId;
    };
    const own = await add('t', 'n', 'dev', f.dev);
    const otherTenant = await add('u', 'n', 'lead', f.stranger);
    const claimId = id();
    await kind(store.operations.submit({ claimId, tenant: 't', site: 'm', key: 'add-m', request: siteAddRequest('m'),
      action: actions.siteAdd, requesterDigest: f.dev.digest, ttl: TTL }), 'won', 'submit t/m');
    await pauseSource({ source, generation: 1, ...op() });
    const snapshot = await readSnapshot(source);
    const given = addId => {
      const copy = structuredClone(snapshot);
      copy.tables.sites.find(row => row.tenant === 't' && row.id === 'n').add_id = addId;
      copy.tables.sites.sort((a, b) => canonical(a) < canonical(b) ? -1 : 1);
      return sealed(copy).then(validateSnapshot);
    };
    await given(own);
    await refusedWith(given(claimId), 'incompatible');
    await refusedWith(given(otherTenant), 'incompatible');
  },

  // A removed site has no binding, and it needs none.
  async 'a removed site needs no binding for the move'(open) {
    const { f, source, destination } = await begin(open);
    await raw(f, "INSERT INTO sites (tenant, id, state) VALUES ('t', 'gone', 'removed')");
    const preview = await previewMove({ source, destination, bindings });
    assert.deepEqual([preview.missingBindings, preview.canPause], [[], true]);
    const snapshot = await stagedMove(source, destination);
    assert.equal((await activateMove(activation(source, destination, snapshot))).generation, 4);
  },

  async 'a copy of a store that was not paused never becomes active'(open) {
    const { f, source, destination } = await begin(open);
    const snapshot = await readSnapshot(source);
    const staged = await stageSnapshot(destination, snapshot, { expectedStoreId: 'store-2' });
    assert.equal(staged.reconciliationRequired, true);
    assert.equal((await verifyStaged(destination, snapshot, { expectedStoreId: 'store-2' })).storeId, 'store-2');
    const before = [await everything(source), await everything(destination)];
    await refusedWith(activateMove(activation(source, destination, snapshot)), 'reconcile',
      /not paused\. An operation can have run after it, and activation could repeat that operation/);
    await kind(storeAt(destination, 'store-2', 2).writers.advance({ ...op(), phase: 'active' }), 'refused');
    assert.deepEqual([await everything(source), await everything(destination)], before);
    await refusedWith(readSnapshot(destination), 'authority', /copy that is not open/);
    await kind(f.store.tenants.add({ ...op(), tenant: 'x' }), 'won', 'control: the source goes on');
  },

  async 'a running operation stops the pause, also if it starts just before'(open) {
    const f = await usedStore(await open('source'));
    const source = sideOf(f, 'store-1');
    await settle(f, f);
    const input = await approved(f, 'run');
    let runClaimId;
    const late = { ...f.driver, async atomic(statements) {
      if (!runClaimId) { runClaimId = id(); await kind(f.store.operations.claim({ claimId: runClaimId, ...input }), 'won'); }
      return f.driver.atomic(statements);
    } };
    await refusedWith(pauseSource({ source: { ...source, driver: late }, generation: 1, ...op() }), 'busy');
    assert.deepEqual(await writerOf(source), { store_id: 'store-1', generation: 1, phase: 'active' });
    const running = await readSnapshot(source);
    const destination = sideOf(await open('copy'), 'store-2');
    await refusedWith(stageSnapshot(destination, running, { expectedStoreId: 'store-2' }), 'busy');
    const preview = await previewMove({ source, destination, bindings });
    assert.deepEqual([preview.running, preview.canPause], [1, false]);
    await kind(f.store.operations.finish({ ...op(), ...site, operationId: input.operationId, runClaimId, state: 'completed',
      result: { code: 0, ok: true } }), 'won');
    await pauseSource({ source, generation: 1, ...op() });
  },

  async 'staging that stops goes on with the same snapshot only'(open) {
    const { source, copy, destination } = await begin(open);
    await pauseSource({ source, generation: 1, ...op() });
    const snapshot = await readSnapshot(source);
    const to = { expectedStoreId: 'store-2' };
    await refusedWith(stageSnapshot(destination, snapshot, { expectedStoreId: 'store-1' }), 'authority');
    // Each request in turn has no answer: first not sent, then sent.
    let stops = 0;
    for (let at = 1; at <= 14; at++) {
      const driver = { ...losing(copy.driver, 'atomic', 1, at % 2 === 0) };
      const read = losing(driver, 'read', at + 2, false);
      try { await stageSnapshot({ ...destination, driver: { ...driver, read: read.read } }, snapshot, to); }
      catch (error) { assert.ok(error instanceof StateTransferError, String(error)); stops++; }
      assert.notEqual((await writerOf(copy))?.phase, 'active');
    }
    assert.ok(stops > 3, 'control: the staging stopped ' + stops + ' times');
    await stageSnapshot(destination, snapshot, to);
    const done = await everything(copy);
    await stageSnapshot(destination, snapshot, to);
    assert.equal(await everything(copy), done, 'a second staging changed the copy');
    // Another snapshot, another ID and a used store are refused with no change.
    await resumeSource({ source, generation: 2, ...op() });
    await pauseSource({ source, generation: 3, ...op() });
    const newer = await readSnapshot(source);
    await refusedWith(stageSnapshot(destination, newer, to), 'stage');
    await refusedWith(stageSnapshot(destination, snapshot, { expectedStoreId: 'store-3' }), 'stage');
    assert.equal(await everything(copy), done);
    const before = await everything(source);
    await refusedWith(stageSnapshot(source, newer, { expectedStoreId: 'store-9' }), 'stage');
    assert.equal(await everything(source), before);
    // Also a store with one row, and no writer row, is not empty.
    const other = await open('third');
    await raw(other, "INSERT INTO tenants VALUES ('z')");
    const one = await everything(other);
    await refusedWith(stageSnapshot(sideOf(other, 'store-9'), newer, { expectedStoreId: 'store-9' }), 'stage');
    assert.equal(await everything(other), one);
    // The first copy is from before the source went on, so it cannot open.
    await refusedWith(activateMove(activation(source, destination, snapshot)), 'reconcile', /not equal to the snapshot/);
    // A change of the copy is found.
    await raw(copy, "INSERT INTO registration_links VALUES (?, 't', 's', 'dev', 1, 9, NULL)", digestOf());
    await refusedWith(verifyStaged(destination, snapshot, to), 'integrity');
    await raw(copy, 'DELETE FROM registration_links');
    await verifyStaged(destination, snapshot, to);
    await raw(copy, "INSERT INTO grants VALUES ('t', 'dev', 's', 'operations.approve')");
    await refusedWith(verifyStaged(destination, snapshot, to), 'integrity');
  },

  async 'two stagings of different snapshots do not mix'(open) {
    const { source, copy, destination } = await begin(open);
    const first = await readSnapshot(source);
    await kind(managementStore(source.driver, { storeId: 'store-1', generation: 1 }).tenants.add({ ...op(), tenant: 'later' }), 'won');
    const second = await readSnapshot(source);
    const results = await Promise.allSettled([first, second].map(s => stageSnapshot(destination, s, { expectedStoreId: 'store-2' })));
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1, results.map(r => r.reason?.message).join());
    const winner = [first, second][results.findIndex(r => r.status === 'fulfilled')];
    await verifyStaged(sideOf(copy, 'store-2'), winner, { expectedStoreId: 'store-2' });
  },

  async 'a staging request that arrives two times or late adds nothing'(open) {
    const { source, copy, destination } = await begin(open);
    const sent = [];
    const keep = { ...destination, driver: { ...copy.driver, atomic: s => { sent.push(s); return copy.driver.atomic(s); } } };
    const again = async text => {
      const before = await everything(copy);
      for (const statements of sent) await copy.driver.atomic(statements).catch(error => assert.ok(error instanceof StoreError));
      assert.equal(await everything(copy), before, text);
    };
    const snapshot = await stagedMove(source, keep);
    await again('two times');
    const { generation } = await activateMove(activation(source, destination, snapshot));
    const store = storeAt(copy, 'store-2', generation);
    const grants = await rows(copy, 'SELECT * FROM grants');
    assert.ok(grants.length > 0);
    for (const g of grants) await kind(store.grants.remove({ ...op(), tenant: g.tenant, principal: g.principal, site: g.site, action: g.action }), 'won');
    await again('late');
  },

  async 'two stagings of one snapshot at the same time make one copy'(open) {
    const { source, copy, destination } = await begin(open);
    const snapshot = await readSnapshot(source);
    const to = { expectedStoreId: 'store-2' };
    await Promise.allSettled([1, 2, 3].map(() => stageSnapshot(destination, snapshot, to)));
    await stageSnapshot(destination, snapshot, to);
    assert.equal((await rows(copy, "SELECT count(*) AS n FROM audit WHERE event = 'store.restore'"))[0].n, 1);
  },

  async 'each step of a move needs its place in the order and the last audit row'(open) {
    const { f, source, copy, destination } = await begin(open);
    const snapshot = await stagedMove(source, destination);
    const other = digestOf(), { last, generation } = await verifyStaged(destination, snapshot, { expectedStoreId: 'store-2' });
    const input = side => ({ ...op(), destination: 'store-2', source: 'store-1', snapshot: snapshot.digest, last: other, ...side });
    const stepsAt = (host, storeId, at) => moveSteps(host.driver, { storeId, generation: at });
    const from = stepsAt(f, 'store-1', 2), to = stepsAt(copy, 'store-2', generation);
    const head = async side => (await rows(side, 'SELECT digest FROM audit ORDER BY seq DESC LIMIT 1'))[0].digest;
    assert.equal(await head(f), snapshot.audit.last);
    await kind(from.reclaim(input({ last: snapshot.audit.last })), 'refused', 'reclaim of a source that did not move');
    await kind(from.retire(input()), 'refused', 'retire with another last row');
    await kind(from.retire(input({ last: snapshot.audit.last })), 'won');
    await kind(to.open(input()), 'refused', 'open with another last row');
    await kind(to.abandon(input({ phase: 'paused' })), 'refused', 'abandon with another last row');
    await kind(to.abandon(input({ last, phase: 'paused' })), 'won');
    await kind(stepsAt(copy, 'store-2', generation + 1).open(input({ last: await head(copy) })), 'refused', 'open of a copy that was given up');
    await kind(stepsAt(f, 'store-1', 3).reclaim(input()), 'refused', 'reclaim with another last row');
    await kind(stepsAt(f, 'store-1', 3).reclaim(input({ last: await head(f) })), 'won');
    assert.deepEqual([(await writerOf(source)).phase, (await writerOf(copy)).phase], ['active', 'paused']);
  },

  async 'an activation that stops at any request never leaves two writers, and can go on'(open) {
    const { f, source, destination } = await begin(open);
    const snapshot = await stagedMove(source, destination);
    const claimIds = claims();
    let stops = 0;
    const attempt = async losses => {
      const input = activation(source, destination, snapshot, claimIds);
      for (const [name, method, at, arrived] of losses) input[name] = { ...input[name], driver: losing(input[name].driver, method, at, arrived) };
      const result = await activateMove(input).catch(error => error);
      if (result instanceof Error) {
        assert.ok(result instanceof StateTransferError, String(result));
        stops++;
      }
      assert.ok(await activeCount([source, destination]) < 2, 'two writers');
      assert.equal((await writerOf(source)).phase, 'paused');
    };
    for (const at of [1, 3]) await attempt([['destination', 'read', at, false]]);
    await attempt([['source', 'atomic', 1, false]]);
    await attempt([['source', 'atomic', 1, true], ['destination', 'atomic', 1, false]]);
    for (const at of [1, 2, 3]) await attempt([['source', 'read', at, false], ['destination', 'atomic', 1, false]]);
    assert.equal((await writerOf(destination)).phase, 'paused');
    assert.equal(stops, 7);
    await attempt([['destination', 'atomic', 1, true]]);
    const result = await activateMove(activation(source, destination, snapshot, claimIds));
    assert.deepEqual(result, { storeId: 'store-2', generation: 4 });
    assert.deepEqual(await writerOf(destination), { store_id: 'store-2', generation: 4, phase: 'active' });
    assert.equal((await rows(f, "SELECT count(*) AS n FROM audit WHERE event = 'writer.moved'"))[0].n, 1);
  },

  async 'a source that goes on after the snapshot stops the activation'(open) {
    const { f, source, destination } = await begin(open);
    const snapshot = await stagedMove(source, destination);
    // It goes on between the comparison and the retirement.
    let pending = true;
    const late = { ...f.driver, async atomic(statements) {
      if (pending) { pending = false; await resumeSource({ source, generation: 2, ...op() }); }
      return f.driver.atomic(statements);
    } };
    await refusedWith(activateMove(activation({ ...source, driver: late }, destination, snapshot)), 'reconcile', /changed after the snapshot/);
    assert.deepEqual([(await writerOf(source)).phase, (await writerOf(destination)).phase], ['active', 'paused']);
    await kind(storeAt(f, 'store-1', 3).tenants.add({ ...op(), tenant: 'x' }), 'won', 'control');
    // The retirement gets lost, and another operator moves the generation. The
    // writer row then looks the same, but the source can still go on.
    await pauseSource({ source, generation: 3, ...op() });
    const third = sideOf(await open('third'), 'store-3'), newer = await readSnapshot(source);
    await stageSnapshot(third, newer, { expectedStoreId: 'store-3' });
    const other = { ...f.driver, async atomic() {
      await kind(storeAt(f, 'store-1', 4).writers.advance({ ...op(), phase: 'paused' }), 'won');
      throw new StoreError('unknown');
    } };
    await refusedWith(activateMove(activation({ ...source, driver: other }, third, newer)), 'reconcile', /not confirmed/);
    assert.equal((await writerOf(third)).phase, 'paused');
  },

  async 'missing bindings, another host and another source stop the activation'(open) {
    const { source, destination } = await begin(open);
    const snapshot = await stagedMove(source, destination);
    const input = activation(source, destination, snapshot);
    await refusedWith(activateMove({ ...input, bindings: bindings.slice(1) }), 'bindings');
    await refusedWith(activateMove({ ...input, bindings: [{ ...bindings[0], ready: 'yes' }, ...bindings.slice(1)] }), 'bindings');
    await refusedWith(activateMove({ ...input, source: { ...source, host: 'other.example' } }), 'authority');
    await refusedWith(activateMove({ ...input, source: { ...source, storeId: 'store-9' } }), 'authority');
    await refusedWith(readSnapshot({ ...source, storeId: 'store-9' }), 'authority');
    assert.deepEqual([(await writerOf(source)).phase, (await writerOf(destination)).phase], ['paused', 'paused']);
    await activateMove(input);
  },

  async 'a write that the provider loses after its answer is not confirmed'(open) {
    const { f, source, copy, destination } = await begin(open);
    // The provider answers, and then goes back to the state before the write.
    const forgets = (side, row) => ({ ...side, driver: { ...side.driver, async atomic(statements) {
      const reply = await side.driver.atomic(statements);
      await raw(side, 'UPDATE writer_authority SET generation = ?, phase = ?', row.generation, row.phase);
      return reply;
    } } });
    await refusedWith(pauseSource({ source: forgets(source, { generation: 1, phase: 'active' }), generation: 1, ...op() }), 'reconcile', /not confirmed/);
    const snapshot = await stagedMove(source, destination);
    const input = activation(source, destination, snapshot);
    await refusedWith(activateMove({ ...input, source: forgets(source, { generation: 2, phase: 'paused' }) }), 'reconcile', /not confirmed/);
    assert.equal((await writerOf(copy)).phase, 'paused');
    await raw(f, "UPDATE writer_authority SET generation = 3, phase = 'paused'");
    await refusedWith(activateMove({ ...input, destination: forgets(destination, { generation: 3, phase: 'paused' }) }), 'reconcile', /not confirmed/);
  },

  async 'each step waits for the loss window of its provider'(open) {
    const f = await usedStore(await open('source'));
    const LOSS = 40;
    const source = sideOf(f, 'store-1', LOSS), destination = sideOf(await open('copy'), 'store-2', LOSS);
    const timed = async run => { const start = performance.now(); const value = await run(); return [performance.now() - start, value]; };
    const [pause] = await timed(() => pauseSource({ source, generation: 1, ...op() }));
    assert.ok(pause >= LOSS - 2, 'pause: ' + pause);
    const snapshot = await readSnapshot(source);
    await stageSnapshot(destination, snapshot, { expectedStoreId: 'store-2' });
    const [activate] = await timed(() => activateMove(activation(source, destination, snapshot)));
    assert.ok(activate >= 3 * LOSS - 6, 'activate: ' + activate);
  },

  async 'the source takes the authority back while the copy has no write of its own'(open) {
    const { f, source, copy, destination } = await begin(open);
    const snapshot = await stagedMove(source, destination);
    await refusedWith(cancelMove(activation(source, destination, snapshot)), 'authority');
    await activateMove(activation(source, destination, snapshot));
    const claimIds = claims();
    const back = await cancelMove(activation(source, destination, snapshot, claimIds));
    assert.deepEqual(back, { storeId: 'store-1', generation: 4 });
    assert.deepEqual(await cancelMove(activation(source, destination, snapshot, claimIds)), back, 'a second call');
    assert.deepEqual(await writerOf(source), { store_id: 'store-1', generation: 4, phase: 'active' });
    assert.equal((await writerOf(copy)).phase, 'paused');
    await kind(storeAt(copy, 'store-2', 4).tenants.add({ ...op(), tenant: 'x' }), 'refused');
    await kind(storeAt(copy, 'store-2', 5).writers.advance({ ...op(), phase: 'active' }), 'refused');
    await kind(storeAt(f, 'store-1', 4).tenants.add({ ...op(), tenant: 'x' }), 'won', 'control');
    await refusedWith(activateMove(activation(source, destination, snapshot)), 'stage');
  },

  async 'after a write of the copy, only a move into a new store goes back'(open) {
    const { source, copy, destination } = await begin(open);
    const snapshot = await stagedMove(source, destination);
    const { generation } = await activateMove(activation(source, destination, snapshot));
    await kind(storeAt(copy, 'store-2', generation).tenants.add({ ...op(), tenant: 'new' }), 'won');
    await refusedWith(cancelMove(activation(source, destination, snapshot)), 'reconcile', /has a write of its own/);
    assert.deepEqual([(await writerOf(source)).phase, (await writerOf(copy)).phase], ['paused', 'active']);
    await refusedWith(stageSnapshot(source, snapshot, { expectedStoreId: 'store-9' }), 'stage');
    const back = await open('third'), third = sideOf(back, 'store-3');
    const second = await stagedMove(destination, third, generation);
    const { generation: last } = await activateMove(activation(destination, third, second));
    assert.equal(last, 7);
    const store = storeAt(back, 'store-3', last);
    assert.equal((await store.audit.verify()).ok, true);
    assert.equal((await store.audit.verify({ count: snapshot.audit.count })).full, snapshot.audit.full);
    assert.deepEqual(await rows(back, "SELECT id FROM tenants WHERE id = 'new'"), [{ id: 'new' }]);
    const events = await rows(back, "SELECT event FROM audit WHERE event IN ('store.restore', 'writer.open', 'writer.moved') ORDER BY seq");
    assert.deepEqual(events.map(row => row.event), ['store.restore', 'writer.open', 'store.restore', 'writer.open']);
    assert.equal(await activeCount([source, destination, third]), 1);
  },

  async 'a store with other rules, and a store that does not answer, are refused'(open) {
    const { f, source, copy, destination } = await begin(open);
    const n = await audits(f);
    const down = { read: async () => { throw new StoreError('unknown', { cause: new Error(PRIVATE) }); }, atomic: async () => { throw new StoreError('unknown'); } };
    await refusedWith(readSnapshot({ ...source, driver: down }), 'snapshot');
    const snapshot = await readSnapshot(source);
    await refusedWith(stageSnapshot({ ...destination, driver: down }, snapshot, { expectedStoreId: 'store-2' }), 'stage');
    await raw(copy, 'CREATE TABLE extra (x)');
    await refusedWith(stageSnapshot(destination, snapshot, { expectedStoreId: 'store-2' }), 'incompatible');
    assert.equal((await previewMove({ source, destination, bindings })).canPause, false);
    await raw(f, 'CREATE TABLE extra (x)');
    await refusedWith(readSnapshot(source), 'incompatible');
    await raw(f, 'DROP TABLE extra');
    // A write between two pages is found.
    let reads = 0;
    const moving = { ...f.driver, async read(statement) {
      if (/FROM operations WHERE rowid/.test(statement.sql) && !reads++) await kind(f.store.tenants.add({ ...op(), tenant: 'x' }), 'won');
      return f.driver.read(statement);
    } };
    await refusedWith(readSnapshot({ ...source, driver: moving }), 'busy', /changed while it was read/);
    assert.equal(await audits(f), n + 1);
  },
};

// Give a snapshot a correct digest, as a party that changed it can do.
export async function sealed({ digest: _, ...value }) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
  return { ...value, digest: Buffer.from(bytes).toString('hex') };
}
// everyWrite needs names that are free. So remove the rows that it made before.
// These are rows of a test only: no product code deletes them.
export async function freshNames(f) {
  await raw(f, "UPDATE writer_authority SET phase = 'active'");
  const statements = ['DELETE FROM challenges', 'DELETE FROM pending_registrations', 'DELETE FROM registration_links', 'DELETE FROM passkeys',
    'DELETE FROM approvals', 'DELETE FROM operations', "DELETE FROM policies WHERE site = 's2'", "DELETE FROM enrollments WHERE site = 's2'",
    "DELETE FROM grants WHERE principal = 'lead' AND action = 'sites.read'", "DELETE FROM grants WHERE action IN ('sites.add', 'sites.add.approve')", "DELETE FROM sites WHERE tenant = 'v'", "DELETE FROM principals WHERE tenant = 'v'", "DELETE FROM tenants WHERE id = 'v'",
    "UPDATE writer_authority SET phase = 'paused'"];
  await f.driver.atomic(statements.map(sql => ({ sql, params: [] })));
  return f;
}
// The copy after the operator gave new tokens.
export async function newTokens(f, host, generation, storeId = 'store-2') {
  const g = { ...f, driver: host.driver, store: storeAt(host, storeId, generation), dev: issueToken(), lead: issueToken() };
  for (const [principal, token] of [['dev', g.dev], ['lead', g.lead]]) {
    await kind(g.store.tokens.issue({ ...op(), tenant: 't', principal, digest: token.digest, ttl: 3600000 }), 'won');
  }
  return g;
}
// A new test change on the copy, with a challenge for this passkey.
export async function freshChange(g, credentialId) {
  const [{ revision: enrollmentRevision }] = await rows(g, "SELECT revision FROM enrollments WHERE tenant = 't' AND site = 's'");
  const [{ revision: policyRevision }] = await rows(g, "SELECT revision FROM policies WHERE tenant = 't' AND site = 's'");
  const operationId = id(), challengeDigest = digestOf();
  await kind(g.store.operations.submit({ claimId: operationId, ...site, key: operationId, request: '{"command":"test-change"}',
    action: actions.testChange, requesterDigest: g.dev.digest, ttl: TTL, changeId: 'change-' + operationId, enrollmentRevision, policyRevision }), 'won');
  await kind(g.store.challenges.issue({ claimId: id(), actor: 'host', ...site, purpose: 'confirm', digest: challengeDigest, operationId, ttl: TTL }), 'won');
  return { ...site, operationId, challengeDigest, credentialId, signCount: 9, backupState: true };
}
