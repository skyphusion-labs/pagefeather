// The bundle check of N14. It runs before the first provider call. It uses only Node built-in modules.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const bundleFiles = Object.freeze({
  local: Object.freeze(['service.mjs', 'node-runner.mjs']),
  cloudflare: Object.freeze(['service.mjs']),
  bunny: Object.freeze(['service.mjs']),
});

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
// The build output. It is not in git and not in the npm package.
export const distDirectory = join(fileURLToPath(new URL('.', import.meta.url)), 'dist');

export const readManifest = async () =>
  JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8'));

// The names must be the same, one by one. Joined text would let one name stand for two.
function sameNames(found, wanted) {
  const [left, right] = [[...found].sort(), [...wanted].sort()];
  return left.length === right.length && right.every((name, index) => name === left[index]);
}

// Returns the verified bytes. A caller uploads these bytes and does not read the files again.
// The pinned manifest is always the committed one. A caller cannot replace it.
export async function verifyBundle(host, { directory = distDirectory } = {}) {
  const refuse = () => { throw new Error('bundle_digest_mismatch'); };
  if (!Object.hasOwn(bundleFiles, host)) refuse();
  const files = {};
  try {
    const pinned = (await readManifest()).hosts[host];
    if (!sameNames(Object.keys(pinned), bundleFiles[host])) refuse();
    for (const name of bundleFiles[host]) {
      const bytes = await readFile(join(directory, host, name));
      if (sha256(bytes) !== pinned[name]) refuse();
      files[name] = bytes;
    }
  } catch {
    refuse();
  }
  return files;
}

// Read-back: compare what the provider returns with the verified bytes. Every failure has one code.
export function verifyDeployed(files, deployed) {
  const refuse = () => { throw new Error('deployed_digest_mismatch'); };
  try {
    const names = Object.keys(files);
    if (!sameNames(Object.keys(deployed), names)) refuse();
    for (const name of names) {
      const value = deployed[name];
      if (typeof value !== 'string' && !(value instanceof Uint8Array)) refuse();
      if (sha256(value) !== sha256(files[name])) refuse();
    }
  } catch {
    refuse();
  }
}
