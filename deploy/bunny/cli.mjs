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
  + '         [--guest-cache] [--restore-bundle <file>] [--hostname <name>] [--prepare-only | --resume]\n'
  + '         MySQL requires --mysql-config <file> --mysql-ca <pem>.\n'
  + '       pagefeather bunny check <run-dir> --bunny-key-file <file> [--qstash-token-file <file>] [--verify-admin] [--backup-max-age-hours <hours>]\n'
  + '         [--admin-user <name> --admin-app-password-file <file>]\n'
  + '         [--azure-firewall-id <resource-id> --bunny-network <CIDR>] [--alert-url-file <file>]\n'
  + '       pagefeather bunny update <run-dir> --bunny-key-file <file> --assets <dir> [--public-assets <dir>]\n'
  + '       pagefeather bunny rollback <run-dir> --bunny-key-file <file>\n'
  + '       pagefeather bunny backup <run-dir> --bunny-key-file <file> (--out <file> | --archive-dir <dir>) [--quiesce-script <file>] [--alert-url-file <file>]\n'
  + '       pagefeather bunny remove <run-dir> --bunny-key-file <file> (--keep-data | --delete-data) [--source <checkout>] [--qstash-token-file <file>]\n\n'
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
  hostname: { type: 'string' },
  'prepare-only': { type: 'boolean' },
  resume: { type: 'boolean' },
  'qstash-region': { type: 'string' },
  'qstash-external-schedules': { type: 'boolean' },
  snapshot: { type: 'boolean' },
  woocommerce: { type: 'boolean' },
};
const removeOptions = { ...shared, 'delete-data': { type: 'boolean' }, 'keep-data': { type: 'boolean' } };
const commands = {
  add: { action: 'up', options: addOptions },
  remove: { action: 'down', options: removeOptions },
  check: { action: 'check', options: { ...shared, 'alert-url-file': { type: 'string' },
    'verify-admin': { type: 'boolean' }, 'admin-app-password-file': { type: 'string' }, 'admin-user': { type: 'string' },
    'backup-max-age-hours': { type: 'string' }, 'azure-firewall-id': { type: 'string' },
    'bunny-network': { type: 'string', multiple: true } } },
  update: { action: 'update', options: { ...shared, assets: { type: 'string' }, 'public-assets': { type: 'string' } } },
  rollback: { action: 'rollback', options: shared },
  backup: { action: 'backup', options: { ...shared, out: { type: 'string' }, 'archive-dir': { type: 'string' }, 'quiesce-script': { type: 'string' }, 'alert-url-file': { type: 'string' } } },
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
  const flags = tokens.filter((token) => token.kind === 'option' && token.name !== 'bunny-network').map((token) => token.name);
  if (flags.length !== new Set(flags).size || Object.values(values).flat().includes('')) {
    refuse('Each Bunny option takes one non-empty setting.');
  }
  if (positionals.length !== 1 || !positionals[0] || !values['bunny-key-file']) refuse(USAGE);

  const installerArgs = [action, resolve(positionals[0]), '--bunny-key-file', resolve(values['bunny-key-file'])];
  if (values['alert-url-file']) installerArgs.push('--alert-url-file', resolve(values['alert-url-file']));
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
    if (values.hostname) installerArgs.push('--hostname', values.hostname);
    if (values['prepare-only']) installerArgs.push('--prepare-only');
    if (values.resume) installerArgs.push('--resume');
    if (values['restore-bundle']) installerArgs.push('--restore-bundle', resolve(values['restore-bundle']));
    if (values['qstash-region']) installerArgs.push('--qstash-region', values['qstash-region']);
    if (values['qstash-external-schedules']) installerArgs.push('--qstash-external-schedules');
    if (values.snapshot) installerArgs.push('--snapshot');
    if (!values.woocommerce) installerArgs.push('--wordpress-only');
  } else if (verb === 'update' && values['public-assets']) {
    installerArgs.push('--public-assets', resolve(values['public-assets']));
  } else if (verb === 'backup') {
    if (Boolean(values.out) === Boolean(values['archive-dir'])) refuse('Bunny backup requires exactly one of --out or --archive-dir.');
    installerArgs.push(values.out ? '--out' : '--archive-dir', resolve(values.out ?? values['archive-dir']));
    if (values['quiesce-script']) installerArgs.push('--quiesce-script', resolve(values['quiesce-script']));
  } else if (verb === 'check') {
    if (values['verify-admin']) installerArgs.push('--verify-admin');
    if (values['admin-app-password-file']) installerArgs.push('--admin-app-password-file', resolve(values['admin-app-password-file']));
    if (values['admin-user']) installerArgs.push('--admin-user', values['admin-user']);
    if (values['backup-max-age-hours']) installerArgs.push('--backup-max-age-hours', values['backup-max-age-hours']);
    if (values['azure-firewall-id']) installerArgs.push('--azure-firewall-id', values['azure-firewall-id']);
    for (const network of values['bunny-network'] ?? []) installerArgs.push('--bunny-network', network);
  } else if (verb === 'remove') {
    if (Boolean(values['delete-data']) === Boolean(values['keep-data'])) {
      refuse('Bunny remove requires exactly one of --keep-data or --delete-data.');
    }
    if (values['keep-data']) installerArgs.push('--keep-data');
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
