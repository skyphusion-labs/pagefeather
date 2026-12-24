import { adapterInputMetadata, sharedInputDeclarations } from './adapter-input-metadata.mjs';
import { CAPABILITY_DBS, capabilityRows, siteVerbFor } from './capabilities.mjs';
import { SUBCOMMANDS } from '../../bin/shell.mjs';
import { VERB_HELP, SITE_USAGE, SHELL_VALUE, SHELL_BOOL } from './grammar.mjs';
import { METADATA_VERSION, RESULT_SCHEMA, SITE_POSITIONAL, ARGV_RULE, projectCommand } from './command-metadata.mjs';

// Public site flags are declared in the grammar. Adapter flags may have
// different names and must not be presented as public inputs.
function publicOptions(help, verb) {
  const options = Object.fromEntries(help.flags.map(([flag, description]) => {
    const name = flag.split(' ')[0].slice(2);
    const choices = flag.match(/<([^<>]*\|[^<>]*)>/)?.[1]?.split('|');
    return [name, { type: flag.includes('<') || flag.includes('|') ? 'string' : 'boolean',
      description, required: /^required:/i.test(description), ...(choices ? { choices } : {}) }];
  }));
  for (const flag of [...Object.keys(SHELL_VALUE), ...Object.keys(SHELL_BOOL)]) {
    if (verb !== 'add' && ['--db', '--attach', '--create'].includes(flag)) continue;
    const name = flag.slice(2);
    const boolean = Object.hasOwn(SHELL_BOOL, flag);
    const line = SITE_USAGE.split('\n').find(line => line.startsWith('  ' + flag + ' '));
    const description = options[name]?.description ?? line?.trim().split(/\s+/).slice(boolean ? 1 : 2).join(' ');
    options[name] = { ...options[name], description, type: boolean ? 'boolean' : 'string',
      kind: boolean || name === 'edge' || name === 'db' ? 'value' : 'path' };
    if (name === 'db') options[name].choices = [...CAPABILITY_DBS];
  }
  return options;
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
      let inputSchema = 'unclassified';
      if (row.status !== 'no' && adapterVerb) {
        if (!adapters.has(row.edge)) adapters.set(row.edge, await adapter(row.edge));
        const edge = adapters.get(row.edge);
        credentials = edge.credentials ?? [];
        const declarationName = Object.hasOwn(edge.verbs, adapterVerb) ? adapterVerb : edge.siteInputDeclaration ?? (Object.hasOwn(sharedInputDeclarations, row.edge) ? sharedInputDeclarations[row.edge] : undefined);
        const spec = declarationName && Object.hasOwn(edge.verbs, declarationName) ? edge.verbs[declarationName] : null;
        if (!spec && verb === 'jobs') {
          decisions.push({ ...row, adapterVerb, adapterOptions: [], credentials: [], exposure: 'local', inputSchema: 'unclassified' });
          continue;
        }
        if (!spec) throw new Error('Missing adapter declaration: ' + row.edge + ' ' + verb);
        inputSchema = declarationName === adapterVerb ? 'declared' : 'shared';
        options = projectCommand({ id: 'site ' + verb, description: help.about.join(' '),
          declaration: { ...spec, options: Object.fromEntries(Object.entries(spec.options ?? {}).map(([name, value]) =>
            [name, { ...value, kind: Object.entries(adapterInputMetadata[row.edge] ?? {}).find(([, names]) => names.includes(name))?.[0] }])) }, capability: row }).options;
      }
      decisions.push({ ...row, adapterVerb, adapterOptions: options, credentials, inputSchema,
        exposure: inputSchema === 'declared' && verb === 'status' && row.edge === 'cloudflare' && row.status === 'supported' ? 'remote' : 'local',
        // The management service may run two modes of add on a new sqlite site (#3232, #4326). add itself stays local.
        ...(inputSchema === 'declared' && verb === 'add' && row.edge === 'cloudflare' && row.db === 'sqlite' && row.status === 'supported'
          ? { preflightExposure: 'remote-preflight', addExposure: 'remote-add' } : {}) });
    }
    if (!decisions.some(row => row.status !== 'no')) continue;
    const remoteEdges = [...new Set(decisions.filter(d => d.exposure === 'remote').map(d => d.edge))].sort();
    const options = publicOptions(help, verb);
    if (remoteEdges.length) options.edge = { ...options.edge, choices: remoteEdges, required: true };
    const declaration = { options, positionals: verb === 'jobs' || verb === 'hostname' ? null : verb === 'list' ? 0 : 1, siteName: verb === 'list' ? null : SITE_POSITIONAL };
    commands.push(projectCommand({
      id: 'site ' + verb, description: help.about.join(' '), declaration,
      capability: { variants: decisions, credentials: [...new Set(decisions.filter(d => d.exposure === 'remote').flatMap(d => d.credentials))] },
      exposure: decisions.some(d => d.exposure === 'remote') ? 'remote' : 'local',
      inputs: decisions.some(d => d.exposure === 'remote') ? { edge: 'remote', json: 'remote' } : {},
    }));
  }
  // Other shell commands remain local until their inputs and effects are classified.
  for (const [name, command] of Object.entries(SUBCOMMANDS)) {
    if (name === 'site') continue;
    commands.push({ id: name, description: command.about, effect: 'unknown',
      exposure: 'local', preflight: false, confirmation: 'unclassified',
      credentials: [], positionals: null, siteName: null, options: [],
      capability: { status: 'unclassified' }, resultSchema: RESULT_SCHEMA });
  }
  return { metadataVersion: METADATA_VERSION, argvRule: ARGV_RULE, commands };
}
