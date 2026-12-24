// "pagefeather manage add": the operator commands for a site add (#4331, W8 and W21 of
// epic #4324). They are local commands with the operator store credential (N10). No HTTP
// route calls this file. No line of output holds a secret.
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, realpath, rm, unlink, utimes } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { isSiteName, readRecord, withLock, writeRecord } from '../../deploy/provision/site-state.mjs';
import { verifyAdminLogin } from '../../deploy/provision/standalone.mjs';
import { actions } from '../actions.mjs';
import { ADD_COMMAND, COMMANDS, checkAddArgv, checkArgv } from '../commands.mjs';
import { addPaths } from '../site-add-paths.mjs';
import { addOutcome, SITE_ADD_TIMEOUT } from '../site-add.mjs';
import { ADD_EVIDENCE, checks, newClaimId } from '../store.mjs';
import { STATE_DIR, privateRoot } from '../tenant-profile.mjs';
import { HIDDEN } from './audit-lines.mjs';
import { openStore } from './operator.mjs';
import { locked, refuse, removeDeadLock } from './record.mjs';
import { ABSENT_GAP_MS, attemptTag, readAccount, removeOwn } from './site-add-account.mjs';
import { childState, running } from './site-add-child.mjs';

export const addVerbs = ['inspect', 'finish', 'settle', 'remove', 'hand-over'];
const needsToken = ['inspect', 'finish', 'settle', 'remove'];
const stop = (message, exitCode = 3) => { throw Object.assign(new Error(message), { exitCode }); };

// A regular file of at most "most" bytes, or null when it is not there. No link is followed.
async function smallFile(path, most) {
  let file;
  try { file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    refuse(`${path} was not read. Nothing was changed.`);
  }
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > most) refuse(`${path} is not a file that this command reads. Nothing was changed.`);
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

const exists = async path => {
  try { await lstat(path); return true; }
  catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
};

const json = text => {
  try { return JSON.parse(text); } catch { return null; }
};

// The write profile of the tenant, from the file that the service reads.
async function profileOf(options, env, tenant) {
  const path = options.config ?? env.PF_MANAGEMENT_STATUS_CONFIG;
  if (!path) refuse('Give --config FILE, or set PF_MANAGEMENT_STATUS_CONFIG: the configuration file of the service.');
  let config;
  try { config = JSON.parse(await readFile(path, 'utf8')); }
  catch { refuse(`The configuration file ${path} was not read. Nothing was changed.`); }
  const profile = config?.addProfiles?.find(entry => entry?.tenant === tenant) ??
    refuse('The configuration file has no add profile for this tenant. Nothing was changed.');
  const { accountId, writeRoot, stateDir, tokenEnv } = profile;
  if (!/^[0-9a-f]{32}$/.test(accountId ?? '') || !STATE_DIR.test(stateDir ?? '') || !await privateRoot(writeRoot)) {
    refuse('The add profile is not valid, or its write root is not a private folder of this user. Nothing was changed.');
  }
  return { config, accountId, writeRoot, stateDir, token: env[tokenEnv] };
}

// The nonce of the add, from the records that the CLI keeps beside its retry file. It is
// read only when the record is for this site and this account.
async function nonceOf(paths, site, accountId) {
  const nonces = new Set();
  for (const suffix of ['', '.claim', '.upload']) {
    const text = await smallFile(paths.retry + suffix, 4096);
    if (text === null) continue;
    const value = json(text);
    if (!/^[0-9a-f]{20}$/.test(value?.nonce ?? '')) refuse(`${paths.retry + suffix} is not a record of this add. Nothing was changed.`);
    if (suffix === '' && (value.name !== site || value.account !== accountId)) {
      refuse('The retry record names another site or another account. Nothing was changed.');
    }
    nonces.add(value.nonce);
  }
  if (nonces.size > 1) refuse('The records of this add name two different nonces. Nothing was changed.');
  return [...nonces][0] ?? null;
}

const line = item => `${item.kind} ${item.name} (${item.ours ? 'of this add' : 'not shown to be of this add'})`;

// pagefeather#4419: with no nonce no item can be "of this add", also after a finish that was good. Say why.
const NO_NONCE = '  the owner is not shown: no record of this add holds its nonce (a finished install removes the retry records)';

