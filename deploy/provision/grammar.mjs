// The new grammar (pagefeather#3157; design docs/engineering/cli-unification.md 3.2, 3.5, 4). PURE: no file, no network, no
// spawn. It does three things:
//   parseShell   splits an argv into the flags the shell owns (--edge --db --attach --create --state --profile --preflight
//                --json --cloudflare-token-file) and the rest, which every edge parses itself, untouched.
//   toLegacy     turns `site <verb> <site> ...` for one edge into the argv that edge already understands.
//   ALIASES      the 0.x spellings, each a pure function from old argv to new argv (null when it cannot translate faithfully,
//                so the old spelling then runs exactly as it did).
import { basename } from 'node:path';
import { fail, isSiteName } from './site-state.mjs';

export const ALIAS_REMOVE_IN = '0.8.0';
export const EDGES = ['cloudflare', 'cloudflare-wfp', 'bunny', 'azion', 'fastedge', 'wasmer'];
export const RUN_DIR_EDGES = ['bunny', 'azion', 'fastedge', 'wasmer'];
export const DEFAULT_EDGE = 'cloudflare';
export const DEFAULT_DB = 'sqlite';
export const DBS = ['sqlite', 'mysql'];
export const SITE_VERBS = ['add', 'list', 'status', 'check', 'update', 'rollback', 'backup', 'restore', 'remove', 'jobs', 'hostname'];
// A verb that changes something: it takes the site lock and (for a Cloudflare edge) needs no read-only shortcut.
export const WRITE_VERBS = ['add', 'update', 'rollback', 'backup', 'restore', 'remove', 'jobs', 'hostname'];
export const JOB_VERBS = ['start', 'check', 'stop'];
export const DB_VERBS = { create: ['planetscale', 'azure'], attach: ['external', 'aws', 'gcp'] };

export const SITE_USAGE = `usage: pagefeather site <add|list|status|check|update|rollback|backup|restore|remove|jobs|hostname> [<site>] [--edge <edge>] [options]
  --edge <${EDGES.join('|')}>   default ${DEFAULT_EDGE}; after add, read from the site record
  --db sqlite|mysql   add only; default sqlite. MySQL needs --attach <ref> or --create <provider>; there is no default.
  --attach <ref>      an existing database: a Hyperdrive id (cloudflare, cloudflare-wfp) or a config file (the other edges)
  --create <provider> make one: planetscale (cloudflare), wasmer (wasmer)
  --state <dir>       the site record directory (the run directory, for bunny, azion, fastedge and wasmer); default ./.pagefeather
  --cloudflare-token-file <path>   a mode 600 file holding the Cloudflare API token (or set CLOUDFLARE_API_TOKEN)
  --profile <name>    use a Cloudflare browser session (pagefeather auth cloudflare login --profile <name>)
  --preflight         read-only checks, then stop
  --json              print one JSON object {schema, ok, code, command, site, result, error} on stdout; text goes to stderr
Exit codes: 0 done, 1 failed, 2 refused before any change, 3 partly done.
Every other flag is the edge's own (pagefeather site <verb> --edge <edge> --help).`;
export const DB_USAGE = `usage: pagefeather db create <${DB_VERBS.create.join('|')}> --name <config-name> [--out FILE] [--dry-run] [--preflight] [--json]
       pagefeather db attach <${DB_VERBS.attach.join('|')}> --name <config-name> [--out FILE] [--dry-run] [--preflight] [--json]
The provider is required. There is no default. --preflight is a read-only check (planetscale and azure).`;
export const EDGE_USAGE = `usage: pagefeather edge <setup|teardown> --edge <cloudflare-wfp|azion|fastedge> [options] [--preflight] [--json]
  cloudflare-wfp  the shared pieces of a SaaS zone: --zone-name <zone> (teardown is a dry run unless --yes)
  azion, fastedge  the staging for a run directory: --state <run-dir> and the edge's own flags`;

const SHELL_VALUE = { '--edge': 'edge', '--db': 'db', '--attach': 'attach', '--create': 'create', '--state': 'state', '--profile': 'profile', '--cloudflare-token-file': 'tokenFile' };
const SHELL_BOOL = { '--preflight': 'preflight', '--json': 'json' };

