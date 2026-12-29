// The new grammar (pagefeather#3157; design docs/engineering/cli-unification.md 3.2, 3.5, 4). PURE: no file, no network, no
// spawn. It does three things:
//   parseShell   splits an argv into the flags the shell owns (--edge --db --attach --create --state --profile --preflight
//                --json --cloudflare-token-file) and the rest, which every edge parses itself, untouched.
//   toLegacy     turns `site <verb> <site> ...` for one edge into the argv that edge already understands.
//   ALIASES      the 0.x spellings, each a pure function from old argv to new argv (null when it cannot translate faithfully,
//                so the old spelling then runs exactly as it did).
import { JOB_OPTIONS } from './bunny-jobs.mjs';
import { basename } from 'node:path';
import { CAPABILITY_DBS, CAPABILITY_EDGES, CAPABILITY_VERBS, capabilityFor, databaseChoicesFor, databaseRouteFor, siteOptionsFor, siteVerbFor } from './capabilities.mjs';
import { EDGES, RUN_DIR_EDGES, fail, isSiteName } from './site-state.mjs';

export const REDIS_HELP = 'Only site add --edge bunny --terraform-upstash <dir> can configure the Upstash Redis object cache. '
  + 'The CLI cannot supply Redis settings to other edges or change the backend on update. '
  + 'https://github.com/skyphusion-labs/pagefeather/issues/3478';

export const ALIAS_REMOVE_IN = '0.9.0';
export { EDGES, RUN_DIR_EDGES };
export const DEFAULT_EDGE = 'cloudflare';
export const DEFAULT_DB = 'sqlite';
export const DBS = CAPABILITY_DBS;
export const SITE_VERBS = CAPABILITY_VERBS;
// A verb that changes something: it takes the site lock and (for a Cloudflare edge) needs no read-only shortcut.
export const WRITE_VERBS = ['add', 'update', 'rollback', 'backup', 'restore', 'remove', 'jobs', 'hostname'];
export const JOB_VERBS = ['start', 'check', 'stop'];
export const DB_VERBS = { create: ['planetscale', 'azure'], attach: ['external', 'aws', 'gcp'] };

const SITE_SUPPORT = [
  'Site verbs by edge (including preview and research paths, availability depends on the database)',
  ...CAPABILITY_EDGES.map(edge => {
    const verbs = SITE_VERBS.filter(verb => DBS.some(db => capabilityFor(edge, db, verb).status !== 'no'));
    return `  ${edge}  ${verbs.join(', ')}`;
  }),
].join('\n');

export const SITE_USAGE = `usage: pagefeather site <add|list|status|check|update|rollback|backup|restore|remove|jobs|hostname> [<site>] [--edge <edge>] [options]
  --edge <${EDGES.join('|')}>   default ${DEFAULT_EDGE}; after add, read from the site record
  --db sqlite|mysql   add only; default sqlite. MySQL needs --attach <ref> or --create <provider>; there is no default.
  --attach <ref>      an existing database: a Hyperdrive id (cloudflare, cloudflare-wfp) or a config file (the other edges)
  --create <provider> make one using a provider supported by the edge
  ${REDIS_HELP}
  --state <dir>       the site record directory (the run directory, for bunny, azion, fastedge and wasmer); default ./.pagefeather
  --cloudflare-token-file <path>   a mode 600 file holding the Cloudflare API token (or set CLOUDFLARE_API_TOKEN)
  --profile <name>    use a Cloudflare browser session (pagefeather auth cloudflare login --profile <name>)
  --preflight         read-only checks, then stop
  --json              print one JSON object {schema, ok, code, command, site, result, error} on stdout; text goes to stderr
Exit codes: 0 done, 1 failed, 2 refused before any change, 3 partly done.
Each verb has its own help: pagefeather site <verb> --help. The default edge, cloudflare, is also pagefeather worker --help.
Another edge has its own flags: pagefeather <bunny|azion|fastedge|wasmer> --help.

${SITE_SUPPORT}`;
const SITE_HINT = 'usage: pagefeather site <verb> <site> [options]   (pagefeather site --help; pagefeather site <verb> --help)';
export const DB_USAGE = `usage: pagefeather db create <${DB_VERBS.create.join('|')}> --name <config-name> [--out FILE] [--dry-run] [--preflight] [--json]
       pagefeather db attach <${DB_VERBS.attach.join('|')}> --name <config-name> [--out FILE] [--dry-run] [--preflight] [--json]
The provider is required. There is no default. --preflight is a read-only check (planetscale and azure).`;
export const EDGE_USAGE = `usage: pagefeather edge <setup|teardown> --edge <cloudflare-wfp|azion|fastedge> [options] [--preflight] [--json]
  cloudflare-wfp  the shared pieces of a SaaS zone: --zone-name <zone> (teardown is a dry run unless --yes)
  azion, fastedge  the staging for a run directory: --state <run-dir> and the edge's own flags`;

