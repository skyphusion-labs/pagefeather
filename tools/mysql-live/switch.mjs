#!/usr/bin/env node
// pagefeather#4317: move one test site from Hyperdrive to the direct MySQL transport, in place.
//
//   node tools/mysql-live/switch.mjs --name SCRIPT --account ID --database NAME --secrets-file FILE
//
// Env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID (must equal --account).
// FILE is the mode 600 JSON that `deploy/azure-mysql/site_db.py rotate --out` writes: host, port, user, password.
// It removes HYPERDRIVE, adds MYSQL_TRANSPORT=direct and the four MYSQL_DIRECT_* secrets, keeps every other binding,
// turns on Workers Logs with invocation logs, and reads all of it back from the serving version. No value from FILE
// and no reply body is ever printed. This tool is for a disposable test site. It is not a product command.
import { constants, openSync, fstatSync, readFileSync, closeSync } from 'node:fs';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { directEndpoint } from '../../deploy/provision/mysql-endpoint.mjs';
import { DIRECT_NAMES, mysqlTransport } from '../../deploy/provision/mysql-transport.mjs';
import { isMain } from '../../deploy/provision/is-main.mjs';

const API = 'https://api.cloudflare.com/client/v4';
const ADDED = ['MYSQL_TRANSPORT', ...DIRECT_NAMES];
// Settings that a change of bindings must not move.
const KEPT_SETTINGS = ['compatibility_date', 'compatibility_flags', 'placement', 'tags', 'usage_model', 'limits'];
export const OBSERVABILITY = Object.freeze({
  enabled: true, head_sampling_rate: 1, logs: { enabled: true, invocation_logs: true, head_sampling_rate: 1 },
});

export class Refusal extends Error {}
// No readable reply: a write that was sent may have arrived.
class NoReply extends Refusal {}
const refuse = message => { throw new Refusal(message); };

export function readSecrets(path) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    refuse('the secrets file cannot be opened (a link is refused)');
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o600) refuse('the secrets file must be your own regular file with mode 0600'); // guard:mode
    let data;
    try {
      data = JSON.parse(readFileSync(fd, 'utf8'));
    } catch {
      refuse('the secrets file is not JSON');
    }
    const text = value => typeof value === 'string' && value.trim() !== '' && !/[\u0000-\u001f\u007f]/.test(value);
    if (!data || !['host', 'user', 'password'].every(key => text(data[key])) || data.port !== 3306) refuse('the secrets file needs host, port 3306, user and password');
    if (!directEndpoint(data.host)) refuse('the host in the secrets file is not an Azure MySQL host name'); // guard:host
    return data;
  } finally {
    closeSync(fd);
  }
}

function client({ token, account, name, fetchImpl }) {
  const script = `/accounts/${account}/workers/scripts/${name}`;
  // Only the method, a fixed label, the status and numeric codes may reach an error: a reply can echo a secret.
  return async function call(method, path, label, body) {
    let response, reply;
    const init = { method, redirect: 'error', headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60000) };
    if (body instanceof FormData) init.body = body;
    else if (body) { init.body = JSON.stringify(body); init.headers['content-type'] = 'application/json'; }
    try {
      response = await fetchImpl(API + script + path, init);
      reply = await response.json();
    } catch {
      throw new NoReply(`${method} ${label}: no readable reply`);
    }
    if (!response.ok || reply?.success !== true) {
      const codes = (reply?.errors ?? []).map(e => e?.code).filter(Number.isInteger).join(',');
      refuse(`${method} ${label}: HTTP ${Number(response.status)}${codes ? ` code ${codes}` : ''}`);
    }
    return reply.result;
  };
}

// The serving version: the newest deployment, one version at 100%. GET /settings can be stale (#1063).
async function serving(call) {
  const deployments = (await call('GET', '/deployments', 'deployments'))?.deployments;
  if (!Array.isArray(deployments) || !deployments.length || !deployments.every(d => Number.isFinite(Date.parse(d?.created_on)))) refuse('the deployments cannot be read');
  const [latest] = [...deployments].sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on));
  const version = latest.versions?.length === 1 && latest.versions[0].percentage === 100 ? latest.versions[0].version_id : null;
  if (typeof version !== 'string' || !/^[a-f0-9-]{36}$/i.test(version)) refuse('there is no single serving version at 100%');
  const bindings = (await call('GET', `/versions/${version}`, 'version'))?.resources?.bindings;
  if (!Array.isArray(bindings)) refuse('the serving version has no binding list');
  return { version, bindings };
}

const byName = bindings => new Map(bindings.map(b => [b.name, b]));
const shape = bindings => bindings.map(b => `${b.name}:${b.type}`).sort().join(' ');

// Every name that moved between two binding lists, apart from the ones the switch is for.
export function changedBindings(before, after) {
  const old = byName(before), now = byName(after);
  const names = new Set([...old.keys(), ...now.keys()]);
  for (const name of ['HYPERDRIVE', ...ADDED]) names.delete(name);
  return [...names].filter(name => !isDeepStrictEqual(old.get(name), now.get(name))).sort();
}

