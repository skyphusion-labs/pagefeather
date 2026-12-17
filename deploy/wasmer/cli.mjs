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
                            (--managed-mysql | --mysql-config <file> --mysql-ca <pem>)
                            [--region <region>] [--woocommerce] [--persistent-uploads] [--cron] [--prepare-only]
       pagefeather wasmer resume <run-dir> [--stage-only]
       pagefeather wasmer check <run-dir> [--diagnose]
       pagefeather wasmer update <run-dir> <candidate-dir>
       pagefeather wasmer rollback <run-dir>
       pagefeather wasmer backup <run-dir> --out <file> [--uploads-dir <dir> | --wasmer-volume]
       pagefeather wasmer restore <run-dir> <bundle> [--uploads-out <dir>] [--from-origin <url>]
       pagefeather wasmer restore-uploads <run-dir> <uploads-dir> [--verify-only]
       pagefeather wasmer remove <run-dir> --confirm <owner/app> (--discard-database | --keep-data) [--discard-uploads]

Experimental private WordPress on Wasmer Edge. Defaults to Roubaix.
Managed MySQL requires TLS with certificate-chain verification disabled.
External MySQL requires a TLS CA and verifies the server identity.
Requires Wasmer CLI 7.6 or later, Python 3, curl and tar on macOS or Linux.
Set WASMER_TOKEN in the environment for Wasmer operations.`;

const OPTIONS = {
  add: {
    owner: { type: 'string' },
    name: { type: 'string' },
    'admin-email': { type: 'string' },
    'managed-mysql': { type: 'boolean' },
    'mysql-config': { type: 'string' },
    'mysql-ca': { type: 'string' },
    region: { type: 'string' },
    woocommerce: { type: 'boolean' },
    cron: { type: 'boolean' },
    'persistent-uploads': { type: 'boolean' },
    'prepare-only': { type: 'boolean' },
  },
  resume: { 'stage-only': { type: 'boolean' } },
  check: { diagnose: { type: 'boolean' } },
  update: {},
  rollback: {},
  backup: { out: { type: 'string' }, 'uploads-dir': { type: 'string' }, 'wasmer-volume': { type: 'boolean' } },
  restore: { 'uploads-out': { type: 'string' }, 'from-origin': { type: 'string' } },
  'restore-uploads': { 'verify-only': { type: 'boolean' } },
  remove: {
    confirm: { type: 'string' },
    'discard-database': { type: 'boolean' },
    'keep-data': { type: 'boolean' },
    'discard-uploads': { type: 'boolean' },
  },
};
const SECOND_PATH = new Set(['update', 'restore', 'restore-uploads']);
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
  if (positionals.length !== (SECOND_PATH.has(verb) ? 2 : 1) || positionals.includes('')) refuse(USAGE);
  if (verb === 'add') {
    const managed = values['managed-mysql'] && !values['mysql-config'] && !values['mysql-ca'];
    const external = !values['managed-mysql'] && values['mysql-config'] && values['mysql-ca'];
    if (!values.owner || !values.name || !values['admin-email'] || (!managed && !external)) {
      refuse('Wasmer add requires --owner, --name, --admin-email and either --managed-mysql or both --mysql-config and --mysql-ca.');
    }
  }
  if (verb === 'remove' && (!values.confirm || Boolean(values['discard-database']) === Boolean(values['keep-data']))) {
    refuse('Wasmer remove requires --confirm <owner/app> and exactly one of --discard-database and --keep-data.');
  }
  if (verb === 'backup' && (!values.out || (values['uploads-dir'] && values['wasmer-volume']))) {
    refuse('Wasmer backup requires --out and accepts one uploads source.');
  }
  if (!['darwin', 'linux'].includes(process.platform)) refuse('Wasmer deployment requires macOS or Linux.');
  const token = env.WASMER_TOKEN?.trim();
  const prepareOnly = verb === 'add' && values['prepare-only'];
  const localTransfer = verb === 'restore' || (verb === 'backup' && !values['wasmer-volume']);
  if ((!prepareOnly && !localTransfer && !token) || (token && /\s/.test(token))) {
    refuse('Set WASMER_TOKEN in the environment.');
  }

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
      withToken && token ? { ...toolEnv, WASMER_TOKEN: token } : toolEnv, io);

    if (verb === 'add') {
      const prepare = ['prepare', run, '--engine', join(scratch, 'wasix', 'php.wasm'), '--owner', values.owner,
        '--name', values.name, '--admin-email', values['admin-email'], '--region', values.region ?? 'fr-roub1'];
      if (values['managed-mysql']) prepare.push('--managed-mysql');
      else prepare.push('--mysql-config', resolve(values['mysql-config']), '--mysql-ca', resolve(values['mysql-ca']));
      if (values.woocommerce) prepare.push('--woocommerce');
      if (values.cron) prepare.push('--cron');
      if (values['persistent-uploads']) prepare.push('--persistent-uploads');
      const prepared = await python(prepare, false);
      if (prepared !== 0 || prepareOnly) return prepared;
      return await python(['deploy', run]);
    }
    const command = [verb === 'resume' ? 'deploy' : verb, run];
    if (SECOND_PATH.has(verb)) command.push(resolve(positionals[1]));
    if (verb === 'backup') command.push(resolve(values.out));
    if (verb === 'remove') command.push('--confirm', values.confirm);
    for (const flag of ['stage-only', 'diagnose', 'wasmer-volume', 'verify-only', 'discard-database', 'discard-uploads']) {
      if (values[flag]) command.push(`--${flag}`);
    }
    for (const flag of ['uploads-dir', 'uploads-out']) {
      if (values[flag]) command.push(`--${flag}`, resolve(values[flag]));
    }
    if (values['from-origin']) command.push('--from-origin', values['from-origin']);
    return await python(command);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}
