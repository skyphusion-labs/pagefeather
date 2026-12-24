// A stand-in for the Cloudflare API and for the new site, for the `site add` tests (pagefeather#4326). No network.
// Two uses: require() it and call createFetch(state), or preload it into a child process (node --require) with
// PF_FIXTURE_STATE set. The preload keeps the provider state in that JSON file, so a second process sees what a
// killed one made. PF_KILL_AT=<kill point> kills the process with SIGKILL at that request, after the provider applied
// the write and before the reply. A point that ends in "-lost" kills before the provider applies it.
// For the records of an add (pagefeather#4350): PF_FS_KILL="<step> <record file name>" kills at a file step (create,
// partial, full, link, unlink). PF_LINK_ERROR="<code> <record>" fails the link of that record, PF_SYNC_ERROR="<code>
// <open|sync> <record>" fails the folder sync after it, PF_UNLINK_ERROR="<file name>" fails that removal,
// PF_WRITE_ERROR="<record>" fails its write with ENOSPC, and
// PF_ORDER_LOG=<file> lists the links, the folder syncs and the write requests in order.
// PF_FS_KILL="removed <file name>" kills after the removal of that file. For the credential files (pagefeather#4460):
// PF_SYNC_ERROR="<code> fsync <file>" fails the sync of that file before the upload record, "<code> sync credentials"
// fails the folder sync after it, and PF_ORDER_LOG names each such file sync. PF_RACE_CREATE="<file name>" and
// PF_RACE_LINK="<file name>" put a file at a name before this process makes it, as a second command does
// (pagefeather#4464). A temporary lock file is named without its process and random part.
'use strict';

const fs = require('node:fs');
const { basename } = require('node:path');

const API = 'https://api.cloudflare.com/client/v4';
const emptyState = () => ({ scripts: {}, reservations: {}, buckets: [], kvs: {}, assets: [], routes: [], installed: null, log: [] });

// Every request that is not a GET, and the word of the made list (MADE_STEPS) that covers it. null: no word covers it.
function stepOf(method, url) {
  const u = new URL(url);
  if (u.host !== 'api.cloudflare.com') return u.pathname === '/_install' || u.pathname === '/wp-login.php' || u.pathname === '/_ocversions' ? 'install' : null;
  const p = u.pathname.replace(/^\/client\/v4\/accounts\/[0-9a-f]{32}/, '');
  if (/^\/workers\/scripts\/pf-plancheck-[^/]+$/.test(p)) return 'probe';
  if (p === '/workers/workers') return 'reservation';
  if (p === '/r2/buckets') return 'bucket';
  if (p === '/storage/kv/namespaces') return 'kv';
  if (/\/assets-upload-session$/.test(p) || p === '/workers/assets/upload') return 'packs';
  if (/^\/workers\/scripts\/[^/]+\/subdomain$/.test(p)) return 'route';
  if (/^\/workers\/scripts\/[^/]+(\/settings)?$/.test(p)) return 'script';
  return null;
}

// The name of a request as a kill point.
function pointOf(method, url) {
  const step = stepOf(method, url);
  const path = new URL(url).pathname;
  if (method === 'GET') return 'read';
  if (step === 'packs') return path.endsWith('/assets-upload-session') ? 'packs-session' : 'packs-upload';
  if (step === 'probe') return method === 'PUT' ? 'probe' : 'probe-delete';
  return step;
}

const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (result) => reply(200, { success: true, errors: [], messages: [], result });
const bad = (status, code) => reply(status, { success: false, errors: [{ code, message: 'stand-in' }], result: null });

