// One end-to-end run of the management service, with the same steps on each pair:
// local Deno with SQLite, Workers with D1, Bunny Edge Scripting with Bunny DB (#3927).
// It uses the "manage" command and public HTTP only. A software authenticator is the passkey.
// One step is the exception (e2e-move.mjs): the old writer of a moved store writes to the store directly, because no
// shipped command can act as one. It uses only the stores that this run made, and it has a control write.
//
// The command and the local service are those of the npm package of this checkout, installed with an empty
// home and an empty npm cache. The run then upgrades to a second package (e2e-upgrade.mjs).
//
//   deno run -A tests/management/e2e.mjs --provider local|cloudflare|bunny --work DIR
//     [--origin https://HOST]   a host name that you control (hosted only)
//     [--teardown]              only remove what the record in DIR names, then stop
//
// A live hosted run is started by hand (N28). No workflow runs it.
// Exit: 0 all passed, 1 a step failed, 3 a step was not run that had to run,
// 2 it did not start and touched nothing.
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { authenticator, UP } from '../../management/fixtures/authenticator.mjs';
import { fromService } from '../../management/install/api.mjs';
import { quiet, readerFor } from '../../management/install/quiet.mjs';
import { runManage } from '../../management/install/command.mjs';
import { unknownSteps, removeDeadLock } from '../../management/install/record.mjs';
import { DB_TOKEN_SECRET, DB_URL_SECRET } from '../../management/hosts/bunny-config.mjs';
import { askSecondNames } from './e2e-hosts.mjs';
import { GONE, MOVE_STEPS, OLD_CREDENTIAL, databasesOf, moveSteps } from './e2e-move.mjs';
import { UPGRADE_STEPS, buildPackages, installPackage, upgradeSteps } from './e2e-upgrade.mjs';

const COMMAND = '{"command":"test-change"}';
// In the work folder: this harness made the record that is there. "remove" takes no other record.
export const RUN_MARK = 'e2e-run';
const SECOND_HOST = 'refused: a request to a second host name';
const CHALLENGE_LIFE = 300000;
const root = new URL('../../', import.meta.url);

// The commit that the run came from, or "not known". A folder inside the repository of another project is not
// known too: the commit of that project is not the commit of these files.
export function revision(folder) {
  const git = (...args) => {
    const env = Object.fromEntries(['PATH', 'HOME'].map(name => [name, Deno.env.get(name)]).filter(([, value]) => value));
    const reply = new Deno.Command('git', { args: ['--no-optional-locks', ...args], cwd: folder, env, clearEnv: true,
      stdout: 'piped', stderr: 'null' }).outputSync();
    if (!reply.success) throw new Error('git failed');
    return new TextDecoder().decode(reply.stdout).trim();
  };
  try {
    if (realpathSync(git('rev-parse', '--show-toplevel')) !== realpathSync(folder)) return 'not known';
    const commit = git('rev-parse', 'HEAD');
    return git('status', '--porcelain', '--untracked-files=normal') ? commit + ' with uncommitted changes' : commit;
  } catch { return 'not known'; }
}

// The steps in the order of the report. A step with no result is "not run", never a pass.
export const STEPS = Object.freeze([
  'install', 'a repeat install does not change the service token', 'write switch off: write routes answer 404',
  'write switch off: passkey routes and pages answer 404', 'security headers and no caching, switch off',
  'turn the write switch on', 'security headers and no caching, switch on', SECOND_HOST, 'enroll and grant',
  'register a passkey and accept it', 'refused: a pending passkey', 'refused: another command than the test change',
  'submit the test change', 'refused: a bearer token approves its own request', 'refused: wrong origin',
  'refused: wrong RP ID', 'refused: wrong digest', 'refused: no user verification', 'refused: a principal without the grant',
  'confirm with the passkey and read the result', 'refused: a replayed challenge', 'refused: a revoked passkey',
  'refused: an expired challenge', 'refused: one person, when the policy asks for a second approver',
  'suspend the site', 'seeded failure is reported red', 'turn the write switch off while the service is on',
  'the provider holds what it held before, without the switch', 'the write switch off again changes nothing',
  'rotate and revoke the bearer token',
  ...UPGRADE_STEPS, ...MOVE_STEPS, 'remove', 'the store refuses the old service credential', GONE,
]);

// The steps that a provider cannot have. Each one is still printed as "not run", with its reason.
export function notApplicable(provider) {
  const reasons = {};
  if (provider === 'local') {
    reasons['the store refuses the old service credential'] = reasons[OLD_CREDENTIAL] = 'the local service has no store credential';
  }
  if (provider === 'cloudflare') {
    reasons['the store refuses the old service credential'] = reasons[OLD_CREDENTIAL] =
      'the Worker uses a D1 binding and holds no store credential';
  }
  if (provider !== 'cloudflare') {
    reasons['the provider holds what it held before, without the switch'] = 'this read of the settings is for a Worker only';
  }
  return reasons;
}

const must = (condition, label) => { if (!condition) throw new Error(label); };
const expect = (actual, wanted, label) => must(actual === wanted, `${label}: expected ${wanted}, got ${actual}`);
const pause = ms => new Promise(done => setTimeout(done, ms));

