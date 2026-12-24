// The closed table of the CLI commands that the service can run (#3232). This module is
// the only one that imports execution.mjs. A route gives a command id, a tenant and typed
// inputs; the server owns each other word of the command line and the environment.
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { execute, nodeVersion } from './execution.mjs';
import { limitStatus, processPool } from './status-limit.mjs';
import { projectStatus, outcomes } from './status-result.mjs';
import { PREFLIGHT_WORDS, projectPreflight, unknownPreflight } from './preflight-result.mjs';
import { preflightRate } from './preflight-rate.mjs';
import { STATE_DIR, overlaps, tenantProfiles, writeProfiles } from './tenant-profile.mjs';
import { SITE_ADD_SWITCH, SITE_ADD_TIMEOUT, bundlePin, cliCache, siteAddService } from './site-add.mjs';
import { writesEnabled } from './hosts/guard.mjs';

export const STATUS_COMMAND = 'site status';
export const PREFLIGHT_COMMAND = 'site add preflight';
// The one command that writes (#4328). run() never starts it: only siteAdd() does.
export const ADD_COMMAND = 'site add';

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
  [ADD_COMMAND]: {
    input: ['name'],
    argv: ['site', 'add', { value: 'name' }, '--edge', 'cloudflare', '--state', { value: 'stateDir' }, '--db', 'sqlite',
      '--retry-file', { value: 'retryFile' }, '--token-file', { value: 'tokenFile' }, '--admin-file', { value: 'adminFile' },
      '--json'],
    values: { name: siteName, stateDir: STATE_DIR, retryFile: STATE_DIR, tokenFile: STATE_DIR, adminFile: STATE_DIR },
    // W14, #4328: the declared waits of the CLI and 600000 ms for requests. A run above it is stopped and is unknown.
    timeout: SITE_ADD_TIMEOUT, maxBytes: 1048576, environment,
  },
});

// Words that the add never has. Some of them change what the CLI writes, or to where.
const NOT_IN_ADD = ['--resume', '--preflight', '--profile', '--cloudflare-token-file', '--placement', '--hyperdrive',
  '--planetscale', '--sample-store', '--attach', '--create', '--', '--help', '-h'];

