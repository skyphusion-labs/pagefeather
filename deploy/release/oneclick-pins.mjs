#!/usr/bin/env node
// The three download settings of the one-click site manager (#4553), in deploy/oneclick/wrangler.toml.
// They come from ONE release, after its assets are published, and are all empty or all set.
// .github/workflows/oneclick-pins.yml runs `plan`; oneclick_pins_pr.py opens the pull request.
//
//   oneclick-pins.mjs plan <dir> <vX.Y.Z> <wrangler.toml>
//     <dir> holds manifest.json, a.manifest.json, SHA256SUMS and a.SHA256SUMS of that release, and
//     refs.txt, the `git ls-remote` lines of the tag.
//     Prints work=, manifest= and a_manifest= lines. work=no unless the release is newer.
//   oneclick-pins.mjs require <wrangler.toml>
//     exit 1 unless all three are set (the deploy of our own site manager).
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const KEYS = ['BUNDLE_VERSION', 'BUNDLE_MANIFEST_SHA256', 'A_BUNDLE_MANIFEST_SHA256'];
const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const line = (key) => new RegExp(`^${key} = "([^"\\n]*)"$`, 'gm');

export function readPins(toml) {
  const pins = {};
  for (const key of KEYS) {
    const found = [...toml.matchAll(line(key))];
    if (found.length !== 1) throw new Error(`${key}: ${found.length} lines in wrangler.toml, expected 1`);
    pins[key] = found[0][1];
  }
  return pins;
}

// The one line for `name` in a sha256sum file.
export function sumOf(sums, name) {
  const found = sums.split('\n').map((l) => /^([0-9a-f]{64}) [ *](.+)$/.exec(l)).filter((m) => m && m[2] === name);
  if (found.length !== 1) throw new Error(`${name}: ${found.length} lines in the sums file, expected 1`);
  return found[0][1];
}

// 'empty' or 'set'; anything between, or malformed, throws.
export function pinState(pins) {
  const set = KEYS.filter((k) => pins[k] !== '');
  if (!set.length) return 'empty';
  if (set.length !== KEYS.length) throw new Error(`set all three or none: ${KEYS.filter((k) => !set.includes(k)).join(', ')} is empty`);
  if (!TAG_RE.test(pins.BUNDLE_VERSION)) throw new Error(`BUNDLE_VERSION ${pins.BUNDLE_VERSION} is not vX.Y.Z`);
  for (const k of KEYS.slice(1)) if (!SHA_RE.test(pins[k])) throw new Error(`${k} is not a SHA-256`);
  return 'set';
}

// The two hashes must be the ones in the sums files of the release BUNDLE_VERSION names.
export function checkAgainstSums(pins, { sums, aSums }) {
  for (const [key, text, name] of [['BUNDLE_MANIFEST_SHA256', sums, 'manifest.json'], ['A_BUNDLE_MANIFEST_SHA256', aSums, 'a.manifest.json']]) {
    const want = sumOf(text, name);
    if (pins[key] !== want) throw new Error(`${key} is not the ${name} of ${pins.BUNDLE_VERSION} (release: ${want})`);
  }
}

// The commit the tag points to now, from `git ls-remote origin refs/tags/T 'refs/tags/T^{}'`.
// The peeled line (an annotated tag) wins over the tag object.
export function tagCommit(refs, tag) {
  const at = new Map(refs.split('\n').filter(Boolean).map((l) => { const [sha, ref] = l.split('\t'); return [ref, sha]; }));
  const sha = at.get(`refs/tags/${tag}^{}`) || at.get(`refs/tags/${tag}`);
  if (!/^[0-9a-f]{40}$/.test(sha || '')) throw new Error(`tag ${tag} has no commit`);
  return sha;
}

export function pinsFromRelease({ tag, manifest, aManifest, sums, aSums, commit }) {
  if (!TAG_RE.test(tag)) throw new Error(`tag ${tag} is not vX.Y.Z`);
  const hashes = [];
  const builds = [];
  for (const [name, bytes, text] of [['manifest.json', manifest, sums], ['a.manifest.json', aManifest, aSums]]) {
    const got = createHash('sha256').update(bytes).digest('hex');
    if (got !== sumOf(text, name)) throw new Error(`${name} does not match its sums file`);
    const m = JSON.parse(bytes.toString('utf8'));
    if (m.version !== tag.slice(1)) throw new Error(`${name} is for ${m.version}, not ${tag}`);
    hashes.push(got);
    builds.push(m.gitSha);
  }
  if (!builds[0] || builds[0] !== builds[1]) throw new Error('the two manifests are not from one commit');
  if (builds[0] !== commit) throw new Error(`the manifests are not from the commit ${tag} points to`);
  return { BUNDLE_VERSION: tag, BUNDLE_MANIFEST_SHA256: hashes[0], A_BUNDLE_MANIFEST_SHA256: hashes[1] };
}

const order = (tag) => TAG_RE.exec(tag).slice(1).map(Number);
export function isOlder(tag, than) {
  const a = order(tag); const b = order(than);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

// A patch release on an older line never moves the settings back, and the same release again is no work.
export function isNewer(tag, toml) {
  const now = readPins(toml);
  return pinState(now) === 'empty' || isOlder(now.BUNDLE_VERSION, tag);
}

function main([cmd, ...args]) {
  if (cmd === 'plan' && args.length === 3) {
    const [dir, tag, file] = args;
    const read = (n) => readFileSync(join(dir, n));
    const pins = pinsFromRelease({ tag, manifest: read('manifest.json'), aManifest: read('a.manifest.json'), sums: read('SHA256SUMS').toString(), aSums: read('a.SHA256SUMS').toString(), commit: tagCommit(read('refs.txt').toString(), tag) });
    const work = isNewer(tag, readFileSync(file, 'utf8'));
    if (!work) console.error(`oneclick-pins: ${tag} is not newer than the pinned release; nothing to do`);
    console.log(`work=${work ? 'yes' : 'no'}\nmanifest=${pins.BUNDLE_MANIFEST_SHA256}\na_manifest=${pins.A_BUNDLE_MANIFEST_SHA256}`);
  } else if (cmd === 'require' && args.length === 1) {
    if (pinState(readPins(readFileSync(args[0], 'utf8'))) !== 'set') throw new Error('the three download settings are empty; merge the release pin pull request first');
    console.log('the three download settings are set');
  } else {
    throw new Error('usage: oneclick-pins.mjs plan <dir> <vX.Y.Z> <wrangler.toml> | require <wrangler.toml>');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(process.argv.slice(2)); } catch (e) { console.error(`oneclick-pins: ${e.message}`); process.exit(1); }
}
