// A CLI package made for tests of the command table. The fixture CLI counts its
// starts, records the names of its environment and prints the reply that the test set.
import { join } from 'node:path';

const cli = `
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = join(import.meta.dirname, '..'), path = name => join(dir, name);
const args = process.argv.slice(2), name = args[2];
appendFileSync(path('starts'), process.pid + ' ' + args.join(' ') + '\\n');
writeFileSync(path('env'), JSON.stringify({ names: Object.keys(process.env).sort(), cwd: process.cwd(),
  values: Object.values(process.env) }));
writeFileSync(path('token'), String(process.env.CLOUDFLARE_API_TOKEN));
const deadline = Date.now() + 15000;
while (existsSync(path('hold')) && Date.now() < deadline) await new Promise(done => setTimeout(done, 10));
if (args[1] === 'status') {
  console.log(JSON.stringify({ schema: 1, command: 'site status', code: 0, ok: true, result: { output: [], report: { state: 'present' } }, error: null }));
} else {
  let reply = { schema: 1, command: 'site add', site: name, code: 0, ok: true, error: null, result: { output: [], report: {
    state: 'read-checks-passed', scope: 'worker', operation: 'add', writes: 'unverified',
    checks: [{ check: 'workers.dev subdomain', state: 'verified' }] } } };
  if (existsSync(path('reply.json'))) reply = JSON.parse(readFileSync(path('reply.json'), 'utf8'));
  if (existsSync(path('noise'))) process.stderr.write(readFileSync(path('noise'), 'utf8'));
  console.log(JSON.stringify(reply));
  process.exitCode = reply.code;
}
`;

// The metadata that says which command and mode are remote.
export const metadata = (add = { preflightExposure: 'remote-preflight' }) => ({ commands: [
  { id: 'site status', exposure: 'remote', capability: { variants: [{ edge: 'cloudflare', exposure: 'remote' }] } },
  { id: 'site add', exposure: 'local', capability: { variants: [{ edge: 'cloudflare', exposure: 'local', ...add }] } },
] });

export async function fixturePackage(dir, document = metadata()) {
  await Deno.mkdir(join(dir, 'deploy/provision'), { recursive: true });
  await Deno.mkdir(join(dir, 'bin'), { recursive: true });
  const write = (name, text) => Deno.writeTextFile(join(dir, name), text);
  await write('package.json', JSON.stringify({ name: 'pagefeather', version: '0.6.0', type: 'module', bin: { pagefeather: 'bin/pagefeather.mjs' } }));
  // A well-formed pin of its own (#4328). The digests name no real bundle.
  await write('deploy/provision/bundle-pin.json', JSON.stringify({ tag: 'v0.6.0', sha256: 'a'.repeat(64), sha256Wp: 'b'.repeat(64) }));
  await write('deploy/provision/grammar.mjs', "export const SITE_VERBS = ['status']; export const WRITE_VERBS = [];");
  await write('deploy/provision/cloudflare-edges.mjs', 'export const cloudflare = { verbs: { status: true } };');
  await write('deploy/provision/discovery.mjs', 'export async function metadataDocument() { return ' + JSON.stringify(document) + '; }');
  await write('bin/pagefeather.mjs', cli);
}

export async function nodePath() {
  const out = await new Deno.Command('node', { args: ['-p', 'process.execPath'] }).output();
  return new TextDecoder().decode(out.stdout).trim();
}
