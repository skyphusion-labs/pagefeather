// "pagefeather manage": arguments and credentials. A credential comes from the environment or from a
// mode 600 file. It is never an argument.
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { readTokenFile } from '../../deploy/provision/site-command.mjs';
import { bunnyProvider } from './bunny.mjs';
import { cloudflareProvider } from './cloudflare.mjs';
import { HIDDEN } from './audit-lines.mjs';
import { manager } from './engine.mjs';
import { installLocal, localTarget, removeLocal, restoreLocal, sqliteAt, upgradeLocal } from './local.mjs';
import { addArguments, addOperator, addVerbs } from './site-add-ops.mjs';
import { moveOpen, moveStore, snapshotLeft, snapshotLine } from './move-store.mjs';
import { checkArguments, operate } from './operator.mjs';
import { defaultRecord, loadRecord, locked, noOpenRestore, refuse, reopen, restoreLine, saveRecord } from './record.mjs';
import { copyName, deleteCopy, listCopies } from './store-copy.mjs';
import { hostedStore } from './store-ops.mjs';
import { sayAgain } from './store-restore.mjs';
import { openRights } from './store-rights.mjs';
import { decodeBase64url } from '../webauthn.mjs';

export const manageUsage = `usage: pagefeather manage <command> --provider cloudflare|bunny|local [options]

The management service. The record file is the only list of what install made. Keep it.

service:
  install | status | upgrade | remove
  move-store [--cancel]     move the state into a new store, with the same host name
  copies [--delete NAME]    the private copies that upgrade made of the store, or delete one
  restore --copy NAME --from file|bookmark --confirm-lost-writes COUNT|unknown
                            go back to a copy, for the older package. Later writes are lost
operator:
  tenant add      --tenant T
  tenant list
  principal add   --tenant T --principal P
  site add        --tenant T --site S
  site list       --tenant T
  enroll          --tenant T --site S --admin-origin https://HOST
  policy          --tenant T --site S [--self-confirm yes|no]
  suspend         --tenant T --site S
  resume          --tenant T --site S
  list            --tenant T --site S        enrollment, grants, passkeys, tokens
  grant add       --tenant T (--site S | --tenant-only) --principal P --action ACTION
  grant remove    --tenant T (--site S | --tenant-only) --principal P --action ACTION
                                  --tenant-only: a grant for the tenant and not for a site, with
                                  sites.preflight, sites.read, sites.add or sites.add.approve only
  rotate          --tenant T --principal P [--token-id ID] [--days N]
  revoke          --tenant T --token-id ID
  passkey link    --tenant T --site S --principal P
  passkey pending --tenant T --site S
  passkey accept  --tenant T --site S --id ID --code CODE
  passkey refuse  --tenant T --site S --id ID
  passkey revoke  --tenant T --site S --credential ID
  passkey enable  --tenant T --site S --credential ID [--created TIME]
                                  after a store move: the first run prints the time to give back

  add inspect   --tenant T --site S --operation ID
  add finish    --tenant T --site S --operation ID [--yes]
  add remove    --tenant T --site S --operation ID [--yes] [--delete-site]
  add settle    --tenant T --site S --operation ID --state STATE --evidence WORD
  add hand-over --tenant T --site S --operation ID [--out FILE]
                                  for a site add, local only. --config FILE: the configuration
                                  file of the service (else PF_MANAGEMENT_STATUS_CONFIG)

  --actor LABEL                   operator commands: the name in the audit chain (default "operator";
                                  for local, the user of this machine)
  --record FILE                   default: ~/.pagefeather/manage-<provider>.json
  --print-secret                  print a one-time token or link when the output is not a terminal
  --token-file FILE               the API token or key, in a mode 600 file
                                  (else CLOUDFLARE_API_TOKEN or BUNNYNET_API_KEY)
  --account ID                    Cloudflare account (else CLOUDFLARE_ACCOUNT_ID)
status:
  --audit-count N --audit-full H  the pair of an earlier status, to check that no row of then has changed
install:
  --origin https://HOST           a host name that you control (else the provider name)
  --writes on|off                 the write routes and passkey pages. Off on a first install; a
                                  repeat without this option keeps the setting
  --port N, --store FILE          local only: the loopback port and the store file
  --accept-host-name HOST         passkeys will belong to this host name
  --change-host-name-ending-passkeys
  --ignore-existing-service       a service answers at the origin and you have no record of it
  --region CODE                   Bunny: primary region of a new database (default NY)
  --storage-region NAME           Bunny: storage region of a new database (default us-east-1)
install and remove, after a lost reply:
  --resolve-step KIND=ID          this is the resource that was made
  --abandon-step KIND             the resource was not made: give up this step. For a service step, the
                                  store then refuses a service that lands late, and install makes a new one
                                  Bunny: one call makes script and pullzone, so give both or neither,
                                  with one option for each
move-store:
  --cancel                        go back to the old store, until the new one is active
  --region, --storage-region      Bunny: the regions of the new database, as for install
  --resolve-step, --abandon-step  after a lost reply, as for install
upgrade:
  --confirm-store-version N       move an older store to schema version N. The older package cannot
                                  use the store after that. Without it, upgrade only says what it will do
  --drop-reserved-grants          delete the grants whose words this package reserves
  --rotate-store-credential       Bunny: end every service store token and make a new one. The
                                  service is down until the new code is published
remove:
  --delete-store                  delete the database and its private copies too. This cannot be undone
                                  (default: keep them)
  --accept-unproven-delete KIND   KIND is not there and its delete cannot be proven (another key
                                  sent it, or you deleted it): record it as removed. Exits 3.
                                  database is the store of the service. database2, database3 and so
                                  on are stores that it does not use: without --delete-store, this
                                  changes only the record. With it, this also deletes the service and
                                  each other store

Exit: 0 done, 2 refused, 3 not confirmed.`;

