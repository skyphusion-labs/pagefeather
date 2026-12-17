import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const USAGE = `usage: pagefeather azion add|update <run-dir> --source <checkout>
         --azion-token-file <file> --cloudflare-token-file <file> [--bundle <file>]
       pagefeather azion status|check <run-dir> --source <checkout>
       pagefeather azion rollback <run-dir> --source <checkout> --azion-token-file <file>
       pagefeather azion backup <run-dir> --source <checkout> --out <file>
       pagefeather azion remove <run-dir> --source <checkout> --keep-data
         --azion-token-file <file> --cloudflare-token-file <file>

Experimental private Azion staging. Prepare a SQLite seed or a dedicated MySQL
schema and Hyperdrive binding first. Backups through this command are for
SQLite. Removal keeps database, snapshot, media, and backup data.`;

const source = { source: { type: 'string' } };
const azion = { 'azion-token-file': { type: 'string' } };
const cloudflare = { 'cloudflare-token-file': { type: 'string' } };
const build = { ...source, ...azion, ...cloudflare, bundle: { type: 'string' } };
const commands = {
  add: { action: 'up', options: build, required: Object.keys({ ...azion, ...cloudflare }) },
  update: { action: 'release', options: build, required: Object.keys({ ...azion, ...cloudflare }) },
  status: { action: 'status', options: source, required: [] },
  check: { action: 'verify', options: source, required: [] },
  rollback: { action: 'rollback', options: { ...source, ...azion }, required: Object.keys(azion) },
  backup: { action: 'backup-sqlite', options: { ...source, out: { type: 'string' } }, required: ['out'] },
  remove: { action: 'remove', options: { ...source, ...azion, ...cloudflare, 'keep-data': { type: 'boolean' } },
    required: [...Object.keys(azion), ...Object.keys(cloudflare), 'keep-data'] },
};
const toolEnvironment = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy'];

function refuse(message) {
  throw Object.assign(new Error(message), { exitCode: 2 });
}

export async function main([verb, ...args], env, io) {
  if (!Object.hasOwn(commands, verb)) refuse(USAGE);
  if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
    io.out(USAGE);
    return 0;
  }
  const { action, options, required } = commands[verb];
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, tokens: true });
  } catch (error) {
    refuse(error.message);
  }
  const { values, positionals, tokens } = parsed;
  const flags = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (positionals.length !== 1 || !positionals[0] || required.some(name => !values[name])
      || flags.length !== new Set(flags).size || Object.values(values).includes('')) refuse(USAGE);
  const root = resolve(values.source ?? fileURLToPath(new URL('../../', import.meta.url)));
  const script = resolve(root, 'research/azion-edge/staging.py');
  if (!(await stat(script).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  }))?.isFile()) refuse('Point --source at a trusted Pagefeather checkout with the Azion staging tools.');

  const pythonArgs = ['-I', '-u', script, action, resolve(positionals[0])];
  for (const [option, argument] of [['azion-token-file', '--token-file'], ['cloudflare-token-file', '--cloudflare-token-file'],
    ['bundle', '--bundle'], ['out', '--output']]) {
    if (values[option]) pythonArgs.push(argument, resolve(values[option]));
  }
  if (values['keep-data']) pythonArgs.push('--keep-data');
  const childEnv = Object.fromEntries(toolEnvironment.filter(name => env[name]).map(name => [name, env[name]]));
  return new Promise((resolveExit, reject) => {
    const child = spawn('python3', pythonArgs, { env: childEnv, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    createInterface({ input: child.stdout }).on('line', io.out);
    createInterface({ input: child.stderr }).on('line', io.err);
    child.once('error', error => reject(error.code === 'ENOENT' ? new Error('Azion deployment requires Python 3 on PATH.') : error));
    child.once('close', code => resolveExit(code ?? 1));
  });
}
