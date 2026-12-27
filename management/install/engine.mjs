// install, status, upgrade and remove for the hosted management service (#3866). It takes the provider,
// the store operations and the bundle check as arguments, so it holds no provider call of its own.
// It never prints an account id, a token or a key. Exit codes: 0 done, 2 refused, 3 not confirmed.
import { randomUUID } from 'node:crypto';
import { verifyBundle, verifyDeployed, sha256 } from '../bundle/verify.mjs';
import { issueToken } from '../auth.mjs';
import { parseOrigin } from '../hosts/guard.mjs';
import { managementStore, newClaimId } from '../store.mjs';
import { fromService } from './api.mjs';
import { quiet, readerFor } from './quiet.mjs';
import { HIDDEN, auditLines, quoted, tenantLine } from './audit-lines.mjs';
import { dropSnapshot, keptMove, moveEnd, moveOpen, moveStore, notOurMove, OLD_MOVE, olderNewStoreGone, snapshotLeft, snapshotLine, snapshotPath, UNFINISHED } from './move-store.mjs';
import { commandLine, copyPath, deleteAll, EMPTY_STORE, givenUp, HALF_STORE, isMovedName, kindOf, loadRecord, locked, movedName, newRecord, noOpenRestore, oldGivenUp, oldKept, OLD_SCHEMA, OPEN_FENCE, openFence, PART_LEFT, refuse, reopen, restoreLine,
  saveRecord, switchDiffers, switchText, unknownSteps } from './record.mjs';
import { giveUpSteps } from './give-up.mjs';
import { LOSS_WINDOW_MS } from './operator.mjs';
import { checkCopy, copiesFolder, deleteCopy, noWriterRow, recordedCopy } from './store-copy.mjs';
import { hostedRestore, restoreStore } from './store-restore.mjs';
import { WENT_BACK, isBehind, openRights, wentBack } from './store-rights.mjs';
import { upgradeStore } from './store-upgrade.mjs';

// The kinds that the operator can record as removed by their own choice.
const ACCEPTABLE = ['database', 'script', 'pullzone', 'domain'];
// The problem without its command, where "install" is refused or is named after it.
const noInstall = problem => problem.replace('. Run "install"', '');
// The store of a move or of an earlier one: "database2", "database3". "database" is the store of the service.
const isKept = key => key !== 'database' && kindOf(key) === 'database';
export const DELETE_READS = 3;
// A revoke acts some seconds after its answer (#3870), so its effect is read, once each second.
export const TOKEN_READS = 60;
// The token that a revoke is tested with ends by itself. It lives far longer than the reads take, so
// a refusal inside them comes from the revoke and not from this end.
export const PROBE_TOKEN_MS = 30 * 60000;
// The running service shows its switch in the answer to a write with no token. The wait for it is the
// quiet wait, and all its reads end inside this time.
export const SWITCH_WAIT_MS = 120_000;
const SWITCH_PATH = '/api/v1/tenants/pf-check/sites/pf-check/operations';
const STOP_NOW = '"suspend --tenant T --site S" stops new writes of one site at once, because the store decides that.';
const SWITCH_DELAY = 'An old copy of the service can still answer for some seconds after a change. ' +
  `The running service was read from one place, and other places can be later. ${STOP_NOW}`;
export const STALE_TOKEN = 'not confirmed: a service store token of this install may still be valid. ' +
  'Run "upgrade --rotate-store-credential" until this line is gone.';
// "upgrade" needs a service, so the line must not name it as the next step when there is none.
export const STALE_LATER = 'not confirmed: a service store token of this install may still be valid. ' +
  '"upgrade --rotate-store-credential" can end it when the service is there again.';
const PREFIX = 'pf-mgmt-';
// What the record holds of one store. It goes with that store.
const OF_STORE = ['restore', 'openRights', 'settledRights', 'restored', 'schemaMove', 'droppedGrants', 'fence'];
// The test token of a store move lives only for the reads of the proof.
const PROOF_MS = 5 * 60000;

const released = 'A released provider host name can be taken by another party. Passkeys made for it stay on the devices.';
const blind = 'This command cannot see resources that are not in the record.';
export const lostRecord = 'The record is the only list of what was made. If you lose it, those resources stay live, ' +
  'with their service credential, until you delete them by hand. Keep a copy.';

