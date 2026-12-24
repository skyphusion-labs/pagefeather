import test from 'node:test';
import assert from 'node:assert/strict';
import { projectCommand } from './command-metadata.mjs';
import { cloudflare } from './cloudflare-edges.mjs';

test('projection follows adapter options and keeps unclassified inputs local', () => {
  const declaration = cloudflare.verbs.restore;
  const base = { id: 'site restore', description: 'Restore a site', declaration,
    capability: { edge: 'cloudflare', status: 'supported', reason: '' } };
  const first = projectCommand(base);
  const next = projectCommand({ ...base, declaration: { ...declaration,
    options: { ...declaration.options, example: { type: 'string' } } } });
  assert.equal(next.options.length, first.options.length + 1);
  assert.equal(next.options.find(o => o.name === '--example').exposure, 'local');
  assert.equal(first.options.find(o => o.name === '--token-file').exposure, 'server');
});

test('unknown commands cannot be exposed remotely', () => {
  assert.throws(() => projectCommand({ id: 'site mystery', description: 'Unknown',
    declaration: { options: {} }, capability: {}, exposure: 'remote' }));
});

import { metadataDocument } from './discovery.mjs';
import { capabilityRows } from './capabilities.mjs';
import { parseSite, siteVerbUsage } from './grammar.mjs';

test('discovery matches parser, help and capability decisions', async () => {
  const doc = await metadataDocument();
  assert.equal(doc.metadataVersion, 2);
  for (const row of capabilityRows()) {
    const command = doc.commands.find(c => c.id === 'site ' + row.verb);
    if (row.status === 'no') continue;
    assert.ok(command);
    assert.match(await siteVerbUsage([row.verb]), new RegExp('site ' + row.verb));
    assert.equal(parseSite(row.verb === 'list' ? ['list'] : row.verb === 'jobs' ? ['jobs', 'check', 'example'] : [row.verb, 'example']).verb, row.verb);
    assert.ok(command.capability.variants.some(v => v.edge === row.edge && v.db === row.db && v.status === row.status));
  }
  assert.equal(doc.commands.find(c => c.id === 'auth').exposure, 'local');
});

test('adapter option changes reach discovery', async () => {
  const doc = await metadataDocument({
    rows: [{ edge: 'cloudflare', db: 'sqlite', verb: 'status', status: 'supported', reason: '' }],
    adapter: async () => ({ verbs: { status: { options: { added: { type: 'boolean' } } } } }),
  });
  assert.equal(doc.commands[0].capability.variants[0].adapterOptions[0].name, '--added');
});

test('only supported declared variants are remote and credentials follow them', async () => {
  const rows = [
    { edge: 'cloudflare', db: 'sqlite', verb: 'status', status: 'supported', reason: '' },
    { edge: 'azion', db: 'sqlite', verb: 'status', status: 'preview', reason: '' },
    { edge: 'bunny', db: 'sqlite', verb: 'status', status: 'no', reason: '' },
  ];
  const adapter = async edge => ({ credentials: [edge], verbs: { status: { options: {} } } });
  const command = (await metadataDocument({ rows, adapter })).commands[0];
  assert.deepEqual(command.capability.variants.map(v => v.exposure), ['remote', 'local', 'local']);
  assert.deepEqual(command.credentials, ['cloudflare']);
  const local = (await metadataDocument({ rows: [rows[1]], adapter })).commands[0];
  assert.equal(local.exposure, 'local');
  assert.deepEqual(local.credentials, []);
});

test('unknown effects and inherited names cannot become remote', () => {
  for (const id of ['site mystery', 'site constructor', 'site toString', 'other status']) {
    assert.throws(() => projectCommand({ id, description: 'Unknown', declaration: {}, capability: {}, exposure: 'remote' }));
    assert.equal(projectCommand({ id, description: 'Unknown', declaration: {}, capability: {} }).exposure, 'local');
  }
  const remove = projectCommand({ id: 'site remove', description: 'Remove', declaration: {}, capability: {} });
  assert.equal(remove.effect, 'destructive');
  assert.equal(remove.confirmation, 'required');
});

test('controlled and unclassified inputs cannot be promoted or emit defaults', () => {
  const base = { id: 'site status', description: 'Status', capability: {} };
  for (const kind of ['secret', 'path', 'url', 'exec', undefined]) {
    const declaration = { options: { input: { type: 'string', kind, default: 'private' } } };
    assert.equal(Object.hasOwn(projectCommand({ ...base, declaration }).options[0], 'default'), false);
    assert.throws(() => projectCommand({ ...base, declaration, inputs: { input: 'remote' } }));
  }
  for (const name of ['api-key', 'out', 'token-file']) {
    const declaration = { options: { [name]: { type: 'string', kind: 'value', default: 'private' } } };
    assert.equal(Object.hasOwn(projectCommand({ ...base, declaration }).options[0], 'default'), false);
    assert.throws(() => projectCommand({ ...base, declaration, inputs: { [name]: 'remote' } }));
  }
  const value = projectCommand({ ...base, declaration: { options: { count: { type: 'string', kind: 'value', choices: ['1', '2'], default: '2' } } }, inputs: { count: 'remote' } });
  assert.equal(value.options[0].exposure, 'remote');
  assert.equal(value.options[0].default, '2');
});