const service = ['install', 'status', 'upgrade', 'remove', 'move-store', 'copies', 'restore'];
const passkeyVerbs = ['link', 'pending', 'accept', 'refuse', 'revoke', 'enable'];
const valued = { '--provider': 'provider', '--record': 'record' };
const cloud = { '--token-file': 'tokenFile', '--account': 'account' };
const site = { '--tenant': 'tenant', '--site': 'site' };
const only = {
  install: { ...cloud, '--origin': 'origin', '--port': 'port', '--store': 'store', '--accept-host-name': 'acceptHost',
    '--change-host-name-ending-passkeys': true, '--ignore-existing-service': true, '--region': 'region',
    '--storage-region': 'storageRegion', '--writes': 'writes', '--resolve-step': 'resolve',
    '--abandon-step': 'abandon' },
  status: { ...cloud, '--audit-count': 'auditCount', '--audit-full': 'auditFull' },
  upgrade: { ...cloud, '--rotate-store-credential': true, '--confirm-store-version': 'confirmStoreVersion',
    '--drop-reserved-grants': true },
  copies: { ...cloud, '--delete': 'deleteCopy' },
  restore: { ...cloud, '--copy': 'copy', '--from': 'from', '--confirm-lost-writes': 'confirmLostWrites' },
  'move-store': { ...cloud, '--cancel': true, '--region': 'region', '--storage-region': 'storageRegion',
    '--resolve-step': 'resolve', '--abandon-step': 'abandon', '--actor': 'actor' },
  remove: { ...cloud, '--delete-store': true, '--accept-unproven-delete': 'acceptUnproven',
    '--resolve-step': 'resolve', '--abandon-step': 'abandon' },
  'tenant add': { ...cloud, '--tenant': 'tenant' },
  'principal add': { ...cloud, '--tenant': 'tenant', '--principal': 'principal' },
  'site add': { ...cloud, ...site },
  'site list': { ...cloud, '--tenant': 'tenant' },
  'tenant list': { ...cloud },
  enroll: { ...cloud, ...site, '--admin-origin': 'adminOrigin' },
  policy: { ...cloud, ...site, '--self-confirm': 'selfConfirm' },
  suspend: { ...cloud, ...site },
  resume: { ...cloud, ...site },
  list: { ...cloud, ...site },
  rotate: { ...cloud, '--tenant': 'tenant', '--principal': 'principal', '--token-id': 'tokenId', '--days': 'days',
    '--print-secret': true },
  revoke: { ...cloud, '--tenant': 'tenant', '--token-id': 'tokenId' },
  'grant add': { ...cloud, ...site, '--principal': 'principal', '--action': 'action', '--tenant-only': true },
  'grant remove': { ...cloud, ...site, '--principal': 'principal', '--action': 'action', '--tenant-only': true },
  'passkey link': { ...cloud, ...site, '--principal': 'principal', '--print-secret': true },
  'passkey pending': { ...cloud, ...site },
  'passkey accept': { ...cloud, ...site, '--id': 'id', '--code': 'code' },
  'passkey refuse': { ...cloud, ...site, '--id': 'id' },
  'passkey revoke': { ...cloud, ...site, '--credential': 'credential' },
  'passkey enable': { ...cloud, ...site, '--credential': 'credential', '--created': 'created' },
};
const added = { '--tenant': 'tenant', '--site': 'site', '--operation': 'operation', '--config': 'config' };
Object.assign(only, {
  'add inspect': { ...added },
  'add finish': { ...added, '--yes': true },
  'add remove': { ...added, '--yes': true, '--delete-site': true },
  'add settle': { ...added, '--state': 'state', '--evidence': 'evidence' },
  'add hand-over': { ...added, '--out': 'out' },
});
// Every operator command takes a label for its audit rows.
for (const [verb, flags] of Object.entries(only)) if (!service.includes(verb)) flags['--actor'] = 'actor';
const switches = { '--change-host-name-ending-passkeys': 'changeHost', '--ignore-existing-service': 'ignoreExisting',
  '--rotate-store-credential': 'rotateCredential', '--drop-reserved-grants': 'dropReservedGrants', '--cancel': 'cancel', '--delete-store': 'deleteStore', '--print-secret': 'showSecret',
  '--tenant-only': 'tenantOnly', '--yes': 'yes', '--delete-site': 'deleteSite' };

