import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const USAGE = 'usage: pagefeather bunny add --kind mysql|sqlite <run-dir> --assets <dir> --bunny-key-file <file>\n'
  + '         [--source <checkout>] [--public-assets <dir>] [--public] [--woocommerce] [--smtp-plugin-relay <host:port>]\n'
  + '         [--terraform-upstash <dir>] [--qstash-token-file <file>] [--qstash-region <region>]\n'
  + '         [--qstash-external-schedules] [--snapshot]\n'
  + '         [--guest-cache] [--restore-bundle <file>]\n'
  + '         MySQL requires --mysql-config <file> --mysql-ca <pem>.\n'
  + '       pagefeather bunny check <run-dir> --bunny-key-file <file> [--qstash-token-file <file>]\n'
  + '       pagefeather bunny update <run-dir> --bunny-key-file <file> --assets <dir> [--public-assets <dir>]\n'
  + '       pagefeather bunny rollback <run-dir> --bunny-key-file <file>\n'
  + '       pagefeather bunny backup <run-dir> --bunny-key-file <file> --out <file>\n'
  + '       pagefeather bunny remove <run-dir> --bunny-key-file <file> --delete-data [--source <checkout>] [--qstash-token-file <file>]\n\n'
  + 'Experimental disposable Bunny Edge sites. Use --source to point npx at a trusted Pagefeather checkout.\n'
  + 'Add installs WordPress by default. Use a fresh private run path and keep it for removal.\n'
  + 'Remove deletes fixture-owned data, including SQLite data or an Azure MySQL fixture server. It keeps operator-owned MySQL data.';

const checkout = fileURLToPath(new URL('../../', import.meta.url));
const shared = {
  source: { type: 'string' },
  'bunny-key-file': { type: 'string' },
  'qstash-token-file': { type: 'string' },
};
const addOptions = {
  ...shared,
  kind: { type: 'string' },
  assets: { type: 'string' },
  'mysql-config': { type: 'string' },
  'mysql-ca': { type: 'string' },
  'public-assets': { type: 'string' },
  public: { type: 'boolean' },
  'smtp-plugin-relay': { type: 'string' },
  'mail-allowed-to': { type: 'string' },
  'terraform-upstash': { type: 'string' },
  'guest-cache': { type: 'boolean' },
  'restore-bundle': { type: 'string' },
  'qstash-region': { type: 'string' },
  'qstash-external-schedules': { type: 'boolean' },
  snapshot: { type: 'boolean' },
  woocommerce: { type: 'boolean' },
};
const removeOptions = { ...shared, 'delete-data': { type: 'boolean' } };
const commands = {
  add: { action: 'up', options: addOptions },
  remove: { action: 'down', options: removeOptions },
  check: { action: 'check', options: shared },
  update: { action: 'update', options: { ...shared, assets: { type: 'string' }, 'public-assets': { type: 'string' } } },
  rollback: { action: 'rollback', options: shared },
  backup: { action: 'backup', options: { ...shared, out: { type: 'string' } } },
};

// The installer reads credentials from files. Pass only local tool and network settings to it.
const TOOL_ENV = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CACHE_HOME', 'DENO_DIR',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
];

function refuse(message) {
  throw Object.assign(new Error(message), { exitCode: 2 });
}

export async function main([verb, ...args], env, io) {
  if (!Object.hasOwn(commands, verb)) refuse(USAGE);
  const { action, options } = commands[verb];
  if (args.length === 1 && ['--help', '-h'].includes(args[0])) {
    io.out(USAGE);
    return 0;
  }
  let parsed;
  try {
    parsed = parseArgs({ args, options, allowPositionals: true, tokens: true });
  } catch (error) {
    refuse(error.message);
  }

  const { values, positionals, tokens } = parsed;
  const flags = tokens.filter((token) => token.kind === 'option').map((token) => token.name);
  if (flags.length !== new Set(flags).size || Object.values(values).includes('')) {
    refuse('Each Bunny option takes one non-empty setting.');
  }
  if (positionals.length !== 1 || !positionals[0] || !values['bunny-key-file']) refuse(USAGE);

  const installerArgs = [action, resolve(positionals[0]), '--bunny-key-file', resolve(values['bunny-key-file'])];
  if (values['qstash-token-file']) installerArgs.push('--qstash-token-file', resolve(values['qstash-token-file']));
  if (verb === 'add' || verb === 'update') {
    if (!values.assets) refuse(USAGE);
    installerArgs.push('--assets', resolve(values.assets));
  }
  if (verb === 'add') {
    if (!['mysql', 'sqlite'].includes(values.kind)) refuse(USAGE);
    if (values.kind === 'mysql') {
      if (!values['mysql-config'] || !values['mysql-ca']) refuse('MySQL requires both --mysql-config and --mysql-ca.');
      installerArgs.push('--mysql-config', resolve(values['mysql-config']), '--mysql-ca', resolve(values['mysql-ca']));
    } else {
      if (values['mysql-config'] || values['mysql-ca']) refuse('SQLite takes --kind sqlite without MySQL options.');
      installerArgs.push('--sqlite');
    }
    if (values['public-assets']) installerArgs.push('--public-assets', resolve(values['public-assets']));
    if (values.public) {
      if (!values['public-assets']) refuse('A public Bunny site requires --public-assets from its WordPress build.');
      installerArgs.push('--public');
    }
    if (values['smtp-plugin-relay']) installerArgs.push('--smtp-plugin-relay', values['smtp-plugin-relay']);
    if (values['mail-allowed-to']) installerArgs.push('--mail-allowed-to', values['mail-allowed-to']);
    if (values['terraform-upstash']) installerArgs.push('--terraform-upstash', resolve(values['terraform-upstash']));
    if (values['guest-cache']) installerArgs.push('--guest-cache');
    if (values['restore-bundle']) installerArgs.push('--restore-bundle', resolve(values['restore-bundle']));
    if (values['qstash-region']) installerArgs.push('--qstash-region', values['qstash-region']);
    if (values['qstash-external-schedules']) installerArgs.push('--qstash-external-schedules');
    if (values.snapshot) installerArgs.push('--snapshot');
    if (!values.woocommerce) installerArgs.push('--wordpress-only');
  } else if (verb === 'update' && values['public-assets']) {
    installerArgs.push('--public-assets', resolve(values['public-assets']));
  } else if (verb === 'backup') {
    if (!values.out) refuse('Bunny backup requires --out with a new archive path.');
    installerArgs.push('--out', resolve(values.out));
  } else if (verb === 'remove' && !values['delete-data']) {
    refuse('Bunny remove requires --delete-data. It deletes fixture-owned data and keeps operator-owned MySQL data.');
  }

  const source = values.source ? resolve(values.source) : checkout;
  const installer = join(source, 'research', 'bunny-edge', 'deploy-example.py');
  const script = await stat(installer).catch((error) => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return null;
  });
  if (!script?.isFile()) refuse('Pass --source with the path to a trusted Pagefeather checkout containing the Bunny installer.');

  const childEnv = Object.fromEntries(TOOL_ENV.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));
  return new Promise((done, reject) => {
    const child = spawn('python3', ['-E', '-B', '-s', installer, ...installerArgs], {
      cwd: source,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    createInterface({ input: child.stdout }).on('line', io.out);
    createInterface({ input: child.stderr }).on('line', io.err);
    child.once('error', (error) => reject(error.code === 'ENOENT' ? new Error('Bunny deployment requires Python 3 on PATH.') : error));
    child.once('close', (code) => done(code ?? 1));
  });
}
