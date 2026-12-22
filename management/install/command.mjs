// "pagefeather manage": arguments and credentials. A credential comes from the environment or from a
// mode 600 file. It is never an argument.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readTokenFile } from '../../deploy/provision/site-command.mjs';
import { bunnyProvider } from './bunny.mjs';
import { cloudflareProvider } from './cloudflare.mjs';
import { manager } from './engine.mjs';
import { refuse } from './record.mjs';
import { hostedStore } from './store-ops.mjs';

export const manageUsage = `usage: pagefeather manage <install|status|upgrade|remove> --provider cloudflare|bunny [options]

The hosted management service. The record file is the only list of what install made. Keep it.

  --record FILE                   default: ~/.pagefeather/manage-<provider>.json
  --token-file FILE               the API token or key, in a mode 600 file
                                  (else CLOUDFLARE_API_TOKEN or BUNNYNET_API_KEY)
  --account ID                    Cloudflare account (else CLOUDFLARE_ACCOUNT_ID)
status:
  --audit-count N --audit-full H  the pair of an earlier status, to check that no row of then has changed
install:
  --origin https://HOST           a host name that you control (else the provider name)
  --accept-host-name HOST         passkeys will belong to this host name
  --change-host-name-ending-passkeys
  --ignore-existing-service       a service answers at the origin and you have no record of it
  --region CODE                   Bunny: primary region of a new database (default NY)
  --storage-region NAME           Bunny: storage region of a new database (default us-east-1)
install and remove, after a lost reply:
  --resolve-step KIND=ID          this is the resource that was made
  --abandon-step KIND             give up this step
upgrade:
  --rotate-store-credential       Bunny: make a new service store token. The old one stays valid.
  --revoke-store-tokens           Bunny: also revoke. The provider documents do not agree on the scope:
                                  this database, or every database in the account
remove:
  --delete-store                  delete the database too (default: keep it)
  --revoke-store-tokens           Bunny, database kept: revoke its tokens (same warning). Without it,
                                  the service store token stays valid

Exit: 0 done, 2 refused, 3 not confirmed.`;

const verbs = ['install', 'status', 'upgrade', 'remove'];
const valued = { '--provider': 'provider', '--record': 'record', '--token-file': 'tokenFile', '--account': 'account' };
const only = {
  install: { '--origin': 'origin', '--accept-host-name': 'acceptHost', '--change-host-name-ending-passkeys': true,
    '--ignore-existing-service': true, '--region': 'region', '--storage-region': 'storageRegion', '--resolve-step': 'resolve', '--abandon-step': 'abandon' },
  status: { '--audit-count': 'auditCount', '--audit-full': 'auditFull' },
  upgrade: { '--rotate-store-credential': true, '--revoke-store-tokens': true },
  remove: { '--delete-store': true, '--revoke-store-tokens': true, '--resolve-step': 'resolve', '--abandon-step': 'abandon' },
};
const switches = { '--change-host-name-ending-passkeys': 'changeHost', '--ignore-existing-service': 'ignoreExisting',
  '--rotate-store-credential': 'rotateCredential', '--delete-store': 'deleteStore',
  '--revoke-store-tokens': 'revokeTokens' };

// No message here repeats a value that the person typed.
export function parseManage(argv) {
  const [verb, ...rest] = argv;
  if (!verbs.includes(verb)) refuse(manageUsage);
  const options = { verb, resolve: {}, abandon: [] };
  for (let index = 0; index < rest.length; index++) {
    const flag = rest[index];
    if (Object.hasOwn(switches, flag) && only[verb][flag] === true) { options[switches[flag]] = true; continue; }
    const name = Object.hasOwn(valued, flag) ? valued[flag] : Object.hasOwn(only[verb], flag) ? only[verb][flag] : null;
    const value = rest[++index];
    if (typeof name !== 'string' || value === undefined || value.startsWith('--')) {
      refuse(`manage ${verb} has an argument that it does not take, or a flag with no value. Run "pagefeather manage --help".`);
    }
    if (name === 'resolve') {
      const [kind, ...id] = value.split('=');
      if (!kind || !id.join('=')) refuse('--resolve-step needs KIND=ID.');
      options.resolve[kind] = id.join('=');
    } else if (name === 'abandon') options.abandon.push(value);
    else options[name] = value;
  }
  if (!['cloudflare', 'bunny'].includes(options.provider)) refuse('--provider must be cloudflare or bunny.');
  if (options.provider !== 'bunny' && (options.region || options.storageRegion || options.revokeTokens)) {
    refuse('--region, --storage-region and --revoke-store-tokens are for --provider bunny.');
  }
  if (options.revokeTokens && verb === 'upgrade' && !options.rotateCredential) {
    refuse('--revoke-store-tokens needs --rotate-store-credential.');
  }
  if (options.revokeTokens && options.deleteStore) {
    refuse('A deleted database needs no revoke. Give --delete-store or --revoke-store-tokens, not both.');
  }
  return options;
}

export function providerFor(options, env, extra = {}) {
  const variable = options.provider === 'cloudflare' ? 'CLOUDFLARE_API_TOKEN' : 'BUNNYNET_API_KEY';
  if (options.tokenFile !== undefined && env[variable]) refuse(`${variable} is set and --token-file is given. Use one source. Nothing was run.`);
  const secret = options.tokenFile === undefined ? env[variable] : readTokenFile(options.tokenFile);
  if (!secret) refuse(`No credential. Set ${variable} or give --token-file. Nothing was run.`);
  if (options.provider === 'bunny') {
    return bunnyProvider({ key: secret, region: options.region, storageRegion: options.storageRegion, ...extra });
  }
  const account = options.account ?? env.CLOUDFLARE_ACCOUNT_ID;
  if (!account) refuse('No account. Set CLOUDFLARE_ACCOUNT_ID or give --account. Nothing was run.');
  return cloudflareProvider({ token: secret, account, ...extra });
}

// The kept pair of "status". Both values or neither.
export function keptPair({ auditCount, auditFull }) {
  if (auditCount === undefined && auditFull === undefined) return undefined;
  if (!/^[1-9][0-9]{0,8}$/.test(auditCount ?? '') || !/^[a-f0-9]{64}$/.test(auditFull ?? '')) {
    refuse('--audit-count and --audit-full are a pair from an earlier "status". Give both, as they were printed.');
  }
  return { count: Number(auditCount), full: auditFull };
}

export async function runManage(argv, env, io, { store, ...extra } = {}) {
  const options = parseManage(argv);
  options.keep = keptPair(options);
  store ??= hostedStore({ fetchImpl: extra.fetchImpl, sleep: extra.sleep });
  const provider = providerFor(options, env, extra);
  const recordPath = options.record ?? join(homedir(), '.pagefeather', `manage-${options.provider}.json`);
  const packageVersion = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  const commands = manager({ provider, store, recordPath, packageVersion, out: line => io.out(line), ...extra });
  try {
    return await commands[options.verb](options);
  } catch (error) {
    if (error.message === 'bundle_digest_mismatch') {
      refuse('bundle_digest_mismatch: the service bundle in this package is absent or changed. Nothing was run.');
    }
    throw error;
  }
}