// A passkey id is base64url of random bytes, so 1 in 4096 starts with "--" (#4088). It is a value when the
// service accepts it as an id and no command has a flag of this name.
const flags = new Set([valued, ...Object.values(only)].flatMap(Object.keys));
function isPasskeyId(value) {
  try { decodeBase64url(value); } catch { return false; }
  return !flags.has(value);
}

// No message here repeats a value that the person typed.
export function parseManage(argv) {
  let [verb, ...rest] = argv;
  if (verb === 'passkey' && passkeyVerbs.includes(rest[0])) verb = 'passkey ' + rest.shift();
  if (verb === 'grant' && ['add', 'remove'].includes(rest[0])) verb = 'grant ' + rest.shift();
  if (verb === 'add' && addVerbs.includes(rest[0])) verb = 'add ' + rest.shift();
  if (['tenant', 'principal', 'site'].includes(verb) && ['add', 'list'].includes(rest[0])) verb += ' ' + rest.shift();
  if (!Object.hasOwn(only, verb)) refuse(manageUsage);
  const options = { verb, resolve: {}, abandon: [], acceptUnproven: [] };
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    if (Object.hasOwn(switches, flag) && only[verb][flag] === true) { options[switches[flag]] = true; continue; }
    const name = Object.hasOwn(valued, flag) ? valued[flag] : Object.hasOwn(only[verb], flag) ? only[verb][flag] : null;
    const value = rest[++index];
    if (typeof name !== 'string' || value === undefined ||
        (value.startsWith('--') && !(name === 'credential' && isPasskeyId(value)))) {
      refuse(`manage ${verb} has an argument that it does not take, or a flag with no value. Run "pagefeather manage --help".`);
    }
    if (name === 'resolve') {
      const [kind, ...id] = value.split('=');
      if (!kind || !id.join('=')) refuse('--resolve-step needs KIND=ID.');
      options.resolve[kind] = id.join('=');
    } else if (name === 'abandon' || name === 'acceptUnproven') options[name].push(value);
    else options[name] = value;
  }
  if (!['cloudflare', 'bunny', 'local'].includes(options.provider)) refuse('--provider must be cloudflare, bunny or local.');
  if (options.provider !== 'bunny' && (options.region || options.storageRegion)) {
    refuse('--region and --storage-region are for --provider bunny.');
  }
  if (options.writes !== undefined && !['on', 'off'].includes(options.writes)) refuse('--writes must be on or off.');
  return options;
}

export function providerFor(options, env, extra = {}) {
  const variable = options.provider === 'cloudflare' ? 'CLOUDFLARE_API_TOKEN' : 'BUNNYNET_API_KEY';
  if (options.tokenFile !== undefined && env[variable]) refuse(`${variable} is set and --token-file is given. Use one source. Nothing was run.`);
  const secret = options.tokenFile === undefined ? env[variable] : readTokenFile(options.tokenFile);
  if (!secret) refuse(`No credential. Set ${variable} or give --token-file. Nothing was run.`);
  if (options.provider === 'bunny') {
    return bunnyProvider({ key: secret, region: options.region, storageRegion: options.storageRegion, ...extra });
  }
  const account = options.account ?? env.CLOUDFLARE_ACCOUNT_ID;
  if (!account) refuse('No account. Set CLOUDFLARE_ACCOUNT_ID or give --account. Nothing was run.');
  return cloudflareProvider({ token: secret, account, ...extra });
}

