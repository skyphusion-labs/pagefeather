// The closed table of the CLI commands that the service can run (#3232). This module is
// the only one that imports execution.mjs. A route gives a command id, a tenant and typed
// inputs; the server owns each other word of the command line and the environment.
import { lstat, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execute } from './execution.mjs';
import { limitStatus, processPool } from './status-limit.mjs';
import { projectStatus, outcomes } from './status-result.mjs';
import { PREFLIGHT_WORDS, projectPreflight, unknownPreflight } from './preflight-result.mjs';
import { preflightRate } from './preflight-rate.mjs';
import { STATE_DIR, overlaps, tenantProfiles } from './tenant-profile.mjs';

export const STATUS_COMMAND = 'site status';
export const PREFLIGHT_COMMAND = 'site add preflight';

const freeze = value => {
  if (value && typeof value === 'object' && !(value instanceof RegExp)) Object.values(value).forEach(freeze);
  return Object.freeze(value);
};
const serviceName = /^[a-z0-9][a-z0-9-]*$/;
// The site name pattern of the CLI (deploy/provision/shared.mjs), 30 characters at most.
const siteName = /^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$/;
const environment = ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID'];

export const COMMANDS = freeze({
  [STATUS_COMMAND]: {
    input: ['site'],
    argv: ['site', 'status', { value: 'name' }, '--edge', 'cloudflare', '--state', { value: 'stateDir' }, '--json'],
    values: { name: serviceName, stateDir: STATE_DIR },
    timeout: 10000, maxBytes: 65536, environment,
    project: (cli, id) => projectStatus({ kind: 'status', siteId: id, outcome: outcomes[cli.code],
      cli: { ...cli, error: cli.error ?? null, state: cli.result?.report?.state } }, id),
  },
  [PREFLIGHT_COMMAND]: {
    input: ['name'],
    argv: ['site', 'add', { value: 'name' }, '--edge', 'cloudflare', '--state', { value: 'stateDir' }, '--preflight', '--json'],
    values: { name: siteName, stateDir: STATE_DIR },
    timeout: 30000, maxBytes: 65536, environment,
    project: projectPreflight,
  },
});

// The second check, on the argument list as it goes to the process. Each word is fixed
// or is a value that matches its pattern. A value pattern starts with a letter, a digit
// or "/", so no value can be a flag, "--" or "--flag=value".
export function checkArgv(id, argv) {
  if (!Object.hasOwn(COMMANDS, id)) return false;
  const row = COMMANDS[id];
  return Array.isArray(argv) && argv.length === row.argv.length && row.argv.every((part, index) => {
    const word = argv[index];
    if (typeof part === 'string') return word === part;
    return typeof word === 'string' && row.values[part.value].test(word);
  });
}

// The metadata of the installed CLI says which command and mode may run for a remote caller.
export function liveCommands(metadata) {
  const variants = id => {
    const command = metadata?.commands?.find(item => item.id === id);
    return { command, variants: command?.capability?.variants?.filter(item => item.edge === 'cloudflare') ?? [] };
  };
  const status = variants('site status'), add = variants('site add');
  const live = new Set();
  if (status.command?.exposure === 'remote' && status.variants.some(item => item.exposure === 'remote')) live.add(STATUS_COMMAND);
  if (add.variants.some(item => item.preflightExposure === 'remote-preflight')) live.add(PREFLIGHT_COMMAND);
  return live;
}

function preflightSchema(command) {
  const row = COMMANDS[PREFLIGHT_COMMAND];
  const name = { type: 'string', pattern: row.values.name.source };
  const object = properties => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
  return {
    summary: command.description + ' (preflight)',
    request: object(Object.fromEntries(row.input.map(key => [key, name]))),
    response: object({ kind: { const: 'preflight' }, site: name, state: { enum: PREFLIGHT_WORDS.states },
      checks: { type: 'array', items: object({ id: { enum: PREFLIGHT_WORDS.checkIds }, state: { enum: PREFLIGHT_WORDS.checkStates } }) } }),
  };
}

// The preflight adapter of a host, or undefined when its switch is off.
export function preflightOf(commands) {
  const schema = commands.preflightSchema();
  return schema && {
    schema,
    available: tenant => commands.available(PREFLIGHT_COMMAND, tenant),
    run: (tenant, inputs, options) => commands.run(PREFLIGHT_COMMAND, tenant, inputs, options),
  };
}

// The working folder of a child: empty, a real folder of the service user, and closed to others.
async function emptyFolder(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) return false;
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink() && (info.mode & 0o077) === 0 &&
      info.uid === process.getuid() && !(await readdir(path)).length;
  } catch { return false; }
}