async function answer(state, url, init) {
  const u = new URL(url);
  const method = init.method || 'GET';
  const headers = init.headers || {};
  if (u.host !== 'api.cloudflare.com') {
    if (u.pathname === '/_install' && method === 'POST') {
      const already = state.installed !== null;
      state.installed ??= { password: headers['x-admin-password'], token: headers['x-spike-token'] };
      return reply(200, { out: JSON.stringify({ installed: already ? 'already' : true, user_id: 1 }) });
    }
    if (u.pathname === '/wp-login.php' && method === 'POST') {
      const right = new URLSearchParams(String(init.body)).get('pwd') === state.installed?.password;
      return right ? new Response('', { status: 302, headers: { 'set-cookie': 'wordpress_logged_in_x=y; path=/' } })
        : new Response('<div id="login_error">incorrect</div>', { status: 200 });
    }
    // pagefeather#4489: the three static files that the CLI reads back after the upload.
    const { staticResponse } = await import('../../deploy/provision/tests/static-fixture.mjs');
    return staticResponse(u.href) || new Response('not found', { status: 404 });
  }
  const p = u.pathname.replace(/^\/client\/v4\/accounts\/[0-9a-f]{32}/, '');
  if (p === '' && method === 'GET') return ok({ id: u.pathname.slice(-32) }); // the account read of --profile
  let m;
  if (p === '/workers/workers') {
    if (method === 'GET') return ok(Object.values(state.reservations));
    const { name, tags } = JSON.parse(init.body);
    if (state.reservations[name] || state.scripts[name]) return bad(409, 10040);
    state.reservations[name] = { name, tags, id: 'a'.repeat(32) };
    return ok(state.reservations[name]);
  }
  if (p === '/workers/scripts' && method === 'GET') {
    const want = /^([^:]+):yes$/.exec(u.searchParams.get('tags') || '');
    return ok(Object.entries(state.scripts).filter(([, s]) => !want || s.tags.includes(want[1])).map(([id]) => ({ id })));
  }
  if ((m = /^\/workers\/scripts\/([^/]+)\/settings$/.exec(p))) {
    const s = state.scripts[m[1]];
    if (!s) return bad(404, state.reservations[m[1]] ? 10222 : 10007);
    if (method === 'PATCH') s.tags = JSON.parse(await init.body.get('settings').text()).tags;
    return ok({ tags: s.tags, compatibility_date: '2026-01-01' });
  }
  if (/\/assets-upload-session$/.test(p)) {
    const { manifest } = JSON.parse(init.body);
    return ok({ jwt: 'SESSION-JWT', buckets: [Object.values(manifest).map((f) => f.hash)] });
  }
  if (p === '/workers/assets/upload') {
    for (const k of init.body.keys()) if (!state.assets.includes(k)) state.assets.push(k);
    return ok({ jwt: 'DONE-JWT' });
  }
  if ((m = /^\/workers\/scripts\/([^/]+)\/subdomain$/.exec(p))) {
    if (!state.routes.includes(m[1])) state.routes.push(m[1]);
    return ok({ enabled: true });
  }
  if ((m = /^\/workers\/scripts\/([^/]+)\/deployments$/.exec(p))) {
    return state.scripts[m[1]] ? ok({ deployments: [{ id: 'd1', created_on: '2026-12-11T00:00:00Z', versions: [{ version_id: 'v1', percentage: 100 }] }] }) : bad(404, 10007);
  }
  if ((m = /^\/workers\/scripts\/([^/]+)\/versions\/v1$/.exec(p))) return ok({ resources: { bindings: state.scripts[m[1]]?.bindings ?? [] } });
  if ((m = /^\/workers\/scripts\/([^/]+)$/.exec(p))) {
    const n = m[1];
    if (method === 'GET') return state.scripts[n] ? ok({ id: n }) : bad(404, 10007);
    if (method === 'DELETE') { delete state.scripts[n]; delete state.reservations[n]; return ok({}); }
    const meta = JSON.parse(await init.body.get('metadata').text());
    const secrets = Object.fromEntries((meta.bindings || []).filter((b) => b.type === 'secret_text').map((b) => [b.name, b.text]));
    state.scripts[n] = { tags: meta.tags || [], secrets, bindings: (meta.bindings || []).map((b) => (b.type === 'secret_text' ? { type: b.type, name: b.name } : b)) };
    return ok({ id: n });
  }
  if (p === '/workers/subdomain') return ok({ subdomain: 'acme' });
  if (p === '/r2/buckets' && method === 'POST') {
    const { name } = JSON.parse(init.body);
    if (state.buckets.includes(name)) return bad(409, 10004);
    state.buckets.push(name);
    return ok({ name });
  }
  if ((m = /^\/r2\/buckets\/([^/]+)$/.exec(p))) return state.buckets.includes(m[1]) ? ok({ name: m[1] }) : bad(404, 10006);
  if (p === '/storage/kv/namespaces') {
    if (method === 'GET') return ok(Object.entries(state.kvs).map(([id, title]) => ({ id, title })));
    const { title } = JSON.parse(init.body);
    if (Object.values(state.kvs).includes(title)) return bad(409, 10014);
    const id = 'kv'.padEnd(32, '0');
    state.kvs[id] = title;
    return ok({ id, title });
  }
  if (p === '/hyperdrive/configs/' + 'c'.repeat(32)) return ok({ id: 'c'.repeat(32), origin: { scheme: 'mysql', host: 'db.example.test' } });
  return bad(404, 7000);
}

function createFetch(state) {
  return async (url, init = {}) => {
    const method = init.method || 'GET';
    state.log.push(`${method} ${String(url).replace(API, '')}`);
    return answer(state, String(url), init);
  };
}

module.exports = { createFetch, emptyState, stepOf, pointOf };

const order = (line) => { if (process.env.PF_ORDER_LOG) fs.appendFileSync(process.env.PF_ORDER_LOG, `${line}\n`); };

// The record of an add that a path is, or is the temporary file of.
const recordOf = (p) => basename(String(p)).replace(/(\.\d+\.[0-9a-f]{12})?\.pagefeather-new$/, '');

