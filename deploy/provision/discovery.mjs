import { capabilityRows, siteVerbFor } from './capabilities.mjs';
import { SUBCOMMANDS } from '../../bin/shell.mjs';
import { VERB_HELP } from './grammar.mjs';
import { METADATA_VERSION, projectCommand } from './command-metadata.mjs';

// Public site flags are declared in the grammar. Adapter flags may have
// different names and must not be presented as public inputs.
function publicOptions(help) {
  return Object.fromEntries(help.flags.map(([flag, description]) => {
    const name = flag.split(' ')[0].slice(2);
    const choices = flag.match(/<([^<>]*\|[^<>]*)>/)?.[1]?.split('|');
    return [name, { type: flag.includes('<') || flag.includes('|') ? 'string' : 'boolean',
      description, required: /^required:/i.test(description), ...(choices ? { choices } : {}) }];
  }));
}

// Resolve only edge names emitted by the capability table.
async function adapterFor(edge) {
  if (edge === 'cloudflare' || edge === 'cloudflare-wfp') {
    const module = await import('./cloudflare-edges.mjs');
    return edge === 'cloudflare' ? module.cloudflare : module.cloudflareWfp;
  }
  return (await import('../' + edge + '/cli.mjs')).default;
}

export async function metadataDocument({ rows = capabilityRows(), adapter = adapterFor } = {}) {
  const commands = [];
  const adapters = new Map();
  for (const verb of new Set(rows.map(row => row.verb))) {
    const help = VERB_HELP[verb];
    if (!help) continue;
    const decisions = [];
    for (const row of rows.filter(row => row.verb === verb)) {
      const adapterVerb = siteVerbFor(row.edge, verb) ?? null;
      let options = [];
      let credentials = [];
      if (row.status !== 'no' && adapterVerb) {
        if (!adapters.has(row.edge)) adapters.set(row.edge, await adapter(row.edge));
        const edge = adapters.get(row.edge);
        credentials = edge.credentials ?? [];
        const spec = edge.verbs[adapterVerb] ?? edge.verbs.site;
        if (!spec && verb === 'jobs') {
          decisions.push({ ...row, adapterVerb, adapterOptions: [], inputSchema: 'unclassified' });
          continue;
        }
        if (!spec) throw new Error('Missing adapter declaration: ' + row.edge + ' ' + verb);
        options = projectCommand({ id: 'site ' + verb, description: help.about.join(' '),
          declaration: spec, capability: row }).options;
      }
      decisions.push({ ...row, adapterVerb, adapterOptions: options, credentials,
        exposure: verb === 'status' && row.status === 'supported' ? 'remote' : 'local' });
    }
    if (!decisions.some(row => row.status !== 'no')) continue;
    const declaration = { options: publicOptions(help), positionals: verb === 'jobs' || verb === 'hostname' ? null : verb === 'list' ? 0 : 1 };
    commands.push(projectCommand({
      id: 'site ' + verb, description: help.about.join(' '), declaration,
      capability: { variants: decisions, credentials: [...new Set(decisions.flatMap(d => d.credentials ?? []))] }, exposure: verb === 'status' ? 'remote' : 'local',
    }));
  }
  // Other shell commands remain local until their inputs and effects are classified.
  for (const [name, command] of Object.entries(SUBCOMMANDS)) {
    if (name === 'site') continue;
    commands.push({ id: name, description: command.about, effect: 'unknown',
      exposure: 'local', preflight: false, confirmation: 'unclassified',
      credentials: [], positionals: null, options: [],
      capability: { status: 'unclassified' }, resultSchema: commands[0]?.resultSchema });
  }
  return { metadataVersion: METADATA_VERSION, commands };
}