// Split the shell flags from the rest. `--flag=value` is read too. A shell flag twice, or with no value, is a usage refusal.
export function parseShell(argv, usage) {
  const shell = {};
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') { rest.push(...argv.slice(i)); break; }
    const [flag, inline] = a.startsWith('--') && a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    if (Object.hasOwn(SHELL_BOOL, flag) && inline === undefined) {
      if (shell[SHELL_BOOL[flag]]) fail('usage', `${flag} is given twice.\n${usage}`);
      shell[SHELL_BOOL[flag]] = true;
    } else if (Object.hasOwn(SHELL_VALUE, flag)) {
      const key = SHELL_VALUE[flag];
      const value = inline ?? argv[++i];
      if (shell[key] !== undefined) fail('usage', `${flag} is given twice.\n${usage}`);
      if (typeof value !== 'string' || value === '' || (inline === undefined && value.startsWith('--'))) fail('usage', `${flag} needs a value.\n${usage}`);
      shell[key] = value;
    } else rest.push(a);
  }
  if (shell.edge !== undefined && !EDGES.includes(shell.edge)) fail('usage', `--edge ${JSON.stringify(shell.edge.slice(0, 40))} is not an edge. Use one of ${EDGES.join(', ')}.`);
  if (shell.db !== undefined && !DBS.includes(shell.db)) fail('usage', `--db ${JSON.stringify(shell.db.slice(0, 40))} is not a database. Use sqlite or mysql.`);
  return { shell, rest };
}

// `site <verb> [<sub>] [<site>] ...`: the verb, the jobs sub-verb and the site come first, in that order; the rest is the edge's.
export function parseSite(argv) {
  const { shell, rest } = parseShell(argv, SITE_USAGE);
  const [verb, ...after] = rest;
  if (!verb || verb.startsWith('-')) fail('usage', SITE_USAGE);
  if (!SITE_VERBS.includes(verb)) fail('usage', `${JSON.stringify(verb.slice(0, 40))} is not a site command.\n${SITE_USAGE}`);
  let sub;
  let tail = after;
  if (verb === 'jobs') {
    sub = tail[0];
    if (!JOB_VERBS.includes(sub)) fail('usage', `site jobs takes ${JOB_VERBS.join(', ')}.\n${SITE_USAGE}`);
    tail = tail.slice(1);
  }
  let site;
  if (verb !== 'list') {
    if (!tail.length || tail[0].startsWith('-')) fail('usage', `site ${verb} needs a <site> name first.\n${SITE_USAGE}`);
    [site, ...tail] = tail;
  }
  return { shell, verb, sub, site, rest: tail };
}

export function parseDb(argv) {
  const { shell, rest } = parseShell(argv, DB_USAGE);
  const [verb, provider, ...tail] = rest;
  if (!Object.hasOwn(DB_VERBS, verb ?? '')) fail('usage', DB_USAGE);
  if (!DB_VERBS[verb].includes(provider)) {
    fail('usage', `db ${verb} takes ${DB_VERBS[verb].join(', ')}${typeof provider === 'string' && !provider.startsWith('-') ? `; ${JSON.stringify(provider.slice(0, 40))} is not one of them` : ''}.\n${DB_USAGE}`);
  }
  for (const k of ['edge', 'db', 'attach', 'create', 'state', 'profile', 'tokenFile']) if (shell[k] !== undefined) fail('usage', `db ${verb} does not take --${k === 'tokenFile' ? 'cloudflare-token-file' : k}.\n${DB_USAGE}`);
  return { shell, verb, provider, rest: tail };
}

export function parseEdge(argv) {
  const { shell, rest } = parseShell(argv, EDGE_USAGE);
  const [verb, ...tail] = rest;
  if (!['setup', 'teardown'].includes(verb)) fail('usage', EDGE_USAGE);
  if (!shell.edge) fail('usage', `edge ${verb} needs --edge.\n${EDGE_USAGE}`);
  return { shell, verb, rest: tail };
}

const need = (edge, what) => fail('unsupported', `${edge} does not support ${what}. Nothing was run.`);