function fileSteps() {
  const [step, record] = (process.env.PF_FS_KILL || '').split(' ');
  const { openSync, writeSync, writeFileSync, fsyncSync, linkSync, unlinkSync, fstatSync } = fs;
  const die = () => process.kill(process.pid, 'SIGKILL');
  const made = new Set(), linked = new Set();
  const folders = new Map(); // the folders that are open for a sync
  const [linkCode, linkRecord] = (process.env.PF_LINK_ERROR || '').split(' ');
  const [syncCode, syncCall, syncRecord] = (process.env.PF_SYNC_ERROR || '').split(' ');
  const fail = (code) => { throw Object.assign(new Error(code), { code }); };
  let last; // the record of the last link: the folder sync that follows is for it
  const folderSync = (call) => { if (syncCall === call && last === syncRecord) fail(syncCode); };
  const hit = (at, fd) => at === step && made.has(fd);
  const full = new Set(); // the files of the record that PF_WRITE_ERROR names
  const write = (fd) => { if (full.has(fd)) fail('ENOSPC'); };
  const half = (fd, text) => { writeSync(fd, String(text).slice(0, String(text).length >> 1)); die(); };
  const credentials = new Map(); // the files that the run opens again only to sync them
  const plant = (p) => writeFileSync(p, 'another command\n', { mode: 0o600 });
  fs.openSync = (p, flags, ...rest) => {
    const creates = flags === 'wx' || (typeof flags === 'number' && flags & fs.constants.O_CREAT);
    if (creates && basename(String(p)).replace(/\.\d+\.[0-9a-f]{12}(?=\.pagefeather-new$)/, '') === process.env.PF_RACE_CREATE) plant(p);
    const folder = flags === fs.constants.O_RDONLY && fs.existsSync(p) && fs.statSync(p).isDirectory();
    if (folder) folderSync('open');
    const fd = openSync(p, flags, ...rest);
    if (folder) folders.set(fd, String(p)); else folders.delete(fd);
    made.delete(fd);
    full.delete(fd);
    if (typeof flags === 'number' && flags & fs.constants.O_CREAT && recordOf(p) === process.env.PF_WRITE_ERROR) full.add(fd);
    if (typeof flags === 'number' && flags & fs.constants.O_CREAT && recordOf(p) === record) made.add(fd);
    credentials.delete(fd);
    if (typeof flags === 'number' && flags & fs.constants.O_WRONLY && flags & fs.constants.O_NONBLOCK) credentials.set(fd, basename(String(p)));
    if (hit('create', fd)) die();
    return fd;
  };
  fs.writeSync = (fd, text, ...rest) => (hit('partial', fd) ? half(fd, text) : writeSync(fd, text, ...rest));
  fs.writeFileSync = (fd, text, ...rest) => { write(fd); return hit('partial', fd) ? half(fd, text) : writeFileSync(fd, text, ...rest); };
  fs.fsyncSync = (fd) => {
    if (fstatSync(fd).isDirectory()) folderSync('sync');
    const credential = credentials.get(fd);
    if (credential !== undefined) {
      if (syncCall === 'fsync' && credential === syncRecord) fail(syncCode);
      last = 'credentials';
      order(`credential-synced ${credential}`);
    }
    fsyncSync(fd);
    // After the sync of a credential file the folder is named: it holds a credential file (pagefeather#4460).
    if (fstatSync(fd).isDirectory()) order(last === 'credentials' ? `folder-synced ${folders.get(fd)}` : 'folder-synced');
    if (hit('full', fd)) die();
  };
  fs.linkSync = (from, to) => {
    if (basename(String(to)) === linkRecord) { last = linkRecord; fail(linkCode); }
    if (basename(String(to)) === process.env.PF_RACE_LINK) plant(to);
    linkSync(from, to);
    last = basename(String(to));
    linked.add(String(from));
    order(`linked ${basename(String(to))}`);
    if (step === 'link' && basename(String(to)) === record) die();
  };
  fs.unlinkSync = (p) => {
    if (basename(String(p)) === process.env.PF_UNLINK_ERROR) fail('EPERM');
    unlinkSync(p);
    if (step === 'unlink' && linked.has(String(p)) && recordOf(p) === record) die();
    if (step === 'removed' && basename(String(p)) === record) die();
  };
  require('node:module').syncBuiltinESMExports();
}

// The preload half.
const file = process.env.PF_FIXTURE_STATE;
if (file) {
  const load = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : emptyState());
  const save = (state) => fs.writeFileSync(file, JSON.stringify(state));
  const deny = () => { fs.appendFileSync(file + '.network', 'attempt\n'); throw new Error('Network is disabled in this test'); };
  require('node:net').Socket.prototype.connect = deny;
  fileSteps();
  globalThis.fetch = async (url, init = {}) => {
    const state = load();
    const method = init.method || 'GET';
    const point = pointOf(method, String(url));
    // Each request that writes, for the test that asks for a kill case of each.
    if (process.env.PF_POINT_LOG && method !== 'GET') fs.appendFileSync(process.env.PF_POINT_LOG, `${point}\n`);
    if (method !== 'GET') order(point);
    const kill = () => { process.kill(process.pid, 'SIGKILL'); return new Promise(() => {}); };
    if (process.env.PF_KILL_AT === `${point}-lost`) return kill();
    const response = await createFetch(state)(url, init);
    save(state);
    return process.env.PF_KILL_AT === point ? kill() : response;
  };
}
