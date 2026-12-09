// The dispatcher of the `pagefeather` bin (np1209, epic pagefeather#2002; pagefeather#2003). It calls each subcommand's
// exported main() directly. It never relies on a module's "am I the main file" guard: under npx the bin is a symlink, and
// that guard did nothing there (#1733 T2).
//
// Rules this file keeps (ernst, TM-NP1209-17, -23):
//   * ONE catch, here, for every subcommand. Every error text goes through the token scrub (deploy/provision/scrub.mjs).
//   * No secret on the command line. A value that looks like a key, or equals a secret in the environment, is refused.
//     Secrets come from the environment, or a mode 600 file the operator names.
//   * Nothing is written inside the package folder (the npx cache). This file writes no file at all.
//   * `onboard` takes planetscale and external only. azure defaults to a host that is not the caller's; vultr runs
//     Terraform in deploy/mysql, which the package does not ship.
// To add a subcommand (setup, teardown: pagefeather#2005), add ONE line to SUBCOMMANDS.
import { readFileSync } from 'node:fs';
import { scrubError, scrubText, secretValues } from '../deploy/provision/scrub.mjs';

const SECRET_ARGV_MSG = 'a secret value is on the command line, where `ps` and the shell history keep it. Nothing was run. Put it in the environment (or a mode 600 file the command names) and run again.';

// A subcommand main's return, or a thrown exitCode, as a process exit code: 0 or nothing is 0, an integer 1 to 255 is itself,
// anything else (negative, 256 or more, a string, null) is 1. Never 0 by accident, never a modulo of 256.
export const exitCodeOf = (v) => ((v === undefined || v === 0) ? 0 : (Number.isInteger(v) && v >= 1 && v <= 255 ? v : 1));

export const ONBOARD_PROVIDERS = ['planetscale', 'external'];
const KEY_SHAPE = /AKIA[0-9A-Z]{16}|cfut_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|BEGIN [A-Z ]*PRIVATE KEY|xox[bap]-[A-Za-z0-9-]{10,}|pscale_(tkn|pw)_[A-Za-z0-9_.-]{20,}/;

const ONBOARD_USAGE = `usage: pagefeather onboard <${ONBOARD_PROVIDERS.join('|')}> --name <config-name> [--out FILE] [--dry-run | --check]\n`
  + 'The Cloudflare token and the PlanetScale service token are read from the environment, never from the command line.\n'
  + 'azure and vultr are not available through the package: they need a clone of the repository (deploy/onboard).';

// name -> { about, usage(): text, run(argv, env): promise }. One line each.
export const SUBCOMMANDS = {
  site: {
    about: 'add, remove, update, hostname and list sites (a SaaS-zone site)',
    usage: async () => { const m = await import('../deploy/provision/cli.mjs'); try { m.parseArgs([]); } catch (e) { return e.message; } return 'usage: pagefeather site <add|remove|update|hostname|list> ...'; },
    run: async (argv, env) => (await import('../deploy/provision/cli.mjs')).main(argv, env),
  },
  onboard: {
    about: 'make a Hyperdrive config for a PlanetScale or an existing external MySQL',
    usage: async () => ONBOARD_USAGE,
    run: async (argv, env) => {
      if (!ONBOARD_PROVIDERS.includes(argv[0])) {
        const named = ['azure', 'vultr'].includes(argv[0]) ? `onboard ${argv[0]} is not available through the package. ` : '';
        throw new Error(`${named}${ONBOARD_USAGE}`);
      }
      return (await import('../deploy/onboard/onboard.mjs')).main(argv, env);
    },
  },
  setup: {
    about: 'make the shared pieces of a SaaS zone (namespace, site map, dispatcher, floor WAF, route)',
    usage: async () => (await import('../deploy/provision/setup.mjs')).USAGE,
    run: async (argv, env, io) => (await import('../deploy/provision/setup.mjs')).main(['setup', ...argv], env, io), // 0 done, 2 refused
  },
  teardown: {
    about: 'remove what setup made (a dry run unless --yes)',
    usage: async () => (await import('../deploy/provision/setup.mjs')).USAGE,
    run: async (argv, env, io) => (await import('../deploy/provision/setup.mjs')).main(['teardown', ...argv], env, io), // 0 done or dry run, 2 refused, 3 not complete
  },
};

export const version = () => JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export function helpText(subcommands = SUBCOMMANDS) {
  const w = Math.max(...Object.keys(subcommands).map((k) => k.length));
  return [
    `pagefeather ${version()}`,
    '',
    'usage: pagefeather <command> [args]   (pagefeather <command> --help shows that command)',
    '',
    'commands:',
    ...Object.entries(subcommands).map(([k, v]) => `  ${k.padEnd(w)}  ${v.about}`),
    '',
    '  --version  print the version',
    '',
    'Secrets are read from the environment (CLOUDFLARE_API_TOKEN and others), never from the command line.',
  ].join('\n');
}

// A value on the command line that is a secret, by shape or by equality with one in the environment. The text never echoes it.
export function secretOnArgv(argv, env) {
  const known = secretValues(env, { minLen: 8, classMinLen: 8 });
  return argv.some((a) => KEY_SHAPE.test(a) || known.some((v) => a.includes(v)));
}

// Returns the exit code. out and err are the two streams (injected for tests).
export async function run(argv, env = process.env, { out = (m) => console.log(m), err = (m) => console.error(m), subcommands = SUBCOMMANDS } = {}) {
  try {
    // The guard runs FIRST: before the version, the help, the unknown-command text or any echo of an argument.
    if (secretOnArgv(argv, env)) throw new Error(SECRET_ARGV_MSG);
    const [cmd, ...rest] = argv;
    if (cmd === '--version' || cmd === '-v') { out(version()); return 0; }
    if (!cmd || cmd === '--help' || cmd === '-h' || cmd === 'help') { out(helpText(subcommands)); return cmd ? 0 : 1; }
    const sub = subcommands[cmd];
    if (!sub) throw new Error(`unknown command ${JSON.stringify(cmd.slice(0, 40))}\n${helpText(subcommands)}`);
    if (rest[0] === '--help' || rest[0] === '-h') { out(await sub.usage()); return 0; }
    // A numeric return from a subcommand's main is its exit code (setup returns 2 for a refusal, pagefeather#2005).
    // Every line a subcommand prints goes through the same scrub as the catch below, not only a thrown error (ernst #2020).
    const code = await sub.run(rest, env, { out: (m) => out(scrubText(m, env)), err: (m) => err(scrubText(m, env)) });
    return exitCodeOf(code);
  } catch (e) {
    err(`error: ${scrubError(e, env)}`);
    return exitCodeOf(e && e.exitCode) || 1;
  }
}
