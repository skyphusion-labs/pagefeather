import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defineEdge, refuse, runEdge, spawnChild } from '../provision/edge-adapter.mjs';
import { decideRemove } from '../provision/remove-rule.mjs';

export const USAGE = `usage: pagefeather azion setup <run-dir> --source <checkout> --wordpress-archive <file>
         [--mysql-config <file>] [--site-url <url>] [--woocommerce-archive <file> --woocommerce-url <url>]
       pagefeather azion restore <new-run-dir> --source <checkout> --wordpress-archive <file>
         --snapshot <file> --login-file <file> [--site-url <url>]
         [--woocommerce-archive <file> --woocommerce-url <url>]
       pagefeather azion build <run-dir> --source <checkout> --wordpress-archive <file> --out <file>
         [--site-url <url>] [--woocommerce-archive <file> --woocommerce-url <url>]
       pagefeather azion add|update <run-dir> --source <checkout>
         --azion-token-file <file> --cloudflare-token-file <file> [--bundle <file>]
       pagefeather azion status <run-dir> --source <checkout>
       pagefeather azion check <run-dir> --source <checkout> [--archive-dir <dir> --backup-max-age-hours <hours>]
       pagefeather azion rollback <run-dir> --source <checkout> --azion-token-file <file>
       pagefeather azion backup <run-dir> --source <checkout> (--out <file> | --archive-dir <dir>)
       pagefeather azion remove <run-dir> --source <checkout> (--keep-data | --delete-data --confirm <site>)
         --azion-token-file <file> --cloudflare-token-file <file>

Private Azion staging (Preview). Set up SQLite from an archive or supply a
dedicated MySQL schema and Hyperdrive binding. SQLite backups can seed a fresh
run. Removal keeps data with --keep-data. With --delete-data it removes the
owned staging Workers and their Durable Objects. External databases, media
buckets, and local backups remain.`;

const source = { source: { type: 'string' } };
const azion = { 'azion-token-file': { type: 'string' } };
const cloudflare = { 'cloudflare-token-file': { type: 'string' } };
const release = { ...source, ...azion, ...cloudflare, bundle: { type: 'string' } };
const archives = { ...source, 'wordpress-archive': { type: 'string' }, 'site-url': { type: 'string' },
  'woocommerce-archive': { type: 'string' }, 'woocommerce-url': { type: 'string' } };
const archiveDir = { 'archive-dir': { type: 'string' } };
const out = { out: { type: 'string' } };
const toolEnvironment = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy'];

// A MySQL run is backed up and restored by the database, not here. capabilities.mjs shows the same reason.
const MYSQL_DATA = 'Azion with MySQL has no backup or restore command. Use the Azure database workflow (deploy/azion/README.md).';
// The run directory says which database it has: `site add` on this edge has no MySQL flag. undefined when
// site.json cannot say (not there, not readable, not JSON, or another value).
export const runBackend = (dir) => {
  let backend;
  try { backend = JSON.parse(readFileSync(join(resolve(dir), 'site.json'), 'utf8')).backend; } catch { return undefined; }
  return backend === 'sqlite' || backend === 'mysql' ? backend : undefined;
};
const refuseMysql = (values, [dir]) => {
  if (runBackend(dir) === 'mysql') refuse(MYSQL_DATA);
};

const needs = (verb, flags) => refuse(`site ${verb} --edge azion needs ${flags}. Nothing was run.`);

// One verb: its parseArgs options, the staging.py action, the options it must carry, and a check that runs before the lookup.
const verb = (action, options, required, check = () => {}, before = () => {}) => ({
  options,
  run: async (site) => {
    const { options: values, positionals, env, io } = site;
    before(values, positionals);
    const missing = required.filter(name => !values[name]);
    if (missing.length) {
      if (site.verb === 'update' || site.verb === 'rollback') {
        needs(site.verb, missing.map(name => '--' + name).join(' and '));
      }
      refuse(USAGE);
    }
    check(values);
    const { root, script } = await site.requireCheckout();

    const pythonArgs = ['-I', '-u', script, action, resolve(positionals[0])];
    for (const [option, argument] of [['azion-token-file', '--token-file'], ['cloudflare-token-file', '--cloudflare-token-file'],
      ['bundle', '--bundle'], ['out', '--output'], ['archive-dir', '--archive-dir'], ['wordpress-archive', '--wordpress-archive'],
      ['woocommerce-archive', '--woocommerce-archive'], ['mysql-config', '--mysql-config'],
      ['snapshot', '--snapshot'], ['login-file', '--login-file']]) {
      if (values[option]) pythonArgs.push(argument, resolve(values[option]));
    }
    for (const option of ['site-url', 'woocommerce-url', 'backup-max-age-hours']) {
      if (values[option]) pythonArgs.push(`--${option}=${values[option]}`);
    }
    if (values['keep-data']) pythonArgs.push('--keep-data');
    if (values['delete-data']) pythonArgs.push('--delete-data', '--confirm', values.confirm);
    const childEnv = Object.fromEntries(toolEnvironment.filter((name) => env[name]).map((name) => [name, env[name]]));
    return spawnChild('python3', pythonArgs, { cwd: root, env: childEnv, io, notFound: 'Azion deployment requires Python 3 on PATH.' });
  },
});

