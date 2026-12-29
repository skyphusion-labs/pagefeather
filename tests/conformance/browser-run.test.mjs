// PF_BROWSER=browser-run (pf-browser-run.cjs): against a stub playwright-core, no network. chromium.launch becomes
// connectOverCDP to the account's Browser Run endpoint with the Bearer token; the token never reaches stdout or
// stderr; firefox and webkit are refused; a missing account or token file stops before any connect.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const PRELOAD = new URL('./pf-browser-run.cjs', import.meta.url).pathname;
const ACCOUNT = '0123456789abcdef0123456789abcdef';
const TOKEN = 'tok_SECRET_stub_value_1234567890';

function stubSite() {
	const d = mkdtempSync(join(tmpdir(), 'pf-br-'));
	mkdirSync(join(d, 'node_modules', 'playwright-core'), { recursive: true });
	writeFileSync(join(d, 'node_modules', 'playwright-core', 'index.js'), `
class BrowserType { constructor(n) { this._n = n; } name() { return this._n; }
  async launch() { return { version: () => 'LOCAL' }; }
  async connectOverCDP(ws, opts) { globalThis.__calls = (globalThis.__calls || []).concat([{ ws, auth: opts.headers.Authorization }]); return { version: () => '152.0.0.0', newContext: async () => ({ addInitScript: async (src) => { globalThis.__scripts = (globalThis.__scripts || []).concat([String(src)]); } }) }; } }
module.exports = { chromium: new BrowserType('chromium'), firefox: new BrowserType('firefox'), webkit: new BrowserType('webkit') };`);
	writeFileSync(join(d, 'tok'), TOKEN + '\n');
	writeFileSync(join(d, 'probe.cjs'), `
const pw = require('playwright-core');
(async () => {
  const b = await pw.chromium.launch({ headless: true, channel: 'chromium', args: ['--disable-web-security'], env: { SECRET_ENV: 'do-not-print' }, timeout: 30000 });
  const c = globalThis.__calls || [];
  let ff = 'launched';
  try { await pw.firefox.launch(); } catch (e) { ff = e.message; }
  if (typeof b.newContext === 'function') { await b.newContext(); await b.newContext(); }
  const scripts = globalThis.__scripts || [];
  console.log(JSON.stringify({ version: b.version(), calls: c.map((x) => ({ ws: x.ws, bearer: x.auth === 'Bearer ${TOKEN}' })), ff, scripts }));
})().catch((e) => { console.log(JSON.stringify({ error: e.message })); });`);
	return d;
}

