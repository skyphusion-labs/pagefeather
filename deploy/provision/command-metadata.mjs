// Metadata versions are independent of CLI result schema versions.
import { SITE_NAME_RE } from './shared.mjs';

export const SITE_POSITIONAL = Object.freeze({ name: 'site', pattern: SITE_NAME_RE.source });
export const ARGV_RULE = 'Place flags first, then --, then positionals. Refuse positionals beginning with -.';
export const METADATA_VERSION = 1;
export const RESULT_SCHEMA = Object.freeze({
  type: 'object', required: ['schema', 'command', 'ok', 'code'],
  properties: {
    schema: { const: 1 }, command: { type: ['string', 'null'] },
    ok: { type: 'boolean' }, code: { type: 'integer', enum: [0, 1, 2, 3] },
    error: { type: ['object', 'null'] }, data: { type: 'object' },
  },
});

const effects = Object.freeze({
  list: 'local-write', status: 'read', check: 'read', jobs: 'unknown',
  add: 'write', update: 'write', rollback: 'write', backup: 'write',
  restore: 'write', remove: 'destructive', hostname: 'write',
});

function option(name, declaration) {
  if (!declaration || !['string', 'boolean'].includes(declaration.type)) {
    throw new TypeError('Unknown option type: ' + name);
  }
  // File paths and credentials are supplied by the local operator or server.
  const sensitiveNames = new Set(['out', 'from', 'report', 'uploads-out', 'bundle', 'restore-bundle',
    'snapshot', 'source', 'assets', 'public-assets', 'artifact', 'build', 'mysql-ca', 'mysql-config',
    'bridge-config', 'wordpress-archive', 'woocommerce-archive', 'quiesce-script', 'site-url',
    'woocommerce-url', 'from-origin', 'attach']);
  const controlled = sensitiveNames.has(name) || /(?:token|password|secret|credential|file|path|dir|state|profile|key)/i.test(name)
    || ['secret', 'path', 'url', 'exec'].includes(declaration.kind);
  const value = !controlled && declaration.kind === 'value';
  const result = {
    name: '--' + name, type: declaration.type,
    kind: ['secret', 'path', 'url', 'exec', 'value'].includes(declaration.kind) ? declaration.kind : 'unclassified',
    required: declaration.required === true,
    multiple: declaration.multiple === true,
    exposure: controlled ? 'server' : 'local',
  };
  if (typeof declaration.description === 'string') result.description = declaration.description;
  if (Array.isArray(declaration.choices) && declaration.choices.every(v => typeof v === 'string')) {
    result.choices = [...declaration.choices];
  }
  if (value && Object.hasOwn(declaration, 'default') &&
      ['string', 'boolean', 'number'].includes(typeof declaration.default)) result.default = declaration.default;
  return result;
}

// Project the same option declarations consumed by the adapter parser.
// Remote exposure requires an explicit decision for each command and input.
export function projectCommand({ id, description, declaration, capability, exposure = 'local', inputs = {} }) {
  if (!['local', 'remote'].includes(exposure)) throw new TypeError('Invalid exposure');
  const match = /^site ([a-z]+)$/.exec(id);
  const effect = match && Object.hasOwn(effects, match[1]) ? effects[match[1]] : 'unknown';
  if (effect === 'local-write' && exposure === 'remote') throw new TypeError('Local state writes require local exposure');
  if (!id || !description || !declaration || !capability || effect === 'unknown' && exposure !== 'local') {
    throw new TypeError('Unclassified command');
  }
  const options = Object.entries(declaration.options ?? {}).map(([name, value]) => {
    const item = option(name, value);
    if (inputs[name] === 'remote') {
      if (value.kind !== 'value' || item.exposure === 'server') throw new TypeError('Unclassified remote input');
      if (item.type === 'string' && (!item.choices?.length || item.choices.some(choice => !choice.trim()))) {
        throw new TypeError('Remote string input requires choices: ' + name);
      }
      item.exposure = 'remote';
    } else if (inputs[name] === 'server') item.exposure = 'server';
    if (item.exposure === 'server') delete item.default;
    return item;
  });
  return {
    id, description, effect, exposure: effect === 'unknown' ? 'local' : exposure,
    preflight: effect === 'write' || effect === 'destructive',
    confirmation: effect === 'destructive' ? 'required' : 'unclassified',
    credentials: capability.credentials ?? [], positionals: declaration.positionals ?? null,
    options, siteName: declaration.siteName ?? null, capability: { ...capability }, resultSchema: RESULT_SCHEMA,
  };
}
