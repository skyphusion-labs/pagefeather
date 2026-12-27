import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CF_API, cfFetch, cfTokenShapeOk } from '../deploy/provision/cf.mjs';
import { resolveAccount } from '../deploy/provision/preflight.mjs';
import { scrubError, scrubText } from '../deploy/provision/scrub.mjs';
import { ALIAS_REMOVE_IN } from '../deploy/provision/grammar.mjs';
import { AZURE_USAGE, azureAuth } from './azure-auth.mjs';

const WORKER_PROFILE_USAGE = 'Browser session: site list --profile <name> | site add <name> --profile <name> (a SQLite site on the cloudflare edge)';
export const AUTH_USAGE = 'usage: pagefeather auth cloudflare <login|status> [--profile <name>] [--json]\n'
  + 'Use an installed Wrangler and OS credential storage to sign in to Cloudflare. The default profile name is pagefeather.\n'
  + 'Set CLOUDFLARE_ACCOUNT_ID if the session can access several accounts.\n'
  + AZURE_USAGE + '\n'
  + 'auth login and auth status still work as aliases of auth cloudflare login and auth cloudflare status.\n'
  + WORKER_PROFILE_USAGE;
// The providers that will get their own `auth <provider>` (pagefeather#3202), and where each takes its credential today.
const OTHER_PROVIDERS = {
  aws: 'the AWS environment', gcp: 'the Google Cloud environment',
  planetscale: 'PLANETSCALE_SERVICE_TOKEN_ID and PLANETSCALE_SERVICE_TOKEN', bunny: '--bunny-key-file <path>',
  azion: '--azion-token-file <path>', gcore: '--gcore-token-file <path>', wasmer: 'WASMER_TOKEN',
};
const PROFILE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/;
const ACCOUNT = /^[a-f0-9]{32}$/;
const SCOPES = ['account:read', 'workers:write', 'workers_scripts:write', 'workers_kv:write'];
const exec = promisify(execFile);

function refuse(message) {
  throw Object.assign(new Error(message), { exitCode: 2 });
}

function validateProfile(profile) {
  if (!PROFILE.test(profile || '')) refuse('A Wrangler profile name needs 1 to 63 letters, digits, underscores or hyphens and must start with a letter or digit.');
}

function requestedAccount(env) {
  if (env.CLOUDFLARE_API_TOKEN || env.CLOUDFLARE_API_KEY || env.CLOUDFLARE_EMAIL) {
    refuse('A Wrangler profile and Cloudflare environment credentials are both set. Choose one credential source.');
  }
  return accountId(env);
}

function accountId(env) {
  if (env.CLOUDFLARE_ACCOUNT_ID && env.ACCOUNT_ID && env.CLOUDFLARE_ACCOUNT_ID !== env.ACCOUNT_ID) {
    refuse('CLOUDFLARE_ACCOUNT_ID and ACCOUNT_ID name different accounts. Choose one account.');
  }
  const account = env.CLOUDFLARE_ACCOUNT_ID || env.ACCOUNT_ID;
  if (account && !ACCOUNT.test(account)) refuse('The Cloudflare account id must be 32 lowercase hexadecimal characters.');
  return account;
}