export function manager({ provider, store, recordPath, out, packageVersion, bundleDirectory, fetchImpl = fetch, lossWindow,
  sleep = ms => new Promise(done => setTimeout(done, ms)), now = () => new Date().toISOString(),
  clock = () => performance.now(),
  // The reads of the running service, each on a new connection. A caller that gives its own fetch gives its
  // own reader too. Without one, no reply names a connection, so no wait ends as good.
  freshImpl = readerFor(fetchImpl) }) {
  const save = record => saveRecord(recordPath, record);
  // Bunny can lose a write that it reported, so a read back waits first (N9).
  const settleMs = provider.name === 'bunny' ? lossWindow ?? LOSS_WINDOW_MS : 0;
  const bundleOf = () => verifyBundle(provider.name, bundleDirectory ? { directory: bundleDirectory } : {});

  function open() {
    const record = loadRecord(recordPath);
    if (record && (record.provider !== provider.name || (provider.account && record.account !== provider.account))) {
      refuse('The record belongs to another provider or account. Nothing was run.');
    }
    return record;
  }

  // A default host name goes with its pull zone, and the provider refuses it for a new zone (#4730). The next
  // "install", also of an older package, then takes the name of the new zone. Gives the line to print.
  function dropOrigin(record) {
    if (!provider.lostOrigin?.(record)) return null;
    const { hostname } = new URL(record.origin);
    record.origin = record.hostAccepted = null;
    return `origin: the host name ${hostname} went with its pull zone. The next "install" takes the name of the new zone, or give it --origin. A passkey of the old name does not work at another name.`;
  }
  function openCurrent() {
    const record = open(), line = record && dropOrigin(record);
    if (line) { save(record); out(line); dropped = true; }
    return record;
  }
  // A refusal after that is not a refusal that changed nothing.
  let dropped = false;
  const honest = command => async options => {
    try { return await command(options); }
    catch (error) {
      if (dropped || changed) error.message = error.message.replace('Nothing was changed', 'Nothing else was changed');
      throw error;
    }
  };

  // A record can be changed. A resource is this install's only if the name that the record gives is one
  // that the install name makes, the provider has that name, and its links agree.
  // null when the resource is of this install. Else why it is not, from what was read.
  const stranger = async (record, key, step, found) => {
    const kind = kindOf(key);
    const fits = kind === 'database' && isMovedName(record, step.name) ||
      (provider.fits?.(record, kind, step.name) ?? step.name === provider.names(record)[kind]);
    if (!fits || found.name !== step.name) return 'name';
    const seen = {};
    if (await provider.belongs(record, kind, step.id, found, seen)) return null;
    if (kind !== 'pullzone') return 'name';
    // The record can hold no script and a script that was given up (#4749). Its links count too.
    if (!record.steps.script?.id && givenUp(record).some(item => item.kind === 'script')) {
      for (const id of await provider.idsOf('script', record.name)) {
        if (await provider.belongs({ ...record, steps: { ...record.steps, script: { name: record.name, id } } }, 'pullzone', step.id, found)) return null;
      }
    }
    return seen.script ? 'unlinked' : 'no-script';
  };
  const owned = async (record, kind, step, found) => !await stranger(record, kind, step, found);
  const strangerText = {
    name: ' has another name at its id.',
    unlinked: ': the script of this install is there and is not linked to this zone.',
    'no-script': ' cannot be shown to be of this install, because the script is not there.',
  };

  // The parts of the service that one create call makes, without a custom domain.
  const needed = provider.order.filter(kind => !['database', 'domain'].includes(kind));
  // Where one call makes both, one part alone is not given up while both are unknown: the other one shows whose it is.
  const both = kinds => needed.length > 1 && needed.every(kind => kinds.includes(kind));
  const unknownLines = (record, list = unknownSteps(record)) => list.map(({ kind, name }) =>
    `unknown: ${kind} ${name} was sent and no id came back. It is a possible leftover, not confirmed. ` +
    `Give its id (--resolve-step ${kind}=ID) or mark it (${needed.includes(kind) && both(list.map(step => step.kind))
      ? `both parts together: ${needed.map(part => `--abandon-step ${part}`).join(' ')}` : `--abandon-step ${kind}`}).`);

  // The command of the owner again, with their options and with these steps. "move-store" does not run before an open
  // change of the generation is at its end, and "install" ends it.
  const OPTIONS = {
    install: { origin: '--origin', acceptHost: '--accept-host-name', writes: '--writes', region: '--region', storageRegion: '--storage-region',
      changeHost: '--change-host-name-ending-passkeys', ignoreExisting: '--ignore-existing-service' },
    remove: { deleteStore: '--delete-store', acceptUnproven: '--accept-unproven-delete' },
  };
  // A value of a provider or of the owner cannot make a line or hide a part of one.
  const shown = value => quoted(String(value).replace(HIDDEN, '?'));
  const word = value => /^[\w.:/-]+$/.test(value) ? value : shown(value);
  function commandOf(record, { verb = 'install', resolve = {}, abandon = [], ...options }) {
    const same = verb === 'move-store' && record.fence ? 'install' : verb;
    const flags = Object.entries(OPTIONS[same] ?? {}).flatMap(([name, flag]) => options[name] === true ? [flag]
      : [options[name] ?? []].flat().map(value => `${flag} ${word(value)}`));
    return `Run: ${commandLine(record, recordPath, [same, ...flags, ...options.actor && options.actor !== 'operator' ? [`--actor ${word(options.actor)}`] : [],
      ...Object.entries(resolve).map(([kind, id]) => `--resolve-step ${quoted(`${kind}=${id}`)}`), ...abandon.map(kind => `--abandon-step ${kind}`)].join(' '))}`;
  }

  // The commands that take a lost store out of the record. They also delete the service and each other store.
  function giveUpStore(record, step) {
    const ours = step.deleteSent === provider.keyMark;
    return `"remove --delete-store${ours ? '' : ' --accept-unproven-delete database'}", and then "install": it makes a new, empty store.` +
      (ours || record.generation === 1 ? '' : ' That "install" stops one time, and names the two commands that end it.');
  }
  // The new store of a move that can still go back. The old store has the data.
  const isNewStore = ({ move, steps }, key) => Boolean(move) && !move.pointed && key === move.key && steps.database?.state === 'created';
  // The older package makes the service again before it ends its move, and it is refused while the record names a store
  // that is not there (#4830). So after "remove", the word for the new store takes only that store out of the record.
  const blocksOlder = (record, key) => isNewStore(record, key) && record.steps[key]?.state === 'created' && Boolean(notOurMove(record, recordPath)) &&
    [...needed, 'domain'].every(kind => (record.steps[kind]?.state ?? 'deleted') === 'deleted');
  // Why a recorded resource is not there, and the commands that go on (#4750, #4791, #4801). The data of a store went
  // with it, so no command makes a store again. absent: the other resources that this command did not find.
  // other: what "twins" says of another database with this name. back: the old store was read, and it can be opened again.
  function goneWay(record, key, step, absent = new Set(), other = '', back = false) {
    const { move, steps } = record;
    const why = ` ${step.deleteSent === undefined ? 'The record holds no delete of it: another hand deleted it, or this key does not see it'
      : 'A "remove" that did not end sent its delete'}. ${other}`;
    if (kindOf(key) !== 'database') return `${why}Run "remove", and then "install".`;
    if (blocksOlder(record, key)) return `${why}The old store has the data. ${back ? `If the new one is gone, run "remove --accept-unproven-delete ${key}": it says what comes next.`
      : 'Run "move-store --cancel": it reads the old store, and says what comes next.'}`;
    if (isNewStore(record, key)) return why + (wayOut(record) ?? 'The old store has the data. Run "move-store --cancel".');
    if (isKept(key)) {
      if (absent.has('database')) return `${why}First do what the line of the store database ${steps.database.name} says.`;
      const word = `--accept-unproven-delete ${key}`;
      if (move?.key !== key) return `${why}The service does not use this store. If it is gone, run "remove ${word}".`;
      // A "remove --delete-store" took the other store of the move, so only the same command ends the move.
      if (steps.database?.state !== 'created') return `${why}If it is gone, run "remove --delete-store ${word}".`;
      return `${why}The new store has the data. If the old one is gone, run "remove ${word}"` +
        (notOurMove(record, recordPath) ? ': it says what comes next.' : ', and then "move-store".');
    }
    const others = Object.entries(steps).filter(([other, { state }]) => isKept(other) && state === 'created');
    const also = [serviceLeft(record) !== 'none' && 'the service', ...others.map(([, { name }]) => `the store database ${name}`),
      record.copies?.length && 'the private copies', snapshotLeft(recordPath) && 'the snapshot file of the move'].filter(Boolean);
    return `${why}If it is gone, its data is gone too. Run ${giveUpStore(record, step)}` +
      (also.length ? ` That command also deletes these, if they are there: ${also.join(', ')}. Save first what you need.` : '');
  }

  // The generation of a store that a move or a restore holds is theirs to change, so no step is given up then.
  function heldStore(record, kind, undone = 'given up') {
    if (record.move) refuse(`${kind} was not ${undone}, and nothing was changed. ${wayOut(record) ?? moveOpen(record, recordPath)}`);
    if (record.restore) refuse(`${kind} was not ${undone}, and nothing was changed. ${restoreLine(record, recordPath)}`);
  }
  const names = giveUpSteps({ provider, store, needed, isWhole: record => serviceLeft(record) === 'whole', commandOf, save, out, sleep, settleMs, now, stranger,
    accessTo: record => accessTo(record), isGone: (...step) => isGone(...step), seesAccount: record => seesAccount(record) });

  // True when this command changed the record or the store, so that no later text says that nothing was changed.
  let changed = false;
  const nothing = () => changed ? '' : ' Nothing was changed.';

  // The two ways out of an unknown step (B2). Both are recorded.
  async function settle(record, options) {
    const { resolve = {}, abandon = [] } = options, kinds = [...new Set(abandon)];
    const isSent = kind => record.steps[kind]?.state === 'sent';
    for (const kind of kinds) {
      if (isSent(kind) && kindOf(kind) !== 'database') heldStore(record, kind);
      if (!isSent(kind) || Object.hasOwn(resolve, kind)) refuse(`No unknown step is named ${kind}. Nothing was changed.`);
    }
    if (both(needed.filter(isSent)) && kinds.some(kind => needed.includes(kind)) && !both([...kinds, ...Object.keys(resolve)])) {
      const given = Object.fromEntries(Object.entries(resolve).filter(([kind]) => !needed.includes(kind)));
      refuse(`One create call makes ${needed.join(' and ')}, so give up both or neither. Nothing was changed. ` +
        commandOf(record, { ...options, resolve: given, abandon: [...new Set([...needed, ...kinds])] }));
    }
    // In the order of creation: a link is read from a resource that is resolved first. All of them are read before one
    // is saved.
    const at = key => provider.order.indexOf(kindOf(key));
    const given = Object.entries(resolve).sort(([a], [b]) => at(a) - at(b)), view = { ...record, steps: { ...record.steps } };
    for (const [kind, id] of given) {
      const step = record.steps[kind];
      // A step that an older package gave up can still be found.
      if (step?.state !== 'sent' && !oldGivenUp(record).includes(kind)) refuse(`No unknown step is named ${kind}. Nothing was changed.`);
      const found = await provider.kinds[kindOf(kind)].read(id);
      // The provider can add characters to a name, so the name that it gives is the one that is kept.
      if (!found || !await owned(view, kind, { ...step, name: found.name, id }, found)) {
        const rule = kind === 'pullzone' ? '-CHARACTERS, or it is not linked to the recorded script' : '';
        refuse(`The resource with this id is not named ${step.name}${rule}. Nothing was changed.`);
      }
      view.steps[kind] = { ...step, name: found.name, state: 'created', id, resolvedByOperator: now() };
    }
    if (given.length) {
      // This resource can be the one of an earlier create that was given up.
      const early = given.map(([kind]) => kind).filter(kind => givenUp(record).some(item => item.kind === kind && item.name === record.steps[kind].name));
      for (const kind of early) heldStore(record, kind, 'accepted');
      const note = early.length ? await names.raise(record, early, options) : null;
      record.steps = view.steps;
      save(record);
      changed = true;
      if (note) out(`${early.join(' and ')} can be of the create call that you gave up before. ${note}`);
    }
    for (const kind of kinds.filter(kind => kindOf(kind) === 'database')) {
      record.steps[kind] = { ...record.steps[kind], state: 'abandoned', abandonedByOperator: now() };
      save(record);
      changed = true;
    }
    // A create of the service can land late, so its step is given up only when the store refuses that service.
    const parts = kinds.filter(kind => kindOf(kind) !== 'database');
    if (parts.length) {
      await names.giveUp(record, parts, { ...options, resolve: {}, abandon: parts });
      changed = true;
    }
  }

  // Why these steps, which one create call makes together, are not made. Else it returns if they are all there.
  function allMade(record, list) {
    const states = list.map(kind => record.steps[kind]?.state);
    if (states.every(state => state === 'created')) return true;
    if (states.includes('abandoned')) refuse(`This record abandoned ${list.join(' and ')}. It is not made again. Use a new record.`);
    if (states.includes('sent')) refuse(unknownLines(record).join('\n'));
    if (states.includes('created')) refuse(`Only a part of ${list.join(' and ')} is left. Run "remove" first.`);
    return false;
  }
  // The same refusals for all that "install" makes, before it makes, changes or deletes anything (#4749).
  function canMakeAll(record) {
    allMade(record, ['database']);
    allMade(record, needed);
  }

  // Write the step before the create call, and the id when the reply comes (B1).
  const ensureIn = record => async (kinds, create, given) => {
    const list = [kinds].flat();
    if (allMade(record, list)) return false;
    const names = given ?? provider.names(record);
    for (const kind of list) record.steps[kind] = { state: 'sent', name: names[kind] };
    save(record);
    let made;
    try { made = await create(); }
    catch (error) {
      // A definite refusal made nothing. Each other failure leaves the step unknown. Nothing is sent again (A5).
      if (error.kind === 'refused') {
        for (const kind of list) delete record.steps[kind];
        save(record);
        const said = error.said ? ` The provider said: ${error.said}` : '';
        refuse(`The provider refused to make ${list.join(' and ')} (HTTP ${error.status}). Nothing was made.${said}`);
      }
      out(unknownLines(record).join('\n'));
      throw error;
    }
    // The key that made a resource is one of the account of this install.
    record.keyMark = provider.keyMark;
    for (const kind of list) {
      record.steps[kind] = { state: 'created', name: made.names?.[kind] ?? names[kind], id: made[kind] };
    }
    save(record);
    return true;
  };

  // A recorded resource that is gone or has another name is never made again (N15).
  // mayBeGone: the key of one step whose resource can be proven gone.
  async function present(record, mayBeGone) {
    for (const [kind, step] of Object.entries(record.steps)) {
      if (step.state !== 'created') continue;
      const found = await provider.kinds[kindOf(kind)].read(step.id);
      if (!found && kind === mayBeGone && await isGone(kindOf(kind), step)) continue;
      if (!found) refuse(`The recorded ${kind} ${step.name} is not there. It is not made again.${goneWay(record, kind, step, undefined, await otherStore(kind, step))}`);
      const why = await stranger(record, kind, step, found);
      if (why && why !== 'name') {
        refuse(`The recorded ${kind} ${step.name}${strangerText[why]}${why === 'no-script' ? ' Run "remove": it says how that part goes.' : ''}${nothing()}`);
      }
      if (why) refuse(`The recorded ${kind} has another name.${nothing()}`);
      // The key reads a resource of this record. A replaced key of the same account is kept this way.
      record.keyMark = provider.keyMark;
    }
  }

  // A repeat or an upgrade must not turn the switch of the service on or off without the owner's word.
  async function sameSwitch(record) {
    if (record.steps.script?.state !== 'created') return;
    const live = await provider.liveWrites(record);
    if (live !== (record.writes === true)) {
      refuse(`${changed ? 'Stopped' : 'Nothing was changed'}: ${switchDiffers(live, record)}. Say what it must be: ` +
        'run "install --writes on" or "install --writes off".');
    }
  }

  // "install --writes off" on an installed service: only the switch is sent. No store call and no gate,
  // so it works when the store does not answer, has a newer schema or has another writer.
  async function turnOff(record, bundle, options) {
    const more = ['origin', 'acceptHost', 'changeHost', 'ignoreExisting'].some(name => options[name] !== undefined) ||
      Object.keys(options.resolve ?? {}).length || options.abandon?.length;
    if (more) refuse('"--writes off" on an installed service changes only the switch. Give it with no other change.');
    const step = record.steps.script;
    const found = await provider.kinds.script.read(step.id);
    if (!found) refuse(`The recorded script ${step.name} is not there.${goneWay(record, 'script', step)}`);
    if (!await owned(record, 'script', step, found)) refuse('The recorded script has another name. Nothing was changed.');
    record.writes = false;
    save(record);
    const recorded = record.release?.digest ?? sha256(bundle['service.mjs']);
    const isRecorded = async read => {
      try {
        const files = await read(record);
        return Object.keys(files).join() === 'service.mjs' && sha256(files['service.mjs']) === recorded;
      } catch { return false; }
    };
    // With a deleted part, the running service cannot show its switch.
    const lost = needed.filter(kind => record.steps[kind]?.state === 'deleted').join(' and ');
    let live, publish = false, published = false, stopped = false;
    const problems = [];
    try {
      await provider.writesOff(record);
      // Where a running service needs a publish, only the recorded code is published.
      publish = Boolean(provider.publish);
      if (publish && !await isRecorded(provider.draft)) {
        publish = false;
        problems.push('the draft of the script is not the recorded code, or it was not read, so nothing was ' +
          'published. Run "install" again to replace the draft');
      }
      if (publish) await provider.publish(record);
      // The draft can change between its read and the publish.
      published = await isRecorded(provider.deployed);
      live = await provider.liveWrites(record);
      // The variable or binding alone does not show what runs.
      // And the answers of other code prove nothing about what that code writes.
      if (published && !live && (publish || !provider.publish)) stopped = !lost && await serves(record, 'off');
    } catch (error) {
      out(`not confirmed: the service may still have the write switch on. ${STOP_NOW} Run "install --writes off" again.`);
      throw error;
    }
    if (stopped) out(switchText(record));
    if (!publish) out('Only the write switch was sent.');
    if (stopped) out(SWITCH_DELAY);
    else if (!published) {
      out('not confirmed: the published code is not the recorded code, or it was not read. Writes may be on, and ' +
        `the running code is not known. ${STOP_NOW} Run "install" again to replace the code.`);
    } else if (lost) {
      out(`not confirmed: the switch was sent. The ${lost} of this install is deleted, so the running service was not read. ${STOP_NOW} ` +
        'Run "install": it makes the service whole again.');
    } else {
      out('not confirmed: the record says off, and the running service did not show it. Writes can still be on. ' +
        `${STOP_NOW} Run "install --writes off" again.`);
    }
    if (live) out(`not confirmed: ${switchDiffers(live, record)}.`);
    // The other settings are read too, so that a changed service is not left green.
    try {
      for (const problem of await provider.check(record)) {
        if (!live || problem !== switchDiffers(live, record)) problems.push(problem);
      }
    } catch { problems.push('the settings of the service were not read'); }
    for (const problem of problems) out(`not confirmed: ${problem}`);
    return !stopped || problems.length || record.store.rotation ? 3 : 0;
  }

  // What the running service does with a write that has no token: 401 when it takes writes, and the
  // answer of an unknown path when it does not. Each other answer says nothing.
  async function running(record, wait = 10_000, on) {
    try {
      const response = await freshImpl(record.origin + SWITCH_PATH, { method: 'POST', redirect: 'manual',
        signal: AbortSignal.timeout(Math.min(wait, 10_000)) });
      on?.(response.connection);
      const body = await response.json().catch(() => null);
      if (!fromService(response, body)) return 'unknown';
      if (response.status === 404) return body.error.kind === 'not_found' ? 'off' : 'unknown';
      return response.status === 401 ? 'on' : 'unknown';
    } catch { return 'unknown'; }
  }
  // The quiet wait, with a hard end. read gets the time that is left.
  function lasting(read) {
    // The wall clock can jump, so the wait is counted by a clock that only goes on.
    const end = clock() + SWITCH_WAIT_MS;
    return quiet(() => read(end - clock()), { sleep, inTime: () => clock() < end, clock });
  }
  const serves = (record, wanted) => lasting(async wait => {
    let connection;
    return await running(record, wait, used => { connection = used; }) === wanted && connection;
  });
  // Read after "on" was sent.
  const notOn = async record => record.writes === true && !await serves(record, 'on')
    ? `the running service did not show that it takes writes. ${STOP_NOW}` : null;

  // What a store call needs. The store says "issuing" before it makes a token.
  const accessTo = record => ({ ...provider.storeAccess(record), issuing: () => reopen(recordPath, record) });

  async function storeState(record) {
    const state = await store.read(accessTo(record));
    if (state.version > store.version) refuse('The store has a newer schema than this package. Use the newer package. Nothing was changed.');
    if (record.store.setUp && !state.version) refuse(record.copies?.length ? EMPTY_STORE : 'The store is empty, and the record says that it was set up. It is not set up again.');
    // Version 1 has no writer to compare. A store that is set up must name this install.
    if (state.version > 1 && !state.writer && record.store.setUp) refuse(`${noWriterRow(record, recordPath)} Nothing was changed.`);
    if (state.version > 1 && state.writer && state.writer.storeId !== record.storeId) refuse('The store belongs to another install. Nothing was changed.');
    return state;
  }

  // "whole", "part" or "none". A custom domain counts only if the origin of now is one.
  const wantsDomain = record => Boolean(record.origin && provider.needsDomain?.(record.origin));
  function serviceLeft(record) {
    const parts = [...needed, ...wantsDomain(record) ? ['domain'] : []].map(kind => record.steps[kind]?.state === 'created');
    return parts.every(Boolean) ? 'whole' : parts.some(Boolean) ? 'part' : 'none';
  }
  // The service that is there does not answer at its origin.
  const noDomain = (record, way = true) => {
    const { state } = record.steps.domain ?? {};
    return !wantsDomain(record) || state === 'created' ? null
      : `the custom domain ${new URL(record.origin).hostname} ${state === 'deleted' ? 'was removed' : 'was not made'}, so the service does not answer at its origin.${way ? ` Run "install" to put it ${state === 'deleted' ? 'back' : 'there'}` : ''}`;
  };
  // Before a command that needs the generation of the record, or a store that it can move: what "install" ends first.
  function installFirst(record) {
    if (openFence(record)) refuse(`${OPEN_FENCE} Nothing was changed.`);
    const old = record.move ? [] : oldGivenUp(record);
    if (old.length) refuse(`An older package gave up ${old.join(' and ')}, and the store does not refuse that service yet. Run "install" with this package first. Nothing was changed.`);
  }
  // Why an older store does not move here. "upgrade" works when all that it needs is there.
  const canUpgrade = record => Boolean(record.origin) && needed.every(kind => record.steps[kind]?.state === 'created');
  const whyOld = record => canUpgrade(record) ? OLD_SCHEMA + nothing() : oldKept(record, packageVersion, changed);
  // The parts of the service whose create is not known, or was given up in the form of an older package.
  const notMade = ({ steps }) => Object.keys(steps).filter(key => kindOf(key) !== 'database' && ['sent', 'abandoned'].includes(steps[key].state));
  const served = record => serviceLeft(record) === 'whole' && Boolean(record.origin) && !provider.lostOrigin?.(record);
  // An open move needs a complete service. "remove" keeps the move, and "install" makes the service again. A create that
  // is not known can be given up only after the move, so the move then ends without a service.
  const wayOut = record => notOurMove(record, recordPath) ?? (served(record) ? null
    : notMade(record).length ? `A store move is not finished, and its service is not complete. Run ${record.move.pointed ? '"move-store"' : '"move-store --cancel"'}: it ends the move without the service. Then run "install".`
    : `A store move is not finished, and its service is not complete. Run ${serviceLeft(record) === 'part' ? '"remove", and then ' : ''}"install". Then run ${moveEnd(record)}.`);
  // The new store of such a move was read and is not there: that comes before the commands of the older package.
  async function goneNew(record, back) {
    const { move: { key }, steps: { [key]: step } } = record;
    if (!blocksOlder(record, key) || await provider.kinds.database.read(step.id).catch(() => true)) return null;
    return `The recorded ${key} ${step.name} is not there.${goneWay(record, key, step, undefined, await otherStore(key, step), back)}`;
  }
  const wayNow = async record => await goneNew(record) ?? wayOut(record);
  // The store that the service uses, read before a word that needs it. After "writer.moved", only the new store of the
  // move can open it again. The record does not say that, so it is read.
  async function readActive(record) {
    const { name } = record.steps.database, { revoked } = record.store;
    const seen = await store.read(accessTo(record), { last: true }).catch(() => null);
    // On Bunny, a read makes a token, so an earlier revoke is not complete any more.
    changed ||= Boolean(revoked && !record.store.revoked);
    return { why: !seen ? `the store database ${name} of the service was not read` : seen.writer?.storeId !== record.storeId
      ? `the store database ${name} of the service does not hold the store of this install` : null, retired: seen?.event === 'writer.moved' };
  }
  const staleToken = record => canUpgrade(record) ? STALE_TOKEN : STALE_LATER;

  // Before "install" or "move-store" changes anything: a store that this package cannot use stops it.
  async function notOld(record) {
    noOpenRestore(record, recordPath);
    const step = record.steps.database;
    if (step?.state !== 'created' || !record.store.setUp || !await provider.kinds.database.read(step.id)) return;
    const { version } = await store.read(accessTo(record));
    if (version && version < store.version) refuse(whyOld(record));
    if (!record.schemaMove) return;
    if (canUpgrade(record)) refuse(`An "upgrade" did not end. Run "upgrade" again.${nothing()}`);
    // The store moved and "remove" took the service or a part of it, so "upgrade" cannot run. Only the mark is ended here.
    store.ready(provider.name);
    await moveSchema(record, {});
  }

  // The record, the provider and the running service all say that writes are off.
  const serviceOff = async record => record.writes !== true && !await provider.liveWrites(record) && await serves(record, 'off');

  // Move the store to the schema of this package. The deploy comes after it.
  async function moveSchema(record, options) {
    const { driver } = await store.open(accessTo(record));
    return upgradeStore(driver, { owner: { record, path: recordPath, save: () => save(record) }, options, out,
      folder: copiesFolder(recordPath),
      // Version 1 has no audit trail, so a write after the copy is seen only if none is possible.
      async stopped(version) {
        if (version === 1 && !await serviceOff(record)) {
          refuse('A version 1 store moves only while the service takes no writes. Run "install --writes off" first. Nothing was changed.');
        }
      },
      copy: version => recordedCopy(driver, { record, recordPath, from: version, out, now: Date.parse(now()) }),
      // After the copy: the head guard of the move then shows that the copy and the bookmark are one state.
      async beforeMove(entry) {
        if (!provider.bookmark) return;
        let id;
        try { id = await provider.bookmark(record); }
        catch { refuse('Cloudflare gave no bookmark of the database, so there is no second way back. The store was not changed.'); }
        // The mark of the move saves the record, before the move.
        entry.bookmark = { id, at: now() };
      },
      settled: () => settleMs ? sleep(settleMs) : undefined });
  }

  // "on" was sent and the code that runs is not proven: send "off", and publish only the recorded code.
  async function backToOff(record, draft) {
    try {
      await provider.writesOff(record);
      await draft();
      await provider.publish(record);
    } catch { /* the line below says what is not known */ }
    out(`not confirmed: writes may be on. ${STOP_NOW} Run "install --writes off" again.`);
  }
  async function deploy(record, bundle) {
    await provider.provision(record, bundle, ensureIn(record));
    // Read the code back. A difference stops here, before a route changes (N14).
    verifyDeployed(bundle, await provider.deployed(record));
    // Only a host where the switch is sent apart from the code has this. Its publish takes the draft,
    // so the draft is read before it and the published code after it.
    if (provider.writesOn && record.writes === true) {
      const draft = async () => verifyDeployed(bundle, await provider.draft(record));
      await draft();
      try {
        await provider.writesOn(record, draft);
        verifyDeployed(bundle, await provider.deployed(record));
      } catch (error) {
        await backToOff(record, draft);
        throw error;
      }
    }
    record.release = { version: packageVersion, digest: sha256(bundle['service.mjs']) };
    save(record);
  }

  async function install(options = {}) {
    const bundle = await bundleOf();
    return locked(recordPath, async () => {
      let record = openCurrent();
      // Off always works. An incomplete install whose service is off goes on as a normal install.
      if (options.writes === 'off' && record?.steps.script?.state === 'created' &&
        (record.release || await provider.liveWrites(record))) return marked(record, () => turnOff(record, bundle, options));
      const other = record?.move && !record.restore && notOurMove(record, recordPath);
      if (other) refuse(`${await wayNow(record)} Nothing was changed.`);
      // An older package can start a move while a change of the generation is open. The move then sets the generation.
      if (record?.move && record.fence) {
        delete record.fence;
        save(record);
      }
      if (record?.move && options.writes !== 'off' && (record.restore || !wayOut(record))) refuse(record.restore ? OLD_MOVE : UNFINISHED);
      // With hosted writes off, install stops here. The record has no part in this: it can be changed.
      store.ready(provider.name);
      if (options.origin !== undefined && !parseOrigin(options.origin)) refuse('--origin must be an https origin, for example https://confirm.example.com.');
      await provider.awaitKey?.();
      if (!record) {
        // A list never decides that nothing exists (B3). A service that answers at the chosen name does.
        if (options.origin && !options.ignoreExisting && await answers(options.origin)) {
          refuse('A management service already answers at this origin, and there is no record of it. ' +
            'Use the record of that install, or add --ignore-existing-service.');
        }
        record = newRecord({ provider: provider.name, account: provider.account ?? null });
        record.wantedOrigin = options.origin ?? null;
        save(record);
        out(lostRecord);
      }
      return marked(record, () => installInto(record, bundle, options));
    });
  }

  async function installInto(record, bundle, options) {
      noOpenRestore(record, recordPath);
      await settle(record, options);
      if (unknownSteps(record).length) refuse([...unknownLines(record), ...record.move ? [wayOut(record)] : []].join('\n'));
      await present(record, record.move?.key);
      if (options.writes === undefined) await sameSwitch(record);
      // The same for a step that an older package gave up, and the end of a change that stopped. It comes before the
      // refusal of an older store, so that the older package can go on with this record.
      const old = oldGivenUp(record);
      for (const kind of old) heldStore(record, kind);
      if (old.length || record.fence) {
        await names.giveUp(record, old, { ...options, resolve: {}, abandon: [] });
        changed = true;
      }
      await notOld(record);
      canMakeAll(record);

      // The switch of the owner. Without the option the recorded value stays; a new record has it off.
      if (options.writes !== undefined) record.writes = options.writes === 'on';

      const ensure = ensureIn(record);
      const changes = options.origin !== undefined && record.origin !== null && options.origin !== record.origin;
      if (changes) await changeHost(record, options);
      await ensure('database', async () => ({ database: await provider.kinds.database.create(record.name) }));

      const access = accessTo(record);
      let state = await storeState(record);
      if (state.version && state.version < store.version) refuse(record.store.setUp || state.writer ? whyOld(record) : HALF_STORE);
      // A set-up that stopped after the schema left no writer. It is finished here.
      if (!state.writer && !record.store.setUp) {
        state = await store.setup(access, { storeId: record.storeId, generation: record.generation });
      }
      record.store.setUp = true;
      save(record);

      // A new script has no secrets, so it gets a new credential.
      if (record.steps.script?.state !== 'created') record.store.credential = null;
      if (provider.createScript) await provider.createScript(record, ensure);
      record.origin = options.origin ?? record.origin ?? record.wantedOrigin ?? await provider.defaultOrigin(record);
      delete record.wantedOrigin;
      save(record);

      // The service credential is made once. A repeat does not rotate it (N15).
      if (provider.serviceCredential && !record.store.credential) await newCredential(record);

      await deploy(record, bundle);
      await provider.route(record, ensure);
      await names.endNames(record);
      const problems = await provider.check(record);
      const off = await notOn(record);
      if (off) problems.push(off);

      const host = new URL(record.origin).hostname;
      if (options.acceptHost !== undefined) {
        if (options.acceptHost !== host) refuse(`--accept-host-name does not match. The host name is ${host}.`);
        record.hostAccepted = host;
        save(record);
      }
      out(`installed: ${provider.name} ${record.name}, version ${record.release.version}`);
      out(`origin: ${record.origin}`);
      out(switchText(record));
      hostText(record);
      for (const problem of problems) out(`not confirmed: ${problem}`);
      if (record.move) out(moveOpen(record, recordPath));
      return problems.length || record.store.rotation || record.move ? 3 : 0;
  }

  async function answers(origin) {
    try {
      const response = await fetchImpl(origin + '/api/v1/health', { redirect: 'manual', signal: AbortSignal.timeout(10_000) });
      const body = await response.json();
      return response.status === 200 && body?.status === 'ok' && body?.version === '1';
    } catch { return false; }
  }

  function hostText(record) {
    const host = new URL(record.origin).hostname;
    if (record.hostAccepted === host) return;
    out(`Passkeys will belong to the host name ${host}. If that name changes, every passkey ends.`);
    if (/\.(workers\.dev|b-cdn\.net|bunny\.run)$/.test(host)) {
      out('This name belongs to the provider. It cannot move with you. A name on a domain that you control is safer.');
    }
    out(`No first registration link is given until you accept it: --accept-host-name ${host}`);
  }

  // A new host name ends every passkey, so it needs a named flag while one exists (N15).
  async function changeHost(record, options) {
    if (record.store.setUp) {
      const { passkeys } = await storeState(record);
      if (passkeys && !options.changeHost) {
        refuse(`${passkeys} passkey(s) exist. A new host name ends every one of them. ` +
          'Add --change-host-name-ending-passkeys to do it. Nothing was changed.');
      }
    }
    if (record.steps.domain?.state === 'created') {
      const lines = await deleteOne(record, 'domain');
      if (!lines.confirmed) refuse(lines.text);
      delete record.steps.domain;
    }
    record.origin = options.origin;
    record.hostAccepted = null;
    save(record);
  }

  // The marker is in the record before a token is made or ended, and goes only when no old one can be
  // left. A marker of an earlier run stays: only a revoke with its refusal ends that token.
  async function newCredential(record) {
    const earlier = record.store.rotation;
    delete record.store.revoked;
    record.store.credential = null;
    record.store.rotation ??= { started: now() };
    save(record);
    await provider.setStoreSecrets(record, await provider.issueStoreToken(record));
    record.store.credential = { created: now() };
    if (!earlier) delete record.store.rotation;
    save(record);
  }

  // Say that an old token may be valid, also when the command stops with an error.
  async function marked(record, body) {
    try { return await body(); }
    finally { if (record.store.rotation) out(staleToken(record)); }
  }

  async function upgrade(options = {}) {
    const bundle = await bundleOf();
    return locked(recordPath, async () => {
      const record = openCurrent() ?? refuse('There is no record. Run "install".');
      noOpenRestore(record, recordPath);
      if (record.move) refuse(await wayNow(record) ?? UNFINISHED);
      installFirst(record);
      if (unknownSteps(record).length) refuse(unknownLines(record).join('\n'));
      if (!record.origin || ['database', ...needed].some(kind => record.steps[kind]?.state !== 'created')) {
        // "install" does not take an older store either, so that is said here. A failed read says nothing of the store.
        try {
          await provider.awaitKey?.();
          await notOld(record);
        } catch (error) { if (error.exitCode === 2) throw error; }
        refuse('The install is not complete. Run "install".');
      }
      // An upgrade sends the switch of the record, so "on" needs hosted writes. Checked before any provider call.
      if (record.writes === true) {
        try { store.ready(provider.name); }
        catch (error) { refuse(`${error.message} The record has the write switch on. Run "install --writes off" first.`); }
      }
      await present(record);
      await sameSwitch(record);
      const state = await storeState(record);
      if (isBehind(record, state.writer) || state.version === 1 && record.settledRights) {
        const { driver, close } = await store.open(accessTo(record), { readOnly: true });
        try { if (await wentBack({ record, path: recordPath, save: () => save(record), driver, out })) refuse(WENT_BACK); } finally { close?.(); }
      }
      // Only this command, run by the operator, moves the schema. It never lowers it. A move whose end was not
      // seen is read again, after the time in which the provider can lose it.
      if (state.version < store.version || record.schemaMove) {
        store.ready(provider.name);
        await moveSchema(record, options);
      }
      await openRights({ record, path: recordPath, save: () => save(record), out, open: () => store.open(accessTo(record), { readOnly: true }) });
      return marked(record, () => upgradeFrom(record, bundle, state, options));
    });
  }

  // Back to a private copy, for the older package. The service must have writes off.
  async function restore(options) {
    return locked(recordPath, async () => {
      const record = openCurrent() ?? refuse('There is no record. Nothing was run.');
      if (record.move) refuse(record.restore ? OLD_MOVE : await wayNow(record) ?? UNFINISHED);
      store.ready(provider.name);
      if (openFence(record)) refuse(`${OPEN_FENCE} Nothing was changed.`);
      // A step can be given up only after an open restore, so that restore ends beside it. A service that lands late has
      // the generation of before, and the store refuses it after the restore.
      const unknown = unknownSteps(record), beside = Boolean(record.restore) && unknown.every(({ kind }) => kindOf(kind) !== 'database');
      if (unknown.length && !beside) refuse(unknownLines(record).join('\n'));
      // A part that was given up counts as deleted: the store refuses it after the restore.
      const isOut = kind => record.steps[kind]?.state === 'deleted' || beside && record.steps[kind]?.state === 'sent' || record.steps[kind]?.state !== 'created' && givenUp(record).some(item => item.kind === kind);
      const left = serviceLeft(record), deleted = left === 'none' && needed.every(isOut);
      if (record.steps.database?.state !== 'created' || left === 'none' && !deleted) refuse('The install is not complete. Nothing was changed.');
      if (left === 'part') refuse(PART_LEFT);
      if (!record.origin && !deleted) refuse('The install is not complete. Nothing was changed.');
      await provider.awaitKey?.();
      await present(record);
      const opened = readOnly => store.open(accessTo(record), { readOnly });
      const code = await restoreStore({ record, path: recordPath, save: () => save(record), options, out, host: {
        bookmarks: Boolean(provider.timeTravel),
        // The provider gives the code that it has deployed. The record can be of a deploy that did not end.
        async ownCode() {
          try { verifyDeployed(await bundleOf(), await provider.deployed(record)); return true; } catch { return false; }
        },
        // A service that "remove" deleted takes no write. A copy of it that still runs is stopped by the store: the
        // file restore closes the store first and gives it the next generation.
        async stopped() {
          if (deleted) {
            if (options.from !== 'file') refuse('There is no service, so only the file of the copy is put back. Use --from file: it closes the store first. Nothing was changed.');
            for (const kind of needed) {
              const there = record.steps[kind]?.state === 'deleted' && await stillThere(record, kind, record.steps[kind]);
              if (there) refuse(`${there} Nothing was changed.`);
            }
            const there = !unknown.length && (await names.namesOf(record)).find(({ good }) => !good);
            if (there) refuse(`${there.text} Nothing was changed.`);
          } else if (!await serviceOff(record)) {
            refuse('The record, the settings of the service and the running service must all say that writes are off. Run "install --writes off" first. Nothing was changed.');
          }
        },
        live: () => opened(true),
        ...hostedRestore({ open: async () => (await opened(false)).driver,
          travel: bookmark => provider.timeTravel(record, bookmark),
          settled: switched => settleMs || switched ? sleep(settleMs || LOSS_WINDOW_MS) : undefined }),
      } });
      if (unknown.length) out(`Before that "install", run "install" of this package with one of these:\n${unknownLines(record).join('\n')}`);
      out(deleted ? 'After that work, run "install" with the older package: it makes the service again, with writes off. To use this package again, run "upgrade" with it after that.'
        : 'After that work, run "upgrade" with the older package: the service refuses the store until then. When you are ready, run "install --writes on" with the older package.');
      return code;
    });
  }

  async function upgradeFrom(record, bundle, state, options) {
      let unproven = null;
      if (options.rotateCredential) {
        if (!provider.serviceCredential) refuse('This host has no service store credential: the Worker uses a binding.');
        // The revoke ends every token of the database, so the service cannot read it until the publish.
        out('The service is down from the revoke until the new code is published.');
        unproven = await revoke(record);
        // With no test token nothing was ended, so no further token is made.
        if (unproven !== NOT_SENT) await newCredential(record);
      }
      await deploy(record, bundle);
      // A host with settings in front of the service. An earlier install can have none of them.
      await provider.keepHeaders?.(record);
      const problems = await provider.check(record);
      const missing = noDomain(record);
      if (missing) problems.push(missing);
      const off = await notOn(record);
      if (off) problems.push(off);
      out(`upgraded: ${provider.name} ${record.name}, version ${record.release.version}`);
      out(switchText(record));
      for (const problem of problems) out(`not confirmed: ${problem}`);
      if (unproven) out(`not confirmed: ${unproven}. Run "upgrade --rotate-store-credential" again.`);
      let down = false;
      if (options.rotateCredential && !await serviceReads(record)) {
        down = true;
        out('not confirmed: the service did not show that it reads the store with the new token');
      }
      return problems.length || unproven || down || record.store.rotation ? 3 : 0;
  }

  // Ask once each second until the answer is true. An error is not an answer.
  async function until(ask, inTime = () => true) {
    for (let attempt = 1; attempt <= TOKEN_READS && inTime(); attempt++) {
      if (attempt > 1) await sleep(1000);
      try { if (await ask()) return true; } catch { /* not proven */ }
    }
    return false;
  }

  // A protected route reads the store before it refuses an unknown token: 401. Without the store: 503.
  async function readsStore(record) {
    const response = await freshImpl(record.origin + '/api/v1/tenants/pf-check/sites/pf-check/operations',
      { redirect: 'manual', signal: AbortSignal.timeout(10_000),
        headers: { authorization: `Bearer ${'A'.repeat(43)}` } });
    const body = await response.json().catch(() => null);
    return response.status === 401 && fromService(response, body) && response.connection;
  }
  const serviceReads = record => until(() => readsStore(record));

  // A list counts only when the same call returned the recorded id (N29). Even then it is a hint.
  async function listHints(kind, step, record) {
    const known = new Set(Object.values(record.steps).map(item => item.id));
    let items;
    try { items = await provider.kinds[kind].list(); }
    catch { return [`list of ${kind}: not read`]; }
    if (!step?.id || !items.some(item => item.id === step.id)) {
      return [`list of ${kind}: unproven (it does not show the recorded id), so it says nothing`];
    }
    return items.filter(item => !known.has(item.id) && String(item.name).startsWith(PREFIX))
      .map(item => `hint: the list also shows ${kind} ${item.name}. Check it by hand.`);
  }

  // keep: { count, full } of an earlier run, to see whether a row of then has changed.
  // A step that the record holds as removed is read again. Gives the line to print, or null.
  // "install" makes a Worker of this name again, and then "remove" deletes it. Another kind of resource, or one of
  // Bunny, has another id after that.
  async function stillThere(record, kind, step) {
    let found;
    try { found = await provider.kinds[kind].read(step.id); }
    catch { return `not confirmed: ${kind} ${step.name} is recorded as removed, and it was not read.`; }
    return found ? `not confirmed: ${kind} ${step.name} is recorded as removed and is there at its id. It was not deleted. ${
      kind === 'script' && !provider.listIsHint && !record.move && !record.restore ? 'Run "install", and then "remove", or delete' : 'Delete'} it in the dashboard of the provider.` : null;
  }

  // The end of the line "nothing is deployed": the command that makes a service. With one of the first three open, its own
  // line names what comes first.
  function toHaveService(record, { absent, state }) {
    const { steps, copies, store: { setUp, revoked }, release } = record, { database } = steps;
    if (record.move || record.restore || unknownSteps(record).length) return '';
    if (database?.state === 'abandoned') return '. The database of the store was given up, so this record gets no service. Use a new record.';
    if (needed.some(kind => steps[kind]?.state === 'created')) return '. A part of the service is left. Run "remove": it says how that part goes.';
    if (absent.has('database')) return `. The database of the store is not there, and its data went with it. Run ${giveUpStore(record, database)}`;
    // "install" is refused then, and the line of what is not there names the way.
    if (absent.size) return '';
    if (oldGivenUp(record).length) return '. Run "install" with this package.';
    if (state?.version > store.version) return '. The store has a newer schema than this package. Use the newer package.';
    if (state?.version && state.version < store.version) return `. ${oldKept(record, packageVersion, true)}`;
    if (state && !state.version && setUp) return copies?.length ? `. ${EMPTY_STORE}` : '. The store is empty. Run "remove --delete-store", and then "install".';
    // The line of the store says what is wrong with it.
    if (state?.writer && !openFence(record) && (state.writer.storeId !== record.storeId || state.writer.generation !== record.generation || state.writer.phase !== 'active')) return '';
    const unread = revoked && release && release.version !== packageVersion;
    return `. To have a service, run "install".${unread ? ' The store was not read: if an older package made it, "install" names the commands.' : ''}`;
  }

  async function status({ keep } = {}) {
    const bundle = await bundleOf();
    const record = open() ?? refuse('There is no record. This command cannot tell what exists.');
    let good = true;
    const bad = line => { good = false; out(line); };
    out(`install: ${provider.name} ${record.name}`);
    const lost = provider.lostOrigin?.(record);
    out(`origin: ${record.origin ?? 'not set'}`);
    out(switchText(record));
    for (const line of unknownLines(record)) bad(line);
    let seenStore = null;
    const absent = new Set();
    for (const [kind, step] of Object.entries(record.steps)) {
      if (step.state === 'abandoned' && kindOf(kind) === 'database') out(`abandoned by you, not checked: ${kind} ${step.name}`);
      if (step.state === 'deleted') {
        out(`removed${step.unproven ? ' by your choice, not proven' : ''}: ${kind} ${step.name}`);
        const there = await stillThere(record, kindOf(kind), step);
        if (there) bad(there);
      }
      if (step.state !== 'created') continue;
      try {
        const found = await provider.kinds[kindOf(kind)].read(step.id);
        if (!found) {
          absent.add(kind);
          bad(`${kind} ${step.name}: not there.${goneWay(record, kind, step, absent, await otherStore(kind, step))}`);
        } else {
          const why = await stranger(record, kind, step, found);
          if (why) bad(`${kind} ${step.name}${why === 'name' ? ': the id has another name' : strangerText[why]}`);
          else out(`${kind} ${step.name}: there`);
        }
      } catch { bad(`${kind} ${step.name}: not read`); }
      for (const line of await listHints(kindOf(kind), step, record)) out(line);
    }
    // "install" is refused while a recorded resource is not there, and the line of that one names the way. With a move
    // open, the line of the move names it.
    const canInstall = !absent.size, toInstall = text => canInstall && !record.move ? ` Run "install"${text}` : '';
    if (lost) bad(`origin: this host name went with its pull zone.${toInstall(': it takes the name of the new zone.')}`);
    else if (!record.origin && !record.move) bad(`The service has no host name.${toInstall('.')}`);
    for (const { good: ok, text } of await names.namesOf(record)) (ok ? out : bad)(text);
    if (record.restore) bad(restoreLine(record, recordPath));
    if (openFence(record) && !unknownSteps(record).length) bad(canInstall ? OPEN_FENCE : OPEN_FENCE.replace(' Run "install".', ''));
    const missing = noDomain(record, canInstall);
    if (missing && record.steps.script?.state === 'created' && record.steps.domain?.state !== 'sent' && !record.move) bad(`not confirmed: ${missing}`);
    const way = record.move && wayOut(record);
    // "move-store" and its cancel are refused while a store is not there, also one of an earlier move. Where one of them
    // is the way, the line of that store names it.
    const lostStore = [...absent].some(key => kindOf(key) === 'database');
    if (record.move) {
      bad(lostStore ? 'A store move is not finished, and a store database of this record is not there. First do what the line of that database says.'
        : way || moveOpen(record, recordPath));
    }
    if (snapshotLeft(recordPath)) bad(snapshotLine(recordPath, Boolean(way || lostStore)));
    if (record.steps.script?.state === 'created' && !absent.has('script')) {
      try {
        verifyDeployed(bundle, await provider.deployed(record));
        out(`code: the deployed code is the code of this package (${packageVersion})`);
      } catch { bad('code: RED. The deployed code is not the code of this package, or it was not read.'); }
      if (provider.draft) {
        try { verifyDeployed(bundle, await provider.draft(record)); }
        catch {
          bad('code: RED. The draft of the script is not the code of this package, or it was not read. ' +
            `"install --writes off" publishes nothing over it.${canInstall ? ' Run "install" to replace it.' : ''}`);
        }
      }
      const seen = record.origin ? await running(record) : 'unknown';
      if (seen !== (record.writes === true ? 'on' : 'off')) {
        bad(seen === 'unknown' ? 'write switch: not confirmed. The running service did not show it in one read, from one place.'
          : `write switch: RED. One read, from one place: the running service has it ${seen}, ` +
            `the record says ${record.writes === true ? 'on' : 'off'}.`);
      } else out(`running service: write switch ${seen} (one read, from one place)`);
      try {
        for (const problem of await provider.check(record, { status: true })) {
          bad(`not confirmed: ${canInstall && !record.move ? problem : noInstall(problem)}`);
        }
      }
      catch { bad('not confirmed: the route settings were not read'); }
    }
    // A store read makes a token. After a revoke none is made, so that the revoke stays complete.
    if (record.store.revoked && !record.store.rotation) {
      bad('store: not read. Its service tokens were ended, and a read would make a new token.');
    } else if (record.steps.database?.state === 'created') {
      try {
        const state = await store.read(accessTo(record));
        seenStore = state;
        const { writer } = state, ours = writer?.storeId === record.storeId, sameTurn = writer?.generation === record.generation;
        // A paused or retired store, or one of another generation, takes no write of this install.
        const shut = !ours || !state.version || writer.phase === 'active' && sameTurn ? ''
          : ` It takes no write: it is ${sameTurn ? 'paused or retired' : `of writer generation ${writer.generation}, and the record has ${record.generation}`}.`;
        (ours && !shut && state.version === store.version ? out : bad)(
          `store: schema ${state.version} (package ${store.version}), writer ${ours ? 'this install' : 'NOT this install'}, passkeys ${state.passkeys}${shut && `.${shut}`}`);
        if (state.version === store.version) {
          const access = accessTo(record);
          // A value from the store stays on its own line.
          for (const row of await store.tenants(access, record)) out(tenantLine(row).replace(HIDDEN, '?'));
          for (const line of auditLines(await store.audit(access, record),
            keep && await store.audit(access, record, keep), keep)) (line.good ? out : bad)(line.text);
        }
      } catch {
        const why = store.reason?.();
        bad(why ? `store: not read; ${why.text}` : 'store: not read');
      }
    }
    if (record.steps.script?.state !== 'created') bad(`code: nothing is deployed${toHaveService(record, { absent, state: seenStore })}`);
    if (record.store.rotation) bad(staleToken(record));
    if (record.store.credential) {
      out(`service store credential: made ${record.store.credential.created}, no end date. ` +
        'Replace it with "upgrade --rotate-store-credential", which ends the old one.');
    }
    if (record.origin && !lost) hostText(record);
    out(blind);
    return good ? 0 : 3;
  }

  // One 404 can be false. A resource is gone after DELETE_READS reads in a row that do not find it, and
  // no list shows its id or name. An empty list adds nothing: a list can show nothing for a live one.
  async function isGone(kind, step) {
    const api = provider.kinds[kind];
    let absent = 0;
    for (let attempt = 1; attempt < 2 * DELETE_READS && absent < DELETE_READS; attempt++) {
      if (attempt > 1) await sleep(1000);
      absent = await api.read(step.id) ? 0 : absent + 1;
    }
    if (absent < DELETE_READS) return false;
    return !(await api.list()).some(item => item.id === step.id || item.name === step.name);
  }

  // Bunny takes two resources with one name, so the name alone does not say which one is there.
  async function twins(kind, step) {
    const ids = (await provider.kinds[kind].list()).filter(item => item.name === step.name && item.id !== step.id).map(item => shown(item.id));
    return ids.length ? `The list shows this name with another id: ${ids.join(', ')}. The record holds id ${shown(step.id)}. ` +
      'Look at the other one in the dashboard of the provider. If you do not need it, delete it there first. ' : '';
  }

  // The same for a text that also stands without it.
  const otherStore = async (key, step) => kindOf(key) === 'database' ? twins('database', step).catch(() => '') : '';

  // A Bunny key of another account also reads 404 and an empty list. So before a resource is taken as gone
  // on the word of the operator, the key must be the one that the record holds (a Cloudflare record names
  // its account), or it must read a recorded resource.
  async function seesAccount(record) {
    for (const [kind, step] of Object.entries(record.steps)) {
      if (step.state !== 'created') continue;
      try {
        if (kind === 'script' && await provider.kinds.script.read(step.id)) return true;
        if ((await provider.kinds[kindOf(kind)].list()).some(item => item.id === step.id)) return true;
      } catch { /* proves nothing */ }
    }
    return false;
  }

  async function linkedScript(record, step) {
    if (!record.steps.script?.id) return false;
    const seen = {};
    try { return await provider.belongs(record, 'pullzone', step.id, undefined, seen) && seen.script === true; }
    catch { return true; } // Not read, so it can be there.
  }

  // Delete one recorded resource after the owned check, and prove it (A2, A3, B6).
  // accepted: the operator takes a delete that was sent with another key, which cannot be proven.
  const removeAgain = (record, { deleteStore } = {}) => deleteStore ? `Run: ${deleteAll(record, recordPath)}` : 'Run "remove" again.';
  async function deleteOne(record, key, accepted = false, options = {}) {
    const step = record.steps[key], kind = kindOf(key);
    const api = provider.kinds[kind];
    const fail = why => ({ confirmed: false, text: `not confirmed: ${key} ${step.name} ${why}` });
    const word = `"remove${options.deleteStore ? ' --delete-store' : ''} --accept-unproven-delete ${key}"`;
    // A plain "remove" deletes the service, so the word for a store that it does not use names its own command again.
    const onWord = accepted && isKept(key);
    let again = onWord ? `Run ${word} again.` : removeAgain(record, options);
    const gone = unproven => {
      const lines = [`${unproven ? 'recorded as removed, not proven' : 'removed'}: ${key} ${step.name}`];
      if (unproven) {
        lines.push(`not confirmed: ${key} ${step.name} is recorded as removed because you accepted it. ${unproven}`);
      }
      if (key === 'database' && record.store.rotation) {
        lines.push('not confirmed: a service store token of this install was not proven to be ended. ' +
          'It was for this database, which the record now holds as removed.');
      }
      const confirmed = lines.length === 1;
      record.steps[key] = { ...record.steps[key], state: 'deleted', ...(unproven && { unproven: now() }) };
      if (key === 'database') {
        record.store = {};
        // A later "install" makes a new store: it begins at generation 1, and no earlier service has its id.
        if (!unproven) Object.assign(record, { storeId: randomUUID(), generation: 1 });
        else lines.push('With the database, the record drops its private copies and its list of rights that a restore gave back.');
        // In the same save: they are of the store that is gone. A store that can be there keeps all of them.
        for (const item of OF_STORE) delete record[item];
      }
      const lost = key === 'pullzone' && dropOrigin(record);
      if (lost) lines.push(lost);
      save(record);
      return { confirmed, text: lines.join('\n') };
    };
    try {
      const before = await api.read(step.id);
      if (!before) {
        // An earlier run checked the resource, sent the delete and did not get its proof.
        if (step.deleteSent === undefined) {
          // The owner can have deleted it by hand, so it can be accepted.
          if (!ACCEPTABLE.includes(kind)) return fail('was not there before the delete, so this run proves nothing');
          if (!accepted) {
            return fail(`was not there before the delete, so this run proves nothing. If you deleted it, run ${word}.`);
          }
          if (!await isGone(kind, step)) return fail(`is still there, or a list shows it. ${await twins(kind, step)}${again}`);
          return gone('This command sent no delete, and only a read says that it is absent.');
        }
        const other = step.deleteSent !== provider.keyMark;
        if (other && !accepted) {
          return fail('is not found, with another key than the one that sent the delete. Use that key. If you cannot, and it is not ' +
            `in the dashboard of the provider, run ${word}.`);
        }
        if (!await isGone(kind, step)) return fail(`is still there, or a list shows it. ${await twins(kind, step)}${again}`);
        return gone(other && 'The delete was sent with another key, and only this key read that it is absent.');
      }
      // Without "--delete-store", the word for a store sends no delete, also when the store is seen again after the check.
      if (onWord && !options.deleteStore) return fail('is there. No delete was sent. Run "status".');
      // The word is refused for a store that is there. After the delete below, no word is needed.
      again = removeAgain(record, options);
      const why = await stranger(record, key, step, before);
      if (why) return { confirmed: false, text: `not confirmed: ${key} ${step.name}${strangerText[why]} It was not deleted.` };
      // Written before the call, for a stop or a lost reply. A refused delete was not accepted.
      record.keyMark = provider.keyMark;
      record.steps[key] = { ...step, deleteSent: provider.keyMark };
      save(record);
      try { await api.destroy(step.id); }
      catch (error) {
        if (error.kind === 'refused') {
          record.steps[key] = step;
          save(record);
        }
        throw error;
      }
      // The list also shows that the key was not lost.
      if (!await isGone(kind, step)) return fail(`is still there, or a list shows it. ${await twins(kind, step)}${again}`);
    } catch {
      // A failed save changed nothing in the file.
      if (onWord && !options.deleteStore) record.steps[key] = step;
      return fail(`delete or read failed. ${again}`);
    }
    return gone();
  }

  // Ends every token of the database. A token made just before stands for the one of the service. The
  // answer of the call proves nothing: the database must refuse that token. Only 401 or 403 is a refusal.
  // Gives null when it is proven, and else the reason.
  const NOT_SENT = 'the revoke was not sent, because no test token was made and taken by the database';
  async function revoke(record) {
    record.store.rotation ??= { started: now() };
    save(record);
    const access = accessTo(record);
    let probe;
    try {
      reopen(recordPath, record);
      probe = await provider.issueStoreToken(record, { expiresAt: new Date(Date.parse(now()) + PROBE_TOKEN_MS).toISOString() });
      if (!await store.accepts(access, probe)) return NOT_SENT;
    } catch { return NOT_SENT; }
    const unproven = `the database did not refuse the service store token within ${TOKEN_READS} seconds`;
    try {
      record.store.credential = null;
      save(record);
      await provider.endStoreTokens(record);
      if (!await until(() => store.refuses(access, probe))) return unproven;
    } catch { return unproven; }
    record.store.revoked = now();
    delete record.store.rotation;
    save(record);
    return null;
  }

  // The script holds the only proof that a pull zone is linked to it. Before the script is deleted, the
  // link is read and kept in the record. Gives the reason to keep the script, or null.
  async function unlinked(record, created, options) {
    const zone = record.steps.pullzone;
    if (zone?.state === 'sent') return 'so that the unknown pull zone can still be resolved: give its id or abandon it';
    if (!provider.linkMark || !created('pullzone')) return null;
    try {
      if (await provider.belongs(record, 'pullzone', zone.id)) {
        zone.link = provider.linkMark(record);
        save(record);
      }
      return null;
    } catch { return `because its link to the pull zone was not read. ${removeAgain(record, options)}`; }
  }

  // A pull zone that remove cannot show to be ours is left to the owner. The record is the only list of
  // what is live, so nothing lets it go before every other step is proven or kept by choice.
  function zoneAdvice(record, options, { foreign, live, absent, namesGone }) {
    const zone = record.steps.pullzone;
    const accepted = zone?.state === 'deleted' && zone.unproven;
    if (!accepted && foreign.get('pullzone') !== 'no-script') return [];
    const said = Object.entries(record.steps).filter(([kind, step]) => kind !== 'pullzone' && step.unproven && !live.has(kind));
    const onlyZone = namesGone && !record.store.rotation && Object.entries(record.steps).every(([kind, step]) => kind === 'pullzone' ||
      (step.state === 'deleted' && !live.has(kind)) ||
      (kindOf(kind) === 'database' && step.state === 'created' && !options.deleteStore && !foreign.has(kind)));
    if (!onlyZone) return [`Do not delete the record yet: run "remove${options.deleteStore ? ' --delete-store' : ''}" again until this is the only line left.`];
    // The word of the owner for another resource is enough to look at the zone, and not to let the record go.
    if (accepted && said.length) {
      return [`Keep the record: that ${said.map(([kind, { name }]) => `${kind} ${name}`).join(' and ')} is gone is your word, and no command proves it.`];
    }
    const store = Object.entries(record.steps).filter(([kind, { state }]) => kindOf(kind) === 'database' && state === 'created');
    if (accepted && store.length) {
      return [`Keep the record: it names the store database ${store.map(([, { name }]) => name).join(' and ')}${store.some(([kind]) => absent.has(kind)) ? '' : ', which is kept'}.`];
    }
    if (accepted) {
      return ['Nothing else in the record is left to remove. If that pull zone is not in your Bunny dashboard, ' +
        'you can delete the record file.'];
    }
    if (!record.origin) return [];
    return [`To tell if it is yours: in the Bunny dashboard, the pull zone with id ${zone.id} and name ${zone.name} ` +
      `has the host name ${new URL(record.origin).hostname}. If it does, delete it there, then run ` +
      '"remove --accept-unproven-delete pullzone".'];
  }

  // Remove needs no store write, so it works while hosted writes are off.
  async function remove(options = {}) {
    return locked(recordPath, async () => {
      const record = openCurrent() ?? refuse('There is no record. This command deletes only what a record names.');
      return marked(record, () => removeFrom(record, options));
    });
  }

  // The word for the old store ends a move of an older package that the new store is already in use for. No package can
  // end it after that: the older one asks the old store. The new store of a move that can go back is refused before.
  const endsMove = (record, key) => record.move?.key === key && !isNewStore(record, key) && record.steps.database?.state === 'created' && Boolean(notOurMove(record, recordPath));

  async function removeFrom(record, options) {
      await settle(record, options);
      const accept = new Set(options.acceptUnproven);
      for (const kind of accept) {
        const step = record.steps[kind];
        const flag = `--accept-unproven-delete ${kind}`, kept = isKept(kind);
        // With "--delete-store" or not, a kept store that this key deleted can be named: there is no other word for it.
        if (!ACCEPTABLE.includes(kindOf(kind)) || step?.state !== 'created' || step.deleteSent === provider.keyMark && !kept) {
          refuse(`${flag}: this option is for a resource that is not there, after a delete with another key or ` +
            `with no delete. ${kind} is neither. Nothing was changed.`);
        }
        try { await provider.kinds[kindOf(kind)].list(); }
        catch { refuse(`${flag}: the provider did not take a read with this key. Nothing was changed.`); }
        if (step.deleteSent === undefined || kept) {
          let neverSent = false;
          try { neverSent = await isGone(kindOf(kind), step); } catch { /* not read, so not taken */ }
          if (!neverSent) {
            const other = await twins(kindOf(kind), step).catch(() => '');
            refuse(`${flag}: it is there, or it was not read. ${other ? `${other}Then give this command again.` : kept ? 'Run "status".' : 'Run "remove" with no option.'} Nothing was changed.`);
          }
        }
        if (kept) {
          // A key with no right to read databases also reads "absent" for all of them.
          // Without "--delete-store", the word for that store changes nothing, so it is no reason to skip this check.
          const active = record.steps.database;
          if (active?.state === 'created' && !(options.deleteStore && accept.has('database')) && !await provider.kinds.database.read(active.id).catch(() => null)) {
            refuse(`${flag}: this key does not see the store database ${active.name} of the service, so it proves nothing. Run "status". Nothing was changed.`);
          }
          if (!options.deleteStore && isNewStore(record, kind) && !blocksOlder(record, kind)) {
            refuse(`${flag}: it is the new store of a move that is not finished. ${wayOut(record) ?? 'Run "move-store --cancel".'} Nothing was changed.`);
          }
        }
        if (kind === 'pullzone' && await linkedScript(record, step)) {
          refuse(`${flag}: the script of this install is there and is linked to that pull zone, or it was not ` +
            'read. Delete the zone in the Bunny dashboard through that link, or delete the script first. Nothing ' +
            'was changed.');
        }
        if ((record.keyMark ?? record.account) !== provider.keyMark && !await seesAccount(record)) {
          refuse(`${flag}: this key cannot be shown to be of the same account as the install: the record holds ` +
            'another key, and this key reads nothing of the record. Look in the dashboard of the provider. If ' +
            'nothing of this install is there, delete the record file by hand. Nothing was changed.');
        }
        const ends = endsMove(record, kind);
        if (!options.deleteStore && (ends || blocksOlder(record, kind))) {
          const { why, retired } = await readActive(record);
          if (why) {
            refuse(`${flag}: ${why}. ${ends ? `The snapshot file ${snapshotPath(recordPath)} is what is left of the old store, and your word would delete it. ` : ''}Run "status". Nothing was changed.`);
          }
          if (!ends && retired) refuse(`${flag}: ${olderNewStoreGone(recordPath)}${nothing()}`);
        }
      }
      // The word for a store that the service does not use changes the record and nothing else.
      const keptWords = options.deleteStore ? [] : [...accept].filter(isKept);
      if (keptWords.length) {
        let proven = true, stays = false;
        for (const key of keptWords) {
          // The move ends in the same save as the step.
          const { move } = record, ends = endsMove(record, key);
          if (ends) delete record.move;
          const done = await deleteOne(record, key, true);
          proven = done.confirmed && proven;
          out(done.text);
          stays ||= record.steps[key].state === 'created';
          if (!ends) continue;
          if (record.steps[key].state === 'created') {
            record.move = move;
            continue;
          }
          dropSnapshot(recordPath);
          out('The store move of the older package ends here, and its snapshot file is deleted. Every bearer token of the old store is revoked, and passkeys are off in the new store. ' +
            'To give the service its new store, run "upgrade" with this package, or "install" with the older one.');
        }
        if (stays || keptWords.length === accept.size) {
          out('The service and its store were not touched.');
          if (record.move) out(await wayNow(record) ?? moveOpen(record, recordPath));
          return proven ? 0 : 3;
        }
      }
      if (options.deleteStore) for (const entry of record.copies ?? []) await checkCopy(recordPath, entry);
      // Check every recorded resource before the first delete, while the links between them are there.
      // One that is not this install's is never deleted or revoked.
      const absent = new Set(), foreign = new Map();
      const earlier = Object.entries(record.steps).filter(([, step]) => step.state === 'deleted');
      for (const [kind, step] of Object.entries(record.steps)) {
        if (step.state !== 'created') continue;
        let found, why = null;
        try {
          found = await provider.kinds[kindOf(kind)].read(step.id);
          if (found) why = await stranger(record, kind, step, found);
          else absent.add(kind);
        } catch { continue; } // The delete of this one reads again and says so.
        if (why) foreign.set(kind, why);
      }
      let confirmed = true;
      for (const [kind, why] of foreign) {
        confirmed = false;
        out(`not confirmed: ${kind} ${record.steps[kind].name}${strangerText[why]} It was not deleted.`);
      }
      // A script that is there can still run, whatever the record says of it.
      const live = new Set();
      for (const [kind, step] of earlier) {
        const there = await stillThere(record, kindOf(kind), step);
        if (!there) continue;
        live.add(kind);
        confirmed = false;
        out(there);
      }
      for (const line of unknownLines(record)) { confirmed = false; out(line); }
      const created = kind => record.steps[kind]?.state === 'created' && !foreign.has(kind);
      const drop = async kind => {
        const result = await deleteOne(record, kind, accept.has(kind), options);
        confirmed = result.confirmed && confirmed;
        out(result.text);
      };
      // Only a script that was given up shows whose this zone is, so the zone goes first.
      const first = created('pullzone') && !record.steps.script?.id;
      if (first) await drop('pullzone');
      // Before the script goes: a pull zone that was given up is known by it.
      const namesGone = await names.removeNames(record, options);
      confirmed = namesGone && confirmed;
      for (const kind of provider.removeOrder) {
        if (!created(kind) || first && kind === 'pullzone') continue;
        const why = kind === 'script' && await unlinked(record, created, options);
        if (why) {
          confirmed = false;
          out(`kept: ${kind} ${record.steps[kind].name}, ${why}`);
          continue;
        }
        await drop(kind);
      }
      const notThere = async key => {
        confirmed = false;
        out(`not there: the store database ${record.steps[key].name}.${goneWay(record, key, record.steps[key], absent, await otherStore(key, record.steps[key]))}`);
      };
      // The order is: revoke, read the refusal while the database is alive, then delete the database.
      let ended = true;
      // A database that is gone after an earlier delete takes no token. There is nothing to revoke.
      let gone = false;
      const sent = record.steps.database?.deleteSent;
      if (absent.has('database') && (sent === provider.keyMark || accept.has('database'))) {
        try { gone = await isGone('database', record.steps.database); } catch { /* revoke, and so keep it */ }
      }
      // Accepted as gone: no revoke can be sent to it, and nothing shows that the token is ended.
      if (gone && accept.has('database') && provider.serviceCredential &&
        (!record.store.revoked || record.store.rotation)) {
        confirmed = false;
        out('not confirmed: no revoke of the service store token was sent, because the database is not there');
      }
      if (provider.serviceCredential && created('database') && !gone && (!record.store.revoked || record.store.rotation)) {
        const why = await revoke(record);
        ended = why === null;
        if (ended) out('service store credential: ended, and the database refused it');
        else {
          confirmed = false;
          out(`not confirmed: ${why}. Treat the token as valid.${absent.has('database') ? '' : ` ${removeAgain(record, options)}`}`);
        }
      }
      if (created('database')) {
        if (absent.has('database') && !(options.deleteStore && ended)) await notThere('database');
        else if (!options.deleteStore) out(`kept: the store database ${record.steps.database.name}. To delete it, add --delete-store.`);
        else if (ended) await drop('database');
        else out(`kept: the store database ${record.steps.database.name}, so that the refusal can still be read`);
      }
      // The databases of earlier store moves. One whose service token was not ended is ended first.
      for (const [key, step] of Object.entries(record.steps)) {
        if (key === 'database' || kindOf(key) !== 'database' || !created(key)) continue;
        // With the old store still there, the new one of an open move stays too: together they are the way back.
        const stays = options.deleteStore && record.move?.key === key && record.steps.database?.state === 'created';
        if (absent.has(key) && (!options.deleteStore || stays)) {
          await notThere(key);
          continue;
        }
        if (step.serviceToken && !options.deleteStore) {
          const why = await endCredential(record, key);
          if (why) { confirmed = false; out(`not confirmed: ${why}. ${removeAgain(record, options)}`); }
        }
        if (stays) {
          confirmed = false;
          out(`kept: the store database ${step.name}, because ${record.steps.database.name} was not deleted`);
        } else if (options.deleteStore) await drop(key);
        else out(`kept: the store database ${step.name}. To delete it, add --delete-store.`);
      }
      // While the database can be there, a copy is the way back, and a list of rights is of that store.
      const keep = !options.deleteStore || record.steps.database?.state === 'created';
      for (const entry of record.copies ?? []) {
        if (keep) { out(`kept: the store copy ${copyPath(recordPath, entry)}`); continue; }
        try { await deleteCopy(record, recordPath, entry, out); }
        catch (error) { confirmed = false; out(`not confirmed: ${error.message}`); }
      }
      if (!keep) for (const item of OF_STORE) delete record[item];
      // The move ends here only with each of its stores: a delete that was proven, or the word of the owner for that store.
      const stores = record.move ? ['database', record.move.key].map(key => record.steps[key]).filter(Boolean) : [];
      const open = stores.some(({ state }) => ['created', 'sent'].includes(state));
      if (open) {
        if (options.deleteStore) confirmed = false;
        out(keptMove(record, recordPath, options.deleteStore ? `The delete of its stores did not end. Run: ${deleteAll(record, recordPath)}`
          : absent.has(record.move.key) && blocksOlder(record, record.move.key) ? 'First do what the line of its new store says.'
            : wayOut(record) ?? moveOpen(record, recordPath)));
      } else if (record.move) {
        const said = stores.filter(({ state, unproven }) => unproven || state === 'abandoned').map(({ name }) => name).join(' and ');
        out(`The store move that was not finished leaves the record with its stores, and its snapshot file is deleted.${said && ` That ${said} is at its end is your word, and is not proven.`}`);
        delete record.move;
      }
      save(record);
      if (!open) dropSnapshot(recordPath);
      for (const [kind, step] of Object.entries(record.steps)) {
        if (step.state === 'abandoned' && kindOf(kind) === 'database') out(`abandoned by you, not checked: ${kind} ${step.name}`);
        if (step.unproven) {
          confirmed = false;
          out(`removed by your choice, not proven: ${kind} ${step.name}`);
        }
      }
      for (const line of zoneAdvice(record, options, { foreign, live, absent, namesGone })) out(line);
      for (const kind of provider.order) {
        if (record.steps[kind]?.state === 'deleted') for (const line of await listHints(kind, record.steps[kind], record)) out(line);
      }
      const kept = Object.keys(record.steps).some(key => kindOf(key) === 'database' && created(key));
      const left = [kept && 'the store', record.copies?.length && 'the store copies'].filter(Boolean).join(' and ');
      if (confirmed) out(left ? `Everything in the record except ${left} is gone.` : 'Everything in the record is gone.');
      out(blind);
      out(released);
      return confirmed ? 0 : 3;
  }

  // The service token of one database ends, and the database refuses it. Gives null when that is proven.
  // A Worker uses a binding, so it has no such token.
  async function endCredential(record, key) {
    if (!provider.serviceCredential) return null;
    const view = { ...record, steps: { ...record.steps, database: record.steps[key] } };
    const access = { ...provider.storeAccess(view), issuing: () => reopen(recordPath, record) };
    try {
      const probe = await provider.issueStoreToken(view, { expiresAt: new Date(Date.parse(now()) + PROBE_TOKEN_MS).toISOString() });
      if (!await store.accepts(access, probe)) return `the old service store token: ${NOT_SENT}`;
      await provider.endStoreTokens(view);
      if (!await until(() => store.refuses(access, probe))) return 'a database did not refuse its service store token';
    } catch { return 'the revoke of a service store token was not confirmed'; }
    record.steps[key].serviceToken = false;
    save(record);
    return null;
  }

  // The running service takes a token that only the store of the record holds: the new one, or after a cancel the old
  // one. It checks the store ID and the generation of its own configuration against that store first, so no other store
  // gives this answer.
  // An old copy of the service can still name the old store (#4003), so this wait is the quiet one too.
  async function prove(record) {
    const which = record.move.pointed ? 'new' : 'old';
    const { driver } = await store.open(accessTo(record));
    const { rows: [who] } = await driver.read({ sql: 'SELECT tenant, id FROM principals LIMIT 1', params: [] });
    if (!who) {
      out('The store has no principal, so the proof is only that the service reads a store with its store ID.');
      return await lasting(() => readsStore(record)) ? null : 'the service did not show that it reads its store';
    }
    const identity = managementStore(driver, { storeId: record.storeId, generation: record.generation });
    const { token, digest } = issueToken();
    const issued = await identity.tokens.issue({ claimId: newClaimId(), actor: 'move-store', tenant: who.tenant,
      principal: who.id, digest, ttl: PROOF_MS });
    if (issued.kind !== 'won') return `no test token was stored in the ${which} store`;
    try {
      const seen = await lasting(async () => {
        const response = await freshImpl(`${record.origin}/api/v1/tenants/${who.tenant}/sites/pf-check/operations`,
          { redirect: 'manual', signal: AbortSignal.timeout(10_000),
            headers: { authorization: `Bearer ${token}` } });
        const body = await response.json().catch(() => null);
        return (response.status === 200 || response.status === 403) && fromService(response, body) && response.connection;
      });
      return seen ? null : `the running service did not take a token of the ${which} store`;
    } finally {
      await identity.tokens.revoke({ claimId: newClaimId(), actor: 'move-store', tenant: who.tenant, digest });
    }
  }

  // A move and its cancel never turn writes on when the provider says off: the owner or an older upload did that. So the
  // switch is read before each publish, and off goes into the record. A failed read is not "off".
  async function keepOff(record) {
    if (record.writes !== true) return;
    let live;
    try { live = await provider.liveWrites(record); }
    catch (cause) {
      throw Object.assign(new Error('not confirmed: the write switch of the service was not read, so nothing was published. ' +
        `Run ${moveEnd(record)} again.`, { cause }), { exitCode: 3 });
    }
    if (live) return;
    record.writes = false;
    save(record);
    out('The write switch of the service is off, and the record said on. It stays off, and the record says off now. ' +
      'When the move has ended, run "install --writes on" to turn it on.');
  }

  // The part of "move-store" that only a hosted provider has (#3943).
  function hostedTarget() {
    const keys = record => record.move.pointed
      ? { old: record.move.key, new: 'database' } : { old: 'database', new: record.move.key };
    const accessAt = (record, key) => ({ ...provider.storeAccess({ ...record,
      steps: { ...record.steps, database: record.steps[key] } }), issuing: () => reopen(recordPath, record) });
    async function ready(record, options, mayBeGone, alone) {
      await provider.awaitKey?.();
      await settle(record, options);
      const unknown = unknownSteps(record).filter(({ kind }) => !alone || kindOf(kind) === 'database');
      if (unknown.length) refuse(unknownLines(record, unknown).join('\n'));
      await present(record, mayBeGone);
    }
    return {
      way: wayNow,
      // Hosted writes are a constant of the package. With them off, nothing is called at the provider.
      load() {
        store.ready(provider.name);
        const record = open() ?? refuse('There is no record. Run "install".');
        noOpenRestore(record, recordPath);
        return record;
      },
      async check(record, options) {
        installFirst(record);
        await provider.awaitKey?.();
        await notOld(record);
        await ready(record, options);
        if (!record.origin || !record.store.setUp || record.steps.database?.state !== 'created' || serviceLeft(record) !== 'whole') {
          refuse(`The install is not complete. Run ${needed.length > 1 && serviceLeft(record) === 'part' ? '"remove", and then ' : ''}"install".${nothing()}`);
        }
        if (record.store.rotation) refuse(`${STALE_TOKEN}${nothing()}`);
        await sameSwitch(record);
        // An "install" that stopped can leave the code with no route or with a part of the settings (#4802).
        const problems = await provider.check(record);
        if (problems.length) refuse(`The service is not complete: ${problems.map(noInstall).join('; ')}. Run "install" first.${nothing()}`);
        const state = await storeState(record);
        if (state.version !== store.version) refuse(`The store has another schema. Run "upgrade".${nothing()}`);
        const { driver } = await store.open(accessTo(record), { readOnly: true });
        const writer = await managementStore(driver, record).writers.get();
        if (writer?.store_id !== record.storeId || writer.generation !== record.generation || writer.phase !== 'active') {
          refuse(`This install is not the active writer of the store.${nothing()}`);
        }
      },
      // Both stores of an open move must have the schema of this package (#4696). A new one can be empty.
      async again(record, options) {
        await provider.awaitKey?.();
        const gone = await goneNew(record, true);
        if (gone) {
          const { why, retired } = await readActive(record);
          if (why) refuse(`The new store of the move is not there, and ${why}. Run "status".${nothing()}`);
          if (!retired) refuse(gone + nothing());
          // One read is not enough to say that a store is gone.
          const { key } = record.move, step = record.steps[key];
          if (await isGone('database', step).catch(() => false)) refuse(`The move did not end: ${olderNewStoreGone(recordPath)}${nothing()}`);
          refuse(`The old store is retired, and it is not proven that the new store is gone. ${await otherStore(key, step)}Give this command again.${nothing()}`);
        }
        const { old, new: next } = keys(record);
        for (const key of [old, next]) {
          const step = record.steps[key];
          if (step?.state !== 'created' || !await provider.kinds.database.read(step.id)) continue;
          const { version } = await store.read(accessAt(record, key));
          if (version !== store.version && !(key === next && version === 0)) refuse(OLD_MOVE);
        }
        // The stores of the move need no service, so an unknown create does not hold the move (#4749).
        const alone = !notOurMove(record, recordPath) && notMade(record).length > 0 && Boolean(record.move.pointed || options.cancel);
        const way = alone ? null : wayOut(record);
        if (way) refuse(way);
        await ready(record, options, options.newStoreMayBeGone ? record.move.key : undefined, alone);
      },
      // An upload that lands late replaces the service (#4804). So its settings are read, and then one answer that needs the store.
      // The switch that runs is read too: on Bunny a variable that was not published does nothing.
      uses: async record => !(await provider.check(record)).length && await running(record) === (record.writes === true ? 'on' : 'off') &&
        Boolean(await readsStore(record).catch(() => false)),
      // What to say when the move ends without a service. The next "install" sends the store and its generation.
      unserved: record => served(record) ? null
        : `There is no service that uses this store now. ${unknownLines(record).join('\n') || 'Run "install".'}`,
      // The new database is proven gone, so the record does not name it as there any more.
      forget(record) {
        const step = record.steps[record.move.key];
        if (step?.state === 'created') record.steps[record.move.key] = { ...step, state: 'deleted', serviceToken: false };
      },
      stale: record => record.store.rotation ? STALE_TOKEN : null,
      // Step 1: a new database with the schema and no other row.
      async create(record) {
        const move = record.move;
        if (!move.key) {
          let number = 2;
          while (record.steps[`database${number}`]) number++;
          move.key = `database${number}`;
          move.name = movedName(record, number);
          save(record);
        }
        if (record.steps[move.key]?.state === 'abandoned') {
          refuse('The new database of this move was given up. Run "move-store --cancel". Nothing was changed.');
        }
        await ensureIn(record)(move.key, async () => ({ [move.key]: await provider.kinds.database.create(move.name) }),
          { [move.key]: move.name });
        await store.migrate(accessAt(record, move.key));
      },
      async exists(record) {
        const step = record.steps[record.move.key];
        if (step?.state !== 'created') return false;
        // One read that says "absent" is not proof.
        return Boolean(await provider.kinds.database.read(step.id)) || !(await isGone('database', step));
      },
      side: async (record, which) => store.open(accessAt(record, keys(record)[which])),
      // Step 5, in the record only: "database" is the one that the service uses.
      point(record, { storeId, generation }) {
        const { key } = record.move;
        const old = { ...record.steps.database, serviceToken: provider.serviceCredential };
        record.steps.database = record.steps[key];
        record.steps[key] = old;
        record.store = { setUp: true };
        record.storeId = storeId;
        record.generation = generation;
      },
      async publish(record) {
        const bundle = await bundleOf();
        let wrong;
        async function send() {
          await keepOff(record);
          if (provider.serviceCredential && !record.store.credential) await newCredential(record);
          await deploy(record, bundle);
          // "install" is refused while a move is open, so the move sets the route itself (#4802).
          await provider.route(record, ensureIn(record));
          const problems = (await provider.check(record)).map(noInstall);
          wrong = problems.length > 0;
          const off = await notOn(record);
          if (off) problems.push(off);
          if (!problems.length) {
            const not = await prove(record);
            if (not) problems.push(not);
          }
          return problems;
        }
        const problems = await send();
        // The settings are right, and the service does not read its store: its token or its address is not the one of that
        // store, and "upgrade" is refused while a move is open (#4839). So the tokens end here as "upgrade" ends them.
        if (!provider.serviceCredential || !problems.length || wrong || await serviceReads(record)) return problems;
        out('The service did not read its store with its token. All service tokens of that store end now, and the service gets a new one.');
        // With no test token nothing was ended, so no further token is made.
        const unproven = await revoke(record);
        return unproven === NOT_SENT ? [...problems, unproven] : send();
      },
      // A store that you gave your word for takes no revoke.
      async end(record, which) {
        const key = keys(record)[which];
        return record.steps[key]?.state === 'deleted' ? null : endCredential(record, key);
      },
    };
  }

  const move = options => moveStore(hostedTarget(),
    { recordPath, options, out, actor: options.actor, lossWindow: lossWindow ?? (provider.name === 'bunny' ? undefined : 0) });

  return { install: honest(install), status, upgrade: honest(upgrade), remove: honest(remove), restore: honest(restore), 'move-store': honest(move) };
}
