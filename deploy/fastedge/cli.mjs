import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const USAGE = `usage: pagefeather fastedge add <run-dir> --kind sqlite|mysql --artifact <wasm> --build <id>
         --bridge-config <file> --gcore-token-file <file> [--source <checkout>]
         SQLite also needs --wordpress <staged-wordpress> for local admin password hashing.
       pagefeather fastedge setup <run-dir> --wordpress <staged-wordpress> --gcore-token-file <file> [--source <checkout>]
       pagefeather fastedge check|rollback|remove <run-dir> --gcore-token-file <file> [--source <checkout>]
       pagefeather fastedge update <run-dir> --artifact <wasm> --build <id> --gcore-token-file <file> [--source <checkout>]

Experimental FastEdge fixtures. Supply an existing dedicated relay and database.
Use --source to point npx at a trusted Pagefeather checkout. Removal keeps database data.`;

const shared = { source: { type: 'string' }, 'gcore-token-file': { type: 'string' } };
const artifact = { artifact: { type: 'string' }, build: { type: 'string' } };
const commands = {
  add: { ...shared, ...artifact, kind: { type: 'string' }, 'bridge-config': { type: 'string' }, wordpress: { type: 'string' } },
  check: shared,
  setup: { ...shared, wordpress: { type: 'string' } },
  update: { ...shared, ...artifact },
  rollback: shared,
  remove: shared,
};
const toolEnvironment = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

function refuse(message) {
  throw Object.assign(new Error(message), { exitCode: 2 });
}

export async function main([command, ...args], env, io) {
  if (!Object.hasOwn(commands, command)) refuse(USAGE);
  if (args.length === 1 && ['-h', '--help'].includes(args[0])) {
    io.out(USAGE);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({ args, options: commands[command], allowPositionals: true, tokens: true });
  } catch (error) {
    refuse(error.message);
  }
  const { values, positionals, tokens } = parsed;
  const flags = tokens.filter(token => token.kind === 'option').map(token => token.name);
  if (positionals.length !== 1 || !positionals[0] || !values['gcore-token-file']
    || new Set(flags).size !== flags.length || Object.values(values).includes('')) refuse(USAGE);

  const root = resolve(values.source ?? fileURLToPath(new URL('../../', import.meta.url)));
  const script = resolve(root, 'research/wasi-edge/site-deploy.py');
  if (!(await stat(script).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  }))?.isFile()) refuse('Point --source at a trusted Pagefeather checkout with the FastEdge research tools.');
  const pythonArgs = [script, command, resolve(positionals[0])];
  for (const [name, value] of Object.entries(values)) {
    if (name !== 'source') pythonArgs.push('--' + name, ['kind', 'build'].includes(name) ? value : resolve(value));
  }
  const childEnv = Object.fromEntries(toolEnvironment.filter(name => env[name]).map(name => [name, env[name]]));
  return new Promise((resolveExit, reject) => {
    const child = spawn('python3', pythonArgs, { env: childEnv, cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (stdout.trim()) io.out(stdout.trimEnd());
      if (stderr.trim()) io.err(stderr.trimEnd());
      resolveExit(code ?? 1);
    });
  });
}
