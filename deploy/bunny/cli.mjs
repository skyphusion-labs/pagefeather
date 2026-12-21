import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineEdge, refuse, runEdge, spawnChild } from '../provision/edge-adapter.mjs';
import { decideRemove } from '../provision/remove-rule.mjs';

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
  + '       pagefeather bunny remove <run-dir> --bunny-key-file <file> (--keep-data | --delete-data --confirm <site-in-run.json>) [--source <checkout>] [--qstash-token-file <file>]\n\n'
  + 'Bunny Edge sites (Preview). Use --source to point npx at a trusted Pagefeather checkout.\n'
  + 'Add installs WordPress by default. For a new site, use a private run path that does not exist yet. Keep it for removal.\n'
  + 'Remove deletes fixture-owned data, including SQLite data or an Azure MySQL fixture server. It keeps operator-owned MySQL data.';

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
const removeOptions = { ...shared, 'delete-data': { type: 'boolean' }, 'keep-data': { type: 'boolean' }, confirm: { type: 'string' } };

// The installer reads credentials from files. Pass only local tool and network settings to it.
const TOOL_ENV = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'XDG_CACHE_HOME', 'DENO_DIR',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
];

// One verb's run body: build the installer argv, then (after every refusal) find the installer and spawn it.
const verb = (action, options, extend) => ({
  options,
  run: async (site) => {
    const { options: values, positionals, env, io } = site;
    if (!values['bunny-key-file']) refuse(USAGE);

    const installerArgs = [action, resolve(positionals[0]), '--bunny-key-file', resolve(values['bunny-key-file'])];
    if (values['alert-url-file']) installerArgs.push('--alert-url-file', resolve(values['alert-url-file']));
    if (values['qstash-token-file']) installerArgs.push('--qstash-token-file', resolve(values['qstash-token-file']));
    if (action === 'up' || action === 'update') {
      if (!values.assets) refuse(USAGE);
      installerArgs.push('--assets', resolve(values.assets));
    }
    extend(values, installerArgs, resolve(positionals[0]));

    const { root, script } = await site.requireCheckout();
    const childEnv = Object.fromEntries(TOOL_ENV.filter((name) => env[name] !== undefined).map((name) => [name, env[name]]));
    return spawnChild('python3', ['-E', '-B', '-s', script, ...installerArgs], {
      cwd: root, env: childEnv, io, notFound: 'Bunny deployment requires Python 3 on PATH.',
    });
  },
});

const edge = defineEdge({
  edge: 'bunny',
  tier: 'preview',
  siteVerbs: { add: 'add', check: 'check', update: 'update', rollback: 'rollback', backup: 'backup', remove: 'remove', jobs: 'jobs' },
  needsCheckout: true,
  checkout: {
    script: 'research/bunny-edge/deploy-example.py',
    refusal: 'Pass --source with the path to a trusted Pagefeather checkout containing the Bunny installer.',
  },
  credentials: ['bunny', 'qstash'],
  db: { sqlite: { create: true }, mysql: { attach: ['config'], create: [] } },
  usage: USAGE,
  repeatRefusal: 'Each Bunny option takes one non-empty setting.',
  verbs: {
    add: verb('up', addOptions, (values, installerArgs) => {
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
    }),
    remove: {
      ...verb('down', removeOptions, (values, installerArgs, runDir) => {
        // The site is the name in the run dir ledger (run.json), not the path the operator typed (two run dirs can share a last segment).
        // It is read only when a delete is asked for, after the flag structure is checked, and its absence is a refusal before any spawn.
        const del = Boolean(values['delete-data']), keep = Boolean(values['keep-data']);
        let site = null;
        if (del && !keep) {
          try { site = JSON.parse(readFileSync(resolve(runDir, 'run.json'), 'utf8')).name; } catch { site = null; }
          if (typeof site !== 'string' || site === '') refuse('Bunny remove: this run directory has no run.json with a site name, so --confirm cannot be checked. Nothing was changed.');
        }
        const mode = decideRemove({ label: 'Bunny remove', site, keep, del, confirm: values.confirm,
          example: `pagefeather site remove ${site ?? '<site>'} --edge bunny --state <run-dir> --delete-data --confirm ${site ?? '<site>'}`, refuse });
        if (mode === 'keep') installerArgs.push('--keep-data');
      }),
      deletes: true,
    },
    check: verb('check', { ...shared, 'alert-url-file': { type: 'string' },
      'verify-admin': { type: 'boolean' }, 'admin-app-password-file': { type: 'string' }, 'admin-user': { type: 'string' },
      'backup-max-age-hours': { type: 'string' }, 'azure-firewall-id': { type: 'string' },
      'bunny-network': { type: 'string', multiple: true } }, (values, installerArgs) => {
      if (values['verify-admin']) installerArgs.push('--verify-admin');
      if (values['admin-app-password-file']) installerArgs.push('--admin-app-password-file', resolve(values['admin-app-password-file']));
      if (values['admin-user']) installerArgs.push('--admin-user', values['admin-user']);
      if (values['backup-max-age-hours']) installerArgs.push('--backup-max-age-hours', values['backup-max-age-hours']);
      if (values['azure-firewall-id']) installerArgs.push('--azure-firewall-id', values['azure-firewall-id']);
      for (const network of values['bunny-network'] ?? []) installerArgs.push('--bunny-network', network);
    }),
    update: verb('update', { ...shared, assets: { type: 'string' }, 'public-assets': { type: 'string' } }, (values, installerArgs) => {
      if (values['public-assets']) installerArgs.push('--public-assets', resolve(values['public-assets']));
    }),
    rollback: verb('rollback', shared, () => {}),
    backup: verb('backup', { ...shared, out: { type: 'string' }, 'archive-dir': { type: 'string' }, 'quiesce-script': { type: 'string' }, 'alert-url-file': { type: 'string' } }, (values, installerArgs) => {
      if (Boolean(values.out) === Boolean(values['archive-dir'])) refuse('Bunny backup requires exactly one of --out or --archive-dir.');
      installerArgs.push(values.out ? '--out' : '--archive-dir', resolve(values.out ?? values['archive-dir']));
      if (values['quiesce-script']) installerArgs.push('--quiesce-script', resolve(values['quiesce-script']));
    }),
  },
});

export default edge;
export const main = (argv, env, io) => runEdge(edge, argv, env, io);
