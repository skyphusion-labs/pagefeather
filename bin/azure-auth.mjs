import { spawn } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { fail } from '../deploy/provision/site-state.mjs';

export const AZURE_USAGE = 'pagefeather auth azure <login|status> [--json]\n'
  + 'Use the installed Azure CLI. Login opens an interactive sign-in. Status reads the cached default subscription.\n'
  + 'pagefeather auth azure status --live [--json] checks token availability and returns only expiry (expires_on, UTC seconds).\n'
  + 'Azure uses the current CLI configuration and does not support --profile here. Sign out with az logout.';

const LOGIN = ['login', '--output', 'none', '--only-show-errors'];
const STATUS = ['account', 'list', '--query', '[?isDefault].{subscriptionId:id,tenantId:tenantId}', '--output', 'json', '--only-show-errors'];
const LIVE = ['account', 'get-access-token', '--query', 'expires_on', '--output', 'tsv', '--only-show-errors'];
const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const missing = 'Install the Azure CLI (az) on PATH, then retry.';
const retry = 'Run pagefeather auth azure login to sign in again.';

function azureEnv(env) {
  const allowed = ['HOME', 'USERPROFILE', 'SystemRoot', 'LOCALAPPDATA', 'APPDATA', 'PATH', 'TMPDIR', 'TEMP', 'TMP',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'DISPLAY', 'WAYLAND_DISPLAY', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'AZURE_CONFIG_DIR'];
  const child = Object.fromEntries(allowed.filter(name => env[name]).map(name => [name, env[name]]));
  // Avoid an interactive subscription picker on the JSON stream. Azure CLI
  // owns the browser flow, account selection and cache.
  return { ...child, AZURE_CORE_LOGIN_EXPERIENCE_V2: 'off', AZURE_CORE_COLLECT_TELEMETRY: 'no' };
}

// Discard both login streams and all diagnostics. Only fixed queries have
// stdout pipes. Azure CLI projects expiry before writing to stdout.
function azure(args, env) {
  const login = args === LOGIN;
  const failure = login ? 'Azure sign-in failed. If no browser opened, run az login in a terminal and retry status.'
    : args === LIVE ? 'Azure CLI could not check token expiry. ' + retry
    : 'Azure CLI could not read the default subscription. ' + retry;
  return new Promise((resolve, reject) => {
    const child = spawn('az', args, { env, stdio: ['ignore', login ? 'ignore' : 'pipe', 'ignore'],
      windowsHide: true });
    // Our own timer, not the spawn option: Node 22 keeps the option's timer
    // running when az is not installed, and the command waits it out.
    const timer = setTimeout(() => child.kill('SIGKILL'), login ? 180000 : 15000);
    let output = '';
    child.stdout?.setEncoding('utf8').on('data', chunk => {
      if (output.length > 8192) return;
      output += chunk;
      if (output.length > 8192) child.kill('SIGKILL');
    });
    child.once('error', error => reject(error.code === 'ENOENT'
      ? Object.assign(new Error(missing), { exitCode: 2 }) : new Error(failure)));
    child.once('close', code => {
      clearTimeout(timer);
      if (code !== 0 || output.length > 8192) reject(new Error(failure));
      else resolve(output);
    });
  });
}

export async function azureAuth(args, env, io) {
  const [verb] = args;
  if (args.some(a => a === '--profile' || a.startsWith('--profile='))) {
    fail('usage', 'Azure does not support --profile. Select the default subscription with az account set.');
  }
  const live = verb === 'status' && args.length === 2 && args[1] === '--live';
  if (!live && (args.length !== 1 || !['login', 'status'].includes(verb))) fail('usage', 'usage: ' + AZURE_USAGE);
  if (verb === 'login' && (!process.stdin.isTTY || !process.stderr.isTTY || (env.CI && env.CI !== 'false'))) {
    fail('refused', 'Azure browser sign-in requires an interactive terminal. Run pagefeather auth azure login there.');
  }
  if (!env.PATH) fail('refused', missing);
  if (env.AZURE_CONFIG_DIR && !isAbsolute(env.AZURE_CONFIG_DIR)) fail('refused', 'Use an absolute AZURE_CONFIG_DIR.');
  const childEnv = azureEnv(env);
  if (live) {
    const raw = await azure(LIVE, childEnv);
    if (!/^[0-9]{10}(?:\r?\n)?$/.test(raw)) fail('auth', 'Azure CLI returned no valid expiry. Update the Azure CLI and retry.');
    const expiry = Number(raw);
    if (expiry <= Math.floor(Date.now() / 1000)) fail('auth', 'Azure token expired. ' + retry);
    io.out(JSON.stringify({ expires_on: expiry }));
    return;
  }
  if (verb === 'login') await azure(LOGIN, childEnv);
  const output = await azure(STATUS, childEnv);
  let rows;
  try { rows = JSON.parse(output); } catch { /* Do not include parser input in an error. */ }
  if (Array.isArray(rows) && rows.length === 0) fail('auth', 'No default Azure subscription. ' + retry);
  const account = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
  if (![account?.subscriptionId, account?.tenantId].every(id => typeof id === 'string' && UUID.test(id))) {
    throw new Error('Azure CLI returned invalid or ambiguous subscription metadata. Check az account list.');
  }
  io.out(JSON.stringify({ provider: 'azure', source: 'cache', subscriptionId: account.subscriptionId, tenantId: account.tenantId }));
}
