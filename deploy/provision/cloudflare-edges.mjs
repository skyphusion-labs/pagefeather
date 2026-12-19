// The two Cloudflare edges as adapters (pagefeather#3155; design docs/engineering/cli-unification.md 3.5).
//
// Both keep their hand-written parsers for now (parse: 'edge'): the shell hands run() the whole argv. Their flags are
// settled by pagefeather#3157, which replaces --kind, --planetscale and the bare spellings; moving the parsers earlier
// would change what users type. The code that does the work (standalone.mjs, cli.mjs, setup.mjs) is the run body and
// does not move. Each import is lazy, so a command loads only the module it runs.
import { defineEdge, runEdge } from './edge-adapter.mjs';

const cloudflareDb = { sqlite: { create: true }, mysql: { attach: ['hyperdrive'], create: ['planetscale'] } };

// `pagefeather worker`: one Worker per site, on the operator's own account.
export const cloudflare = defineEdge({
  edge: 'cloudflare',
  tier: 'stable',
  needsCheckout: false,
  credentials: ['cloudflare'],
  db: cloudflareDb,
  parse: 'edge',
  usage: async () => (await import('./standalone.mjs')).USAGE,
  verbs: {
    add: {}, update: {}, remove: { deletes: true }, list: {}, status: {}, doctor: {},
    'remove-status': {}, backup: {}, restore: {}, rollback: {}, preview: {},
  },
  run: async ({ argv, env, io }) => {
    const worker = await import('./standalone.mjs');
    if (argv[0] === '--profile') return (await import('../../bin/cloudflare-auth.mjs')).workerWithProfile(argv, env, io, worker);
    return worker.main(argv, env, io);
  },
});

// `pagefeather wfp`: many sites on one Workers for Platforms zone.
export const cloudflareWfp = defineEdge({
  edge: 'cloudflare-wfp',
  tier: 'stable',
  needsCheckout: false,
  credentials: ['cloudflare'],
  db: cloudflareDb,
  parse: 'edge',
  usage: async () => (await import('./setup.mjs')).USAGE,
  verbs: {
    site: {
      deletes: true,
      usage: async () => { const m = await import('./cli.mjs'); try { m.parseArgs([]); } catch (e) { return e.message; } return 'usage: pagefeather site <add|remove|update|hostname|list> ...'; },
    },
    setup: {},
    teardown: { deletes: true },
  },
  run: async ({ verb, argv, env, io }) => {
    const rest = argv.slice(1);
    if (verb === 'site') return (await import('./cli.mjs')).main(rest, env, io);
    return (await import('./setup.mjs')).main([verb, ...rest], env, io); // setup: 0 done, 2 refused. teardown: 0 done or dry run, 2 refused, 3 not complete
  },
});

export const runCloudflare = (argv, env, io) => runEdge(cloudflare, argv, env, io);
export const runCloudflareWfp = (argv, env, io) => runEdge(cloudflareWfp, argv, env, io);