// One instance for one service: it holds the process pool of all commands. The HTTP
// handler authorizes the caller before it calls here.
export async function commandService({ packageRoot, version, node, sites, profiles = [], preflight = false, workDir,
  environment: values = process.env, now = Date.now, log = console.error }) {
  if (![packageRoot, node].every(path => typeof path === 'string' && isAbsolute(path))) {
    throw new Error('Invalid CLI configuration');
  }
  const pkg = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
  if (pkg.name !== 'pagefeather' || pkg.version !== version || pkg.bin?.pagefeather !== 'bin/pagefeather.mjs') {
    throw new Error('Unexpected CLI package');
  }
  const load = path => import(pathToFileURL(join(packageRoot, path)).href);
  const grammar = await load('deploy/provision/grammar.mjs');
  const { cloudflare } = await load('deploy/provision/cloudflare-edges.mjs');
  const { metadataDocument } = await load('deploy/provision/discovery.mjs');
  const metadata = await metadataDocument();
  const live = liveCommands(metadata);
  if (!grammar.SITE_VERBS?.includes('status') || !Array.isArray(grammar.WRITE_VERBS) ||
      grammar.WRITE_VERBS.includes('status') || !cloudflare.verbs.status || !live.has(STATUS_COMMAND)) {
    throw new Error('CLI status metadata unavailable');
  }
  const targets = new Map();
  for (const site of sites) {
    if (![site.tenant, site.id, site.name].every(value => typeof value === 'string' && serviceName.test(value)) ||
        typeof site.stateDir !== 'string' || !STATE_DIR.test(site.stateDir) || site.edge !== 'cloudflare' ||
        !/^[A-Z][A-Z0-9_]*$/.test(site.tokenEnv) || !/^[a-f0-9]{32}$/i.test(site.accountId)) {
      throw new Error('Invalid site configuration');
    }
    const key = JSON.stringify([site.tenant, site.id]);
    if (targets.has(key)) throw new Error('Duplicate site configuration');
    targets.set(key, { ...site });
  }
  const refused = code => log('pagefeather management: ' + code);
  if (workDir !== undefined) {
    if (!await emptyFolder(workDir)) throw new Error('The work folder must be an empty private folder of the service user');
    const kept = [packageRoot, ...[...targets.values(), ...profiles].map(entry => entry?.stateDir)];
    for (const path of kept.filter(path => typeof path === 'string' && isAbsolute(path))) {
      if (await overlaps(workDir, path)) throw new Error('The work folder must be apart from the package and each state folder');
    }
  }
  let offered = new Map();
  if (preflight === true) {
    if (!live.has(PREFLIGHT_COMMAND)) refused('preflight_cli_unavailable');
    else if (workDir === undefined) refused('preflight_work_folder_missing');
    else offered = await tenantProfiles(profiles, [...targets.values()], refused);
  }
  const pool = processPool(), rate = preflightRate(now);

  // Both credential values come from the server. An absent one starts no process.
  const credentials = ({ tokenEnv, accountId }) => {
    const token = values[tokenEnv];
    return typeof token === 'string' && token ? { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId } : null;
  };
  // The one path to a process.
  const start = async (id, words, env, signal) => {
    const row = COMMANDS[id];
    const args = row.argv.map(part => typeof part === 'string' ? part : words[part.value]);
    if (!checkArgv(id, args)) return { kind: 'invalid_configuration' };
    // All tenants share this folder, so it is read again before each start.
    if (workDir !== undefined && !await emptyFolder(workDir)) {
      refused('work_folder_refused');
      return { kind: 'work_folder_refused' };
    }
    return execute({ node, entry: join(packageRoot, 'bin/pagefeather.mjs'), cwd: workDir ?? packageRoot, args,
      env: Object.fromEntries(row.environment.map(name => [name, env[name]])),
      timeout: row.timeout, maxBytes: row.maxBytes, signal });
  };

  const status = limitStatus(async (tenant, id, { signal }) => {
    const site = targets.get(JSON.stringify([tenant, id]));
    if (!site) return { kind: 'not_found' };
    const env = credentials(site);
    if (!env) return { kind: 'unavailable' };
    const execution = await start(STATUS_COMMAND, { name: site.name, stateDir: site.stateDir }, env, signal);
    if (execution.kind === 'work_folder_refused') return { kind: 'unavailable' };
    if (execution.kind !== 'result') return { kind: 'unknown' };
    return COMMANDS[STATUS_COMMAND].project(execution.result, id);
  }, { pool });

  // A preflight is never joined: each caller gets the result of its own name.
  async function preflightSite(tenant, name, signal) {
    const profile = offered.get(tenant);
    const env = profile && credentials(profile);
    if (!env) return { kind: 'unavailable' };
    if (rate.full(tenant)) return { kind: 'limited' };
    const release = pool.take(tenant);
    if (!release) return { kind: 'busy' };
    try {
      // The disk can change after the start (#4249). The folder must pass the start checks again
      // and have the same real path.
      const current = (await tenantProfiles(profiles, [...targets.values()], () => {})).get(tenant);
      if (current?.real !== profile.real) {
        refused('preflight_state_folder_changed');
        return { kind: 'unavailable' };
      }
      // Other starts can be counted during the wait (#4259). No await is between this check and the count.
      const overRate = rate.full(tenant);
      if (overRate) return { kind: 'limited' };
      rate.started(tenant);
      const execution = await start(PREFLIGHT_COMMAND, { name, stateDir: profile.stateDir }, env, signal);
      return { kind: 'preflight', result: execution.kind === 'result'
        ? COMMANDS[PREFLIGHT_COMMAND].project(execution.result, name) : unknownPreflight(name) };
    } finally { release(); }
  }

  return {
    // The request and response schemas of the preflight, from the row and the metadata.
    // They follow the host switch only, so no tenant changes them.
    preflightSchema() {
      if (preflight !== true || !live.has(PREFLIGHT_COMMAND)) return undefined;
      return preflightSchema(metadata.commands.find(item => item.id === 'site add'));
    },
    available: (id, tenant) => live.has(id) && (id !== PREFLIGHT_COMMAND || offered.has(tenant)),
    async run(id, tenant, inputs, { signal } = {}) {
      if (!Object.hasOwn(COMMANDS, id)) return { kind: 'unknown_command' };
      const row = COMMANDS[id];
      if (typeof tenant !== 'string' || !inputs || Object.keys(inputs).length !== row.input.length ||
          !row.input.every(key => typeof inputs[key] === 'string')) return { kind: 'invalid_input' };
      if (id === STATUS_COMMAND) return status(tenant, inputs.site, { signal });
      if (!row.values.name.test(inputs.name)) return { kind: 'invalid_input' };
      return preflightSite(tenant, inputs.name, signal);
    },
  };
}