// Nothing that names an account, a host, a resource or a secret leaves this function.
export function redact(text, known = []) {
  let out = String(text).split('\n')[0];
  // In each case of letters: a file system can take "/users/name" for "/Users/Name".
  for (const value of known) {
    if (String(value ?? '').length < 3) continue;
    out = out.replace(new RegExp(String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi'), '<redacted>');
  }
  // A path can hold the name of a home folder, and that name can hold spaces: all up to a quote or ": " goes.
  out = out.replace(/(?:file:\/\/)?(?<![\w.<>-])(?:~(?=[\/\\])|[A-Za-z]:\\|\/(?:Users|home|root|private|var|tmp|opt|Volumes|System|Library|mnt|srv|usr|etc|workspaces?)(?=\/))(?:(?!: )[^'"\n])*/gi,
    '<path>');
  return out.replace(/\b[a-z]+:\/\/[^\s'"]+/gi, '<url>').replace(/[A-Za-z0-9_-]{24,}/g, '<redacted>')
    .replace(/\b([a-z0-9-]+\.)+[a-z]{2,}\b/gi, '<host>').slice(0, 300);
}

// The temporary folders of this process, so that a signal can remove them too.
const temporaries = new Set();
function temporary(prefix) {
  const folder = mkdtempSync(resolve(tmpdir(), prefix));
  temporaries.add(folder);
  return folder;
}
function removeTemporary(folder) {
  rmSync(folder, { recursive: true, force: true });
  temporaries.delete(folder);
}

// The local services that this process started. A signal to this process only does not reach them.
const services = new Set();
// What a signal ends, before the process exits.
export function endNow() {
  for (const service of services) {
    try { service.kill('SIGTERM'); } catch { /* it ended */ }
  }
  for (const folder of temporaries) removeTemporary(folder);
}

export function freePort() {
  const listener = Deno.listen({ hostname: '127.0.0.1', port: 0 });
  const { port } = listener.addr;
  listener.close();
  return port;
}

// Start the local service with the "start:" line that "manage install" printed. Only the process that
// this run started counts: the port must be free before, and the process must say itself that it
// listens. An answer on the port from another process proves nothing.
export async function startShipped(command, origin, tries = 100, { cwd = root, home } = {}) {
  const port = Number(new URL(origin).port || 80);
  const failed = why => new Error('the local service did not start: ' + why);
  try { Deno.listen({ hostname: '127.0.0.1', port }).close(); }
  catch { throw failed(`the port ${port} is in use`); }
  // The service gets no variable of this run, so no provider key.
  const env = Object.fromEntries(['PATH', 'HOME', 'DENO_DIR'].map(name => [name, Deno.env.get(name)])
    .filter(([, value]) => value !== undefined));
  // An empty home for an installed package: no file of the operator, and no module cache of this checkout.
  if (home) Object.assign(env, { HOME: home, DENO_DIR: home + '/deno' });
  const child = new Deno.Command('bash', { args: ['-c', 'exec env NO_COLOR=1 ' + command], cwd,
    clearEnv: true, env,
    stdout: 'piped', stderr: 'piped', stdin: 'null' }).spawn();
  let ended = false, text = '';
  // Both pipes are read to the end, so that the service never waits on a full pipe.
  const read = async stream => {
    for await (const chunk of stream.pipeThrough(new TextDecoderStream())) text = (text + chunk).slice(0, 20000);
  };
  const output = Promise.all([read(child.stdout), read(child.stderr)]);
  services.add(child);
  const status = child.status.then(() => { ended = true; services.delete(child); });
  const stop = async () => {
    try { child.kill('SIGTERM'); } catch { /* it ended */ }
    await status;
    await output;
  };
  const listens = new RegExp(`Listening on http://[^\\s/]+:${port}\\b`);
  for (let left = tries; left && !ended; left--) {
    if (listens.test(text)) {
      try {
        const response = await fetch(origin + '/api/v1/health');
        await response.body?.cancel();
        if (response.status === 200) return stop;
      } catch { /* not yet */ }
    }
    await pause(100);
  }
  const died = ended;
  await stop();
  const line = text.split('\n').find(item => /error/i.test(item)) ?? 'it printed no error';
  throw failed((died ? 'it ended: ' : 'it did not say that it listens: ') + line);
}

// What Cloudflare holds for the Worker of this install: reads only, with the token of the run.
export async function workerHolds({ fetchImpl, account, token, name }) {
  const root = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}` +
    `/workers/scripts/${encodeURIComponent(name)}`;
  const get = async path => {
    const response = await fetchImpl(root + path, { redirect: 'manual', signal: AbortSignal.timeout(30000),
      headers: { authorization: 'Bearer ' + token } });
    expect(response.status, 200, 'read of the Worker ' + path.slice(1));
    return response;
  };
  const result = async path => (await (await get(path)).json()).result;
  const settings = await result('/settings');
  const route = await result('/subdomain');
  const code = (await (await get('/content/v2')).formData()).get('service.mjs');
  const [deployment] = (await result('/deployments')).deployments;
  const newest = (await result('/versions')).items.reduce((best, item) => item.number > best.number ? item : best);
  return {
    bindings: [...settings.bindings].sort((a, b) => a.name < b.name ? -1 : 1),
    code: await digestOf(typeof code === 'string' ? new TextEncoder().encode(code) : await code.arrayBuffer()),
    route: JSON.stringify([route.enabled, route.previews_enabled]),
    compatibility: JSON.stringify([settings.compatibility_date, settings.compatibility_flags]),
    newest: newest.id, served: JSON.stringify(deployment.versions.map(item => [item.version_id, item.percentage])),
  };
}
const digestOf = async bytes => [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
  .map(byte => byte.toString(16).padStart(2, '0')).join('');
// How many different local ports the sockets of the reads had. A reader that names no port gives none.
export const portCount = ports => new Set(ports.filter(Number.isInteger)).size || 'not known';
export const bundleDigest = async (folder = root) =>
  digestOf(await Deno.readFile(new URL('management/bundle/dist/cloudflare/service.mjs', folder)));

// After the switch went off: the four bindings, and all other things as before.
export function workerChange(before, after, record, code) {
  const wanted = { DB: 'd1', PF_MANAGEMENT_GENERATION: 'plain_text', PF_MANAGEMENT_ORIGIN: 'plain_text',
    PF_MANAGEMENT_STORE_ID: 'plain_text' };
  expect(JSON.stringify(after.bindings.map(item => [item.name, item.type])), JSON.stringify(Object.entries(wanted)),
    'bindings by name and type');
  const of = (held, name) => held.bindings.find(item => item.name === name);
  must(of(after, 'DB').id === of(before, 'DB').id, 'the database binding changed');
  must(of(after, 'DB').id === record.steps.database.id, 'the database is not the one of the record');
  for (const [name, value] of [['PF_MANAGEMENT_ORIGIN', record.origin], ['PF_MANAGEMENT_STORE_ID', record.storeId],
    ['PF_MANAGEMENT_GENERATION', String(record.generation)]]) {
    must(of(after, name).text === of(before, name).text && of(after, name).text === value, name + ' changed');
  }
  must(before.code === code && after.code === code, 'the code is not the code of the bundle');
  must(after.route === before.route, 'the workers.dev or preview setting changed');
  must(after.compatibility === before.compatibility, 'the compatibility date or flags changed');
  must(after.served === JSON.stringify([[after.newest, 100]]), 'the newest version does not serve all requests');
}

export async function runE2e({ provider, work, origin: wantedOrigin, env = Deno.env.toObject(), fetchImpl = fetch,
  // The reads of the service, each on a new connection, as in the installer (#4045).
  freshImpl = readerFor(fetchImpl),
  extra = {}, serve = startShipped, expiryWait = CHALLENGE_LIFE + 5000, waits = pause, teardownOnly = false,
  port, packages, out = line => console.log(line) }) {
  const hosted = provider !== 'local';
  const simulated = fetchImpl !== fetch;
  if (!hosted) port ??= freePort();
  const recordPath = resolve(work, 'record.json');
  const results = new Map(), commands = [];
  const record = () => { try { return JSON.parse(readFileSync(recordPath, 'utf8')); } catch { return null; } };
  // Where the package is installed. It is outside the work folder, which holds what the install made.
  let apart = null, installed = null;
  const install_ = (tarball, folder = 'prefix') => installPackage(tarball,
    { prefix: apart + '/' + folder, home: apart + '/home', cache: apart + '/cache' });
  // A local command is a new process each time, so the package is replaced in place. A hosted command is a
  // module in this process: at the same file URL it would stay the first one, so the second has its own folder.
  const upgradePackage = () => { installed = install_(packages.to, hosted ? 'upgraded' : 'prefix'); };
  const source = () => installed ? pathToFileURL(installed + '/') : root;

  // The service token and database address of Bunny, as install sends them. In memory only.
  const credential = { url: null, token: null, sent: 0 };
  const observed = async (url, init = {}) => {
    if (provider === 'bunny' && String(url).endsWith('/secrets') && typeof init.body === 'string') {
      const { Name, Secret } = JSON.parse(init.body);
      if (Name === DB_URL_SECRET) credential.url = Secret;
      if (Name === DB_TOKEN_SECRET) { credential.token = Secret; credential.sent++; }
    }
    return fetchImpl(url, init);
  };
  const known = () => {
    const found = record();
    return [env.CLOUDFLARE_ACCOUNT_ID, env.CLOUDFLARE_API_TOKEN, env.BUNNYNET_API_KEY, credential.token, found?.account,
      ...[...(apart ? [apart] : []), resolve(work), work, homedir()].flatMap(path => [path, path.replace(/^\//, '')]), userInfo().username,
      found?.name, found?.origin, found?.origin && new URL(found.origin).host, ...Object.values(found?.steps ?? {}).map(s => s.id)];
  };

  // through: a function that gets each provider request of the command before it is sent. Each
  // other option is given to this one command only.
  // One "manage" command. The output stays in memory: it can hold a host name or a one-time secret.
  // Each hosted command takes the lock of the record, so one command runs at a time. "queue" ends when
  // the last command that was started ends.
  let queue = Promise.resolve();
  function manage(line, options) {
    const next = queue.then(() => command(line, options));
    queue = next.then(() => {}, () => {});
    return next;
  }
  async function command(line, { allow = [0], through, ...change } = {}) {
    const argv = line.concat('--provider', provider, '--record', recordPath);
    commands.push('manage ' + line.filter((word, i) => word.startsWith('--') || !line[i - 1]?.startsWith('--')).join(' '));
    const lines = [];
    let code;
    // The installed command, as its user runs it. A provider request cannot be read in another process, so
    // a hosted run calls the installed module instead.
    if (installed && !hosted && !through && !Object.keys(change).length) {
      const done = await new Deno.Command('node', { args: [installed + '/bin/pagefeather.mjs', 'manage', ...argv],
        cwd: apart, clearEnv: true, stdin: 'null', stdout: 'piped', stderr: 'piped',
        env: { PATH: Deno.env.get('PATH'), HOME: apart + '/home', npm_config_cache: apart + '/cache' } }).output();
      const text = bytes => new TextDecoder().decode(bytes).trimEnd();
      code = done.code;
      lines.push(...text(done.stdout).split('\n'));
      if (!allow.includes(code) && text(done.stderr)) throw new Error(`manage ${line[0]} exit ${code}: ${text(done.stderr)}`);
    } else {
      const command = installed ? (await import(source() + 'management/install/command.mjs')).runManage : runManage;
      try {
        code = await command(argv, env, { out: text => lines.push(text) },
          { ...extra, ...(hosted ? { fetchImpl: through ? (url, init) => through(url, init, observed) : observed, freshImpl } : {}),
            ...change, terminal: false, actor: 'e2e' });
      } catch (error) {
        throw new Error(`manage ${line[0]} exit ${error.exitCode ?? 'error'}: ${error.message}`);
      }
    }
    if (!allow.includes(code)) {
      throw new Error(`manage ${line[0]} exit ${code}: ${lines.find(text => text.startsWith('not confirmed')) ?? ''}`);
    }
    return lines.join('\n');
  }

  async function step(name, body) {
    try {
      const made = await body();
      // A step that could not judge says why. It is never a pass.
      results.set(name, made?.notRun ? { status: 'not run', why: redact(made.notRun, known()) }
        : { status: 'pass', ...(made?.note ? { why: made.note } : {}) });
      return true;
    }
    catch (error) { results.set(name, { status: 'FAIL', why: redact(error.message, known()) }); return false; }
  }
  // A step that the others need: without it the run goes to teardown.
  async function needed(name, body) { if (!await step(name, body)) throw new Error('stopped'); }

  let origin = null, stopServer = null;
  // Replies that the service did not send, and replies of the version from before the last change: a count
  // of those that came during a wait.
  let waitingFor = 0, foreign = 0, older = 0;
  // The connection of each reply, in order, and what the quiet waits that ended as good counted (#4045).
  const trail = [], waited = { waits: 0, reads: 0, ports: [] }, portOf = new WeakMap();
  // Called right after a wait that ended as good, so its reads are the last ones of the trail.
  const count = done => {
    waited.waits++;
    waited.reads += done.reads;
    for (const connection of trail.slice(-done.reads)) waited.ports.push(portOf.get(connection));
  };
  // A reply as a failed check prints it, on one line, with no host, id or token.
  const said = (response, text, ours) => `status ${response.status}, ${response.headers.get('content-type') ?? 'no content type'}, ` +
    `${ours ? 'from the service' : 'not from the service'}, body: ${redact(text.replace(/\s+/g, ' ')
      .replaceAll(new URL(origin).hostname, '<host>').replace(/"shortCode":"[^"]*"/g, '"shortCode":"<code>"')
      .replace(/[A-Za-z0-9_-]{16,}/g, '<id>').replace(/(\d{1,3}\.){3}\d{1,3}/g, '<address>').slice(0, 200), known())}`;
  const send = async (path, { method = 'GET', token, headers = {}, body } = {}) => {
    const response = await freshImpl(origin + path, { method, redirect: 'manual', body,
      headers: { ...(token ? { authorization: 'Bearer ' + token } : {}), ...headers },
      signal: AbortSignal.timeout(30000) });
    trail.push(response.connection);
    if (response.connection) portOf.set(response.connection, response.localPort);
    const text = await response.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* a page */ }
    // Each status that a check expects, 404 above all, counts only from the service (#3958).
    const ours = fromService(response, json), line = said(response, text, ours);
    if (!ours) {
      if (waitingFor) foreign++;
      throw new Error(`${method} ${path.split('/').slice(0, 4).join('/')}: a reply that the service did not send: ${line}`);
    }
    return { status: response.status, headers: response.headers, json, said: line };
  };
  const want = (reply, status, label) => {
    if (reply.status !== status) throw new Error(`${label}: expected ${status}, got ${reply.status}; ${reply.said}`);
  };
  const base = site => `/api/v1/tenants/e2e/sites/${site}`;
  const post = (site, step, input, change = {}) => send(`${base(site)}/passkeys/${step}`, { method: 'POST',
    headers: { origin, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json', ...change },
    body: JSON.stringify(input) });
  const submit = (site, token, key, body = COMMAND) => send(`${base(site)}/operations`, { method: 'POST', token,
    headers: { 'content-type': 'application/json', 'idempotency-key': key }, body });
  async function queued(site, token, key) {
    const reply = await submit(site, token, key);
    want(reply, 201, 'submit');
    expect(reply.json.state, 'queued', 'state');
    return reply.json.operationId;
  }
  const stateOf = async (site, token, id) => {
    const reply = await send(`${base(site)}/operations/${id}`, { token });
    want(reply, 200, 'read');
    return reply.json.state;
  };

  async function rotate(principal, old) {
    const text = await manage(['rotate', '--tenant', 'e2e', '--principal', principal, '--print-secret',
      ...(old ? ['--token-id', old] : [])]);
    return { id: /^token id: (\S+)$/m.exec(text)[1], token: /^token \(shown once[^)]*\): (\S+)$/m.exec(text)[1] };
  }

  // Register from a one-time link. The operator accepts unless the caller says not yet.
  async function register(site, principal) {
    const link = (await manage(['passkey', 'link', '--tenant', 'e2e', '--site', site, '--principal', principal,
      '--print-secret'])).split('\n').at(-1);
    const url = new URL(link), secret = url.hash.slice(1);
    expect(url.origin, origin, 'origin of the link');
    want(await send(url.pathname), 200, 'the page of the printed link');
    const begun = await post(site, 'registration/begin', { link: secret });
    want(begun, 200, 'registration begin');
    const device = await authenticator({ rpId: new URL(origin).hostname, origin });
    const made = await post(site, 'registration/finish', { link: secret, nonce: begun.json.nonce,
      ...await device.create(begun.json.options) });
    want(made, 200, 'registration finish');
    device.pending = made.json;
    return device;
  }
  const accept = (site, device) => manage(['passkey', 'accept', '--tenant', 'e2e', '--site', site,
    '--id', device.pending.pendingId, '--code', device.pending.shortCode]);

  async function begin(site, operationId, purpose = 'confirm') {
    const reply = await post(site, 'decision/begin', { operationId, purpose });
    want(reply, 200, 'decision begin');
    return { site, operationId, purpose, ...reply.json };
  }
  const assertion = async (device, begun, spoil) => ({ operationId: begun.operationId, purpose: begun.purpose,
    nonce: begun.nonce, ...await device.get(begun.options, spoil) });
  const finish = (begun, input, headers) => post(begun.site, 'decision/finish', input, headers);
  async function decide(device, site, operationId, purpose) {
    const begun = await begin(site, operationId, purpose);
    return finish(begun, await assertion(device, begun));
  }
  async function refusedFinish(begun, input, label, headers, status = 403) {
    want(await finish(begun, input, headers), status, label);
  }

  function secured(reply, label) {
    const header = name => reply.headers.get(name) ?? '';
    must(/no-store/.test(header('cache-control')), label + ': cache-control has no no-store');
    expect(header('x-content-type-options'), 'nosniff', label + ' x-content-type-options');
    must(header('content-security-policy').includes("default-src 'none'"), label + ': no content security policy');
    expect(header('referrer-policy'), 'no-referrer', label + ' referrer-policy');
    expect(header('set-cookie'), '', label + ' set-cookie');
  }
  const probes = () => [`${base('main')}/operations`, `${base('main')}/passkeys/registration/begin`,
    `${base('main')}/passkeys/decision/begin`];
  const anOperation = '01234567-89ab-cdef-0123-456789abcdef';

  async function writeRoutesOff() {
    want(await submit('main', null, 'off'), 404, 'submit');
    want(await send(`${base('main')}/operations/${anOperation}/cancel`, { method: 'POST' }), 404, 'cancel');
    const paths = (await send('/api/v1/openapi.json')).json.paths;
    must(!Object.values(paths).some(route => route.post), 'the API description names a POST');
  }
  async function pagesOff() {
    for (const path of probes().slice(1)) want(await send(path, { method: 'POST', body: '{}' }), 404, path);
    for (const path of ['/passkeys/register/e2e/main', `/changes/e2e/main/${anOperation}`, '/assets/pages/confirm.js']) {
      want(await send(path), 404, path);
    }
  }
  const holds = () => workerHolds({ fetchImpl, account: env.CLOUDFLARE_ACCOUNT_ID, token: env.CLOUDFLARE_API_TOKEN,
    name: record().name });

  async function install(writes) {
    const flags = provider === 'local' ? ['--port', String(port), '--store', resolve(work, 'management.db')]
      // "--writes off" takes no other change, so it does not get the origin again.
      : wantedOrigin && writes !== 'off' ? ['--origin', wantedOrigin] : [];
    return manage(['install', ...flags, ...(writes ? ['--writes', writes] : [])]);
  }
  // Start or restart the local service. A hosted service is up when its health route answers.
  async function up(printed) {
    origin = record().origin;
    if (!hosted) {
      await stopServer?.();
      started = /^start: (.*)$/m.exec(printed)?.[1];
      await restart();
    } else await settle();
  }
  // The local service, with the start line that was printed last.
  let started = null;
  async function restart() {
    stopServer = await serve(started, origin, undefined,
      installed ? { cwd: installed, home: apart + '/home' } : {});
  }
  async function stop() {
    await stopServer?.();
    stopServer = null;
  }
  // After an install or a publish, an edge can answer in place of the service, and an old copy of the
  // service can answer too (#4003). The wait is the quiet wait of the installer: each round reads the write
  // switch and one other path, and each reply that is not the expected one starts the time again.
  async function settle() {
    let round = 0, last = 'no reply';
    waitingFor++;
    try {
      const done = await quiet(async () => {
        const from = trail.length;
        try {
          const write = await submit('main', null, 'wait');
          if (write.status !== (record().writes === true ? 401 : 404)) older++;
          want(write, record().writes === true ? 401 : 404, 'the write switch');
          if (round++ % 2) want(await send('/no-such-path', { method: 'POST', body: '{}' }), 404, 'an unknown path');
          else want(await send('/api/v1/health'), 200, 'health');
          return trail.slice(from);
        } catch (error) { last = error.message; throw error; }
      }, { sleep: waits });
      if (done) return count(done);
    } finally { waitingFor--; }
    throw new Error('not confirmed: the service did not answer without a break: ' + last);
  }
  async function until(ask, label) {
    waitingFor++;
    try {
      for (let left = 60; left; left--) {
        try { if (await ask()) return; } catch { /* not yet */ }
        await waits(2000);
      }
    } finally { waitingFor--; }
    throw new Error(label);
  }

  async function run() {
    let printed;
    await needed('install', async () => {
      printed = await install();
      origin = record().origin;
      printed = await manage(['install', '--accept-host-name', new URL(origin).hostname,
        ...(provider === 'local' ? ['--port', String(port)] : [])]);
      await up(printed);
      if (!hosted) await until(async () => (await send('/api/v1/health')).status === 200, 'the service does not answer');
    });
    await step('a repeat install does not change the service token', async () => {
      const before = credential.sent;
      await install();
      if (hosted) await settle();
      expect(credential.sent, before, 'service tokens sent');
    });
    // Independent reads of the live service with the switch off.
    await Promise.all([
      needed('write switch off: write routes answer 404', writeRoutesOff),
      step('write switch off: passkey routes and pages answer 404', pagesOff),
      step('security headers and no caching, switch off', async () => {
        secured(await send('/api/v1/health'), 'health');
        secured(await send('/no-such-path'), 'unknown path');
      }),
    ]);
    await needed('turn the write switch on', async () => {
      await up(await install('on'));
      await until(async () => (await submit('main', null, 'on')).status === 401, 'the write route does not answer');
    });
    await step('security headers and no caching, switch on', async () => {
      secured(await submit('main', null, 'headers'), 'write route');
      secured(await send('/passkeys/register/e2e/main'), 'register page');
      secured(await send(`/changes/e2e/main/${anOperation}`), 'confirm page');
      secured(await post('main', 'decision/begin', {}), 'passkey route');
    });

    if (!hosted) {
      await step(SECOND_HOST, async () => {
        const other = new URL(origin);
        other.hostname = other.hostname === 'localhost' ? '127.0.0.1' : 'localhost';
        const reply = await freshImpl(other.origin + '/api/v1/health', { signal: AbortSignal.timeout(30000) });
        const body = await reply.json();
        expect(reply.status, 421, 'the second name');
        expect(body.error?.kind, 'wrong_origin', 'the second name');
        want(await send('/api/v1/health'), 200, 'the control: the configured name');
      });
    } else {
      await step(SECOND_HOST, async () => {
        want(await send('/api/v1/health'), 200, 'the control: the configured name');
        return askSecondNames({ provider, record: record(), env, fetchImpl, freshImpl });
      });
    }

    let dev, owner, second;
    await needed('enroll and grant', async () => {
      await manage(['tenant', 'add', '--tenant', 'e2e']);
      for (const principal of ['dev', 'owner', 'outsider']) {
        await manage(['principal', 'add', '--tenant', 'e2e', '--principal', principal]);
      }
      for (const site of ['main', 'other']) {
        await manage(['site', 'add', '--tenant', 'e2e', '--site', site]);
        await manage(['enroll', '--tenant', 'e2e', '--site', site, '--admin-origin', 'https://wp.invalid.example']);
        await manage(['policy', '--tenant', 'e2e', '--site', site, '--self-confirm', 'yes']);
        for (const principal of ['dev', 'owner']) {
          await manage(['grant', 'add', '--tenant', 'e2e', '--site', site, '--principal', principal,
            '--action', 'packages.test_change']);
        }
      }
      // The requester reads an own change with the write grant only while the switch is on.
      await manage(['grant', 'add', '--tenant', 'e2e', '--site', 'main', '--principal', 'dev', '--action', 'operations.read']);
      dev = await rotate('dev');
    });
    await needed('register a passkey and accept it', async () => {
      owner = await register('main', 'owner');
      second = await register('other', 'owner');
      await accept('other', second);
    });
    let first;
    await step('refused: a pending passkey', async () => {
      first = await queued('main', dev.token, 'first');
      const begun = await begin('main', first);
      await refusedFinish(begun, await assertion(owner, begun), 'pending passkey');
      expect(await stateOf('main', dev.token, first), 'queued', 'state');
    });
    await needed('submit the test change', async () => {
      await accept('main', owner);
      first ??= await queued('main', dev.token, 'first');
    });
    await step('refused: another command than the test change', async () => {
      for (const body of ['{"command":"write"}', '{"command":"test-change","extra":1}']) {
        want(await submit('main', dev.token, 'other-command', body), 400, 'submit');
      }
      want(await submit('main', dev.token, 'first'), 200, 'the control: the same request again');
    });

    // The expired challenge is made now and used after the other steps.
    let expiring, late;
    await step('refused: an expired challenge', async () => {
      late = await queued('main', dev.token, 'late');
      const begun = await begin('main', late);
      expiring = { begun, input: await assertion(owner, begun), at: Date.now() };
    });
    results.delete('refused: an expired challenge'); // Its result comes at the end of the wait.

    // One challenge for all spoiled replies: a refusal does not use it, and an operation can have 5 at most.
    const outsider = await register('main', 'outsider');
    await accept('main', outsider);
    const target = await begin('main', first);
    await step('refused: a bearer token approves its own request', async () => {
      await refusedFinish(target, await assertion(owner, target), 'passkey route with a bearer token',
        { authorization: 'Bearer ' + dev.token }, 400);
      for (const verb of ['confirm', 'approve']) {
        want(await send(`${base('main')}/operations/${first}/${verb}`, { method: 'POST', token: dev.token }),
          404, verb);
      }
      expect(await stateOf('main', dev.token, first), 'queued', 'state');
    });
    await step('refused: wrong origin', async () => {
      await refusedFinish(target, await assertion(owner, target), 'request origin', { origin: 'https://evil.example' });
      await refusedFinish(target, await assertion(owner, target, { clientData: { origin: 'https://evil.example' } }), 'signed origin');
    });
    await step('refused: wrong RP ID', async () =>
      refusedFinish(target, await assertion(owner, target, { rpId: 'evil.example' }), 'RP ID'));
    await step('refused: no user verification', async () =>
      refusedFinish(target, await assertion(owner, target, { flags: UP }), 'no user verification'));
    await step('refused: a principal without the grant', async () =>
      refusedFinish(target, await assertion(outsider, target), 'passkey of another principal'));
    // A reply that was signed for one change, sent for another one. The seeded failure uses it too.
    const anotherSignature = async (operationId, signedFor) => refusedFinish(target,
      { ...await assertion(owner, await begin('main', signedFor)), operationId }, 'signature for another change');
    let otherChange;
    await step('refused: wrong digest', async () => {
      otherChange = await queued('main', dev.token, 'digest');
      await anotherSignature(first, otherChange);
    });
    let confirmed;
    await needed('confirm with the passkey and read the result', async () => {
      confirmed = await assertion(owner, target);
      const reply = await finish(target, confirmed);
      want(reply, 200, 'confirm');
      expect(reply.json.state, 'completed', 'state');
      expect(await stateOf('main', dev.token, first), 'completed', 'result');
    });
    await step('refused: a replayed challenge', async () => {
      otherChange ??= await queued('main', dev.token, 'digest');
      const no = await begin('main', otherChange, 'refuse');
      const input = await assertion(owner, no);
      want(await finish(no, input), 200, 'the control: refuse the change');
      await refusedFinish(no, input, 'the same reply again');
      await refusedFinish(target, { ...confirmed, operationId: otherChange }, 'a used reply for another change');
    });
    await step('refused: a revoked passkey', async () => {
      const spare = await register('main', 'owner');
      await accept('main', spare);
      const id = await queued('main', dev.token, 'revoked');
      await manage(['passkey', 'revoke', '--tenant', 'e2e', '--site', 'main', '--credential', spare.credentialId]);
      want(await decide(spare, 'main', id), 403, 'revoked passkey');
      want(await decide(owner, 'main', id), 200, 'the control: the other passkey');
    });

    // The second site, at the same time as the wait for the expiry on the first one.
    const policyAndSuspend = async () => {
      await step('refused: one person, when the policy asks for a second approver', async () => {
        await manage(['policy', '--tenant', 'e2e', '--site', 'other', '--self-confirm', 'no']);
        const id = await queued('other', dev.token, 'alone');
        want(await decide(second, 'other', id), 403, 'confirm alone');
        await manage(['policy', '--tenant', 'e2e', '--site', 'other', '--self-confirm', 'yes']);
        const after = await queued('other', dev.token, 'allowed');
        want(await decide(second, 'other', after), 200, 'the control: the policy allows it');
      });
      await step('suspend the site', async () => {
        const id = await queued('other', dev.token, 'suspended');
        const begun = await begin('other', id);
        await manage(['suspend', '--tenant', 'e2e', '--site', 'other']);
        await refusedFinish(begun, await assertion(second, begun), 'confirm after suspend');
        want(await submit('other', dev.token, 'after-suspend'), 409, 'submit after suspend');
        expect(await stateOf('other', dev.token, id), 'queued', 'state');
      });
    };
    const expiry = async () => {
      if (!expiring) return;
      if (!expiryWait) return;
      await waits(Math.max(0, expiring.at + expiryWait - Date.now()));
      await step('refused: an expired challenge', async () => {
        await refusedFinish(expiring.begun, expiring.input, 'expired challenge');
        want(await decide(owner, 'main', late), 200, 'the control: a new challenge');
      });
    };
    await Promise.all([policyAndSuspend(), expiry()]);

    // The seeded failure: the signature IS for this change, so the service takes it, and the check of
    // the step "wrong digest" must report that.
    const seeded = 'seeded failure is reported red';
    await step(seeded, async () => {
      const id = await queued('main', dev.token, 'seeded');
      await anotherSignature(id, id);
    });
    const red = results.get(seeded);
    results.set(seeded, red.status === 'FAIL' && red.why.startsWith('signature for another change: expected 403, got 200')
      ? { status: 'pass', why: 'reported red: ' + red.why } : { status: 'FAIL', why: 'the seeded failure was not reported' });

    // The same answer as a path that the service does not have.
    const writeIsUnknown = async () => {
      const unknown = await send('/no-such-path', { method: 'POST', body: COMMAND });
      const write = await submit('main', dev.token, 'switched-off');
      return write.status === unknown.status && write.json?.error?.kind === unknown.json?.error?.kind;
    };
    const switchedOff = async () => {
      await writeRoutesOff();
      await pagesOff();
      expect(await stateOf('main', dev.token, first), 'completed', 'a read with the switch off');
      want(await send(`${base('main')}/operations/${anOperation}`, { token: 'A'.repeat(43) }), 401,
        'an unknown token on a read route');
    };
    const turnOff = async () => {
      const text = await install('off');
      must(/^write switch: off/m.test(text), 'the command does not say that the switch is off');
      await up(text);
      return text;
    };
    const before = provider === 'cloudflare' ? await holds().catch(error => ({ error })) : null;
    await step('turn the write switch off while the service is on', async () => {
      const started = Date.now(), seconds = () => Math.ceil((Date.now() - started) / 1000);
      await turnOff();
      const command = seconds();
      await until(async () => {
        for (let read = 0; read < 5; read++) if (!await writeIsUnknown()) return false;
        return true;
      }, 'the writes are still on');
      const seen = seconds();
      await switchedOff();
      return { note: `off at most ${seen} s after the command started; the command took ${command} s` };
    });
    let after;
    if (provider === 'cloudflare') {
      await step('the provider holds what it held before, without the switch', async () => {
        if (before.error) throw before.error;
        after = await holds();
        workerChange(before, after, record(), await bundleDigest(source()));
      });
    }
    await step('the write switch off again changes nothing', async () => {
      await turnOff();
      must(await writeIsUnknown(), 'a write is answered');
      await switchedOff();
      if (after) workerChange(before, await holds(), record(), await bundleDigest(source()));
    });

    await step('rotate and revoke the bearer token', async () => {
      const next = await rotate('dev', dev.id);
      const read = token => send(`${base('main')}/operations/${first}`, { token });
      want(await read(next.token), 200, 'the new token');
      want(await read(dev.token), 401, 'the rotated token');
      await manage(['revoke', '--tenant', 'e2e', '--token-id', next.id]);
      want(await read(next.token), 401, 'the revoked token');
    });

    await up(await install('on'));
    await until(async () => (await submit('main', null, 'on')).status === 401, 'the write route does not answer');
    if (packages) {
      await upgradeSteps({ provider, hosted, simulated, packages, step, needed, manage, send, want, base, submit, queued,
        stateOf, rotate, decide, settle, restart, stop, upgradePackage,
        record, credential, storeStatus, holds, env, extra, fetchImpl }, { owner });
    }
    await moveSteps({ provider, hosted, recordPath, record, env, extra, fetchImpl, waits, results, step, manage, up, send,
      base, submit, queued, stateOf, rotate, begin, assertion, finish, decide, credential, storeStatus, trail, count, life: CHALLENGE_LIFE },
    { owner });
  }

  // Read the database with a token, straight at the public database address. 401 or 403 is a refusal.
  const storeStatus = async ({ url, token } = credential) => (await fetchImpl(url.replace(/^libsql:/, 'https:').replace(/\/$/, '') + '/v2/pipeline', {
    method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(15000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ requests: [{ type: 'execute', stmt: { sql: 'SELECT 1' } }, { type: 'close' }] }),
  })).status;

  // Delete only what the record names. "remove" reads each resource back. It can run again.
  async function teardown() {
    // A command that still runs holds the lock of the record.
    await queue;
    await stopServer?.();
    stopServer = null;
    if (!record()) return true;
    const databases = databasesOf({ provider, record: record(), env, fetchImpl, extra });
    const stood = await databases.there().catch(() => null);
    const readBack = () => databases.count && step(GONE, async () => {
      must(stood >= databases.count, 'the control: not each database was read before the remove');
      expect(await databases.there(), 0, 'databases that are still there');
      return { note: `${databases.count} databases` };
    });
    if (!hosted) {
      const store = record().storePath;
      const there = () => [store, store + '-wal', store + '-shm', recordPath].filter(path => existsSync(path));
      await step('remove', async () => {
        const kept = await manage(['remove']);
        must(kept.includes('kept: the store database ') && existsSync(store), 'the store was not kept');
        await manage(['remove', '--delete-store']);
        must(!there().length, 'a file of the install is still there');
        const after = await manage(['status']).then(() => '', error => error.message);
        must(after.includes('There is no record'), '"status" still shows an install');
      });
      await readBack();
      return !there().length;
    }
    let before = null;
    if (credential.token) before = await storeStatus().catch(() => null);
    // First without the database, so that the refusal is read while the store is alive.
    const removed = await step('remove', () => manage(['remove']));
    if (provider === 'bunny' && credential.token) {
      await step('the store refuses the old service credential', async () => {
        expect(before, 200, 'the control: the token read the store before remove');
        const status = await storeStatus();
        must(status === 401 || status === 403, `the store answered ${status}`);
        // "status" reads no store after the tokens were ended. An operator command makes a new token and
        // reads it: the store is there. "remove" ends that token too.
        must(/\be2e\b/.test(await manage(['tenant', 'list'])), 'the store does not show its tenant');
      });
    }
    const deleted = await step('remove', () => manage(['remove', '--delete-store']));
    await readBack();
    return removed && deleted;
  }

  // Before the "try": its "finally" removes what the record names.
  const held = () => { try { lstatSync(recordPath); return true; } catch (error) { return error.code !== 'ENOENT'; } };
  if (!teardownOnly && held()) {
    out('A record is in the work directory. Run with --teardown first. Nothing was touched.');
    return 2;
  }
  if (teardownOnly && !held()) {
    out('There is no record in the work directory. Nothing was removed.');
    return 2;
  }

  const mark = resolve(work, RUN_MARK);
  if (teardownOnly && !existsSync(mark)) {
    out('This harness did not make the record in the work directory. Nothing was removed.');
    return 2;
  }
  // A run that a signal or a kill ended can leave the lock of the record, and "remove" would stop there.
  if (teardownOnly && removeDeadLock(recordPath)) out('removed the lock of a command whose process is gone');
  if (!teardownOnly) {
    mkdirSync(work, { recursive: true });
    writeFileSync(mark, 'tests/management/e2e.mjs made record.json in this folder\n');
  }

  // Read before the run, so that a change during the run does not change the report.
  const from = revision(fileURLToPath(root));
  let clean = false;
  try {
    if (!teardownOnly && packages) {
      apart = temporary('pf-package-');
      for (const folder of ['prefix', 'home', 'cache']) mkdirSync(apart + '/' + folder);
      installed = install_(packages.from);
    }
    if (!teardownOnly) await run();
  } catch (error) {
    if (error.message !== 'stopped') out('the run stopped: ' + redact(error.message, known()));
    results.set('the run', { status: 'FAIL', why: 'it stopped early' });
  } finally {
    try {
      clean = await teardown();
      // With no record there is nothing to mark. A hosted "remove" keeps the record, and the mark with it.
      if (!held()) rmSync(mark, { force: true });
    }
    finally { if (apart) removeTemporary(apart); }
  }

  // The report: no secret, account id or test host name.
  const version = JSON.parse(readFileSync(new URL('package.json', root), 'utf8')).version;
  out(`provider ${provider}; package ${version}; deno ${Deno.version.deno}`);
  out(`revision ${from}`);
  if (packages) {
    out('the command and the local service are from the npm package of this revision, then from a second package ' +
      `with other bundle digests (cloudflare ${packages.digests.from.cloudflare['service.mjs'].slice(0, 12)} to ` +
      `${packages.digests.to.cloudflare['service.mjs'].slice(0, 12)})`);
  }
  const allowed = notApplicable(provider);
  if (!packages) for (const name of UPGRADE_STEPS) allowed[name] = 'this run was given no packages';
  let failed = 0, missing = 0;
  for (const name of [...STEPS, ...(results.has('the run') ? ['the run'] : [])]) {
    const result = results.get(name);
    if (!result) {
      if (!allowed[name]) missing++;
      out(`not run  ${name}${allowed[name] ? ' (' + allowed[name] + ')' : ''}`);
      continue;
    }
    if (result.status === 'FAIL') failed++;
    if (result.status === 'not run') missing++;
    out(`${result.status.padEnd(7)}  ${name}${result.why ? ' (' + result.why + ')' : ''}`);
  }
  if (hosted) out(`replies that the service did not send, during a wait: ${foreign}`);
  if (hosted) out(`replies of the version from before a change, during a wait: ${older}`);
  // The reader opens a new socket for each read, so one socket for each read is how it is built, not a
  // result. The local ports are counted from the sockets. A port can come back later.
  if (hosted) out(`quiet waits that ended as good: ${waited.waits}, with ${waited.reads} reads, each through a ` +
    `new socket by construction; different local ports: ${portCount(waited.ports)}`);
  out(`limits: a challenge lives ${CHALLENGE_LIFE / 1000} seconds, at most 5 open for one operation`);
  out('commands:\n  ' + [...new Set(commands)].join('\n  '));
  if (!clean) {
    failed++;
    out('teardown is NOT complete. Run again with --teardown and the same --work.');
    // Only a person can say what became of a create that got no answer.
    for (const { kind } of unknownSteps(record() ?? { steps: {} })) {
      out(`The step "${kind}" was sent and has no id, and this harness cannot answer it. Look in the provider dashboard, ` +
        `then run by hand, where DIR is the --work folder: node bin/pagefeather.mjs manage remove --provider ${provider} ` +
        `--record DIR/record.json --resolve-step ${kind}=ID (it was made) or --abandon-step ${kind} (it was not).`);
    }
  }
  out(`${failed} failed, ${missing} not run that had to run`);
  return failed ? 1 : missing && !teardownOnly ? 3 : 0;
}

if (import.meta.main) {
  const options = { teardownOnly: false };
  const names = { '--provider': 'provider', '--work': 'work', '--origin': 'origin', '--port': 'port' };
  for (let index = 0; index < Deno.args.length; index++) {
    const flag = Deno.args[index];
    if (flag === '--teardown') { options.teardownOnly = true; continue; }
    const value = Deno.args[++index];
    if (!Object.hasOwn(names, flag) || value === undefined) {
      console.error('usage: e2e.mjs --provider local|cloudflare|bunny --work DIR [--origin URL] [--port N] [--teardown]');
      Deno.exit(2);
    }
    options[names[flag]] = flag === '--port' ? Number(value) : value;
  }
  if (!['local', 'cloudflare', 'bunny'].includes(options.provider) || !options.work) {
    console.error('--provider and --work are required');
    Deno.exit(2);
  }
  // A signal ends the run at once, with no teardown. The record stays; the temporary folders do not.
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', 129]]) {
    Deno.addSignalListener(signal, () => {
      endNow();
      console.error('stopped by a signal. If a record is in the work directory, run with --teardown. ' +
        'It removes record.json.lock when the process of this machine that made it is gone.');
      Deno.exit(code);
    });
  }
  if (options.teardownOnly) Deno.exit(await runE2e(options));
  const built = temporary('pf-build-');
  let code = 1;
  try { code = await runE2e({ ...options, packages: buildPackages(built) }); }
  catch (error) {
    // As a FAIL reason: a child can print a path, and a path holds the user name.
    const env = Deno.env.toObject();
    console.error('the run stopped: ' + redact(error.message, [env.CLOUDFLARE_ACCOUNT_ID, env.CLOUDFLARE_API_TOKEN,
      env.BUNNYNET_API_KEY, built, homedir(), userInfo().username]));
  }
  finally { removeTemporary(built); }
  Deno.exit(code);
}
