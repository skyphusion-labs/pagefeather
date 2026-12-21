import { createHash } from 'node:crypto';
import { constants, createWriteStream } from 'node:fs';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { defineEdge, refuse, runEdge, spawnChild } from '../provision/edge-adapter.mjs';
import { decideRemove } from '../provision/remove-rule.mjs';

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
       pagefeather wasmer remove <run-dir> --confirm <owner/app> (--keep-data | --delete-data) [--discard-uploads]
         (--discard-database is the old spelling of --delete-data)

Experimental private WordPress on Wasmer Edge. Defaults to Roubaix.
Managed MySQL requires TLS with certificate-chain verification disabled.
External MySQL requires a TLS CA and verifies the server identity.
Requires Wasmer CLI 7.6 or later, Python 3, curl and tar on macOS or Linux.
Set WASMER_TOKEN in the environment for Wasmer operations.`;

const TOOL_ENV = [
  'PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'WASMER_DIR', 'WASMER_CACHE_DIR', 'HTTPS_PROXY', 'NO_PROXY', 'https_proxy', 'no_proxy',
];
const ASSET = 'wasix.operator.tar.gz';
const MAX_ASSET_BYTES = 128 * 1024 * 1024;
const RELEASE = 'https://github.com/skyphusion-labs/pagefeather/releases/download';

const runTool = (name, args, cwd, env, io) => spawnChild(name, args, { cwd, env, io, notFound: `Wasmer deployment requires ${name} on PATH.` });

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

// Check the private run record before downloading or starting the installer.
export async function checkRemovalData(runDir, values) {
  let config;
  let file;
  try {
    file = await open(join(runDir, 'deployment.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = await file.stat();
    if (!info.isFile() || (process.getuid && info.uid !== process.getuid()) || (info.mode & 0o077)) throw new Error();
    config = JSON.parse(await file.readFile('utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)
      || typeof config.owner !== 'string' || typeof config.name !== 'string'
      || (config.managed_mysql !== undefined && typeof config.managed_mysql !== 'boolean')) throw new Error();
  } catch {
    refuse('Wasmer remove needs a valid private deployment.json for this run. Nothing was changed.');
  } finally {
    await file?.close();
  }
  const identity = `${config.owner}/${config.name}`;
  if (Boolean(values['discard-database']) !== Boolean(config.managed_mysql)) {
    refuse(config.managed_mysql
      ? `A managed MySQL database cannot be kept. Export it first, then use --delete-data --confirm ${identity}. Nothing was changed.`
      : `The external MySQL database is retained. Use --keep-data --confirm ${identity}. Nothing was changed.`);
  }
  if (values.confirm !== identity) refuse(`Use --confirm ${identity} to remove this app. Nothing was changed.`);
  if (config.persistent_uploads && !values['discard-uploads']) {
    refuse('Export the upload volume before using --discard-uploads. Nothing was changed.');
  }
}

// One verb. check(values) holds the refusals of that verb; every one runs before the token read, the download or a spawn.
const verb = (command, options, { positionals = 1, check = () => {}, ...extra } = {}) => ({
  options,
  positionals,
  check, // exposed so a test reads what the rule leaves in the options
  ...extra,
  run: async (site) => {
    const { verb: name, options: values, positionals: paths, env, io } = site;
    check(values);
    if (name === 'remove') await checkRemovalData(resolve(paths[0]), values);
    if (!['darwin', 'linux'].includes(process.platform)) refuse('Wasmer deployment requires macOS or Linux.');
    const token = env.WASMER_TOKEN?.trim();
    const prepareOnly = name === 'add' && values['prepare-only'];
    const localTransfer = name === 'restore' || (name === 'backup' && !values['wasmer-volume']);
    if ((!prepareOnly && !localTransfer && !token) || (token && /\s/.test(token))) {
      refuse('Set WASMER_TOKEN in the environment.');
    }

    const { version } = JSON.parse(await readFile(new URL('../../package.json', import.meta.url), 'utf8'));
    const { tag, sha256Wasmer } = JSON.parse(await readFile(new URL('../provision/bundle-pin.json', import.meta.url), 'utf8'));
    if (!/^v\d+\.\d+\.\d+$/.test(tag) || tag !== `v${version}` || !/^[a-f0-9]{64}$/.test(sha256Wasmer)) {
      refuse('This Pagefeather package has no Wasmer operator pin. Use a published version with Wasmer support.');
    }

    const runDir = resolve(paths[0]);
    const toolEnv = Object.fromEntries(TOOL_ENV.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
    const scratch = await mkdtemp(join(tmpdir(), 'pf-wasmer-'));
    try {
      const archive = join(scratch, ASSET);
      await downloadOperator(tag, sha256Wasmer, archive);
      const extracted = await runTool('tar', ['-xzf', archive, '-C', scratch], scratch, toolEnv, io);
      if (extracted !== 0) return extracted;
      const installer = join(scratch, 'research', 'wasmer-edge', 'deploy-example.py');
      const python = (command2, withToken = true) => runTool('python3', ['-E', '-B', '-s', installer, '--require-npm-release', tag, ...command2], scratch,
        withToken && token ? { ...toolEnv, WASMER_TOKEN: token } : toolEnv, io);

      if (name === 'add') {
        const prepare = ['prepare', runDir, '--engine', join(scratch, 'wasix', 'php.wasm'), '--owner', values.owner,
          '--name', values.name, '--admin-email', values['admin-email'], '--region', values.region ?? 'fr-roub1'];
        if (values['managed-mysql']) prepare.push('--managed-mysql');
        else prepare.push('--mysql-config', resolve(values['mysql-config']), '--mysql-ca', resolve(values['mysql-ca']));
        if (values.woocommerce) prepare.push('--woocommerce');
        if (values.cron) prepare.push('--cron');
        if (values['persistent-uploads']) prepare.push('--persistent-uploads');
        const prepared = await python(prepare, false);
        if (prepared !== 0 || prepareOnly) return prepared;
        return await python(['deploy', runDir]);
      }
      const command3 = [command, runDir];
      if (positionals === 2) command3.push(resolve(paths[1]));
      if (name === 'backup') command3.push(resolve(values.out));
      if (name === 'remove') command3.push('--confirm', values.confirm);
      for (const flag of ['stage-only', 'diagnose', 'wasmer-volume', 'verify-only', 'discard-database', 'discard-uploads']) {
        if (values[flag]) command3.push(`--${flag}`);
      }
      for (const flag of ['uploads-dir', 'uploads-out']) {
        if (values[flag]) command3.push(`--${flag}`, resolve(values[flag]));
      }
      if (values['from-origin']) command3.push('--from-origin', values['from-origin']);
      return await python(command3);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  },
});

const edge = defineEdge({
  edge: 'wasmer',
  tier: 'research',
  siteCreate: ['wasmer'],
  siteVerbs: { add: 'add', update: 'update', check: 'check', rollback: 'rollback', backup: 'backup', restore: 'restore', remove: 'remove' },
  needsCheckout: false, // it fetches a pinned release asset instead of reading a checkout
  credentials: ['wasmer'],
  db: { sqlite: { create: false }, mysql: { attach: ['config'], create: ['managed'] } },
  usage: USAGE,
  repeatRefusal: 'Each Wasmer option takes one non-empty setting.',
  verbs: {
    add: verb('prepare', {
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
    }, {
      check: (values) => {
        const managed = values['managed-mysql'] && !values['mysql-config'] && !values['mysql-ca'];
        const external = !values['managed-mysql'] && values['mysql-config'] && values['mysql-ca'];
        if (!values.owner || !values.name || !values['admin-email'] || (!managed && !external)) {
          refuse('Wasmer add requires --owner, --name, --admin-email and either --managed-mysql or both --mysql-config and --mysql-ca.');
        }
      },
    }),
    resume: verb('deploy', { 'stage-only': { type: 'boolean' } }),
    check: verb('check', { diagnose: { type: 'boolean' } }),
    update: verb('update', {}, { positionals: 2 }),
    rollback: verb('rollback', {}),
    backup: verb('backup', { out: { type: 'string' }, 'uploads-dir': { type: 'string' }, 'wasmer-volume': { type: 'boolean' } }, {
      check: (values) => {
        if (!values.out || (values['uploads-dir'] && values['wasmer-volume'])) refuse('Wasmer backup requires --out and accepts one uploads source.');
      },
    }),
    restore: verb('restore', { 'uploads-out': { type: 'string' }, 'from-origin': { type: 'string' } }, { positionals: 2 }),
    'restore-uploads': verb('restore-uploads', { 'verify-only': { type: 'boolean' } }, { positionals: 2 }),
    remove: verb('remove', {
      confirm: { type: 'string' },
      'discard-database': { type: 'boolean' }, // the old spelling of --delete-data
      'delete-data': { type: 'boolean' },
      'keep-data': { type: 'boolean' },
      'discard-uploads': { type: 'boolean' },
    }, {
      deletes: true,
      check: (values) => {
        // The installer reads --confirm <owner/app> on every remove and checks it itself, so the value is not compared here.
        const del = Boolean(values['delete-data'] || values['discard-database']);
        const mode = decideRemove({ label: 'Wasmer remove', site: null, keep: Boolean(values['keep-data']), del, confirm: values.confirm,
          confirmAlways: true, siteHint: '<owner/app>', example: 'pagefeather site remove <site> --edge wasmer --state <run-dir> --delete-data --confirm <owner/app>',
          keepExample: 'pagefeather wasmer remove <run-dir> --keep-data --confirm <owner/app>', refuse });
        // --discard-uploads is allowed with --keep-data: an external-MySQL site with persistent uploads needs it (the installer, deploy-example.py:115).
        // It is forwarded as given. --discard-database is set only when the operator deleted data, never by an alias or a keep.
        values['discard-database'] = mode === 'delete'; // what the installer takes
      },
    }),
  },
});

export default edge;
export const main = (argv, env, io) => runEdge(edge, argv, env, io);
