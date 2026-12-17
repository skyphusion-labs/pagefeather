import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';

export const USAGE = `usage: pagefeather wasmer add <run-dir> --owner <account> --name <app> --admin-email <email>
                            --managed-mysql [--woocommerce] [--persistent-uploads] [--prepare-only]
       pagefeather wasmer resume <run-dir>
       pagefeather wasmer check <run-dir> [--diagnose]
       pagefeather wasmer remove <run-dir> --confirm <owner/app> --discard-database [--discard-uploads]

Experimental private WordPress on Wasmer Edge in Roubaix.
Managed MySQL requires TLS with certificate-chain verification disabled.
Requires Wasmer CLI 7.6 or later, Python 3, curl and tar on macOS or Linux.
Set WASMER_TOKEN in the environment. Keep the private run directory for later commands.`;

const OPTIONS = {
  add: {
    owner: { type: 'string' },
    name: { type: 'string' },
    'admin-email': { type: 'string' },
    'managed-mysql': { type: 'boolean' },
    woocommerce: { type: 'boolean' },
    'persistent-uploads': { type: 'boolean' },
    'prepare-only': { type: 'boolean' },
  },
  resume: {},
  check: { diagnose: { type: 'boolean' } },
  remove: {
    confirm: { type: 'string' },
    'discard-database': { type: 'boolean' },
    'discard-uploads': { type: 'boolean' },
  },
};
const TOOL_ENV = [
  'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'WASMER_DIR', 'WASMER_CACHE_DIR', 'HTTPS_PROXY', 'NO_PROXY', 'https_proxy', 'no_proxy',
];
const ASSET = 'wasix.operator.tar.gz';
const MAX_ASSET_BYTES = 128 * 1024 * 1024;
const RELEASE = 'https://github.com/skyphusion-labs/pagefeather/releases/download';

function refuse(message) {
  throw Object.assign(new Error(message), { exitCode: 2 });
}

function runTool(name, args, cwd, env, io) {
  return new Promise((done, reject) => {
    const child = spawn(name, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    createInterface({ input: child.stdout }).on('line', io.out);
    createInterface({ input: child.stderr }).on('line', io.err);
    child.once('error', (error) => reject(error.code === 'ENOENT'
      ? new Error(`Wasmer deployment requires ${name} on PATH.`) : error));
    child.once('close', (code) => done(code ?? 1));
  });
}

async function downloadOperator(tag, digest, archive) {
  const response = await fetch(`${RELEASE}/${tag}/${ASSET}`, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`Could not download the Wasmer operator for ${tag} (HTTP ${response.status}).`);
  }
  const hash = createHash('sha256');
  let size = 0;
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > MAX_ASSET_BYTES) {
        callback(new Error('The Wasmer operator download exceeded 128 MiB.'));
        return;
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  }), createWriteStream(archive, { flags: 'wx', mode: 0o600 }));
  if (hash.digest('hex') !== digest) throw new Error('The Wasmer operator download failed its SHA-256 check.');
}

export async function main([verb, ...args], env, io) {
  if (!Object.hasOwn(OPTIONS, verb)) refuse(USAGE);
  if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
    io.out(USAGE);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({ args, options: OPTIONS[verb], allowPositionals: true, tokens: true });
  } catch (error) {
    refuse(error.message);
  }
  const { values, positionals, tokens } = parsed;
  const flags = tokens.filter((item) => item.kind === 'option').map((item) => item.name);
  if (new Set(flags).size !== flags.length || Object.values(values).includes('')) {
    refuse('Each Wasmer option takes one non-empty setting.');
  }
  if (positionals.length !== 1 || !positionals[0]) refuse(USAGE);
  if (verb === 'add' && (!values.owner || !values.name || !values['admin-email'] || !values['managed-mysql'])) {
    refuse('Wasmer add requires --owner, --name, --admin-email and explicit --managed-mysql.');
  }
  if (verb === 'remove' && (!values.confirm || !values['discard-database'])) {
    refuse('Wasmer remove requires --confirm <owner/app> and --discard-database.');
  }
  if (!['darwin', 'linux'].includes(process.platform)) refuse('Wasmer deployment requires macOS or Linux.');
  const token = env.WASMER_TOKEN?.trim();
  const prepareOnly = verb === 'add' && values['prepare-only'];
  if (!prepareOnly && (!token || /\s/.test(token))) refuse('Set WASMER_TOKEN in the environment.');

  const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
  const { tag, sha256Wasmer } = JSON.parse(await readFile(new URL('../provision/bundle-pin.json', import.meta.url), 'utf8'));
  if (!/^v\d+\.\d+\.\d+$/.test(tag) || tag !== `v${version}` || !/^[a-f0-9]{64}$/.test(sha256Wasmer)) {
    refuse('This Pagefeather package has no Wasmer operator pin. Use a published version with Wasmer support.');
  }

  const run = resolve(positionals[0]);
  const toolEnv = Object.fromEntries(TOOL_ENV.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
  const scratch = await mkdtemp(join(tmpdir(), 'pf-wasmer-'));
  try {
    const archive = join(scratch, ASSET);
    await downloadOperator(tag, sha256Wasmer, archive);
    const extracted = await runTool('tar', ['-xzf', archive, '-C', scratch], scratch, toolEnv, io);
    if (extracted !== 0) return extracted;
    const installer = join(scratch, 'research', 'wasmer-edge', 'deploy-example.py');
    const python = (command, withToken = true) => runTool('python3', ['-E', '-B', '-s', installer, '--require-npm-release', tag, ...command], scratch,
      withToken ? { ...toolEnv, WASMER_TOKEN: token } : toolEnv, io);

    if (verb === 'add') {
      const prepare = ['prepare', run, '--engine', join(scratch, 'wasix', 'php.wasm'), '--owner', values.owner,
        '--name', values.name, '--admin-email', values['admin-email'], '--managed-mysql', '--region', 'fr-roub1'];
      if (values.woocommerce) prepare.push('--woocommerce');
      if (values['persistent-uploads']) prepare.push('--persistent-uploads');
      const prepared = await python(prepare, false);
      if (prepared !== 0 || prepareOnly) return prepared;
      return await python(['deploy', run]);
    }
    if (verb === 'resume') return await python(['deploy', run]);
    if (verb === 'check') return await python(['check', run, ...(values.diagnose ? ['--diagnose'] : [])]);
    const remove = ['remove', run, '--confirm', values.confirm, '--discard-database'];
    if (values['discard-uploads']) remove.push('--discard-uploads');
    return await python(remove);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
