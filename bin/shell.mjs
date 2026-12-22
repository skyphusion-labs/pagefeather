// The dispatcher of the `pagefeather` bin (np1209, epic pagefeather#2002; pagefeather#2003). It calls each subcommand's
// exported main() directly. It never relies on a module's "am I the main file" guard: under npx the bin is a symlink, and
// that guard did nothing there (#1733 T2).
//
// Rules this file keeps (ernst, TM-NP1209-17, -23):
//   * ONE catch, here, for every subcommand. Every error text goes through the token scrub (deploy/provision/scrub.mjs).
//   * No secret on the command line. A value that looks like a key, or equals a secret in the environment, is refused.
//     Secrets come from the environment, or a mode 600 file the operator names.
//   * Nothing is written inside the package folder (the npx cache). This file writes no file at all.
//   * `onboard` takes every provider that provider-caps.mjs marks inPackage: aws, azure, external, gcp and planetscale.
//     Azure needs an explicit host and placement. The package runs the MySQL client directly to create the database and user.
//     aws and gcp take an existing MySQL from MYSQL_* in the environment and call only the Cloudflare API.
//     vultr runs Terraform in deploy/mysql, which the package does not ship (inPackage false; pagefeather#3154).
// To add a subcommand (setup, teardown: pagefeather#2005), add ONE line to SUBCOMMANDS.
// An edge (the Cloudflare edges, bunny, azion, fastedge, wasmer) is an adapter module (deploy/provision/edge-adapter.mjs,
// pagefeather#3155): it exports data, and this file's edgeCommand hands its argv to the one parser. Nothing about how a
// command is typed moved: tests/package/cli-golden-test.mjs records it.
import { readFileSync } from 'node:fs';
import { scrubError, scrubText, secretValues } from '../deploy/provision/scrub.mjs';
import { PROVIDER_NAMES, providerCaps } from '../deploy/provision/provider-caps.mjs';
import { runEdge, usageOf } from '../deploy/provision/edge-adapter.mjs';
import { CAPABILITY_EDGES } from '../deploy/provision/capabilities.mjs';
import { DB_USAGE, EDGE_USAGE, closest, rewriteAlias, show, siteUsageFor } from '../deploy/provision/grammar.mjs';

const JSON_FAILED_MSG = 'the command failed or was partly done; the reason is on stderr';
const JSON_REFUSED_MSG = 'the command was refused before it ran; the reason is on stderr';
// A fixed reason for a refusal that echoes argv in its stderr text (no argv value is copied into the envelope, #3250).
const UNKNOWN_COMMAND_MSG = 'the first word is not a pagefeather command. Run pagefeather --help for the list. Nothing was run.';
const UNKNOWN_SUBCOMMAND_MSG = 'the second word is not a command of this group. Run pagefeather <group> --help for the list. Nothing was run.';
const SECRET_ARGV_MSG = 'a secret value is on the command line, where `ps` and the shell history keep it. Nothing was run. Put it in the environment (or a mode 600 file the command names) and run again.';

// A subcommand main's return, or a thrown exitCode, as a process exit code: 0 or nothing is 0, an integer 1 to 255 is itself,
// anything else (negative, 256 or more, a string, null) is 1. Never 0 by accident, never a modulo of 256.
export const exitCodeOf = (v) => ((v === undefined || v === 0) ? 0 : (Number.isInteger(v) && v >= 1 && v <= 255 ? v : 1));

// The one provider table is provider-caps.mjs (pagefeather#3154): the shell accepts what it marks inPackage. Plain order; no provider is the default (#2301).
const inPackage = (p) => providerCaps(p)?.inPackage === true;
const ONBOARD_PROVIDERS = [...PROVIDER_NAMES].filter(inPackage).sort();
const KEY_SHAPE = /AKIA[0-9A-Z]{16}|cfut_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|BEGIN [A-Z ]*PRIVATE KEY|xox[bap]-[A-Za-z0-9-]{10,}|pscale_(tkn|pw)_[A-Za-z0-9_.-]{20,}/;

