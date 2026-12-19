import { resolve } from 'node:path';
import { defineEdge, refuse, runEdge, spawnChild } from '../provision/edge-adapter.mjs';

export const USAGE = `usage: pagefeather fastedge add <run-dir> --kind sqlite|mysql --artifact <wasm> --build <id>
         --bridge-config <file> --gcore-token-file <file> [--source <checkout>]
         SQLite also needs --wordpress <staged-wordpress> for local admin password hashing.
       pagefeather fastedge setup <run-dir> --wordpress <staged-wordpress> --gcore-token-file <file> [--source <checkout>]
       pagefeather fastedge check|rollback|remove <run-dir> --gcore-token-file <file> [--source <checkout>]
       pagefeather fastedge update <run-dir> --artifact <wasm> --build <id> --gcore-token-file <file> [--source <checkout>]

FastEdge fixtures (Research). Supply an existing dedicated relay and database.
Use --source to point npx at a trusted Pagefeather checkout. Removal keeps database data.`;

const shared = { source: { type: 'string' }, 'gcore-token-file': { type: 'string' } };
const artifact = { artifact: { type: 'string' }, build: { type: 'string' } };
const toolEnvironment = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];

const verb = (command, options, extra = {}) => ({
  options,
  ...extra,
  run: async (site) => {
    const { options: values, positionals, env, io } = site;
    if (!values['gcore-token-file']) refuse(USAGE);
    const { root, script } = await site.requireCheckout();
    const pythonArgs = [script, command, resolve(positionals[0])];
    for (const [name, value] of Object.entries(values)) {
      if (name !== 'source') pythonArgs.push('--' + name, ['kind', 'build'].includes(name) ? value : resolve(value));
    }
    const childEnv = Object.fromEntries(toolEnvironment.filter((name) => env[name]).map((name) => [name, env[name]]));
    return spawnChild('python3', pythonArgs, { cwd: root, env: childEnv, io, buffered: true });
  },
});

const edge = defineEdge({
  edge: 'fastedge',
  tier: 'research',
  needsCheckout: true,
  checkout: {
    script: 'research/wasi-edge/site-deploy.py',
    refusal: 'Point --source at a trusted Pagefeather checkout with the FastEdge research tools.',
  },
  credentials: ['gcore'],
  db: { sqlite: { create: true }, mysql: { attach: ['config'], create: [] } },
  usage: USAGE,
  verbs: {
    add: verb('add', { ...shared, ...artifact, kind: { type: 'string' }, 'bridge-config': { type: 'string' }, wordpress: { type: 'string' } }),
    check: verb('check', shared),
    setup: verb('setup', { ...shared, wordpress: { type: 'string' } }),
    update: verb('update', { ...shared, ...artifact }),
    rollback: verb('rollback', shared),
    remove: verb('remove', shared), // FastEdge keeps the database: there is no data flag, and nothing here deletes data
  },
});

export default edge;
export const main = (argv, env, io) => runEdge(edge, argv, env, io);