export async function switchToDirect(options, { fetchImpl = fetch, say = console.log, sleep = ms => new Promise(r => setTimeout(r, ms)) } = {}) {
  const { name, account, database, secretsFile, env = process.env } = options;
  const id = /^[a-f0-9]{32}$/;
  if (!id.test(account ?? '') || env.CLOUDFLARE_ACCOUNT_ID !== account) refuse('CLOUDFLARE_ACCOUNT_ID is not the account given with --account. Nothing was sent.'); // guard:account
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name ?? '')) refuse('--name is not a Worker name');
  if (!/^[a-z0-9]{1,64}$/.test(database ?? '')) refuse('--database is not a site database name');
  if (!env.CLOUDFLARE_API_TOKEN) refuse('CLOUDFLARE_API_TOKEN is not set');
  const secrets = readSecrets(secretsFile);
  const call = client({ token: env.CLOUDFLARE_API_TOKEN, account, name, fetchImpl });

  const before = await serving(call);
  if (mysqlTransport(before.bindings) !== 'hyperdrive') refuse('this Worker is not on one HYPERDRIVE binding with no direct secrets. Nothing was changed.'); // guard:source
  const settings = await call('GET', '/settings', 'settings');
  // `inherit` takes from the latest settings. If they differ from the serving version, a binding could be lost.
  if (!Array.isArray(settings?.bindings) || shape(settings.bindings) !== shape(before.bindings)) refuse('the settings and the serving version list different bindings, so one could be lost. Nothing was changed.'); // guard:stale
  const scriptSettings = await call('GET', '/script-settings', 'script settings');

  const values = [secrets.host, database, secrets.user, secrets.password];
  const added = [{ type: 'plain_text', name: 'MYSQL_TRANSPORT', text: 'direct' },
    ...DIRECT_NAMES.map((binding, i) => ({ type: 'secret_text', name: binding, text: values[i] }))];
  const kept = before.bindings.filter(b => b.name !== 'HYPERDRIVE');
  if (mysqlTransport([...kept, ...added]) !== 'direct') refuse('a Hyperdrive binding would stay. Nothing was changed.'); // guard:stays
  const form = new FormData();
  form.append('settings', new Blob([JSON.stringify({ bindings: [...kept.map(b => ({ type: 'inherit', name: b.name })), ...added] })], { type: 'application/json' }));
  say(`before: version ${before.version}, ${before.bindings.length} bindings`);
  await call('PATCH', '/settings', 'settings', form).catch(error => {
    if (error instanceof NoReply) refuse(`${error.message}. The write may have arrived, so the Worker can be changed; the version before was ${before.version}.`); // guard:noreply
    throw error;
  });

  // From here the Worker is changed. A failed read back names the version to go back to.
  const changed = message => refuse(`${message}. The Worker WAS changed; the version before was ${before.version}.`);
  const readBack = async operation => {
    try { return await operation; }
    catch (error) {
      if (error instanceof Refusal) changed(error.message);
      throw error;
    }
  };
  let after = await readBack(serving(call));
  for (let i = 0; after.version === before.version && i < 20; i++) {
    await sleep(3000);
    after = await readBack(serving(call));
  }
  if (after.version === before.version) changed('no new serving version');
  if (after.bindings.some(b => b.name === 'HYPERDRIVE' || b.type === 'hyperdrive')) changed('a Hyperdrive binding stayed'); // guard:stayed
  if (mysqlTransport(after.bindings) !== 'direct') changed('the direct selector and its four secrets do not read back');
  const moved = changedBindings(before.bindings, after.bindings);
  if (moved.length) changed(`bindings lost or changed: ${moved.join(', ')}`); // guard:lost

  await call('PATCH', '/script-settings', 'script settings', { observability: OBSERVABILITY }).catch(error => {
    changed(error.message); // guard:logswrite
    throw error;
  });
  const logs = await readBack(call('GET', '/script-settings', 'script settings'));
  if (logs?.observability?.logs?.invocation_logs !== true || logs.observability.enabled !== true) changed('Workers Logs with invocation logs does not read back');
  if (!isDeepStrictEqual(logs.tags ?? null, scriptSettings?.tags ?? null)) changed('the Worker tags moved');
  const now = await readBack(call('GET', '/settings', 'settings'));
  const settingsMoved = KEPT_SETTINGS.filter(key => !isDeepStrictEqual(settings[key], now?.[key]));
  if (settingsMoved.length) changed(`settings changed: ${settingsMoved.join(', ')}`); // guard:settings
  say(`after: version ${after.version}, transport direct`);
  for (const b of [...after.bindings].sort((a, z) => a.name.localeCompare(z.name))) say(`  ${b.name} ${b.type}`);
  say('invocation logs: on. Secret values cannot be read back; only their names and types were checked.');
  return { before: before.version, after: after.version };
}

if (isMain(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { name: { type: 'string' }, account: { type: 'string' }, database: { type: 'string' }, 'secrets-file': { type: 'string' } } });
    await switchToDirect({ name: values.name, account: values.account, database: values.database, secretsFile: values['secrets-file'] });
  } catch (error) {
    console.error(error instanceof Refusal ? `switch refused: ${error.message}` : `switch failed: ${error?.code ?? error?.name ?? 'error'}`);
    process.exitCode = 1;
  }
}