const ONBOARD_USAGE = `usage: pagefeather onboard <${ONBOARD_PROVIDERS.join('|')}> --name <config-name> [--out FILE] [--dry-run | --check]\n`
  + 'The provider is required. There is no default.\n'
  + '  aws          an existing RDS MySQL instance or Aurora MySQL writer, with an uploaded CA (MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE)\n'
  + '  azure        creates a database and user on your existing Azure MySQL server. The npm package uses the MySQL client.\n'
  + '               For a new database, set AZ_MYSQL_HOST (or --host), --placement azure:<region>, AZ_MYSQL_ADMIN_USER and AZ_MYSQL_ADMIN_PASSWORD.\n'
  + '  external     your own MySQL, reached through Hyperdrive\n'
  + '  gcp          an existing Cloud SQL for MySQL instance, with an uploaded CA (MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE)\n'
  + '  planetscale  supported: one Cloudflare bill, but slower (no triggers, so a page runs about twice the queries)\n'
  + 'The Cloudflare token and the PlanetScale service token are read from the environment, never from the command line.\n'
  + 'vultr is not available through the package: it needs a clone of the repository.';

// The note goes to stderr, through the same scrub as every other line (the io.err the dispatcher passes). stdout is unchanged.
export const aliasNote = (k) => `note: "pagefeather ${k}" is now "pagefeather wfp ${k}"; the bare form is removed in ${REMOVE_IN}`;
const aliasOf = (k, v) => ({
  about: `${v.about} (alias of "wfp ${k}", removed in ${REMOVE_IN})`,
  usage: v.usage,
  run: async (argv, env, io) => { io.err(aliasNote(k)); return v.run(argv, env, io); },
});

// A subcommand backed by an edge adapter. loadEdge returns the adapter (lazy: a command loads only its own module).
// verb is the first word this entry has already consumed (the wfp group), or undefined when argv still starts with it.
const edgeCommand = (about, loadEdge, verb) => ({
  about,
  usage: async () => usageOf(await loadEdge(), verb),
  run: async (argv, env, io) => runEdge(await loadEdge(), verb === undefined ? argv : [verb, ...argv], env, io),
});
const cloudflareEdge = async () => (await import('../deploy/provision/cloudflare-edges.mjs')).cloudflare;
const wfpEdge = async () => (await import('../deploy/provision/cloudflare-edges.mjs')).cloudflareWfp;
const adapterOf = (path) => async () => (await import(path)).default;

// name -> { about, usage(): text, run(argv, env): promise }. One line each.
// WFP_SUBCOMMANDS are the commands that work with the dispatch Worker (Workers for Platforms). They are nested under
// `pagefeather wfp` (pagefeather#2234, design #2183). The bare spelling stays for one MINOR as an alias (REMOVE_IN).
// A refusal made by the shell itself carries this module-private symbol, so no error from a subcommand can claim to be one (#3250 N-b).
const REFUSAL = Symbol('pagefeather.refusal');
// The fixed reason a shell-level refusal gives under --json. Private, so no error from a subcommand can set the envelope text (#3304).
const JSON_REASON = Symbol('pagefeather.json-reason');
// Did the command print its own JSON object (so the envelope would be a second one)? A real parse, not a brace test (#3250 N-c).
const isJsonObject = (m) => { try { const v = JSON.parse(String(m)); return v !== null && typeof v === 'object' && !Array.isArray(v); } catch { return false; } };
export const REMOVE_IN = '0.6.0';
const [major, minor] = version().split('.').map(Number);
const [removeMajor, removeMinor] = REMOVE_IN.split('.').map(Number);
const bareWfpSupported = major < removeMajor || (major === removeMajor && minor < removeMinor);
export const WFP_SUBCOMMANDS = {
  site: edgeCommand('add, remove, update, hostname and list sites (a SaaS-zone site)', wfpEdge, 'site'),
  setup: edgeCommand('make the shared pieces of a SaaS zone (namespace, site map, dispatcher, floor WAF, route)', wfpEdge, 'setup'), // 0 done, 2 refused
  teardown: edgeCommand('remove what setup made (a dry run unless --yes)', wfpEdge, 'teardown'), // 0 done or dry run, 2 refused, 3 not complete
};

const onboardRun = async (argv, env, io) => {
  if (!ONBOARD_PROVIDERS.includes(argv[0])) {
    const named = typeof argv[0] === 'string' && providerCaps(argv[0]) && !inPackage(argv[0]) ? `onboard ${argv[0]} is not available through the package. ` : '';
    throw Object.assign(new Error(`${named}${ONBOARD_USAGE}`), { exitCode: 2 }); // a refusal: nothing was run
  }
  return (await import('../deploy/onboard/onboard.mjs')).main(argv, env, io && { out: (m) => io.out(m), err: (m) => io.err(m) });
};