// The second check of the add, written apart from the row (W11): a changed row does not
// change what this function accepts. `words` are the values that the server made.
export function checkAddArgv(argv, words) {
  if (!Array.isArray(argv) || argv.some(word => typeof word !== 'string' || NOT_IN_ADD.includes(word) ||
      word.startsWith('--') && word.includes('='))) return false;
  if (['--retry-file', '--token-file', '--admin-file'].some(flag => argv.filter(word => word === flag).length !== 1)) {
    return false;
  }
  const exact = ['site', 'add', words.name, '--edge', 'cloudflare', '--state', words.stateDir, '--db', 'sqlite',
    '--retry-file', words.retryFile, '--token-file', words.tokenFile, '--admin-file', words.adminFile, '--json'];
  return argv.length === exact.length && exact.every((word, index) => argv[index] === word);
}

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
  // Its own class: the preflight class never starts an add (W9).
  if (add.variants.some(item => item.addExposure === 'remote-add')) live.add(ADD_COMMAND);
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
  environment: values = process.env, now = Date.now, log = console.error, add }) {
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

  // The add needs the write switch, its own switch, a work folder and a write profile for the tenant (W13, W18). A
  // fault leaves status and preflight as they are.
  const addOn = add !== undefined && writesEnabled(add.writes) && add.siteAdd === SITE_ADD_SWITCH;
  let writers = new Map();
  if (addOn) {
    if (!live.has(ADD_COMMAND)) refused('add_cli_unavailable');
    else if (workDir === undefined) refused('add_work_folder_missing');
    else if (!await bundlePin(packageRoot, version)) refused('add_bundle_pin_unavailable');
    else {
      // A write root is also apart from the management database and from the cache of the CLI.
      let cache;
      try { cache = cliCache(add.home); } catch { refused('add_home_unavailable'); }
      if (cache) {
        const apart = [workDir, packageRoot, cache];
        if (add.database !== undefined) apart.push(dirname(await realpath(add.database)));
        writers = await writeProfiles(add.profiles, { preflight: profiles, sites: [...targets.values()], values,
          offered: await tenantProfiles(profiles, [...targets.values()], () => {}), apart, refused });
      }
    }
  }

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

  // The one path to the process of an add. No caller of commandService gets it.
  const launchAdd = async (words, token, accountId, keep) => {
    const row = COMMANDS[ADD_COMMAND];
    const args = row.argv.map(part => typeof part === 'string' ? part : words[part.value]);
    if (!checkArgv(ADD_COMMAND, args) || !checkAddArgv(args, words)) return { kind: 'invalid_configuration' };
    if (!await emptyFolder(workDir)) return refused('work_folder_refused') ?? { kind: 'work_folder_refused' };
    // No signal: a client that leaves stops nothing. Only the time limit of the row does (W14).
    return execute({ node, entry: join(packageRoot, 'bin/pagefeather.mjs'), cwd: workDir, args,
      env: { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId }, timeout: row.timeout,
      maxBytes: row.maxBytes, keep });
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
      // Counted before the wait (#4259): no await is between the check of the rate and this
      // count, and a folder that is refused counts too.
      rate.started(tenant);
      // The disk can change after the start (#4249). The folder must pass the start checks again
      // and have the same real path.
      const current = (await tenantProfiles(profiles, [...targets.values()], () => {})).get(tenant);
      if (current?.real !== profile.real) {
        refused('preflight_state_folder_changed');
        return { kind: 'unavailable' };
      }
      const execution = await start(PREFLIGHT_COMMAND, { name, stateDir: profile.stateDir }, env, signal);
      return { kind: 'preflight', result: execution.kind === 'result'
        ? COMMANDS[PREFLIGHT_COMMAND].project(execution.result, name) : unknownPreflight(name) };
    } finally { release(); }
  }

  return {
    // The pinned CLI version of the configuration, and the version that the Node file
    // reports. A host reads this one time at its start (#4248).
    async versions(limit) {
      const running = await nodeVersion(node, limit);
      return Object.freeze({ cli: version, ...(running && { nodejs: running }) });
    },
    // The request and response schemas of the preflight, from the row and the metadata.
    // They follow the host switch only, so no tenant changes them.
    preflightSchema() {
      if (preflight !== true || !live.has(PREFLIGHT_COMMAND)) return undefined;
      return preflightSchema(metadata.commands.find(item => item.id === 'site add'));
    },
    available: (id, tenant) => id !== ADD_COMMAND && live.has(id) && (id !== PREFLIGHT_COMMAND || offered.has(tenant)),
    // The site add service of the local host, or undefined when a switch is off. `store` is
    // a management store with the command 'site-add'.
    siteAdd(store) {
      if (!addOn) return undefined;
      const service = siteAddService({ store, launch: launchAdd, pool, profiles: writers, values, log: refused, wait: add.wait,
        // Read before the claim, so a file in the folder leaves the add queued.
        workFolder: async () => await emptyFolder(workDir) || (refused('work_folder_refused'), false),
        // W5: the inputs that the approval holds. The service reads them again before the claim.
        inputs: async () => {
          const pin = await bundlePin(packageRoot, version);
          return pin && { version, tag: pin.tag, bundle: pin.sha256Wp, command: ADD_COMMAND,
            argv: COMMANDS[ADD_COMMAND].argv, writes: add.writes, siteAdd: add.siteAdd };
        } });
      // Live when one tenant has a valid write profile. OpenAPI lists the add only then (P19).
      return { ...service, live: writers.size > 0 };
    },
    async run(id, tenant, inputs, { signal } = {}) {
      if (!Object.hasOwn(COMMANDS, id) || id === ADD_COMMAND) return { kind: 'unknown_command' };
      const row = COMMANDS[id];
      if (typeof tenant !== 'string' || !inputs || Object.keys(inputs).length !== row.input.length ||
          !row.input.every(key => typeof inputs[key] === 'string')) return { kind: 'invalid_input' };
      if (id === STATUS_COMMAND) return status(tenant, inputs.site, { signal });
      if (!row.values.name.test(inputs.name)) return { kind: 'invalid_input' };
      return preflightSite(tenant, inputs.name, signal);
    },
  };
}
