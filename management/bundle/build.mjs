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

// Builds every file and returns the manifest. With an empty Deno cache, deno bundle
// installs esbuild, and processes that do this at the same time disturb each other
// (#3942). So the first file is built alone, and the others at the same time after it.
export async function build(directory, bundleOne = bundle) {
  if (Deno.version.deno !== DENO_VERSION) throw new Error('Build the bundles with Deno ' + DENO_VERSION);
  const files = Object.entries(bundleFiles).flatMap(([host, names]) => names.map(name => [host, name]));
  const one = ([host, name]) => bundleOne(entries[host][name], entries[host].platform, resolve(directory, host, name));
  const digests = [await one(files[0])];
  digests.push(...await Promise.all(files.slice(1).map(one)));
  const hosts = {};
  files.forEach(([host, name], i) => { (hosts[host] ??= {})[name] = digests[i]; });
  return { schema: 1, bundler: 'deno ' + DENO_VERSION, hosts };
}

if (import.meta.main) {
  const manifest = await build(distDirectory);
  await writeFile(join(distDirectory, '..', 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify(manifest, null, 2));
}