// ---------- per-verb help (pagefeather#3305). Data, so a test can check every listed flag against the parser.
const COMMON = [
  'Also on every verb: --edge <edge>, --state <dir>, --cloudflare-token-file <path>, --profile <name>, --preflight, --json',
  '(what each does: pagefeather site --help). The flags above are the default edge\'s (cloudflare); another edge has its own.',
];
const PLACEMENT = '<aws|gcp|azure>:<region>|none';
export const VERB_HELP = {
  add: {
    args: '<site> [--db sqlite|mysql] [--attach <ref> | --create <provider>] [options]',
    about: ['Make a new site: one Worker on your Cloudflare account, running WordPress.',
      'The first install takes about 2 minutes. When it is done, add prints the site URL and how to log in.'],
    flags: [
      ['--db sqlite|mysql', 'the database; default sqlite (built in). mysql needs --attach or --create: there is no default'],
      ['--attach <ref>', 'use a database you already have: a Hyperdrive id (cloudflare)'],
      ['--create <provider>', 'make a database first: planetscale (cloudflare)'],
      [`--placement ${PLACEMENT}`, 'where the Hyperdrive config sits (mysql with --attach)'],
      ['--token-file <new file>', 'save the site token here; default ./<site>.token (mode 600). It is the only copy'],
      ['--admin-file <new file>', 'save the admin login here; default ./<site>.admin.json (mode 600)'],
      ['--retry-file <path>', 'a file that remembers the install, so an interrupted add can finish'],
      ['--resume', 'finish an interrupted install: repeat the original add with its retry, token and admin files, then add --resume'],
    ],
    example: 'pagefeather site add my-blog',
  },
  list: {
    args: '[--edge <edge>]',
    about: ['List the sites on the edge. For cloudflare, these are the Workers on your account that pagefeather made. For each of these sites, the command creates a missing local record. It skips locked sites.'],
    flags: [], example: 'pagefeather site list',
  },
  status: {
    args: '<site>',
    about: ['Read-only. Say whether the site exists and is yours (state: present, absent, unowned or unreadable) and which version is live.',
      'It reads your account and does not load the site. To load the site page, use site check.'],
    flags: [], example: 'pagefeather site status my-blog --json',
  },
  check: {
    args: '<site> [--backup]',
    about: ['Check that a live site works: load its homepage (it must answer 2xx) and verify the WordPress bundle. Exit 1 when it does not.',
      'site status only reads your account; check makes a request to the site itself.'],
    flags: [['--backup', 'also inspect the backup record of the site']],
    example: 'pagefeather site check my-blog',
  },
  update: {
    args: `<site> [--placement ${PLACEMENT}]`,
    about: ['Put the bundle this package ships on an existing site (a new Worker version). It refuses a Worker pagefeather did not make.'],
    flags: [[`--placement ${PLACEMENT}`, 'the placement of the Hyperdrive config (mysql sites)']],
    example: 'pagefeather site update my-blog',
  },
  rollback: {
    args: '<site> --version <id> --keep-data',
    about: ['Make an earlier Worker version live again.'],
    flags: [['--version <id>', 'the Worker version to go back to'], ['--keep-data', 'required: the database is left as it is']],
    example: 'pagefeather site rollback my-blog --version 0a1b2c --keep-data',
  },
  backup: {
    args: '<site> --out <new directory> --writes-paused [--token-file <file>]',
    about: ['Copy a site into a new directory.'],
    flags: [['--out <new directory>', 'the directory to make; it must not exist'], ['--writes-paused', 'required: you did what your site type needs. SQLite: stop media changes. MySQL: stop all writes'],
      ['--token-file <file>', 'a file that holds the site token']],
    example: 'pagefeather site backup my-blog --out my-blog-backup --writes-paused',
  },
  restore: {
    args: '<new site> --from <directory> --keep-source --token-file <new file> [--hyperdrive <id> --placement <region>|none]',
    about: ['Make a new site from a directory that site backup wrote.'],
    flags: [['--from <directory>', 'the backup directory'], ['--keep-source', 'required: the original site stays as it is'],
      ['--token-file <new file>', 'save the new site token here (mode 600)'],
      ['--hyperdrive <id>', 'for a mysql site: the Hyperdrive config the new site uses'], ['--placement <region>|none', 'with --hyperdrive: where it sits']],
    example: 'pagefeather site restore new-blog --from my-blog-backup --keep-source --token-file new-blog.token',
  },
  remove: {
    args: '<site> --keep-data | --delete-data --confirm <site>',
    about: ['Remove a site that pagefeather made. Exactly one of --keep-data or --delete-data is required. There is no undo.',
      'A site with the built-in SQLite database keeps the database inside its Worker, so removing it deletes the data: use --delete-data --confirm <site>.'],
    flags: [['--keep-data', 'remove the Worker; leave a separate database as it is'],
      ['--delete-data', 'delete the data too; it needs --confirm <site>'], ['--confirm <site>', 'the site name again, to show you mean it'],
      ['--report <new file>', 'a new file that records the removal']],
    example: 'pagefeather site remove my-blog --delete-data --confirm my-blog',
  },
  jobs: {
    args: '<start|check|stop> <site> --edge bunny [--state <dir>]',
    about: ['Start, check or stop the schedules of a Bunny site. Only the bunny edge has schedules.'],
    flags: [], example: 'pagefeather site jobs check my-blog --edge bunny --state ./my-blog',
  },
  hostname: {
    args: '<site> add|status --edge cloudflare-wfp [--domain <d> --mode delegated|managed] [--read-only]',
    about: ['Attach a custom hostname to a site, or read its status (cloudflare-wfp only).',
      'add needs --domain and --mode; status reads. The older spelling is pagefeather wfp site hostname add|status <site> (docs/guide/byo-domain.md).'],
    flags: [['--domain <d>', 'the customer domain'], ['--mode delegated|managed', 'delegated touches no customer DNS; managed needs --cust-zone'],
      ['--dcv-delegation', 'print the records the customer adds'], ['--cust-zone <id>', 'the zone to place the records on (managed)'],
      ['--read-only', 'status only: change nothing']],
    example: 'pagefeather site hostname my-blog add --edge cloudflare-wfp --domain shop.example.com --mode delegated',
  },
};