// The database flags of `site add` for one edge, as the legacy argv spells them.
function dbFlags(edge, shell) {
  const db = shell.db ?? DEFAULT_DB;
  const { attach, create } = shell;
  if (db === 'sqlite') {
    if (attach !== undefined || create !== undefined) fail('usage', '--attach and --create belong to --db mysql. Nothing was run.');
    if (edge === 'wasmer') need('wasmer', '--db sqlite (it needs MySQL: --attach <config-file> or --create wasmer)');
    return edge === 'cloudflare' || edge === 'azion' ? [] : edge === 'cloudflare-wfp' ? ['--kind', 'wp'] : ['--kind', 'sqlite'];
  }
  if ((attach === undefined) === (create === undefined)) fail('usage', '--db mysql needs exactly one of --attach <ref> or --create <provider>; there is no default. Nothing was run.');
  if (attach !== undefined) {
    if (edge === 'azion') need('azion', 'a database at site add (give it at edge setup: pagefeather edge setup --edge azion --attach <config-file>)');
    return { cloudflare: ['--kind', 'a', '--hyperdrive', attach], 'cloudflare-wfp': ['--kind', 'a', '--hyperdrive', attach],
      bunny: ['--kind', 'mysql', '--mysql-config', attach], fastedge: ['--kind', 'mysql', '--bridge-config', attach],
      wasmer: ['--mysql-config', attach] }[edge];
  }
  if (edge === 'cloudflare' && create === 'planetscale') return ['--kind', 'a', '--planetscale'];
  if (edge === 'wasmer' && create === 'wasmer') return ['--managed-mysql'];
  return need(edge, `--create ${create}`);
}

// verb -> the edge's own verb. A verb missing from a table is unsupported on that edge.
const VERBS = {
  cloudflare: { add: 'add', update: 'update', remove: 'remove', list: 'list', status: 'status', check: 'doctor', backup: 'backup', restore: 'restore', rollback: 'rollback' },
  'cloudflare-wfp': { add: 'add', update: 'update', remove: 'remove', list: 'list', hostname: 'hostname' },
  bunny: { add: 'add', check: 'check', update: 'update', rollback: 'rollback', backup: 'backup', remove: 'remove' },
  azion: { add: 'add', update: 'update', status: 'status', check: 'check', rollback: 'rollback', backup: 'backup', restore: 'restore', remove: 'remove' },
  fastedge: { add: 'add', update: 'update', check: 'check', rollback: 'rollback', remove: 'remove' },
  wasmer: { add: 'add', update: 'update', check: 'check', rollback: 'rollback', backup: 'backup', restore: 'restore', remove: 'remove' },
};

// `site <verb> <site> ...` on `edge` -> { command: the edge's top-level command, argv }. runDir is for the run-dir edges.
export function toLegacy({ edge, verb, sub, site, shell, rest }, runDir) {
  if (verb === 'jobs') {
    if (edge !== 'bunny') need(edge, 'site jobs (only bunny has schedules)');
    return { command: 'bunny-jobs', argv: [sub, '--ledger', `${runDir}/run.json`, ...rest] };
  }
  const legacyVerb = VERBS[edge][verb];
  if (!legacyVerb) need(edge, `site ${verb}`);
  if (verb !== 'add' && (shell.db !== undefined || shell.attach !== undefined || shell.create !== undefined)) {
    fail('usage', `--db, --attach and --create belong to site add; site ${verb} reads them from the site. Nothing was run.`);
  }
  let args = rest;
  if (verb === 'restore' && edge === 'wasmer') { // wasmer takes the bundle as a positional
    const i = rest.indexOf('--from');
    if (i === -1 || !rest[i + 1]) fail('usage', 'site restore --edge wasmer needs --from <bundle>. Nothing was run.');
    args = [rest[i + 1], ...rest.slice(0, i), ...rest.slice(i + 2)];
  }
  if (verb === 'add' && args.includes('--kind')) fail('usage', '--kind is not a site flag: use --db sqlite|mysql with --attach <ref> or --create <provider> (pagefeather site --help). Nothing was run.');
  const flags = verb === 'add' ? dbFlags(edge, shell) : [];
  if (edge === 'cloudflare-wfp') return { command: 'cloudflare-wfp', argv: ['site', legacyVerb, ...(site ? [site] : []), ...flags, ...args] };
  if (RUN_DIR_EDGES.includes(edge)) return { command: edge, argv: [legacyVerb, runDir, ...flags, ...args] };
  return { command: 'cloudflare', argv: [legacyVerb, ...(site ? [site] : []), ...flags, ...args] };
}