function wranglerEnv(env) {
  const allowed = ['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'TMPDIR', 'TEMP', 'TMP', 'XDG_CONFIG_HOME',
    'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'DISPLAY', 'WAYLAND_DISPLAY'];
  return {
    ...Object.fromEntries(allowed.filter((name) => env[name] !== undefined).map((name) => [name, env[name]])),
    CLOUDFLARE_AUTH_USE_KEYRING: 'true',
    WRANGLER_SEND_METRICS: 'false',
    WRANGLER_SEND_ERROR_REPORTS: 'false',
    WRANGLER_HIDE_BANNER: 'true',
    WRANGLER_WRITE_LOGS: 'false', // auth token writes the access token to its logger
  };
}

async function inWranglerDirectory(env, run) {
  // Wrangler can load project config and dotenv files from its working directory.
  const cwd = await mkdtemp(join(tmpdir(), 'pagefeather-auth-'));
  try {
    await writeFile(join(cwd, 'wrangler.json'), '{}', { mode: 0o600 });
    return await run({ cwd, env: wranglerEnv(env) });
  }
  finally { await rm(cwd, { recursive: true, force: true }); }
}

function wranglerMissing(error) {
  if (error?.code === 'ENOENT') throw new Error('Install a Wrangler version with named auth profiles and OS credential storage, then retry.');
}

async function login(profile, env) {
  await inWranglerDirectory(env, (options) => new Promise((resolve, reject) => {
    const command = profile === 'default' ? ['login'] : ['auth', 'create', profile];
    const child = spawn('wrangler', [...command, '--config', 'wrangler.json', '--scopes', ...SCOPES], {
      ...options, stdio: ['inherit', 2, 2],
    });
    child.once('error', reject);
    child.once('close', (code) => code === 0 ? resolve() : reject(new Error('login failed')));
  })).catch((error) => {
    wranglerMissing(error);
    throw new Error('Cloudflare sign-in did not complete. Check the Wrangler prompt and OS credential store, then retry.');
  });
}

async function readToken(profile, env) {
  try {
    const { stdout } = await inWranglerDirectory(env, (options) => exec(
      'wrangler', ['auth', 'token', '--json', '--profile', profile, '--config', 'wrangler.json'],
      { ...options, timeout: 25000, maxBuffer: 32768 },
    ));
    const auth = JSON.parse(stdout);
    if (auth?.type === 'oauth' && cfTokenShapeOk(auth.token)) return auth.token;
  } catch (error) {
    // Child errors can contain raw stdout and stderr, including a credential.
    wranglerMissing(error);
  }
  throw new Error(`No usable Cloudflare browser session. Run pagefeather auth cloudflare login --profile ${profile}.`);
}

function cloudflareFetch(url, options) {
  if (!String(url).startsWith(CF_API + '/')) throw new Error('The browser credential is scoped to the Cloudflare API.');
  // cfFetch checks manual responses itself. Keep refusing redirects for other callers.
  return fetch(url, { ...options, redirect: options?.redirect === 'manual' ? 'manual' : 'error' });
}

async function confirmAccount(session) {
  const token = session.CLOUDFLARE_API_TOKEN;
  const target = await resolveAccount(session, { fetchImpl: cloudflareFetch });
  if (target.stop) throw new Error(target.stop);
  const checked = await cfFetch(token, 'GET', `/accounts/${target.value}`, { fetchImpl: cloudflareFetch });
  if (!checked.ok || checked.json?.success === false || checked.result?.id !== target.value) {
    throw new Error(`The Cloudflare session could not confirm account ${target.value} (HTTP ${checked.status}). Check the account, access and session.`);
  }
  return target.value;
}

async function withSession(profile, env, io, run) {
  validateProfile(profile);
  const account = requestedAccount(env);
  const token = await readToken(profile, env);
  const session = { ...env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account };
  try {
    session.CLOUDFLARE_ACCOUNT_ID = await confirmAccount(session);
    return await run(session, {
      out: (line) => io.out(scrubText(line, session)),
      err: (line) => io.err(scrubText(line, session)),
      fetchImpl: cloudflareFetch,
    });
  } catch (error) {
    throw Object.assign(new Error(scrubError(error, session)), { exitCode: error?.exitCode });
  }
}

export async function authMain(args, env, io, ctx = {}) {
  ctx.command = `auth ${args.filter((a) => !a.startsWith('-')).slice(0, 2).join(' ')}`.trim();
  let argv = args;
  if (['login', 'status'].includes(argv[0])) { // the old spelling: one stderr note, then the same command
    io.err(`note: "pagefeather auth ${argv.join(' ')}" is now "pagefeather auth cloudflare ${argv.join(' ')}"; the old spelling is removed in ${ALIAS_REMOVE_IN}`);
  } else if (argv[0] === 'azure') {
    // Never reflect an unrecognized verb or profile value in the envelope.
    ctx.command = ['login', 'status'].includes(argv[1]) ? 'auth azure ' + argv[1] : 'auth azure';
    return azureAuth(argv.slice(1), env, io);
  } else if (argv[0] === 'cloudflare') {
    argv = argv.slice(1);
  } else if (Object.hasOwn(OTHER_PROVIDERS, argv[0] ?? '')) {
    refuse(`pagefeather auth ${argv[0]} is not available yet. Today ${argv[0]} reads its credential from ${OTHER_PROVIDERS[argv[0]]}. Nothing was run.`);
  } else refuse(AUTH_USAGE);
  const [verb, flag, label, ...extra] = argv;
  if (!['login', 'status'].includes(verb) || extra.length ||
      (argv.length !== 1 && (flag !== '--profile' || !label))) refuse(AUTH_USAGE);
  // A default profile is a fallback, not a second credential source.
  if (verb === 'status' && !label && env.CLOUDFLARE_API_TOKEN) {
    if (env.CLOUDFLARE_API_KEY || env.CLOUDFLARE_EMAIL) refuse('Choose one Cloudflare environment credential source.');
    const session = { ...env, CLOUDFLARE_ACCOUNT_ID: accountId(env) };
    let id;
    try { id = await confirmAccount(session); }
    catch (error) { throw new Error('Could not confirm CLOUDFLARE_API_TOKEN: ' + scrubError(error, session)); }
    io.out(scrubText(JSON.stringify({ provider: 'cloudflare', source: 'environment', accountId: id }), session));
    return;
  }
  const profile = label || 'pagefeather';
  validateProfile(profile);
  requestedAccount(env);
  if (verb === 'login') {
    if (!process.stdin.isTTY || !process.stderr.isTTY || (env.CI && env.CI !== 'false')) {
      refuse('Cloudflare browser sign-in requires an interactive terminal. Use CLOUDFLARE_API_TOKEN for automation.');
    }
    await login(profile, env);
  }
  return withSession(profile, env, io, (session, streams) => {
    streams.out(JSON.stringify({ provider: 'cloudflare', profile, accountId: session.CLOUDFLARE_ACCOUNT_ID }));
  });
}

export async function workerWithProfile(argv, env, io, worker) {
  const [, profile, ...args] = argv;
  validateProfile(profile);
  try {
    const command = worker.parseArgs(args);
    if (command.verb !== 'list' && !(command.verb === 'add' && command.kind === 'wp')) refuse(WORKER_PROFILE_USAGE);
  } catch (error) {
    if (error.exitCode) throw error;
    refuse(error.message);
  }
  return withSession(profile, env, io, (session, streams) => {
    streams.err(`Cloudflare account ${session.CLOUDFLARE_ACCOUNT_ID} (Wrangler profile ${profile})`);
    // pagefeather#4326 and #4692: the made list and the proven identity reach the envelope.
    return worker.main(args, session, { ...streams, made: io.made, proven: io.proven });
  });
}
