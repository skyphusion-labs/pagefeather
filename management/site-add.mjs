// The site add of the local management service (#4328): submit, approve with the claim and
// the start, and look up. A request gives a tenant, a site name, an operation ID and a
// digest. The server makes each other word. This module starts no process itself: the
// command table gives it `launch`.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { actions, siteAddRequest } from './actions.mjs';
import { addResult } from './public-result.mjs';
import { addPaths } from './site-add-paths.mjs';
import { MAX_TTL, newClaimId } from './store.mjs';
import { exactFolder, privateRoot } from './tenant-profile.mjs';

// The word of PF_MANAGEMENT_SITE_ADD. Only this exact word turns the add on.
export const SITE_ADD_SWITCH = 'site-add';
// One add of a tenant and two of the host run at a time (W19). Each also takes a place of
// the process pool, so status and preflight keep places.
export const TENANT_ADDS = 1;
export const HOST_ADDS = 2;
// The files that the CLI downloads for the sqlite bundle of one release, one after the
// other: SHA256SUMS, manifest.json, the four modules that the manifest of v0.7.2 names,
// remote-packs-index.json and remote-packs.tar. Source: fetchReleaseBundle in
// deploy/provision/bundle-fetch.mjs, and the assets of release v0.7.2.
export const BUNDLE_FILES = 8;
// W14: the time limit of one add, ruled on epic #4324. A test compares it with the
// declared waits of the CLI.
export const SITE_ADD_TIMEOUT = 2400000;

const siteName = /^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/;
const hex64 = /^[0-9a-f]{64}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// The cache folder of the CLI. A child has no HOME, so the CLI takes the home of the
// passwd entry of the service user, and so does this function.
export const cliCache = (home = () => userInfo().homedir) => join(home(), '.cache', 'pagefeather');

// The bundle that the installed CLI will take, as its pin names it, or null. The CLI
// checks each file against this pin, also a file from its cache. The service reads no
// bundle.
export async function bundlePin(packageRoot, version) {
  try {
    const read = async name => JSON.parse(await readFile(join(packageRoot, name), 'utf8'));
    const pkg = await read('package.json'), pin = await read('deploy/provision/bundle-pin.json');
    return pkg.version === version && pin.tag === 'v' + version && hex64.test(pin.sha256Wp ?? '')
      ? { tag: pin.tag, sha256Wp: pin.sha256Wp } : null;
  } catch { return null; }
}

// The configuration revision of an approval (W5). The environment name of the token is in
// it, and never its value.
export function configRevision(inputs, profile) {
  const { version, tag, bundle, command, argv, writes, siteAdd } = inputs;
  const { accountId, tokenEnv, writeRoot, stateDir } = profile;
  return 'add1:' + createHash('sha256').update(JSON.stringify([version, tag, bundle, command, argv, accountId,
    tokenEnv, writeRoot, stateDir, writes, siteAdd])).digest('hex');
}

// W15: what the envelope of the CLI shows. Only its command, site, exit code and step
// words are read. error.message can hold a secret word, and it is not read.
export function addOutcome(execution, name) {
  const none = { state: 'unknown', result: null };
  if (execution?.kind !== 'result') return none;
  const { command, site, code, made } = execution.result;
  if (command !== 'site add' || site !== name || !Array.isArray(made) ||
      !addResult(name, 'unknown', { steps: made })) return none;
  const some = made.length > 0;
  const state = code === 0 ? (some ? 'completed' : 'unknown')
    : code === 3 ? (some ? 'partial' : 'unknown')
    : code === 2 ? (some ? 'partial' : 'refused')
    : code === 1 ? (some ? 'partial' : 'failed') : 'unknown';
  return { state, result: { steps: [...made] } };
}