export function siteVerbUsage(verb, edge) {
  if (edge && !CAPABILITY_DBS.some(db => capabilityFor(edge, db, verb).status !== 'no')) {
    return `site ${verb} is unavailable on ${show(edge)}. ${capabilityFor(edge, DEFAULT_DB, verb).reason}`;
  }
  if (verb === 'add' && edge) {
    const choices = databaseChoicesFor(edge);
    const mysql = choices.find(c => c.db === 'mysql');
    const exampleDb = choices.some(c => c.db === 'sqlite') ? '' : mysql?.create[0]
      ? ` --db mysql --create ${mysql.create[0]}` : ' --db mysql --attach <ref>';
    return [
      `usage: pagefeather site add <site> --edge ${edge} [options]`,
      '', REDIS_HELP,
      '', 'Available databases:', ...choices.map(c => `  ${edge}  ${c.db}`),
      ...(mysql?.attach ? ['', '  --attach <ref>  use an existing MySQL database'] : []),
      ...(mysql?.create.length ? [`  --create <provider>  ${mysql.create.join(', ')}`] : []),
      '  --db <database>  select the database',
      '  --state <dir>    site record directory',
      '  --json           print a JSON result',
      '', `example: pagefeather site add my-blog --edge ${edge}${exampleDb}`,
    ].join('\n');
  }
  const h = VERB_HELP[verb];
  const w = Math.max(0, ...h.flags.map(([f]) => f.length));
  return [`usage: pagefeather site ${verb} ${h.args}`, ...h.about,
    ...(['add', 'update'].includes(verb) ? ['', REDIS_HELP] : []),
    ...(verb === 'add' ? ['', 'Available edges and databases:', ...CAPABILITY_EDGES.filter(e => !edge || e === edge).map(e => {
      const dbs = CAPABILITY_DBS.filter(db => capabilityFor(e, db, verb).status !== 'no');
      return `  ${e}  ${dbs.join(', ') || 'unavailable'}`;
    })] : []),
    ...(verb === 'status' || verb === 'check' ? ['', SITE_SUPPORT] : []),
    ...(h.flags.length ? ['', ...h.flags.map(([f, t]) => `  ${f.padEnd(w)}  ${t}`)] : []), '', ...COMMON, `example: ${h.example}`].join('\n');
}