const edge = defineEdge({
  edge: 'azion',
  tier: 'preview',
  siteVerbs: { add: 'add', update: 'update', status: 'status', check: 'check', rollback: 'rollback', backup: 'backup', restore: 'restore', remove: 'remove' },
  siteAddDatabase: { mysql: 'Give Azion its database at edge setup.' },
  siteDbRefusals: { mysql: { backup: MYSQL_DATA, restore: MYSQL_DATA } },
  needsCheckout: true,
  checkout: {
    script: 'research/azion-edge/staging.py',
    refusal: 'Point --source at a trusted Pagefeather checkout with the Azion staging tools.',
  },
  credentials: ['azion', 'cloudflare'],
  db: { sqlite: { create: true }, mysql: { attach: ['config'], create: [] } },
  usage: USAGE,
  verbs: {
    setup: verb('setup', { ...archives, 'mysql-config': { type: 'string' } }, ['wordpress-archive']),
    restore: verb('setup', { ...archives, snapshot: { type: 'string' }, 'login-file': { type: 'string' } },
      ['wordpress-archive', 'snapshot', 'login-file'], () => {}, refuseMysql),
    build: verb('build', { ...archives, ...out }, ['wordpress-archive', 'out']),
    add: verb('up', release, Object.keys({ ...azion, ...cloudflare })),
    update: verb('release', release, Object.keys({ ...azion, ...cloudflare })),
    status: verb('status', source, []),
    check: verb('verify', { ...source, ...archiveDir, 'backup-max-age-hours': { type: 'string' } }, [], (values) => {
      if (values['archive-dir'] && !values['backup-max-age-hours']) needs('check', '--backup-max-age-hours with --archive-dir');
      if (values['backup-max-age-hours'] && !values['archive-dir']) needs('check', '--archive-dir with --backup-max-age-hours');
    }),
    rollback: verb('rollback', { ...source, ...azion }, Object.keys(azion)),
    backup: verb('backup-sqlite', { ...source, ...out, ...archiveDir }, [], (values) => {
      if (Boolean(values.out) === Boolean(values['archive-dir'])) needs('backup', 'exactly one of --out or --archive-dir');
    }, refuseMysql),
    remove: {
      ...verb('remove', { ...source, ...azion, ...cloudflare, 'keep-data': { type: 'boolean' }, 'delete-data': { type: 'boolean' }, confirm: { type: 'string' } },
        [...Object.keys(azion), ...Object.keys(cloudflare)], () => {}, (values, positionals) => {
          let site = null;
          if (values['delete-data'] && !values['keep-data'] && values.confirm) {
            try { site = JSON.parse(readFileSync(join(resolve(positionals[0]), 'site.json'), 'utf8')).name; }
            catch { refuse('Azion remove: cannot read the site name from site.json. Nothing was changed.'); }
            if (typeof site !== 'string' || !/^pf-azion-[a-z0-9-]{3,34}$/.test(site)) {
              refuse('Azion remove: site.json has no valid site name. Nothing was changed.');
            }
          }
          decideRemove({ label: 'Azion remove', site, keep: Boolean(values['keep-data']),
            del: Boolean(values['delete-data']), confirm: values.confirm,
            example: 'pagefeather site remove <site> --edge azion --state <run-dir> --delete-data --confirm <site>', refuse });
        }),
      deletes: true,
    },
  },
});

export default edge;
export const main = (argv, env, io) => runEdge(edge, argv, env, io);
