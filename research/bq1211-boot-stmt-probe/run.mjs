#!/usr/bin/env node
// bq1211 (#2202): the command. The lead runs it, once, with a short-lived per-run token. See README.md. All logic is in runner.mjs.
//   CF_API_TOKEN=... CF_ACCOUNT_ID=... BQ1211_DB_FILE=/path/mode-600-file node research/bq1211-boot-stmt-probe/run.mjs --out out/bq1211.csv
// Exit 0: sampled, torn down, every read-back 404. Exit 1: a failure or a read-back that is not 404 (read the TEARDOWN FAIL lines). Exit 2: refused.
import { readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { Refusal, ABORT_SIGNALS, parseArgs, parseDbFile, planCost, run, usage, TEST_ACCOUNT_PREFIX } from './runner.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const say = (s) => console.log(s);

async function main() {
	const args = parseArgs(process.argv.slice(2));
	if (args.help) { say(usage()); return 0; }
	const cost = planCost(args);
	say(`bq1211 plan: ${cost.cells} cells, ${cost.coldSamples} cold and ${cost.warmSamples} warm samples, ${cost.deploys} deploys, up to ${cost.requests} requests, up to ${cost.statementsMax} statements; caching off, Smart Placement off, placement ${args.placement}, the runner makes no database (the lead makes and deletes the per-run database bq1211p, README step 3)`);
	if (args.plan) return 0;
	const token = process.env.CF_API_TOKEN, acct = process.env.CF_ACCOUNT_ID, dbFile = process.env.BQ1211_DB_FILE;
	if (!token) throw new Refusal('CF_API_TOKEN is not set');
	if (!acct) throw new Refusal(`CF_ACCOUNT_ID is not set (the test account, ${TEST_ACCOUNT_PREFIX}...)`);
	if (!dbFile) throw new Refusal('BQ1211_DB_FILE is not set');
	const st = statSync(dbFile);
	if ((st.mode & 0o077) !== 0) throw new Refusal('BQ1211_DB_FILE must be mode 600 (no group or other access)');
	const db = parseDbFile(readFileSync(dbFile, 'utf8'));
	const ac = new AbortController();
	let hits = 0;
	for (const sig of ABORT_SIGNALS) process.on(sig, () => { hits++; say(`${sig}: stopping after this step, then tearing down${hits > 1 ? ' (a second signal does not skip the teardown)' : ''}`); ac.abort(); });
	const r = await run({
		token, acct, db, args, signal: ac.signal,
		fetchImpl: fetch, probeFetch: fetch, now: Date.now, log: say, randomBytes,
		sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)),
		readText: (p) => readFileSync(resolve(here, p), 'utf8'),
		writeFile: (p, text) => { mkdirSync(dirname(resolve(p)), { recursive: true }); writeFileSync(p, text, { mode: 0o600 }); say(`wrote ${p}`); },
	});
	say('Lead steps left (R1, R3): delete the PlanetScale probe password and read it back gone; delete the per-run PlanetScale database bq1211p (this removes bq1211_autoload) and read it back 404; delete the per-run Cloudflare token and read it back not active; read the account baseline after.');
	return r.code;
}

main().then((c) => { process.exitCode = c; }, (e) => {
	console.error(`${e && e.refusal ? 'REFUSED' : 'ERROR'}: ${e && e.message ? e.message : 'failed'}`);
	process.exitCode = e && e.refusal ? 2 : 1;
});