test('missing and inherited adapter declarations fail closed', async () => {
  const rows = [{ edge: 'cloudflare', db: 'sqlite', verb: 'status', status: 'supported', reason: '' }];
  await assert.rejects(metadataDocument({ rows, adapter: async () => ({ verbs: { site: {} } }) }), /Missing adapter declaration/);
  await assert.rejects(metadataDocument({ rows, adapter: async () => ({ verbs: Object.create({ status: {} }) }) }), /Missing adapter declaration/);
  const shared = await metadataDocument({ rows, adapter: async () => ({ siteInputDeclaration: 'site', verbs: { site: {} } }) });
  assert.equal(shared.commands[0].capability.variants[0].inputSchema, 'shared');
  assert.equal(shared.commands[0].exposure, 'local');
});

// Validate the subset of JSON Schema used by the shipped document.
function matchesSchema(value, schema) {
  if (schema.oneOf) return schema.oneOf.filter(s => matchesSchema(value, s)).length === 1;
  if (Object.hasOwn(schema, 'const') && value !== schema.const) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : Number.isInteger(value) ? 'integer' : typeof value;
  if (schema.type && ![schema.type].flat().includes(type) && !(type === 'integer' && [schema.type].flat().includes('number'))) return false;
  if (type === 'array' && schema.items && !value.every(v => matchesSchema(v, schema.items))) return false;
  if (type === 'object') {
    if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
    for (const [key, item] of Object.entries(value)) {
      if (schema.properties && Object.hasOwn(schema.properties, key)) {
        if (!matchesSchema(item, schema.properties[key])) return false;
      } else if (schema.additionalProperties === false) return false;
    }
  }
  return true;
}

test('generated metadata matches the shipped closed schema', async () => {
  const { readFile } = await import('node:fs/promises');
  const schema = JSON.parse(await readFile(new URL('./command-metadata.schema.json', import.meta.url)));
  const doc = await metadataDocument();
  assert.ok(matchesSchema(doc, schema));
  const broken = structuredClone(doc);
  delete broken.commands.find(c => c.id === 'site status').capability.variants[0].exposure;
  assert.equal(matchesSchema(broken, schema), false);
  broken.commands.find(c => c.id === 'site status').capability.variants[0].exposure = 'remote';
  broken.commands[0].unexpected = true;
  assert.equal(matchesSchema(broken, schema), false);
  const invalidExposure = structuredClone(doc);
  invalidExposure.commands[0].exposure = 'public';
  assert.equal(matchesSchema(invalidExposure, schema), false);
});

test('remote status advertises all shell flags and the site positional', async () => {
  const { SHELL_VALUE, SHELL_BOOL } = await import('./grammar.mjs');
  const { SITE_NAME_RE } = await import('./shared.mjs');
  const doc = await metadataDocument();
  const status = doc.commands.find(c => c.id === 'site status');
  for (const flag of [...Object.keys(SHELL_VALUE), ...Object.keys(SHELL_BOOL)]) {
    const addOnly = ['--db', '--attach', '--create'].includes(flag);
    assert.equal(status.options.some(o => o.name === flag), !addOnly, flag);
  }
  for (const name of ['--state', '--profile', '--cloudflare-token-file']) {
    assert.equal(status.options.find(o => o.name === name).exposure, 'server');
  }
  for (const name of ['--edge', '--json']) {
    assert.equal(status.options.find(o => o.name === name).exposure, 'remote');
  }
  assert.equal(status.siteName.pattern, SITE_NAME_RE.source);
  assert.match(doc.argvRule, /--/);
  assert.equal(parseSite(['--edge', 'cloudflare', '--db', 'sqlite', '--', 'status', 'example']).site, 'example');
  assert.equal(parseSite(['status', '--', 'example']).site, 'example');
  assert.throws(() => parseSite(['status', '--', '--state=/tmp/example']));
});

test('installed adapter options have explicit input classifications', async () => {
  const doc = await metadataDocument();
  for (const command of doc.commands) {
    for (const variant of command.capability.variants ?? []) {
      for (const option of variant.adapterOptions) {
        assert.notEqual(option.kind, 'unclassified', [variant.edge, option.name].join(' '));
        if (option.kind !== 'value') assert.equal(Object.hasOwn(option, 'default'), false);
      }
    }
  }
});

test('invalid command exposure is refused', () => {
  for (const exposure of ['server', 'REMOTE', 'public', true, '', null]) {
    assert.throws(() => projectCommand({ id: 'site status', description: 'Status',
      declaration: {}, capability: {}, exposure }), /Invalid exposure/);
  }
});

