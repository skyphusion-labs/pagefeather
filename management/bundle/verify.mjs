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
export const distDirectory = fileURLToPath(new URL('./dist', import.meta.url));

export const readManifest = async () =>
  JSON.parse(await readFile(new URL('./manifest.json', import.meta.url), 'utf8'));

// Returns the verified bytes. A caller uploads these bytes and does not read the files again.
export async function verifyBundle(host, { directory = distDirectory, manifest } = {}) {
  try {
    const pinned = (manifest ?? await readManifest()).hosts[host];
    const names = bundleFiles[host];
    if (Object.keys(pinned).sort().join() !== [...names].sort().join()) throw new Error();
    const files = {};
    for (const name of names) {
      const bytes = await readFile(join(directory, host, name));
      if (sha256(bytes) !== pinned[name]) throw new Error();
      files[name] = bytes;
    }
    return files;
  } catch {
    throw new Error('bundle_digest_mismatch');
  }
}

// Read-back: compare what the provider returns with the verified bytes.
export function verifyDeployed(files, deployed) {
  const names = Object.keys(files);
  if (!deployed || Object.keys(deployed).sort().join() !== [...names].sort().join() ||
      names.some(name => sha256(deployed[name]) !== sha256(files[name]))) {
    throw new Error('deployed_digest_mismatch');
  }
}