export const SUBCOMMANDS = {
  auth: {
    about: 'sign in to a provider from this machine (auth <provider> login|status)',
    json: 'own', // calls machine() itself (site-command.mjs): one envelope
    usage: async () => (await import('./cloudflare-auth.mjs')).AUTH_USAGE,
    run: async (argv, env, io) => {
      const { machine } = await import('../deploy/provision/site-command.mjs');
      return machine('auth', argv, env, io, async (cio, ctx) => {
        const args = argv.filter((a) => a !== '--json');
        return (await import('./cloudflare-auth.mjs')).authMain(args, env, cio, ctx);
      });
    },
  },
  site: {
    about: 'add, list, check, update, back up, restore and remove a site on any edge',
    json: 'own', // calls machine() itself (site-command.mjs): one envelope
    usage: async (argv = []) => siteUsageFor(argv),
    run: async (argv, env, io) => (await import('../deploy/provision/site-command.mjs')).siteMain(argv, env, io),
  },
  db: {
    about: 'create or attach the MySQL database of a site',
    json: 'own', // calls machine() itself (site-command.mjs): one envelope
    usage: async () => DB_USAGE,
    run: async (argv, env, io) => (await import('../deploy/provision/site-command.mjs')).dbMain(argv, env, io, { onboard: onboardRun }),
  },
  edge: {
    about: 'setup and teardown of the shared pieces of an edge (edge setup --edge cloudflare-wfp)',
    json: 'own', // calls machine() itself (site-command.mjs): one envelope
    usage: async () => EDGE_USAGE,
    run: async (argv, env, io) => (await import('../deploy/provision/site-command.mjs')).edgeMain(argv, env, io),
  },
  azion: edgeCommand('operate a private Azion site with MySQL or SQLite (Preview)', adapterOf('../deploy/azion/cli.mjs')),
  wfp: { about: 'old spelling of "site" and "edge" with --edge cloudflare-wfp (pagefeather wfp --help)', subcommands: WFP_SUBCOMMANDS },
  bunny: edgeCommand('add or remove a Bunny Edge site with MySQL or SQLite (Preview)', adapterOf('../deploy/bunny/cli.mjs')),
  fastedge: edgeCommand('operate a FastEdge WordPress fixture (Research)', adapterOf('../deploy/fastedge/cli.mjs')),
  'bunny-jobs': {
    about: 'start, check, and stop schedules for a Bunny site',
    usage: async () => (await import('../deploy/provision/bunny-jobs.mjs')).USAGE,
    run: async (argv, env, io) => (await import('../deploy/provision/bunny-jobs.mjs')).main(argv, env, io),
  },
  manage: {
    about: 'install and run the management service: enroll sites, issue passkeys (Preview)',
    usage: async () => (await import('../management/install/command.mjs')).manageUsage,
    run: async (argv, env, io) => (await import('../management/install/command.mjs')).runManage(argv, env, io),
  },
  onboard: {
    about: 'old spelling of "db create" and "db attach" (pagefeather onboard --help)',
    usage: async () => ONBOARD_USAGE,
    run: onboardRun,
  },
  wasmer: edgeCommand('operate a private experimental Wasmer Edge site', adapterOf('../deploy/wasmer/cli.mjs')),
  preflight: {
    about: 'check the Cloudflare account and target of a command before it writes',
    usage: async () => (await import('../deploy/provision/preflight-command.mjs')).USAGE,
    run: async (argv, env, io) => (await import('../deploy/provision/preflight-command.mjs')).main(argv, env, io),
  },
  worker: {
    ...edgeCommand('old spelling of "site" (one Worker per site; pagefeather worker --help)', cloudflareEdge),
    run: async (argv, env, io) => (await import('../deploy/provision/cloudflare-edges.mjs')).runCloudflare(argv, env, io),
  },
  // The 0.4.x spelling, kept for one MINOR: one stderr line, then the same function as `wfp <name>`.
  ...(bareWfpSupported ? Object.fromEntries(Object.entries(WFP_SUBCOMMANDS).map(([k, v]) => [k, aliasOf(k, v)])) : {}),
};

export function version() {
  return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
}

// The supported path first (site, db, auth), then the Preview and Research edges, then the old spellings (pagefeather#3305).
const FIRST = ['site', 'db', 'auth', 'preflight', 'edge'];
const PREVIEW_EDGES = [...CAPABILITY_EDGES.filter(e => e !== 'cloudflare' && e !== 'cloudflare-wfp'), 'bunny-jobs'].sort();
const OLD_SPELLINGS = ['worker', 'onboard', 'wfp'];