// `edge setup|teardown`.
export function toLegacyEdge({ edge, verb, shell, rest }) {
  if (edge === 'cloudflare-wfp') {
    if (shell.attach !== undefined) fail('usage', '--attach belongs to azion. Nothing was run.');
    return { command: 'cloudflare-wfp', argv: [verb, ...rest] };
  }
  if (!['azion', 'fastedge'].includes(edge) || verb !== 'setup') need(edge, `edge ${verb}`);
  if (!shell.state) fail('usage', `edge setup --edge ${edge} needs --state <run-dir>. Nothing was run.`);
  const flags = shell.attach !== undefined ? (edge === 'azion' ? ['--mysql-config', shell.attach] : need('fastedge', '--attach at edge setup')) : [];
  return { command: edge, argv: ['setup', shell.state, ...flags, ...rest] };
}

// ---------- the aliases: old argv (after the command word) -> new argv (starting at the new command), or null

const flagIn = (args, name) => { // { value, rest } for `--name value`; null when absent; undefined when the form is not plain
  const i = args.indexOf(name);
  if (args.some((a) => a.startsWith(`${name}=`))) return undefined;
  if (i === -1) return null;
  if (typeof args[i + 1] !== 'string' || args[i + 1].startsWith('--')) return undefined;
  if (args.indexOf(name, i + 1) !== -1) return undefined;
  return { value: args[i + 1], rest: [...args.slice(0, i), ...args.slice(i + 2)] };
};
const dropBool = (args, name) => (args.includes(name) ? args.filter((a) => a !== name) : null);
const named = (args) => (isSiteName(args[0]) ? args[0] : null);

const workerAdd = (args) => { // args after `add`
  const n = named(args);
  if (!n) return null;
  let rest = args.slice(1);
  const kind = flagIn(rest, '--kind');
  if (kind === undefined) return null;
  const hd = flagIn(kind ? kind.rest : rest, '--hyperdrive');
  if (hd === undefined) return null;
  const base = ['site', 'add', n];
  if (kind === null || kind.value === 'wp') {
    if (hd !== null || rest.includes('--planetscale')) return null;
    return [...base, ...(kind ? kind.rest : rest)];
  }
  if (kind.value !== 'a') return null;
  rest = kind.rest;
  const ps = dropBool(rest, '--planetscale');
  if (hd !== null && ps === null) return [...base, '--db', 'mysql', '--attach', hd.value, ...hd.rest];
  if (hd === null && ps !== null) return [...base, '--db', 'mysql', '--create', 'planetscale', ...ps];
  return null;
};

const removeOf = (args, edgeFlags) => { // `<n> ...` -> `site remove <n> ...`; a data flag is kept, never added for a user
  const n = named(args);
  return n ? ['site', 'remove', n, ...edgeFlags, ...args.slice(1)] : null;
};

const workerAlias = (args) => (args[0] === 'add' ? workerAdd(args.slice(1)) : args[0] === 'remove' ? removeOf(args.slice(1), []) : null);

const wfpAlias = (args) => {
  const [group, verb, ...r] = args;
  if (group === 'setup' || group === 'teardown') return ['edge', group, '--edge', 'cloudflare-wfp', ...args.slice(1)];
  if (group !== 'site') return null;
  if (verb === 'list') return ['site', 'list', '--edge', 'cloudflare-wfp', ...r];
  const n = named(r);
  if (!n) return null;
  const tail = r.slice(1);
  if (verb === 'add') {
    const kind = flagIn(tail, '--kind');
    if (!kind || !['wp', 'a'].includes(kind.value)) return null;
    const hd = flagIn(kind.rest, '--hyperdrive');
    if (hd === undefined) return null;
    if (kind.value === 'wp') return hd === null ? ['site', 'add', n, '--edge', 'cloudflare-wfp', ...kind.rest] : null;
    return hd === null ? null : ['site', 'add', n, '--edge', 'cloudflare-wfp', '--db', 'mysql', '--attach', hd.value, ...hd.rest];
  }
  if (verb === 'remove') {
    const keep = dropBool(tail, '--keep-database');
    if (keep !== null && tail.includes('--delete-data')) return null;
    if (keep !== null) return ['site', 'remove', n, '--edge', 'cloudflare-wfp', '--keep-data', ...keep];
    return ['site', 'remove', n, '--edge', 'cloudflare-wfp', ...(tail.includes('--delete-data') || tail.includes('--keep-data') ? [] : ['--keep-data']), ...tail];
  }
  return ['update', 'hostname'].includes(verb) ? ['site', verb, n, '--edge', 'cloudflare-wfp', ...tail] : null;
};