function show(out, reading, nonce) {
  if (!nonce && reading.found.length) out(NO_NONCE);
  for (const item of reading.found) out('  ' + line(item));
  if (reading.answered && !reading.found.length) out('  nothing with this name or nonce was found');
  if (!reading.answered) out(`  not read: ${reading.problems.join(', ')}. This reading does not show that anything is gone.`);
}

// One audit row, and one row of work changed with it. No write is sent a second time.
async function write(store, send, why) {
  const claimId = newClaimId();
  let result = await send(claimId);
  if (result.kind === 'unknown') result = await store.resolve(claimId);
  if (result.kind === 'won') return;
  if (result.kind === 'refused') refuse(`Refused, and nothing changed. ${why}`);
  if (result.kind === 'unavailable') stop('The store is not available. Nothing was stored.');
  stop(`not confirmed: the reply was lost (claim ${claimId}). Run "add inspect" before you run a command again.`);
}

export async function addArguments(verb, options, { terminal }) {
  if (options.provider !== 'local') refuse(`manage add ${verb} is for --provider local: the service and its files are on this machine.`);
  for (const name of ['tenant', 'site']) if (!checks.id(options[name])) refuse(`This command needs --${name}.`);
  if (!checks.uuid(options.operation)) refuse('This command needs --operation, the id of the add.');
  if (verb === 'settle' && !(Object.hasOwn(ADD_EVIDENCE, options.evidence ?? '') &&
      ADD_EVIDENCE[options.evidence].includes(options.state))) {
    refuse('This command needs --evidence and a --state that it permits: ' +
      Object.entries(ADD_EVIDENCE).map(([word, states]) => `${word} (${states.join(', ')})`).join('; ') + '.');
  }
  // A secret goes to a new file or to a terminal. It never goes to a pipe.
  if (verb === 'hand-over' && options.out === undefined && !terminal) {
    refuse('The output is not a terminal. Give --out with a new file name. Nothing was changed.');
  }
}

export async function addOperator({ verb, options, record, driver, env, out: print, terminal = false, actor,
  fetchImpl, sleep = ms => new Promise(done => setTimeout(done, ms)), now = Date.now, stat = lstat }) {
  const out = text => print(text.replace(HIDDEN, '?'));
  await addArguments(verb, options, { terminal });
  const store = await openStore(driver, record);
  const { tenant, site: id, operation: operationId } = options;
  const profile = await profileOf(options, env, tenant);
  if (needsToken.includes(verb) && !profile.token) refuse('The token variable of the add profile is not set. Nothing was changed.');
  const paths = addPaths(profile.writeRoot, operationId) ?? refuse('This is not the id of an add.');

  const rows = async () => ({
    row: await store.operations.get(tenant, id, operationId),
    site: (await store.sites.list(tenant)).find(entry => entry.id === id) ?? null,
  });
  const first = await rows();
  if (first.row?.required_action !== actions.siteAdd) refuse('No add with this tenant, site and id. Nothing was changed.');
  if (!isSiteName(id)) refuse('This is not a site name.');
  const context = { verb, options, profile, paths, out, store, terminal, actor, sleep, now, stat, tenant, id, operationId,
    ctx: { acct: profile.accountId, token: profile.token, fetchImpl } };
  const child = () => childState({ stateDir: profile.stateDir, site: id, folder: paths.folder, now: now() });

  if (verb === 'inspect') return inspect(context, first, await child());

  // One operator command at a time works on an add.
  const mine = paths.folder + '.operator';
  removeDeadLock(mine);
  return locked(mine, async () => {
    if ((await rows()).row.state === 'running') {
      refuse('The store shows this add as running. Start the service one time with the write switch and the site add on: it sets such an add to unknown. Nothing was changed.');
    }
    const state = await child();
    if (state.alive) refuse(`A child of this add can still run: ${state.why}. Nothing was changed.`);
    const found = await rows();
    return { finish, settle, remove, 'hand-over': handOver }[verb](context, found);
  });
}

// The CLI removes the retry file first when an add succeeds, so a mark without it is a finished install (#4459).
const retryGone = async paths => !await exists(paths.retry) && (await exists(paths.retry + '.claim') || await exists(paths.retry + '.upload'));
// Also a completed reply: a clean-up that could not remove the retry file leaves it there (#4485).
const finished = async (paths, site) => await retryGone(paths) || completedReply(paths, site);

