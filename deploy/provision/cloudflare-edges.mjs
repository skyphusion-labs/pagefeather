// The two Cloudflare edges as adapters (pagefeather#3155, #3157; design docs/engineering/cli-unification.md 3.5).
//
// Both use the one shell parser (pagefeather#3157): every verb declares its flags, and the shell refuses a flag the verb does
// not know, a repeated flag, an empty value and a wrong count of positionals before any request. The code that does the work
// (standalone.mjs, cli.mjs, setup.mjs) is the run body and does not move: it still reads the argv itself, so a shell-parsed
// argv is handed on unchanged in site.args. When the shell parse fails, parseFailure asks that older parser for its own
// refusal, so the text and the exit code of an old spelling are the ones users already know. Each import is lazy, so a
// command loads only the module it runs.
import { defineEdge, runEdge } from './edge-adapter.mjs';

const cloudflareDb = { sqlite: { create: true }, mysql: { attach: ['hyperdrive'], create: ['planetscale'] } };

const str = { type: 'string' };
const bool = { type: 'boolean' };

// `pagefeather site --edge cloudflare` (old spelling: `pagefeather worker`): one Worker per site, on the operator's own account.
const addOptions = { kind: str, hyperdrive: str, placement: str, 'token-file': str, 'admin-file': str, 'retry-file': str, resume: bool, planetscale: bool, 'sample-store': bool };
const updateOptions = { placement: str };
const removeOptions = { report: str, confirm: str, 'delete-data': bool, 'keep-data': bool };
const worker = (positionals, options) => ({
  options,
  positionals,
  run: async (site) => (await import('./standalone.mjs')).main([site.verb, ...site.args], site.env, site.io),
});

export const cloudflare = defineEdge({
  edge: 'cloudflare',
  siteVerbs: { add: 'add', update: 'update', remove: 'remove', list: 'list', status: 'status', check: 'doctor', backup: 'backup', restore: 'restore', rollback: 'rollback' },
  tier: 'stable',
  needsCheckout: false,
  credentials: ['cloudflare'],
  db: cloudflareDb,
  usage: async () => (await import('./standalone.mjs')).USAGE,
  // The older parser keeps its refusal text. A Refusal it throws is printed as it always was, and ends with exit 2.
  parseFailure: async (verb, args, io) => {
    const standalone = await import('./standalone.mjs');
    try { standalone.parseArgs([verb, ...args].filter((a) => a !== undefined)); } catch (error) {
      if (error instanceof standalone.Refusal) { io.err(standalone.refusalLine(error.message)); return standalone.EXIT_REFUSED; }
      throw error;
    }
    return undefined;
  },
  verbs: {
    add: worker(1, { ...addOptions, 'site-token-out': str }),
    update: worker(1, updateOptions),
    remove: { ...worker(1, removeOptions), deletes: true },
    list: worker(0, {}),
    status: worker(1, {}),
    doctor: worker([0, 1], { kind: str, backup: bool }),
    'remove-status': worker(1, { report: str }),
    backup: worker(1, { out: str, 'token-file': str, 'writes-paused': bool }),
    restore: worker(1, { from: str, 'site-token-out': str, 'token-file': str, hyperdrive: str, placement: str, 'keep-source': bool }),
    rollback: worker(1, { version: str, 'keep-data': bool }),
    preview: worker(2, { ...addOptions, ...updateOptions, ...removeOptions, json: bool }),
  },
});

// `pagefeather site --edge cloudflare-wfp` (old spelling: `pagefeather wfp`): many sites on one Workers for Platforms zone.
const siteOptions = {
  kind: str, hyperdrive: str, 'hyperdrive-sql-mode': str, provider: str, placement: str, 'token-file': str, 'admin-file': str,
  'compat-date': str, 'compat-flags': str, confirm: str, domain: str, mode: str, 'cust-zone': str,
  'delete-data': bool, 'keep-data': bool, 'no-entry': bool, 'keep-database': bool, 'read-only': bool, 'dcv-delegation': bool,
};
const setupOptions = { 'zone-name': str, yes: bool };
const zoneVerb = (deletes) => ({
  options: setupOptions,
  positionals: 0,
  ...(deletes ? { deletes } : {}),
  run: async (site) => (await import('./setup.mjs')).main([site.verb, ...site.args], site.env, site.io), // setup: 0 done, 2 refused. teardown: 0 done or dry run, 2 refused, 3 not complete
});

export const cloudflareWfp = defineEdge({
  edge: 'cloudflare-wfp',
  siteCreate: [],
  siteVerbs: { add: 'add', update: 'update', remove: 'remove', list: 'list', hostname: 'hostname' },
  tier: 'stable',
  needsCheckout: false,
  credentials: ['cloudflare'],
  db: cloudflareDb,
  usage: async () => (await import('./setup.mjs')).USAGE,
  // The older parsers throw their own refusals; the shell prints them as it always did.
  parseFailure: async (verb, args, io, env) => {
    if (verb === 'site') (await import('./cli.mjs')).parseArgs(args);
    else if (verb === 'setup' || verb === 'teardown') {
      const setup = await import('./setup.mjs');
      try { setup.parseArgs([verb, ...args]); } catch { return setup.main([verb, ...args], env, io); } // main prints the refusal and makes no request
    }
    return undefined;
  },
  verbs: {
    site: {
      deletes: true,
      options: siteOptions,
      positionals: [1, 3],
      usage: async () => { const m = await import('./cli.mjs'); try { m.parseArgs([]); } catch (e) { return e.message; } return 'usage: pagefeather wfp site <add|remove|update|hostname|list> ...'; },
      run: async (site) => (await import('./cli.mjs')).main(site.args, site.env, site.io),
    },
    setup: zoneVerb(false),
    teardown: zoneVerb(true),
  },
});

export const runCloudflare = async (argv, env, io) => {
  // `worker --profile <name> <operation>`: a Wrangler browser session, then the same operation (bin/cloudflare-auth.mjs).
  if (argv[0] === '--profile') {
    const worker = await import('./standalone.mjs');
    return (await import('../../bin/cloudflare-auth.mjs')).workerWithProfile(argv, env, io, worker);
  }
  return runEdge(cloudflare, argv, env, io);
};
export const runCloudflareWfp = (argv, env, io) => runEdge(cloudflareWfp, argv, env, io);