// The kept pair of "status". Both values or neither.
export function keptPair({ auditCount, auditFull }) {
  if (auditCount === undefined && auditFull === undefined) return undefined;
  if (!/^[1-9][0-9]{0,8}$/.test(auditCount ?? '') || !/^[a-f0-9]{64}$/.test(auditFull ?? '')) {
    refuse('--audit-count and --audit-full are a pair from an earlier "status". Give both, as they were printed.');
  }
  return { count: Number(auditCount), full: auditFull };
}

// Commands that only read the store. Every other operator command writes to it.
const writesStore = ({ verb, selfConfirm }) => !['status', 'list', 'site list', 'tenant list', 'passkey pending', 'add inspect'].includes(verb) &&
  !(verb === 'policy' && selfConfirm === undefined);

// The store of a hosted install, opened with the operator credential (N10).
async function openHosted({ options, recordPath, store, env, extra }) {
  // Before any provider call: with hosted writes off, a command that writes stops here.
  if (writesStore(options)) store.ready(options.provider);
  const provider = providerFor(options, env, extra);
  // The lock, so that "remove" cannot revoke between the cleared mark and the new token.
  return locked(recordPath, async () => {
    const record = loadRecord(recordPath) ?? refuse('There is no record. Run "pagefeather manage install" first.');
    if (provider.account && record.account !== provider.account) refuse('The record belongs to another account. Nothing was run.');
    if (record.steps.database?.state !== 'created' || !record.store.setUp) refuse('The install is not complete. Run "install".');
    // Again under the lock: a restore can have started since the first look.
    if (writesStore(options)) noOpenRestore(record, recordPath);
    return store.open({ ...provider.storeAccess(record), issuing: () => reopen(recordPath, record) },
      { readOnly: !writesStore(options) });
  });
}

// The commands that make more than one step, so a stop can come after some of them.
const stepVerbs = ['install', 'upgrade', 'move-store', 'restore'];

// A store error says only "Store unavailable". Put the reason of the provider with it, and say what a stop
// left behind (#4001). A request that is "unavailable" stored nothing, so that is a known stop.
function withReason(error, store, argv) {
  const why = store?.reason?.();
  // A command can put its own advice around a store error. That error is then the cause.
  const failed = [error, error?.cause].find(item => item?.name === 'StoreError' || item?.message === 'store_unavailable');
  if (!why || !failed) return error;
  const { verb, provider, record: path = defaultRecord(provider) } = parseManage(argv);
  let done = [], unread = false;
  if (stepVerbs.includes(verb)) {
    // A damaged record must not hide the reason of the store error.
    try {
      done = Object.entries(loadRecord(path)?.steps ?? {}).filter(([, step]) => step.state === 'created')
        .map(([kind, step]) => `${kind} ${step.name}`);
    } catch { unread = true; }
  }
  const known = failed.kind === 'unavailable';
  // With a known cause, advice about the store would be wrong. Without one, keep it.
  const lead = failed === error ? `${error.message}: ` : why.plain ? `${failed.message}: ` : `${error.message}\n`;
  const after = !known ? ' It is not known if the last write was stored.' : ' The refused request stored nothing.';
  const next = unread ? ' The record was not read, so it is not known what was done before this stop. ' +
    'Repair the record before you run a command again.' : done.length ? ` Done before this stop, and in the record: ${done.join(', ')}. ` +
    'Run the same command again: it continues from there.' : ' Run the same command again when the cause is gone.';
  return Object.assign(new Error(`${lead}${why.text}${after}${next}`),
    { exitCode: known ? (done.length || unread ? 3 : 2) : error.exitCode });
}

export async function runManage(argv, env, io, deps = {}) {
  const store = deps.store ?? hostedStore({ fetchImpl: deps.fetchImpl, sleep: deps.sleep });
  try { return await manageCommand(argv, env, io, { ...deps, store }); }
  catch (error) { throw withReason(error, store, argv); }
}

