// Build the service bundle of each host and pin its digest.
//   deno run -A management/bundle/build.mjs          writes dist/ and manifest.json
// The bundler is the one inside this Deno version, so the version is part of the pin.
// --minify also removes the source path comments, which differ between machines.
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { bundleFiles, distDirectory, sha256 } from './verify.mjs';

export const DENO_VERSION = '2.9.9';

const root = fileURLToPath(new URL('../../', import.meta.url));
const entries = {
  local: { platform: 'deno', 'service.mjs': 'management/serve.mjs', 'node-runner.mjs': 'management/node-runner.mjs' },
  cloudflare: { platform: 'browser', 'service.mjs': 'management/hosts/cloudflare.mjs' },
  bunny: { platform: 'browser', 'service.mjs': 'management/hosts/bunny-main.mjs' },
};

async function bundle(entry, platform, out) {
  const result = await new Deno.Command(Deno.execPath(), {
    cwd: root,
    args: ['bundle', '--config=management/bundle/deno.json', '--frozen', '--minify', '--platform=' + platform, entry, '-o', out],
    env: { DENO_NO_PACKAGE_JSON: '1' },
  }).output();
  if (!result.success) throw new Error('Bundle failed: ' + entry + '\n' + new TextDecoder().decode(result.stderr));
  return sha256(await readFile(out));
}

// Builds every file at the same time and returns the manifest.
export async function build(directory) {
  if (Deno.version.deno !== DENO_VERSION) throw new Error('Build the bundles with Deno ' + DENO_VERSION);
  const hosts = await Promise.all(Object.entries(bundleFiles).map(async ([host, names]) => {
    const files = await Promise.all(names.map(async name => [name,
      await bundle(entries[host][name], entries[host].platform, resolve(directory, host, name))]));
    return [host, Object.fromEntries(files)];
  }));
  return { schema: 1, bundler: 'deno ' + DENO_VERSION, hosts: Object.fromEntries(hosts) };
}

if (import.meta.main) {
  const manifest = await build(distDirectory);
  await writeFile(join(distDirectory, '..', 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify(manifest, null, 2));
}