test('remote status choices follow eligible variants and exclude add-only flags', async () => {
  const { toLegacy } = await import('./grammar.mjs');
  const doc = await metadataDocument();
  const status = doc.commands.find(c => c.id === 'site status');
  const remoteEdges = [...new Set(status.capability.variants.filter(v => v.exposure === 'remote').map(v => v.edge))].sort();
  const edge = status.options.find(o => o.name === '--edge');
  assert.equal(edge.exposure, 'remote');
  assert.deepEqual([...edge.choices].sort(), remoteEdges);
  assert.equal(edge.required, true);
  for (const name of ['--db', '--attach', '--create']) {
    assert.equal(status.options.some(o => o.name === name), false, name);
  }
  const parsed = parseSite(['--edge', remoteEdges[0], '--json', '--', 'status', 'example']);
  assert.equal(toLegacy({ ...parsed, edge: remoteEdges[0] }, undefined).command, 'cloudflare');
  const withDb = parseSite(['status', 'example', '--db', 'sqlite']);
  assert.throws(() => toLegacy({ ...withDb, edge: remoteEdges[0] }, undefined), /belong to site add/);
});

test('remote strings require a nonempty list of valid choices', () => {
  for (const choices of [undefined, [], [''], ['  '], [true], ['yes', null]]) {
    assert.throws(() => projectCommand({ id: 'site status', description: 'Status', exposure: 'remote',
      declaration: { options: { selector: { type: 'string', kind: 'value', choices } } },
      capability: {}, inputs: { selector: 'remote' } }), /choices/);
  }
});

test('P2 only the sqlite preflight of add on cloudflare has the preflight class, and add stays local', async () => {
  const doc = await metadataDocument();
  const marked = doc.commands.flatMap(command => (command.capability.variants ?? [])
    .filter(variant => Object.hasOwn(variant, 'preflightExposure'))
    .map(variant => [command.id, variant.edge, variant.db, variant.exposure, variant.preflightExposure]));
  assert.deepEqual(marked, [['site add', 'cloudflare', 'sqlite', 'local', 'remote-preflight']]);
  assert.equal(doc.commands.find(command => command.id === 'site add').exposure, 'local');
  const { readFile } = await import('node:fs/promises');
  const schema = JSON.parse(await readFile(new URL('./command-metadata.schema.json', import.meta.url)));
  const widened = structuredClone(doc);
  widened.commands.find(command => command.id === 'site add').capability.variants
    .find(variant => variant.preflightExposure).preflightExposure = 'remote';
  assert.equal(matchesSchema(widened, schema), false);
});

test('only the sqlite add on cloudflare has the remote add class, and it stands beside the preflight class', async () => {
  const doc = await metadataDocument();
  const marked = doc.commands.flatMap(command => (command.capability.variants ?? [])
    .filter(variant => Object.hasOwn(variant, 'addExposure'))
    .map(variant => [command.id, variant.edge, variant.db, variant.exposure, variant.preflightExposure, variant.addExposure]));
  assert.deepEqual(marked, [['site add', 'cloudflare', 'sqlite', 'local', 'remote-preflight', 'remote-add']]);
  assert.equal(doc.commands.filter(command => JSON.stringify(command).includes('"remote-add"')).length, 1);
  const { readFile } = await import('node:fs/promises');
  const schema = JSON.parse(await readFile(new URL('./command-metadata.schema.json', import.meta.url)));
  assert.equal(matchesSchema(doc, schema), true);
  const widened = structuredClone(doc);
  widened.commands.find(command => command.id === 'site add').capability.variants
    .find(variant => variant.addExposure).addExposure = 'remote';
  assert.equal(matchesSchema(widened, schema), false);
});

test('shell options preserve the help descriptions and database choices', async () => {
  const { VERB_HELP, SITE_USAGE } = await import('./grammar.mjs');
  const { commands } = await metadataDocument();
  const add = commands.find(c => c.id === 'site add');
  const status = commands.find(c => c.id === 'site status');
  for (const [flag, description] of VERB_HELP.add.flags) {
    const name = flag.split(' ')[0];
    assert.equal(add.options.find(o => o.name === name).description, description, name);
  }
  assert.deepEqual(add.options.find(o => o.name === '--db').choices, ['sqlite', 'mysql']);
  for (const option of status.options) {
    assert.ok(option.description && SITE_USAGE.includes(option.description), option.name);
  }
});

test('site list describes local writes and cannot run remotely', async () => {
  assert.throws(() => projectCommand({ id: 'site list', description: 'List sites',
    declaration: cloudflare.verbs.list, capability: { edge: 'cloudflare' }, exposure: 'remote' }), /local/i);
  assert.match(await siteVerbUsage(['list']), /missing local record/);
});