// openDriver replaces the store that would be opened. Only a test gives it.
async function manageCommand(argv, env, io, { store, openDriver, terminal = Boolean(process.stdout.isTTY),
  actor, ...extra }) {
  const options = parseManage(argv);
  const { verb, provider: target } = options;
  // A hosted store is shared, so the name of the OS user does not go in it.
  actor = options.actor ?? actor ?? (target === 'local' ? userInfo().username : 'operator');
  if (!actor || actor.length > 64 || actor.search(HIDDEN) >= 0) {
    refuse('--actor is 1 to 64 characters with no control or direction character.');
  }
  options.keep = keptPair(options);
  options.actor = actor;
  const recordPath = options.record ?? defaultRecord(target);
  const out = line => io.out(line);

  if (!service.includes(verb) || (target === 'local' && verb === 'status')) {
    const record = loadRecord(recordPath) ?? refuse('There is no record. Run "pagefeather manage install" first.');
    if (record.provider !== target) refuse('The record belongs to another provider. Nothing was run.');
    // A write now would be lost, or it would change a store that the restore already loaded.
    if (writesStore(options)) noOpenRestore(record, recordPath);
    const add = verb.startsWith('add ') ? verb.slice(4) : null;
    // Before the store is opened: opening a hosted store makes a token.
    if (add) await addArguments(add, options, { terminal });
    else {
      checkArguments(verb, options, { record, terminal });
    }
    // What is not finished. "status" names it also when the store refuses the read.
    const left = verb !== 'status' ? [] : [record.restore && restoreLine(record, recordPath), record.move && moveOpen(record, recordPath),
      snapshotLeft(recordPath) && snapshotLine(recordPath, record.move)].filter(Boolean);
    let opened;
    if (openDriver) opened = await openDriver(record);
    else if (target === 'local') opened = await sqliteAt(record.storePath);
    else opened = await openHosted({ options, recordPath, store, env, extra });
    try {
      const code = add
        ? await addOperator({ verb: add, options, record, recordPath, driver: opened.driver, env, out, terminal, actor,
          fetchImpl: extra.fetchImpl, sleep: extra.sleep, stat: extra.stat })
        : await operate({ command: verb, options, record, recordPath, driver: opened.driver, out, terminal, actor, sleep: extra.sleep });
      for (const line of left) out(line);
      return left.length ? 3 : code;
    }
    catch (error) {
      for (const line of left) out(line);
      throw error;
    }
    finally { opened.close?.(); }
  }

  if (verb === 'copies') {
    return locked(recordPath, async () => {
      const record = loadRecord(recordPath) ?? refuse('There is no record. Nothing was run.');
      if (record.provider !== target) refuse('The record belongs to another provider. Nothing was run.');
      if (options.deleteCopy === undefined) {
        listCopies(record, out);
        if (record.restore) out(restoreLine(record, recordPath));
        await openRights({ record, path: recordPath, save: () => saveRecord(recordPath, record), out, open: () => {
          if (target === 'local') return sqliteAt(record.storePath);
          const { storeAccess, account } = providerFor(options, env, extra);
          if (account && record.account !== account) refuse('The record belongs to another account.');
          return store.open({ ...storeAccess(record), issuing: () => reopen(recordPath, record) }, { readOnly: true });
        } });
        if (record.restored?.again?.length) out(`From the last restore, of ${record.restored.at}, and each one before it:`);
        sayAgain(record.restored?.again ?? [], out);
        return 0;
      }
      const entry = record.copies?.find(item => copyName(item) === options.deleteCopy) ??
        refuse('The record names no such copy. "copies" lists them. Nothing was changed.');
      if (record.restore?.copy === options.deleteCopy) refuse('A restore from this copy is not finished. Nothing was changed.');
      await deleteCopy(record, recordPath, entry, out);
      return 0;
    });
  }
  if (target === 'local') {
    if (verb === 'install') return installLocal({ options, recordPath, out, actor });
    if (verb === 'upgrade') return upgradeLocal({ options, recordPath, out });
    if (verb === 'restore') return restoreLocal({ options, recordPath, out });
    if (verb === 'remove') return removeLocal({ options, recordPath, out });
    if (verb === 'move-store') return moveStore(localTarget({ recordPath, out }), { recordPath, options, out, actor });
    refuse(`manage ${verb} is not built for the local target. The record names the store file.`);
  }
  if (options.port !== undefined || options.store !== undefined) refuse('--port and --store are for the local target.');
  const provider = providerFor(options, env, extra);
  const packageVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  const commands = manager({ provider, store, recordPath, packageVersion, out, ...extra });
  try {
    return await commands[verb](options);
  } catch (error) {
    if (error.message === 'bundle_digest_mismatch') {
      refuse('bundle_digest_mismatch: the service bundle in this package is absent or changed. Nothing was run.');
    }
    throw error;
  }
}