export function helpText(subcommands = SUBCOMMANDS) {
  const keys = Object.keys(subcommands);
  const w = Math.max(...keys.map((k) => k.length));
  const list = (names) => names.map((k) => `  ${k.padEnd(w)}  ${subcommands[k].about}`);
  const preview = PREVIEW_EDGES.filter((k) => keys.includes(k));
  const old = OLD_SPELLINGS.filter((k) => keys.includes(k));
  const main = [...FIRST.filter((k) => keys.includes(k)), ...keys.filter((k) => !FIRST.includes(k) && !preview.includes(k) && !old.includes(k))];
  return [
    `pagefeather ${version()}`,
    '',
    'usage: pagefeather <command> [args]   (pagefeather <command> --help shows that command)',
    '',
    'One WordPress site with built-in SQLite: npx pagefeather site add my-blog',
    'Many sites with Workers for Platforms: npx pagefeather site add my-blog --edge cloudflare-wfp',
    'Sign in first: pagefeather auth cloudflare login, or set CLOUDFLARE_API_TOKEN.',
    '',
    'commands:',
    ...list(main),
    `Site edges: ${CAPABILITY_EDGES.join(', ')}.`,
    'Use pagefeather site add --help for databases.',
    ...(preview.length ? ['', 'Preview and Research edges (not the supported path):', ...list(preview)] : []),
    ...(old.length ? ['', 'Old spellings (they still work; use the command each one names):', ...list(old)] : []),
    '',
    '  --version  print the version',
    '  --json     belongs to each command: <command> ... --json prints one JSON envelope',
    '',
    'Secrets come from the environment (CLOUDFLARE_API_TOKEN and others), never the command line.',
  ].join('\n');
}

export function groupHelpText(name, group) {
  const w = Math.max(...Object.keys(group.subcommands).map((k) => k.length));
  return [`usage: pagefeather ${name} <command> [args]   (pagefeather ${name} <command> --help shows that command)`, '', 'commands:',
    ...Object.entries(group.subcommands).map(([k, v]) => `  ${k.padEnd(w)}  ${v.about}`)].join('\n');
}

// A value on the command line that is a secret, by shape or by equality with one in the environment. The text never echoes it.
export function secretOnArgv(argv, env) {
  const known = secretValues(env, { minLen: 8, classMinLen: 8 });
  return argv.some((a) => KEY_SHAPE.test(a) || known.some((v) => a.includes(v)));
}

const nearMiss = (word, names) => { const c = closest(word, names); return c ? ` Did you mean "${c}"?` : ''; };

