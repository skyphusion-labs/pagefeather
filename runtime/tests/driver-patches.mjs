// The driver patches of build.sh, through the runner that build.sh calls (pagefeather#5277).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const runner = fileURLToPath(new URL('../php/apply-driver-patches.py', import.meta.url));
const folder = fileURLToPath(new URL('../php/driver-patches/', import.meta.url));
const call = (first, without) => {
	const r = spawnSync('python3', ['-I', runner, first, ...without.flatMap((name) => ['--without', name])], { encoding: 'utf8' });
	assert.equal(r.status, 0, r.stderr);
	return r.stdout;
};

// The names in the order in which they run.
export const patchNames = (without = []) => call('--list', without).split('\n').filter(Boolean);
export const applyPatches = (engine, without = []) => { call(engine, without); };
export function patchFile(name) {
	const file = readdirSync(folder).find((f) => f.replace(/^\d{5}-|\.py$/g, '') === name);
	assert.ok(file, 'no driver patch ' + name);
	return folder + file;
}
