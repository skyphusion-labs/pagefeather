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
  assert.equal(doc.metadataVersion, 1);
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