async function inspect({ out, paths, profile, ctx, id, operationId, stat }, { row, site }, child) {
  out(`add ${operationId}: state ${row.state}, site ${id}, site row ${site?.state ?? 'none'}`);
  out(child.alive ? `child: can still run: ${child.why}` : `child: none runs: ${child.how}`);
  let names = [];
  try { names = await readdir(paths.folder); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    out('folder: none');
  }
  // Names and sizes only. The files hold secrets.
  if (names.length) out(`folder: ${paths.folder}`);
  for (const name of names.sort()) {
    // The CLI child can remove a temporary file during the listing.
    let info;
    try { info = await stat(join(paths.folder, name)); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    out(`  ${name} ${info.size} bytes`);
  }
  const reply = await smallFile(paths.envelope, 1048576);
  if (reply !== null) {
    const { state, result } = addOutcome({ kind: 'result', result: json(reply) ?? {} }, id);
    out(`reply of the CLI: ${state}${result ? `, made: ${result.steps.join(' ') || 'nothing'}` : ''}`);
  }
  if (await finished(paths, id)) out('the install is shown as finished, or its retry record was removed by hand');
  out('account:');
  const nonce = await nonceOf(paths, id, profile.accountId);
  show(out, await readAccount(ctx, id, nonce), nonce);
  return 0;
}

// Runs "site add --resume" under the same supervisor as the service. A Ctrl-C does not end
// the CLI, and the time limit of one add does.
export function resumeChild({ node, entry, cwd, args, token, accountId, keep }) {
  const runner = fileURLToPath(new URL('../node-runner.mjs', import.meta.url));
  return new Promise(done => {
    const child = spawn(node, [runner, '--keep', keep, String(SITE_ADD_TIMEOUT), entry, ...args], {
      cwd, env: { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId }, stdio: 'ignore',
    });
    child.on('error', () => done(false));
    child.on('close', () => done(true));
  });
}

async function finish({ options, profile, paths, out, id }, { row }) {
  if (!['unknown', 'partial'].includes(row.state)) refuse(`Finish is for an add that is unknown or partial, not ${row.state}. Nothing was changed.`);
  // Before the saved reply is removed: "remove" reads it to see a finished install (#4485).
  if (await finished(paths, id)) {
    refuse('The install is shown as finished: an earlier run finished it, or the retry record was removed by hand. Run "add settle --state completed --evidence site_answers" first: it checks that the site takes the saved administrator login, and it changes nothing when it refuses. Only when "add inspect" lists no Worker with the site name, use "add remove --yes", then "add settle --state failed --evidence nothing_left". When "add inspect" lists a bucket or a KV namespace of this add, "remove" also needs --delete-site: add it only when you do not need the data. Nothing was changed.');
  }
  if (!await exists(paths.retry) || !await exists(paths.retry + '.upload')) {
    refuse('There is no retry record with an upload record, so the CLI cannot resume this add. Use "add remove", then "add settle". Nothing was changed.');
  }
  await nonceOf(paths, id, profile.accountId);
  const { packageRoot, node, workDir } = profile.config;
  if (![packageRoot, node, workDir].every(path => typeof path === 'string' && isAbsolute(path)) ||
      (await readdir(workDir)).length) {
    refuse('The configuration needs packageRoot, node and an empty workDir. Nothing was changed.');
  }
  const words = { name: id, stateDir: profile.stateDir, retryFile: paths.retry, tokenFile: paths.token, adminFile: paths.admin };
  const args = COMMANDS[ADD_COMMAND].argv.map(part => typeof part === 'string' ? part : words[part.value]);
  if (!checkArgv(ADD_COMMAND, args) || !checkAddArgv(args, words)) refuse('A path of this add is not valid. Nothing was changed.');

  const retryLock = paths.retry + '.lock';
  const held = await smallFile(retryLock, 4096);
  const pid = held === null ? null : json(held)?.pid;
  if (held !== null && Number.isSafeInteger(pid) && pid > 0 && running(pid)) refuse(`Process ${pid} of the retry lock ${retryLock} runs. The lock stays. Nothing was changed.`);
  if (!options.yes) {
    out(`This runs the CLI again with --resume for the site ${id}.`);
    if (held !== null) out(Number.isSafeInteger(pid) && pid > 0 ? `It first removes the retry lock of process ${pid}, which is gone.`
      : 'It first removes the retry lock, which names no process.');
    refuse('Add --yes to do it. Nothing was changed.');
  }
  if (held !== null) await unlink(retryLock);
  // From here the marker names the time of this child.
  const time = new Date();
  await (await open(paths.started, 'a', 0o600)).close();
  await utimes(paths.started, time, time);
  await rm(paths.envelope, { force: true });
  await resumeChild({ node, entry: join(packageRoot, 'bin/pagefeather.mjs'), cwd: workDir, args: [...args, '--resume'],
    token: profile.token, accountId: profile.accountId, keep: paths.envelope });
  const reply = await smallFile(paths.envelope, 1048576);
  const { state, result } = addOutcome(reply === null ? null : { kind: 'result', result: json(reply) ?? {} }, id);
  out(`the CLI ended: ${state}${result ? `, made: ${result.steps.join(' ') || 'nothing'}` : ''}`);
  if (state !== 'completed') return 3;
  out('Next: "add settle --state completed --evidence site_answers".');
  return 0;
}

// The saved administrator password of this add, with the form that "resume" of the CLI accepts.
async function savedPassword(paths, site) {
  const admin = json(await smallFile(paths.admin, 4096));
  if (admin?.user !== 'admin' || admin.site !== site || typeof admin.password !== 'string' ||
      !/^[A-Za-z0-9_-]{12,128}$/.test(admin.password)) {
    refuse(`${paths.admin} is missing, or it is not the administrator login of this site. The site was not asked. To end the add and keep what is there, use "add settle --state failed --evidence left_as_named". Nothing was changed.`);
  }
  return admin.password;
}

// The workers.dev address of the site, made from the checked subdomain of the account only.
async function siteOrigin(ctx, site) {
  let subdomain;
  try {
    const reply = await (ctx.fetchImpl ?? fetch)(`https://api.cloudflare.com/client/v4/accounts/${ctx.acct}/workers/subdomain`,
      { headers: { authorization: `Bearer ${ctx.token}` }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
    subdomain = (await reply.json())?.result?.subdomain;
  } catch { /* refused below: an error can hold a header value */ }
  if (typeof subdomain !== 'string' || !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) {
    refuse('The workers.dev subdomain of the account was not read. Try again later. Nothing was changed.');
  }
  return `https://${site}.${subdomain}.workers.dev`;
}

// The site must take the saved login. A page that answers does not show a finished install:
// WordPress writes its options before it makes the administrator user (#4488).
async function takesLogin(ctx, paths, site, state) {
  const password = await savedPassword(paths, site);
  const login = await verifyAdminLogin({ origin: await siteOrigin(ctx, site), password, fetchImpl: ctx.fetchImpl });
  if (!login.ok) {
    if (login.rejected) {
      refuse(`The site did not accept the saved administrator login: the install is not finished, or the password was changed. Set the password in ${paths.admin} again for the user admin, or end the add with "add settle --state failed --evidence left_as_named", which keeps what is there. Nothing was changed.`);
    }
    // "finish" can still install the site when it runs on this add: keep that way open.
    const finishable = ['unknown', 'partial'].includes(state) && await exists(paths.retry) &&
      await exists(paths.retry + '.upload') && !await finished(paths, site);
    refuse(`The site did not confirm the saved administrator login. ${login.reason}. ${finishable
      ? 'Run "add finish --yes": it can install WordPress and turn on the route. To keep the add for later,'
      : 'Try again later, or keep the add:'} use "add settle --state partial --evidence left_as_named". Nothing was changed.`);
  }
}

// The saved reply says "completed". The folder is of one add, so for "remove" and "finish" a
// reply of any age counts: each of them keeps a site because of it.
async function completedReply(paths, site) {
  const text = await smallFile(paths.envelope, 1048576);
  const reply = text === null ? null : json(text);
  return reply !== null && addOutcome({ kind: 'result', result: reply }, site).state === 'completed';
}

// For "settle", which records success because of it: the reply of the last child of this add.
// "finish" removes the reply before it starts a child, and a reply older than the start of the
// child is not read.
async function saidCompleted(paths, site) {
  if (!await exists(paths.envelope) || !await exists(paths.started)) return false;
  if ((await lstat(paths.envelope)).mtimeMs < (await lstat(paths.started)).mtimeMs) return false;
  return completedReply(paths, site);
}

async function settle({ options, profile, paths, out, store, actor, sleep, ctx, tenant, id, operationId }, { row, site }) {
  const { state, evidence } = options;
  if (!['unknown', 'refused', 'failed', 'partial'].includes(row.state) || site?.state !== 'pending') {
    refuse('This add is not open: it is completed, or its site is settled. Nothing was changed.');
  }
  const nonce = await nonceOf(paths, id, profile.accountId);
  // The command makes the reading itself. A read that failed is not "absent".
  const read = async () => {
    const reading = await readAccount(ctx, id, nonce);
    show(out, reading, nonce);
    if (!reading.answered) refuse('The account was not read completely. Nothing was changed.');
    return reading;
  };
  if (evidence === 'nothing_left') {
    const empty = reading => reading.found.length === 0 || refuse('Something with this name or nonce is left. Nothing was changed.');
    empty(await read());
    out(`Waiting ${ABSENT_GAP_MS / 1000} seconds, then reading again: the account can answer late.`);
    await sleep(ABSENT_GAP_MS);
    empty(await read());
  } else if (evidence === 'site_answers') {
    const reading = await read();
    const worker = reading.found.find(item => item.kind === 'worker');
    // The mark alone is on each Worker of the CLI, also on one of another person or tenant.
    // The CLI removes its records when an add succeeds. Then the saved reply of the add and
    // one attempt tag on the Worker take their place. A nonce that is there must match.
    const ofThisAdd = nonce ? worker?.ours : worker?.attempts === 1 && await saidCompleted(paths, id);
    if (!worker?.mark || !ofThisAdd) refuse('The Worker of this name is not shown to be of this add. Nothing was changed.');
    await takesLogin(ctx, paths, id, row.state);
    if (!nonce) out(`the Worker ${id} is taken as of this add: it holds the CLI mark and one attempt tag, the reply of the last child says completed, and the site accepted the saved login`);
  } else {
    await read();
    out('What is listed above stays in the account. The site name stays held.');
  }
  await write(store, claimId => store.operations.settle({ claimId, actor, tenant, site: id, operationId, state, evidence }),
    'The add was changed by another command.');
  out(`settled ${operationId}: ${state}, ${evidence}`);
  return 0;
}

async function remove({ options, profile, paths, out, ctx, id, sleep }, { row, site }) {
  if (!['unknown', 'refused', 'failed', 'partial'].includes(row.state) || site?.state !== 'pending') {
    refuse('This add is not open: it is completed, or its site is settled. Nothing was changed.');
  }
  const nonce = await nonceOf(paths, id, profile.accountId);
  if (!nonce) refuse('No record of this add holds its nonce, so no resource can be shown to be of this add. Nothing was deleted.');
  const reading = await readAccount(ctx, id, nonce);
  show(out, reading, nonce);
  if (!reading.answered) refuse('The account was not read completely. Nothing was deleted.');
  const own = reading.found.filter(item => item.ours);
  if (!own.length) refuse(`Nothing that holds the nonce of this add or the tag ${attemptTag(nonce)} was found. Nothing was deleted.`);
  // A deployed Worker can be a live site, whatever the files say. Data can be the data of one when
  // the install can have run: the upload record is there, or the install is shown as finished (#4485).
  const ran = await exists(paths.retry + '.upload') || await finished(paths, id);
  const held = own.some(item => item.kind === 'worker' || (ran && (item.kind === 'kv' || item.kind === 'bucket')));
  if (!options.deleteSite && held) {
    refuse('A site can be there: what was found is listed above and stays. If the site works, use "add settle --state completed --evidence site_answers". To keep what is listed when that command is refused or there is no Worker, use "add settle --state partial --evidence left_as_named". To delete it with its data, add --delete-site --yes. Nothing was deleted.');
  }
  if (!options.yes) refuse(`Add --yes to delete the ${own.length} of this add, with their data. Nothing was deleted.`);
  const left = await removeOwn(ctx, id, nonce, reading, sleep);
  if (!left) stop('not confirmed: the account did not answer. Run "add inspect".');
  if (left.length) stop(`not confirmed: still there: ${left.map(item => `${item.kind} ${item.name}`).join(', ')}. Run the command again.`);
  out(`removed and read back as gone: ${own.map(item => `${item.kind} ${item.name}`).join(', ')}`);
  out('Next: "add settle --evidence nothing_left".');
  return 0;
}

// Runs "give" with the site lock of the CLI held. The record of the site loses each name of
// a file that hand over removes. That is done first: a held lock or a record that cannot be
// written stops the command before a copy of a secret or an audit row is made.
async function withRecord(stateDir, site, folder, give) {
  if (!await exists(join(stateDir, 'sites', `${site}.json`))) return give();
  let ready = false;
  try {
    return await withLock(stateDir, site, async () => {
      const record = readRecord(stateDir, site);
      const all = Object.entries(record?.credentials ?? {});
      const kept = all.filter(([, ref]) => typeof ref !== 'string' || !ref.startsWith(`file:${folder}${sep}`));
      if (kept.length !== all.length) writeRecord(stateDir, { ...record, credentials: Object.fromEntries(kept) });
      ready = true;
      return give();
    });
  } catch (error) {
    if (ready) throw error;
    refuse(`${error.message.replace(' Nothing was run.', '')} Nothing was changed.`);
  }
}

async function handOver({ options, profile, paths, out, store, terminal, actor, tenant, id, operationId }, { row, site }) {
  // Before this the folder is needed to finish or to remove the add.
  if (row.state !== 'completed' && site !== null) {
    refuse('Hand over is for a completed add, or for one that is settled as nothing_left. Nothing was changed.');
  }
  if (!await exists(paths.folder)) refuse('This add has no private folder. Nothing was changed.');
  // Each check that writes nothing comes before the change of the CLI record.
  const held = await secretsOf(paths, id);
  const target = await targetOf(options, profile, held.secret, terminal);
  await withRecord(profile.stateDir, id, paths.folder, () => give({ paths, out, store, actor, tenant, id, operationId,
    target, ...held }));
  return 0;
}

async function secretsOf(paths, id) {
  const token = await smallFile(paths.token, 4096);
  const admin = await smallFile(paths.admin, 4096);
  const login = admin === null ? null : json(admin) ?? refuse(`${paths.admin} is damaged. Nothing was changed.`);
  const secret = token === null && login === null ? null : JSON.stringify({ site: id,
    ...(token === null ? {} : { siteToken: token.trim() }),
    ...(login === null ? {} : { admin: { user: login.user, password: login.password } }) }, null, 2) + '\n';
  return { token, login, secret };
}

// The new file of --out, or null when the secrets go to the terminal or there are none.
async function targetOf(options, profile, secret, terminal) {
  if (secret !== null && options.out !== undefined) {
    const target = resolve(options.out);
    const parent = await realpath(dirname(target)).catch(() => refuse('The folder of --out is not there. Nothing was changed.'));
    if (parent === profile.writeRoot || parent.startsWith(profile.writeRoot + sep)) {
      refuse('--out must be outside the write root of the service. Nothing was changed.');
    }
    if (await exists(target)) refuse('--out must name a new file that can be made. Nothing was changed.');
    return target;
  }
  if (secret !== null && !terminal) refuse('The output is not a terminal. Give --out. Nothing was changed.');
  return null;
}

async function give({ paths, out, store, actor, tenant, id, operationId, target, token, login, secret }) {
  if (target) {
    let file;
    // The exclusive create is the guard: a file, a link or a pipe that is there is refused. The
    // record of the CLI is changed by now, so this text does not say that nothing changed.
    try { file = await open(target, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch {
      refuse('The new file of --out could not be made. The folder stays. The CLI record of the site no longer names its files.');
    }
    try {
      await file.writeFile(secret);
      await file.sync();
    } catch {
      await unlink(target).catch(() => {});
      stop('The new file was not written. The folder stays.');
    } finally { await file.close(); }
  }

  try {
    await write(store, claimId => store.operations.handOver({ claimId, actor, tenant, site: id, operationId }),
      'The add was changed by another command.');
  } catch (error) {
    // The file is a copy of this command. With no audit row it does not stay.
    if (target) await unlink(target).catch(() => {});
    const why = error.message.replace('Refused, and nothing changed.', 'Refused.');
    throw Object.assign(new Error(`${why} The folder stays.`), { exitCode: error.exitCode ?? 3 });
  }
  if (secret === null) out('This add has no secret file.');
  else if (target) out(`written: ${target} (mode 600)`);
  else {
    // The only lines that hold a secret, and they go to a terminal only. Each value is filtered
    // as every line is, so a value cannot move or hide text.
    out(`site: ${id}`);
    if (token !== null) out(`site token: ${token.trim()}`);
    if (login !== null) {
      out(`administrator user: ${login.user}`);
      out(`administrator password: ${login.password}`);
    }
  }

  await rm(paths.folder, { recursive: true, force: true });
  if (await exists(paths.folder)) stop(`not confirmed: ${paths.folder} is still there.`);
  out('removed the private folder of the add, and read it back as gone');
}