const onboardAlias = (args) => {
  const [provider, ...r] = args;
  if (DB_VERBS.create.includes(provider)) return ['db', 'create', provider, ...r];
  if (DB_VERBS.attach.includes(provider)) return ['db', 'attach', provider, ...r];
  return null;
};

// basename ignores trailing slashes, so no regex runs on the input (js/polynomial-redos).
const dirName = (dir) => { const n = basename(String(dir)); return isSiteName(n) ? n : null; };

const bunnyAlias = (args) => {
  if (args[0] !== 'add') return null;
  let rest = args.slice(1);
  const kind = flagIn(rest, '--kind');
  if (!kind || !['sqlite', 'mysql'].includes(kind.value)) return null;
  rest = kind.rest;
  const dir = rest[0];
  const n = typeof dir === 'string' && !dir.startsWith('-') ? dirName(dir) : null;
  if (!n) return null;
  rest = rest.slice(1);
  if (kind.value === 'sqlite') return rest.includes('--mysql-config') ? null : ['site', 'add', n, '--edge', 'bunny', '--state', dir, ...rest];
  const cfg = flagIn(rest, '--mysql-config');
  return cfg ? ['site', 'add', n, '--edge', 'bunny', '--state', dir, '--db', 'mysql', '--attach', cfg.value, ...cfg.rest] : null;
};

const bunnyJobsAlias = (args) => {
  const [sub, ...r] = args;
  if (!JOB_VERBS.includes(sub)) return null;
  const ledger = flagIn(r, '--ledger');
  if (!ledger || basename(ledger.value) !== 'run.json') return null;
  const dir = ledger.value.slice(0, -'/run.json'.length);
  const n = ledger.value.endsWith('/run.json') ? dirName(dir) : null;
  return n ? ['site', 'jobs', sub, n, '--edge', 'bunny', '--state', dir, ...ledger.rest] : null;
};

const wasmerAlias = (args) => {
  if (args[0] !== 'remove') return null;
  const dir = args[1];
  const n = typeof dir === 'string' && !dir.startsWith('-') ? dirName(dir) : null;
  if (!n) return null;
  let rest = args.slice(2);
  const old = dropBool(rest, '--discard-database');
  const del = dropBool(old ?? rest, '--delete-data');
  if (old !== null) rest = old;
  const wantsDelete = old !== null || del !== null;
  if (del !== null) rest = del;
  const keep = rest.includes('--keep-data');
  if (wantsDelete === keep) return null; // neither or both: the old command refuses; let it
  return ['site', 'remove', n, '--edge', 'wasmer', '--state', dir, wantsDelete ? '--delete-data' : '--keep-data', ...rest.filter((a) => a !== '--keep-data')];
};

const preflightAlias = (args) => {
  const [scope, ...r] = args;
  const inner = scope === 'worker' ? workerAlias(r) : scope === 'wfp' ? wfpAlias(r) : null;
  return inner ? [...inner, '--preflight'] : null;
};

export const ALIASES = {
  worker: workerAlias, wfp: wfpAlias, onboard: onboardAlias, bunny: bunnyAlias, 'bunny-jobs': bunnyJobsAlias,
  wasmer: wasmerAlias, preflight: preflightAlias,
};

// argv (whole) -> { argv: the new argv, note } or null.
export function rewriteAlias(argv) {
  const [cmd, ...args] = argv;
  if (!Object.hasOwn(ALIASES, cmd ?? '')) return null;
  const next = ALIASES[cmd](args);
  if (!next) return null;
  return { argv: next, note: `note: "pagefeather ${[cmd, ...args].join(' ')}" is now "pagefeather ${next.join(' ')}"; the old spelling is removed in ${ALIAS_REMOVE_IN}` };
}
