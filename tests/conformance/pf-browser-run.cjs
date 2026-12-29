// PF_BROWSER=browser-run (#759 harness, Conrad 2026-11-20): run the upstream Playwright suites on Cloudflare Browser
// Run (hosted Chromium over CDP) instead of a local browser. Loaded with NODE_OPTIONS=--require into the Playwright
// runner and every worker. It replaces BrowserType.launch for chromium with connectOverCDP; firefox and webkit are
// refused (Browser Run is Chromium only). The token is read from PF_BROWSER_RUN_TOKEN_FILE and never printed.
// It also makes every new context report navigator.deviceMemory = 8 (#3661; see DEVICE_MEMORY_SCRIPT), and makes
// page.waitForEvent('popup') wait for the popup's domcontentloaded before it returns the popup (#4941).
// Each worker prints one line to stderr: "@event browser-run {...}" with the remote browser version.
'use strict';
if (process.env.PF_BROWSER === 'browser-run') {
	const fs = require('fs');
	const path = require('path');
	const account = process.env.PF_BROWSER_RUN_ACCOUNT || '';
	const tokenFile = process.env.PF_BROWSER_RUN_TOKEN_FILE || '';
	if (!/^[0-9a-f]{32}$/.test(account)) throw new Error('pf-browser-run: PF_BROWSER_RUN_ACCOUNT is not a 32-hex account id');
	let token = '';
	try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch (e) { throw new Error('pf-browser-run: cannot read PF_BROWSER_RUN_TOKEN_FILE'); }
	if (!token) throw new Error('pf-browser-run: the token file is empty');
	const DEVICE_MEMORY_SCRIPT = 'Object.defineProperty(Navigator.prototype, "deviceMemory", { get: () => 8, configurable: true });';
	// #4941: on Browser Run a popup whose page is still loading has a document with no location, and
	// expect(popup).toHaveURL fails ("Cannot read properties of null (reading 'href')"). The limit is the suites' own
	// action timeout outside CI (10 s): a page that hangs adds 10 s and then fails by the test's own check, well
	// inside the test timeout of the suites (100 s and 120 s).
	const POPUP_LIMIT_MS = 10000;
	// All pages of one playwright-core copy share one class, so one patch of it covers popups of popups too.
	const patched = new WeakSet();
	const waitForPopupLoad = (page) => {
		const proto = Object.getPrototypeOf(page);
		if (patched.has(proto)) return;
		patched.add(proto);
		const waitForEvent = proto.waitForEvent;
		proto.waitForEvent = function (event, ...rest) {
			const waiting = waitForEvent.call(this, event, ...rest);
			if (event !== 'popup') return waiting;
			return waiting.then(async (popup) => {
				// Closed, or still loading at the limit: the test gets the popup, and its own checks decide.
				try { await popup.waitForLoadState('domcontentloaded', { timeout: POPUP_LIMIT_MS }); } catch (e) { /* see above */ }
				return popup;
			});
		};
	};
	const keepAlive = Number(process.env.PF_BROWSER_RUN_KEEPALIVE_MS || 600000);
	const ws = process.env.PF_BROWSER_RUN_WS ||
		'wss://api.cloudflare.com/client/v4/accounts/' + account + '/browser-run/devtools/browser?keep_alive=' + keepAlive;
	// Patch every playwright-core copy the suite can load (the runner resolves it from its own node_modules).
	// The test runner loads playwright-core through @playwright/test -> playwright, which under pnpm can be a different
	// copy than the one at the top of node_modules: patch each copy reachable from those packages too.
	const roots = [process.cwd()];
	for (const pkg of ['@playwright/test/package.json', 'playwright/package.json']) {
		try { roots.push(path.dirname(require.resolve(pkg, { paths: [process.cwd()] }))); } catch (e) { /* not installed here */ }
	}
	try { roots.push(path.dirname(require.resolve('playwright/package.json', { paths: [roots[1] || process.cwd()] }))); } catch (e) { /* none */ }
	const seen = new Set();
	for (const root of roots) {
		let core;
		try { core = require(require.resolve('playwright-core', { paths: [root] })); } catch (e) { continue; }
		const proto = Object.getPrototypeOf(core.chromium);
		if (seen.has(proto)) continue;
		seen.add(proto);
		const launch = proto.launch;
		proto.launch = async function (options) {
			if (this.name() !== 'chromium') throw new Error('pf-browser-run: Browser Run is Chromium only; ' + this.name() + ' refused');
			const browser = await this.connectOverCDP(ws, { headers: { Authorization: 'Bearer ' + token }, timeout: (options && options.timeout) || 60000 });
			// connectOverCDP cannot apply launch options (headless, channel, args, env, ...): the remote browser is already
			// running. Name each one the suite passed, so a spec that depends on a launch flag leaves a trace. Keys only,
			// plus the args values (flags, never secrets); env values are never printed.
			const dropped = Object.keys(options || {}).filter((k) => k !== 'timeout' && options[k] !== undefined).sort();
			const args = Array.isArray(options && options.args) ? options.args.map(String) : [];
			process.stderr.write('@event browser-run ' + JSON.stringify({ pid: process.pid, version: browser.version(), endpoint: ws.replace(/accounts\/[0-9a-f]+/, 'accounts/<account>'), dropped_launch_options: dropped, dropped_args: args }) + '\n');
			// Browser Run reports navigator.deviceMemory = 2. WordPress 7.2 (upload-media.js:634, at 7.2.0) turns the
			// client-side media pipeline off at <= 2, so the specs would test the classic uploader instead (#3661). Every new
			// context reports 8, the value of a local browser on a 7 GB runner. The browser reports a capability it lacks;
			// the server under test is unchanged. docs/engineering/conformance.md says so.
			if (typeof browser.newContext === 'function') {
				const newContext = browser.newContext.bind(browser);
				browser.newContext = async function (...args) {
					const context = await newContext(...args);
					await context.addInitScript(DEVICE_MEMORY_SCRIPT);
					// browser.newPage() of the Playwright client also makes its page here.
					if (typeof context.newPage === 'function') {
						const newPage = context.newPage.bind(context);
						context.newPage = async function (...args) {
							const page = await newPage(...args);
							waitForPopupLoad(page);
							return page;
						};
					}
					return context;
				};
				process.stderr.write('@event browser_override ' + JSON.stringify({ deviceMemory: 8, reason: 'wp upload-media.js:634 gate' }) + '\n');
				process.stderr.write('@event browser_override ' + JSON.stringify({ popupWaitsFor: 'domcontentloaded', limitMs: POPUP_LIMIT_MS, reason: 'pagefeather#4941: a loading popup has no location on Browser Run' }) + '\n');
			}
			return browser;
		};
		proto.launch.pfOriginal = launch;
	}
	if (!seen.size) throw new Error('pf-browser-run: playwright-core not found from ' + process.cwd());
}