// The usage text for `pagefeather site ... --help`: the verb's own text when argv names a verb, the general text otherwise.
export function siteUsageFor(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') break;
    if (Object.hasOwn(SHELL_VALUE, a)) { i++; continue; }
    if (a.startsWith('-')) continue;
    const edgeArg = argv.findIndex(v => v === '--edge');
    const edge = edgeArg >= 0 ? argv[edgeArg + 1] : argv.find(v => v.startsWith('--edge='))?.slice(7);
    return Object.hasOwn(VERB_HELP, a) ? siteVerbUsage(a, edge) : SITE_USAGE;
  }
  return SITE_USAGE;
}

// A near miss: the word of `choices` within one edit (two for a long word) of `word`, counting a swap of two letters as one.
export function closest(word, choices) {
  const w = String(word).slice(0, 40);
  const dist = (a, b) => {
    const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
    for (let j = 0; j <= b.length; j++) d[0][j] = j;
    for (let i = 1; i <= a.length; i++) {
      for (let j = 1; j <= b.length; j++) {
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
    return d[a.length][b.length];
  };
  const limit = w.length <= 4 ? 1 : 2;
  let best = null;
  for (const c of choices) { const n = dist(w, c); if (n <= limit && (best === null || n < best.n)) best = { c, n }; }
  return best && best.c;
}
// A word from the command line, safe to print: printable ASCII only, cut at 40.
export const show = (s) => String(s).slice(0, 40).replace(/[^\x20-\x7e]/g, '?');

export const SHELL_VALUE = { '--edge': 'edge', '--db': 'db', '--attach': 'attach', '--create': 'create', '--state': 'state', '--profile': 'profile', '--cloudflare-token-file': 'tokenFile' };
export const SHELL_BOOL = { '--preflight': 'preflight', '--json': 'json' };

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

function unknownSiteOption(verb, flag) {
  fail('usage', `unknown option ${show(flag.split('=')[0])}. Nothing was run.\nusage: pagefeather site ${verb} ${VERB_HELP[verb].args}`);
}

// Check spelling before credentials or preflight. The adapter still validates
// values, repeated options and combinations after the shell translates them.
export function checkSiteOptions(edge, verb, rest) {
  const options = verb === 'jobs' ? JOB_OPTIONS : siteOptionsFor(edge, verb);
  for (const word of rest) {
    if (word === '--') break;
    if (!word.startsWith('-') || word === '-') continue;
    const name = word.split('=')[0].slice(2);
    if (word.startsWith('--') && (Object.hasOwn(options, name) ||
        (verb === 'restore' && name === 'from' && edge === 'wasmer'))) continue;
    unknownSiteOption(verb, word);
  }
}

// `site <verb> [<sub>] [<site>] ...`: the verb, the jobs sub-verb and the site come first, in that order; the rest is the edge's.
export function parseSite(argv) {
  const { shell, rest } = parseShell(argv, SITE_HINT);
  const words = rest[0] === '--' ? rest.slice(1) : rest;
  const [verb, ...after] = words;
  if (!verb) fail('usage', `site needs a command: ${SITE_VERBS.join(', ')}.\n${SITE_HINT}`);
  if (verb.startsWith('-')) fail('usage', `unknown option ${show(verb.split('=')[0])}. Run pagefeather site --help.`);
  if (!SITE_VERBS.includes(verb)) {
    const near = closest(verb, SITE_VERBS);
    fail('usage', `${JSON.stringify(verb.slice(0, 40))} is not a site command.${near ? ` Did you mean "${near}"?` : ''} Run pagefeather site --help.`);
  }
  let sub;
  let tail = after;
  if (verb === 'jobs') {
    sub = tail[0];
    if (sub?.startsWith('-')) unknownSiteOption(verb, sub);
    if (!JOB_VERBS.includes(sub)) fail('usage', `site jobs takes ${JOB_VERBS.join(', ')}. Run pagefeather site jobs --help.`);
    tail = tail.slice(1);
  }
  if (tail[0] === '--') tail = tail.slice(1);
  let site;
  if (verb !== 'list') {
    if (!tail.length) fail('usage', `site ${verb} needs a <site> name first. Run pagefeather site ${verb} --help.`);
    if (tail[0].startsWith('-')) {
      const f = tail[0].split('=')[0];
      const known = Object.keys(SHELL_VALUE).includes(f) || Object.keys(SHELL_BOOL).includes(f) || VERB_HELP[verb].flags.some(([x]) => x.split(' ')[0] === f);
      if (!known) unknownSiteOption(verb, f);
      fail('usage', `site ${verb} needs a <site> name first, before ${show(f)}. Run pagefeather site ${verb} --help.`);
    }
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
  const decision = capabilityFor(edge, db, 'add');
  const { attach, create } = shell;
  if (db === 'sqlite') {
    if (attach !== undefined || create !== undefined) fail('usage', '--attach and --create belong to --db mysql. Nothing was run.');
    if (decision.status === 'no') need(edge, '--db sqlite (' + decision.reason + ')');
    return edge === 'cloudflare' || edge === 'azion' ? [] : edge === 'cloudflare-wfp' ? ['--kind', 'wp'] : ['--kind', 'sqlite'];
  }
  if ((attach === undefined) === (create === undefined)) fail('usage', '--db mysql needs exactly one of --attach <ref> or --create <provider>; there is no default. Nothing was run.');
  if (attach !== undefined) {
    if (decision.status === 'no') need(edge, 'a database at site add (' + decision.reason + ')');
    if (!databaseRouteFor(edge, db, 'attach').allowed) need(edge, '--attach');
    return { cloudflare: ['--kind', 'a', '--hyperdrive', attach], 'cloudflare-wfp': ['--kind', 'a', '--hyperdrive', attach],
      bunny: ['--kind', 'mysql', '--mysql-config', attach], fastedge: ['--kind', 'mysql', '--bridge-config', attach],
      wasmer: ['--mysql-config', attach] }[edge];
  }
  if (!databaseRouteFor(edge, db, 'create', create).allowed) return need(edge, `--create ${create}`);
  if (edge === 'cloudflare' && create === 'planetscale') return ['--kind', 'a', '--planetscale'];
  if (edge === 'wasmer' && create === 'wasmer') return ['--managed-mysql'];
  return need(edge, `--create ${create}`);
}

// `site hostname <site> add|status ...` is the grammar; the legacy parser wants `add|status <site> ...`. The old order
// (`site hostname add <site>`, which the wfp alias used to produce) still parses: the action word comes second only when
// the first word is not one. A site named add or status is read as the action, as before (pagefeather#3399).
const HOSTNAME_ACTIONS = ['add', 'status'];
export function hostnameOrder(site, rest) {
  if (rest[0]?.startsWith('-')) checkSiteOptions('cloudflare-wfp', 'hostname', rest);
  if (!HOSTNAME_ACTIONS.includes(site) && HOSTNAME_ACTIONS.includes(rest[0])) return [rest[0], site, ...rest.slice(1)];
  if (HOSTNAME_ACTIONS.includes(site)) return [site, ...rest];
  return fail('usage', `site hostname needs add or status after the site name: pagefeather site hostname ${site ? JSON.stringify(String(site).slice(0, 40)) : '<site>'} add|status --edge cloudflare-wfp ... Nothing was run.`);
}

// `site <verb> <site> ...` on `edge` -> { command: the edge's top-level command, argv }. runDir is for the run-dir edges.
export function toLegacy({ edge, verb, sub, site, shell, db, rest }, runDir) {
  if (verb !== 'add' && verb !== 'list' && db) {
    const decision = capabilityFor(edge, db, verb);
    if (decision.status === 'no') need(edge, `site ${verb} (${decision.reason})`);
  }
  if (verb === 'jobs') {
    if (capabilityFor(edge, 'sqlite', verb).status === 'no' && !siteVerbFor(edge, verb)) need(edge, 'site jobs (only bunny has schedules)');
    return { command: 'bunny-jobs', argv: [sub, '--ledger', `${runDir}/run.json`, ...rest] };
  }
  const legacyVerb = siteVerbFor(edge, verb);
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
  if (edge === 'cloudflare-wfp' && verb === 'hostname') return { command: 'cloudflare-wfp', argv: ['site', legacyVerb, ...hostnameOrder(site, args)] };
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
  const base = ['site', 'add', n, '--edge', 'cloudflare'];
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

const workerAlias = (args) => (args[0] === 'add' ? workerAdd(args.slice(1)) : args[0] === 'remove' ? removeOf(args.slice(1), ['--edge', 'cloudflare']) : null);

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
  if (verb === 'hostname') return HOSTNAME_ACTIONS.includes(n) && isSiteName(tail[0]) ? ['site', 'hostname', tail[0], n, '--edge', 'cloudflare-wfp', ...tail.slice(1)] : null;
  return verb === 'update' ? ['site', verb, n, '--edge', 'cloudflare-wfp', ...tail] : null;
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