// Returns the exit code. out and err are the two streams (injected for tests).
export async function run(argv, env = process.env, { out = (m) => console.log(m), err = (m) => console.error(m), subcommands = SUBCOMMANDS } = {}) {
  let printedObject = false; // a command that printed its own JSON object has said what it had to
  try {
    // The guard runs FIRST: before the version, the help, the unknown-command text or any echo of an argument.
    if (secretOnArgv(argv, env)) throw Object.assign(new Error(SECRET_ARGV_MSG), { exitCode: 2, [JSON_REASON]: SECRET_ARGV_MSG }); // a refusal: nothing was run
    // An old spelling that has a faithful new spelling runs as the new one, with one stderr note (design section 4). A --help
    // keeps the old text; an old spelling with no faithful translation (rewriteAlias returns null) runs exactly as it did.
    const alias = subcommands.site && !argv.includes('--help') && !argv.includes('-h') ? rewriteAlias(argv) : null;
    if (alias) { err(scrubText(alias.note, env)); argv = alias.argv; }
    const [cmd, ...restArgs] = argv;
    let rest = restArgs;
    const words = [cmd]; // the command name an envelope reports
    if (cmd === '--version' || cmd === '-v') { out(version()); return 0; }
    if (cmd === undefined || cmd === '--help' || cmd === '-h' || cmd === 'help') { out(helpText(subcommands)); return 0; } // bare `pagefeather` is help, done like --help (pagefeather#3307)
    let sub = Object.hasOwn(subcommands, cmd) ? subcommands[cmd] : undefined; // an own name only: __proto__ and constructor are not commands (#3250 N-d)
    if (!sub && !bareWfpSupported && Object.hasOwn(WFP_SUBCOMMANDS, cmd)) {
      throw Object.assign(new Error(`"${cmd}" was removed in ${REMOVE_IN}. Use "pagefeather edge ${cmd} --edge cloudflare-wfp".`), { [REFUSAL]: true, [JSON_REASON]: `"${cmd}" was removed in ${REMOVE_IN}. Use "pagefeather edge ${cmd} --edge cloudflare-wfp".` });
    }
    // One line, a near miss when there is one, and where to look: never the whole help (pagefeather#3305).
    if (!sub) throw Object.assign(new Error(cmd.startsWith('-') ? `unknown option ${show(cmd)}. Run pagefeather --help.` : `unknown command ${JSON.stringify(cmd.slice(0, 40))}.${nearMiss(cmd, Object.keys(subcommands))} Run pagefeather --help.`), { [REFUSAL]: true, [JSON_REASON]: UNKNOWN_COMMAND_MSG });
    // A group (wfp) takes its own subcommand. The argv guard above already ran, so a secret never reaches this echo.
    if (sub.subcommands) {
      const [g, ...inner] = rest;
      // A group with no verb is a refusal like every other group: the usage on stderr, exit 2 (pagefeather#3307).
      if (!g) throw Object.assign(new Error(groupHelpText(cmd, sub)), { [REFUSAL]: true });
      if (g === '--help' || g === '-h') { out(groupHelpText(cmd, sub)); return 0; }
      const next = Object.hasOwn(sub.subcommands, g) ? sub.subcommands[g] : undefined;
      if (!next) throw Object.assign(new Error(`unknown ${cmd} command ${JSON.stringify(g.slice(0, 40))}.${nearMiss(g, Object.keys(sub.subcommands))} Run pagefeather ${cmd} --help.`), { [REFUSAL]: true, [JSON_REASON]: UNKNOWN_SUBCOMMAND_MSG });
      sub = next; rest = inner; words.push(g);
    }
    const endOfOptions = rest.indexOf('--');
    const options = endOfOptions === -1 ? rest : rest.slice(0, endOfOptions);
    if (options.includes('--help') || options.includes('-h')) { out(await sub.usage(options)); return 0; }
    // A numeric return from a subcommand's main is its exit code (setup returns 2 for a refusal, pagefeather#2005).
    // Every line a subcommand prints goes through the same scrub as the catch below, not only a thrown error (ernst #2020).
    const subIo = { json: false, out: (m) => { if (isJsonObject(m)) printedObject = true; out(scrubText(m, env)); }, err: (m) => err(scrubText(m, env)) };
    // pagefeather#3304: --json is one envelope on EVERY command. A command marked json: 'own' (site, db, edge, auth) makes its own; any other command
    // (worker, onboard, preflight, the edge commands) runs here inside the same machine(), with --json taken off its argv.
    // worker preview is wrapped too (the #3203 contract is one envelope per command): its report lands in result.report. Preview
    // prints that report only when --json is on its own argv, so it alone keeps the flag.
    if (options.includes('--json') && sub.json !== 'own') {
      const { machine } = await import('../deploy/provision/site-command.mjs');
      const keepJson = cmd === 'worker' && rest[0] === 'preview';
      const args = keepJson ? rest : rest.filter((a, i) => !(a === '--json' && (endOfOptions === -1 || i < endOfOptions)));
      const named = args.filter((a) => !a.startsWith('-')).slice(0, cmd === 'preflight' ? 2 : 1);
      return exitCodeOf(await machine(words.join(' '), options, env, subIo, async (cio, ctx) => {
        ctx.command = [...words, ...named].join(' ');
        return sub.run(args, env, cio);
      }));
    }
    const code = await sub.run(rest, env, subIo);
    return exitCodeOf(code);
  } catch (e) {
    err(`error: ${scrubError(e, env)}`);
    // With --json a shell-level refusal is still ONE envelope: fixed text, no argv field copied (a value on argv may be a secret).
    // A shell-level refusal (unknown command, a group with no verb) is code 2, with or without --json; any other error keeps its own code.
    const refused = Boolean(e && e[REFUSAL] === true);
    const code = refused ? 2 : exitCodeOf(e && e.exitCode) || 1;
    if (argv.includes('--json') && !printedObject) {
      const kind = code === 2 ? 'refused' : code === 3 ? 'partial' : 'provider';
      out(JSON.stringify({ schema: 1, ok: false, code, command: null, site: null, result: null, error: { kind, message: (e && e[JSON_REASON]) || (code === 2 ? JSON_REFUSED_MSG : JSON_FAILED_MSG) } }));
    }
    return code;
  }
}
