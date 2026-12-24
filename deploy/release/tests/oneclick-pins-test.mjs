// #4553: the three download settings are all empty or all set, and come from one release.
// The last case reads the real wrangler.toml; when the settings are set it fetches the two sums
// files of that release, and a failed fetch fails the test.
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { checkAgainstSums, isNewer, pinState, pinsFromRelease, readPins, sumOf, tagCommit } from '../oneclick-pins.mjs';

let failed = 0;
let run = 0;
async function ok(name, fn) {
  run += 1;
  try { await fn(); console.log(`  ok   ${name}`); } catch (e) { failed += 1; console.log(`  FAIL ${name}: ${e.message}`); }
}

const hash = (b) => createHash('sha256').update(b).digest('hex');
function release(version, gitSha = 'c'.repeat(40)) {
  const manifest = Buffer.from(JSON.stringify({ version, gitSha, mainModule: 'index.js' }));
  const aManifest = Buffer.from(JSON.stringify({ version, gitSha, mainModule: 'index-a-lean.js' }));
  return { tag: `v${version}`, manifest, aManifest, sums: `${hash('x')}  index.js\n${hash(manifest)}  manifest.json\n`, aSums: `${hash(aManifest)}  a.manifest.json\n`, commit: gitSha };
}
const toml = (pins) => ['BUNDLE_VERSION', 'BUNDLE_MANIFEST_SHA256', 'A_BUNDLE_MANIFEST_SHA256'].map((k) => `${k} = "${pins[k] || ''}"\n`).join('');
const one = release('0.8.0');
const two = release('0.9.0');

await ok('a release gives all three, and they pass the check', () => {
  const pins = readPins(toml(pinsFromRelease(one)));
  assert(pinState(pins) === 'set' && pins.BUNDLE_VERSION === 'v0.8.0');
  checkAgainstSums(pins, one);
});
await ok('one or two settings set is refused', () => {
  const pins = pinsFromRelease(one);
  for (const k of Object.keys(pins)) assert.throws(() => pinState({ ...pins, [k]: '' }), /all three or none/);
  assert.throws(() => pinState({ BUNDLE_VERSION: 'v0.8.0', BUNDLE_MANIFEST_SHA256: '', A_BUNDLE_MANIFEST_SHA256: '' }), /all three or none/);
});
await ok('a hash from another release is refused, for each hash and for the version', () => {
  const pins = pinsFromRelease(one);
  const other = pinsFromRelease(two);
  for (const k of ['BUNDLE_MANIFEST_SHA256', 'A_BUNDLE_MANIFEST_SHA256']) assert.throws(() => checkAgainstSums({ ...pins, [k]: other[k] }, one), new RegExp(`^Error: ${k} is not`));
  assert.throws(() => checkAgainstSums({ ...pins, BUNDLE_VERSION: 'v0.9.0' }, two), /is not the manifest\.json/);
});
await ok('a release with a missing, changed or mixed file is refused', () => {
  assert.throws(() => pinsFromRelease({ ...one, aSums: '' }), /0 lines/);
  assert.throws(() => pinsFromRelease({ ...one, aManifest: two.aManifest }), /does not match its sums/);
  assert.throws(() => pinsFromRelease({ ...one, aManifest: two.aManifest, aSums: two.aSums }), /is for 0\.9\.0/);
  const rebuilt = release('0.8.0', 'd'.repeat(40));
  assert.throws(() => pinsFromRelease({ ...one, aManifest: rebuilt.aManifest, aSums: rebuilt.aSums }), /not from one commit/);
  assert.throws(() => sumOf(one.sums + one.sums, 'manifest.json'), /2 lines/);
});
await ok('a moved tag is refused, and an annotated tag is peeled', () => {
  assert.throws(() => pinsFromRelease({ ...one, commit: 'd'.repeat(40) }), /not from the commit/);
  const object = 'e'.repeat(40);
  assert(tagCommit(`${one.commit}\trefs/tags/v0.8.0\n`, 'v0.8.0') === one.commit);
  assert(tagCommit(`${object}\trefs/tags/v0.8.0\n${one.commit}\trefs/tags/v0.8.0^{}\n`, 'v0.8.0') === one.commit);
  assert.throws(() => tagCommit('', 'v0.8.0'), /has no commit/);
  assert.throws(() => tagCommit(`${object}\trefs/tags/v0.8.01\n`, 'v0.8.0'), /has no commit/);
});
await ok('only a newer release is work', () => {
  const at = toml(pinsFromRelease(one));
  assert(isNewer('v0.8.0', toml({})) && isNewer('v0.9.0', at) && !isNewer('v0.8.0', at) && !isNewer('v0.7.9', at));
});

await ok('deploy/oneclick/wrangler.toml: all empty, or all set from one release', async () => {
  const pins = readPins(readFileSync(new URL('../../oneclick/wrangler.toml', import.meta.url), 'utf8'));
  if (pinState(pins) === 'empty') return;
  const get = async (name) => {
    const url = `https://github.com/skyphusion-labs/pagefeather/releases/download/${pins.BUNDLE_VERSION}/${name}`;
    const res = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(30000) });
    assert(res.ok, `${url}: HTTP ${res.status}`);
    return res.text();
  };
  checkAgainstSums(pins, { sums: await get('SHA256SUMS'), aSums: await get('a.SHA256SUMS') });
});

console.log(`cases_run=${run} failed=${failed}`);
process.exit(failed ? 1 : 0);