function run(d, env, preload = PRELOAD) {
	return spawnSync(process.execPath, ['--require', preload, join(d, 'probe.cjs')], { cwd: d, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
}

test('browser-run: chromium.launch is connectOverCDP to the account endpoint, with the Bearer token', () => {
	const d = stubSite();
	const p = run(d, { PF_BROWSER: 'browser-run', PF_BROWSER_RUN_ACCOUNT: ACCOUNT, PF_BROWSER_RUN_TOKEN_FILE: join(d, 'tok') });
	const out = JSON.parse(p.stdout.trim());
	assert.equal(out.version, '152.0.0.0');
	assert.equal(out.calls.length, 1);
	assert.match(out.calls[0].ws, new RegExp('^wss://api\\.cloudflare\\.com/client/v4/accounts/' + ACCOUNT + '/browser-run/devtools/browser\\?keep_alive=600000$'));
	assert.equal(out.calls[0].bearer, true);
	assert.match(p.stderr, /@event browser-run .*"version":"152\.0\.0\.0"/);
	assert.match(p.stderr, /accounts\/<account>/);
	assert.match(p.stderr, /"dropped_launch_options":\["args","channel","env","headless"\]/, 'every launch option the suite passed is named (not timeout)');
	assert.match(p.stderr, /"dropped_args":\["--disable-web-security"\]/);
	assert.ok(!p.stderr.includes('do-not-print'), 'env values are never printed');
	assert.ok(!p.stdout.includes(TOKEN) && !p.stderr.includes(TOKEN), 'the token is never printed');
	assert.match(out.ff, /Chromium only; firefox refused/);
	rmSync(d, { recursive: true });
});

test('without PF_BROWSER the preload changes nothing (a local launch)', () => {
	const d = stubSite();
	const p = run(d, {});
	assert.equal(JSON.parse(p.stdout.trim()).version, 'LOCAL');
	rmSync(d, { recursive: true });
});

test('a missing account or token file stops before any connect', () => {
	const d = stubSite();
	const a = run(d, { PF_BROWSER: 'browser-run', PF_BROWSER_RUN_TOKEN_FILE: join(d, 'tok') });
	assert.notEqual(a.status, 0);
	assert.match(a.stderr, /PF_BROWSER_RUN_ACCOUNT is not a 32-hex account id/);
	const t = run(d, { PF_BROWSER: 'browser-run', PF_BROWSER_RUN_ACCOUNT: ACCOUNT, PF_BROWSER_RUN_TOKEN_FILE: join(d, 'none') });
	assert.notEqual(t.status, 0);
	assert.match(t.stderr, /cannot read PF_BROWSER_RUN_TOKEN_FILE/);
	rmSync(d, { recursive: true });
});

// #3661: Browser Run reports navigator.deviceMemory = 2, and wp upload-media.js:634 (7.2.0) then drops the client-side
// media pipeline. Every new context gets an init script that makes deviceMemory 8, and one @event names it.
const BR_ENV = (d) => ({ PF_BROWSER: 'browser-run', PF_BROWSER_RUN_ACCOUNT: ACCOUNT, PF_BROWSER_RUN_TOKEN_FILE: join(d, 'tok') });

function deviceMemoryOf(script) {
	// Run the init script against a fake Navigator, the way the page would.
	const Navigator = function () {};
	new Function('Object', 'Navigator', script)(Object, Navigator);
	return new Navigator().deviceMemory;
}

test('browser-run: every new context reports navigator.deviceMemory 8, and one event says so (#3661)', () => {
	const d = stubSite();
	const p = run(d, BR_ENV(d));
	const out = JSON.parse(p.stdout.trim());
	assert.equal(out.scripts.length, 2, 'both contexts got the init script');
	assert.equal(deviceMemoryOf(out.scripts[0]), 8);
	assert.match(p.stderr, /@event browser_override \{"deviceMemory":8,"reason":"wp upload-media\.js:634 gate"\}/);
	assert.equal((p.stderr.match(/@event browser_override \{"deviceMemory"/g) || []).length, 1, 'one event per launch');
	rmSync(d, { recursive: true });
});

test('a local launch gets no deviceMemory override (#3661)', () => {
	const d = stubSite();
	const p = run(d, {});
	assert.deepEqual(JSON.parse(p.stdout.trim()).scripts, []);
	assert.ok(!p.stderr.includes('browser_override'));
	rmSync(d, { recursive: true });
});

test('MUTANT: a preload without the override fails the check above (the guard can go red) (#3661)', () => {
	const d = stubSite();
	const src = readFileSync(PRELOAD, 'utf8');
	const cut = src.replace(/await context\.addInitScript\(DEVICE_MEMORY_SCRIPT\);/, '');
	assert.notEqual(cut, src, 'the mutant edit did not apply');
	const mutant = join(d, 'mutant-preload.cjs');
	writeFileSync(mutant, cut);
	const out = JSON.parse(run(d, BR_ENV(d), mutant).stdout.trim());
	assert.equal(out.scripts.length, 0, 'the mutant adds no init script, so the guard above would fail');
	rmSync(d, { recursive: true });
});

// #4941: on Browser Run a popup whose page is still loading has no location for expect(popup).toHaveURL, so
// page.waitForEvent('popup') waits for the popup's domcontentloaded first. The stub Page stands for Playwright's: all
// pages share one class, and browser.newPage() goes through this.newContext() as the Playwright client does.
function popupSite() {
	const d = stubSite();
	writeFileSync(join(d, 'node_modules', 'playwright-core', 'index.js'), `
class Page {
  constructor(how) { this.how = how || 'loads'; this.loaded = false; this.waits = []; }
  async waitForEvent(event, arg) { globalThis.__args.push(typeof arg === 'function' ? 'predicate' : JSON.stringify(arg) || 'none'); return globalThis.__next; }
  async waitForLoadState(state, opts) {
    this.waits.push([state, opts && opts.timeout]);
    await new Promise((r) => setTimeout(r, 5));
    if (this.how !== 'loads') throw new Error(this.how);
    this.loaded = true;
  }
}
globalThis.__args = [];
globalThis.__page = (how) => new Page(how);
class BrowserType { name() { return 'chromium'; }
  async launch() { return this.connectOverCDP(); }
  async connectOverCDP() { return { version: () => '152.0.0.0',
    newContext: async () => ({ addInitScript: async () => {}, newPage: async () => new Page() }),
    async newPage() { const c = await this.newContext(); return c.newPage(); } }; } }
module.exports = { chromium: new BrowserType() };`);
	writeFileSync(join(d, 'probe.cjs'), `
const pw = require('playwright-core');
(async () => {
  const b = await pw.chromium.launch();
  const context = await b.newContext();
  const out = {};
  const wait = async (key, opener, how, arg) => {
    globalThis.__next = globalThis.__page(how);
    const got = await (arg === undefined ? opener.waitForEvent('popup') : opener.waitForEvent('popup', arg));
    out[key] = { same: got === globalThis.__next, loaded: got.loaded, waits: got.waits };
    return got;
  };
  const first = await context.newPage();
  const popup = await wait('plain', first, 'loads');
  await wait('predicate', first, 'loads', () => true);
  await wait('options', first, 'loads', { timeout: 1234 });
  await wait('popupOfPopup', popup, 'loads');
  await wait('browserNewPage', await b.newPage(), 'loads');
  await wait('closed', first, 'Target page, context or browser has been closed');
  await wait('hung', first, 'Timeout 10000ms exceeded');
  globalThis.__next = globalThis.__page();
  const other = await first.waitForEvent('download');
  out.other = { loaded: other.loaded, waits: other.waits };
  out.args = globalThis.__args;
  console.log(JSON.stringify(out));
})().catch((e) => { console.log(JSON.stringify({ error: e.message })); });`);
	return d;
}

const WAITED = [['domcontentloaded', 10000]];

test('browser-run: a popup reaches the test after its domcontentloaded (#4941)', () => {
	const d = popupSite();
	const p = run(d, BR_ENV(d));
	const out = JSON.parse(p.stdout.trim());
	for (const key of ['plain', 'predicate', 'options', 'popupOfPopup', 'browserNewPage']) {
		assert.deepEqual(out[key], { same: true, loaded: true, waits: WAITED }, key);
	}
	assert.deepEqual(out.args, ['none', 'predicate', '{"timeout":1234}', 'none', 'none', 'none', 'none', 'none'], 'the arguments of the test reach Playwright unchanged');
	assert.deepEqual(out.other, { loaded: false, waits: [] }, 'another event is not touched');
	assert.equal((p.stderr.match(/@event browser_override \{"popupWaitsFor":"domcontentloaded","limitMs":10000/g) || []).length, 1, 'one event per launch');
	rmSync(d, { recursive: true });
});

test('browser-run: a popup that closes or is still loading at the limit still reaches the test (#4941)', () => {
	const d = popupSite();
	const out = JSON.parse(run(d, BR_ENV(d)).stdout.trim());
	for (const key of ['closed', 'hung']) assert.deepEqual(out[key], { same: true, loaded: false, waits: WAITED }, key);
	rmSync(d, { recursive: true });
});

test('a local launch does not wait for the popup (#4941)', () => {
	const d = popupSite();
	const p = run(d, {});
	const out = JSON.parse(p.stdout.trim());
	assert.deepEqual(out.plain, { same: true, loaded: false, waits: [] });
	assert.ok(!p.stderr.includes('browser_override'));
	rmSync(d, { recursive: true });
});