export function siteAddService({ store, launch, pool, profiles, values, inputs, workFolder, log }) {
  const running = new Map(), active = new Set();
  let total = 0, stopping = false;
  const available = tenant => !stopping && profiles.has(tenant);

  // A place for one add, or null. Nothing waits here.
  function place(tenant) {
    const mine = running.get(tenant) ?? 0;
    if (mine >= TENANT_ADDS || total >= HOST_ADDS) return null;
    const release = pool.take(tenant);
    if (!release) return null;
    running.set(tenant, mine + 1);
    total++;
    return () => {
      release();
      total--;
      running.delete(tenant);
    };
  }

  // A lost reply is read once. The change is never sent again.
  async function settled(result) {
    if (result.kind !== 'unknown' || !result.claimId) return result;
    return (await store.resolve(result.claimId)).kind === 'won' ? { kind: 'won', claimId: result.claimId } : result;
  }

  // The disk and the values can change after the start. All of them must still hold.
  async function current(profile) {
    const token = values[profile.tokenEnv];
    if (typeof token !== 'string' || !token || !await privateRoot(profile.writeRoot) ||
        await exactFolder(profile.stateDir) !== profile.real || !await workFolder()) return null;
    const read = await inputs();
    return read && configRevision(read, profile);
  }

  // The one function from a won claim to a process (W6): private folder, start marker,
  // start. A folder that is already there starts nothing. Every end is recorded.
  async function start({ tenant, operationId, name, runClaimId, profile, release }) {
    let outcome = { state: 'unknown', result: null };
    try {
      const paths = addPaths(profile.writeRoot, operationId);
      if (!paths || !await privateRoot(profile.writeRoot)) return log('add_write_root_refused');
      await mkdir(paths.folder, { mode: 0o700 });
      await writeFile(paths.started, '', { flag: 'wx', mode: 0o600 });
      outcome = addOutcome(await launch({ name, stateDir: profile.stateDir, retryFile: paths.retry,
        tokenFile: paths.token, adminFile: paths.admin }, values[profile.tokenEnv], profile.accountId,
      paths.envelope), name);
    } catch {
      log('add_run_failed');
    } finally {
      const record = async end => settled(await store.operations.finish({ claimId: newClaimId(), actor: SITE_ADD_SWITCH,
        tenant, site: name, operationId, runClaimId, ...end }));
      try {
        // A finish that throws is tried one more time, with no result. The store takes a
        // finish of a running add only, so a state that is stored stays.
        const finished = await record(outcome).catch(() => record({ state: 'unknown', result: null }));
        // The row stays running. The next start of the service sets it to unknown.
        if (finished.kind !== 'won') log('add_finish_not_stored');
      } catch {
        log('add_finish_not_stored');
      } finally {
        release();
      }
    }
  }

  return {
    available,

    // The caller has checked that the requester may ask. An add that is not available
    // stores nothing.
    async submit(requesterDigest, tenant, name, key) {
      if (typeof name !== 'string' || !siteName.test(name)) return { kind: 'invalid_input' };
      if (!available(tenant) || !await inputs()) return { kind: 'unavailable' };
      const result = await settled(await store.operations.submit({ claimId: newClaimId(), tenant, site: name, key,
        request: siteAddRequest(name), action: actions.siteAdd, requesterDigest, ttl: MAX_TTL.operation }));
      if (result.kind === 'limited') return { kind: 'limited', retryAfter: result.retryAfter };
      if (result.kind !== 'won' && result.kind !== 'existing') {
        return { kind: ['refused', 'conflict', 'unavailable', 'unknown'].includes(result.kind) ? result.kind : 'unavailable' };
      }
      // The row holds the token digest of the requester: only these words leave.
      const operationId = result.kind === 'won' ? result.claimId : result.operation.id;
      const row = await store.operations.getAdd({ tenant, operationId, callerDigest: requesterDigest });
      if (!row) return { kind: 'unknown' };
      return { kind: result.kind === 'won' ? 'submitted' : 'existing', operationId, state: row.state, digest: row.digest };
    },

    // Approve, claim and start, in one call. The answer comes when the claim is decided,
    // and the run goes on without the caller. `digest` is the one that the approver saw.
    async approve(approverDigest, tenant, operationId, digest) {
      if (!uuid.test(operationId ?? '') || !hex64.test(digest ?? '')) return { kind: 'invalid_input' };
      if (!available(tenant)) return { kind: 'unavailable' };
      const row = await store.operations.getAdd({ tenant, operationId, callerDigest: approverDigest });
      if (!row) return { kind: 'not_found' };
      const release = place(tenant);
      if (!release) return { kind: 'busy' };
      let started = false;
      try {
        const profile = profiles.get(tenant);
        const revision = await current(profile);
        if (!revision) return { kind: 'unavailable' };
        const op = { tenant, site: row.site, operationId };
        const issued = await settled(await store.approvals.issue({ claimId: newClaimId(), ...op, approverDigest,
          configRevision: revision, ttl: MAX_TTL.approval, digest }));
        if (issued.kind !== 'won') return { kind: issued.kind };
        // The stop can begin while the store works. No new run starts then.
        const second = stopping ? null : await current(profile);
        if (!second) return { kind: 'unavailable' };
        const claimed = await settled(await store.operations.claim({ claimId: newClaimId(), ...op,
          approvalId: issued.claimId, configRevision: second }));
        if (claimed.kind !== 'won') return { kind: claimed.kind };
        started = true;
        const run = start({ tenant, operationId, name: row.site, runClaimId: claimed.claimId, profile, release })
          .finally(() => active.delete(run));
        active.add(run);
        return { kind: 'started', operationId };
      } finally {
        if (!started) release();
      }
    },

    // For the requester, or a holder of an add action of the tenant.
    async lookup(callerDigest, tenant, operationId) {
      if (!uuid.test(operationId ?? '')) return { kind: 'not_found' };
      const row = await store.operations.getAdd({ tenant, operationId, callerDigest });
      if (!row) return { kind: 'not_found' };
      let stored = null;
      try { stored = JSON.parse(row.result); } catch { /* A row with no result. */ }
      return { kind: 'add', operationId: row.id, site: row.site, state: row.state, digest: row.digest,
        steps: addResult(row.site, row.state, { steps: stored?.steps })?.steps ?? [],
        created: row.created, updated: row.updated, expiresAt: row.expires_at };
    },

    // The requester stops its own queued add. The store refuses each other caller and each
    // other state in the write. A run gets no signal.
    async cancel(callerDigest, tenant, operationId) {
      if (!uuid.test(operationId ?? '')) return { kind: 'not_found' };
      const row = await store.operations.getAdd({ tenant, operationId, callerDigest });
      if (!row) return { kind: 'not_found' };
      const result = await settled(await store.operations.cancel({ claimId: newClaimId(), tenant, site: row.site,
        operationId, requesterDigest: callerDigest }));
      if (result.kind === 'won') return { kind: 'cancelled', operationId };
      return { kind: ['refused', 'unknown'].includes(result.kind) ? result.kind : 'unavailable' };
    },

    // At a stop of the service: take no new run, and wait for each run. No signal goes to
    // a child. Its own time limit ends it.
    async stop() {
      stopping = true;
      while (active.size) await Promise.allSettled([...active]);
    },
  };
}
