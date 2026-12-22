// What an npm user gets (#3866): the packed file holds the bundles, the manifest and the local
// service, and they work from there without this checkout.
import assert from 'node:assert/strict';
import { bundleFiles } from './bundle/verify.mjs';

const root = new URL('..', import.meta.url).pathname;

async function run(command, args, cwd) {
  const done = await new Deno.Command(command, { args, cwd }).output();
  assert.equal(done.code, 0, new TextDecoder().decode(done.stderr));
  return new TextDecoder().decode(done.stdout);
}

Deno.test('the packed file holds verified bundles, the manifest and the local service', async () => {
  const directory = await Deno.makeTempDir();
  try {
    const [{ filename }] = JSON.parse(await run('npm', ['pack', '--json', '--ignore-scripts',
      '--pack-destination', directory], root));
    await run('tar', ['-xzf', filename], directory);
    const packed = directory + '/package/management/';
    await Deno.stat(packed + 'serve.mjs');
    await Deno.stat(packed + 'bundle/manifest.json');
    // Node, as an npm user runs it: every bundle verifies, and the local service imports whole.
    const script = `
      const { verifyBundle } = await import('./bundle/verify.mjs');
      for (const host of ${JSON.stringify(Object.keys(bundleFiles))}) await verifyBundle(host);
      await import('./hosts/local.mjs');
      await import('./install/command.mjs');
      console.log('verified');`;
    assert.equal(await run('node', ['--input-type=module', '-e', script], packed), 'verified\n');
  } finally {
    await Deno.remove(directory, { recursive: true });
  }
});
