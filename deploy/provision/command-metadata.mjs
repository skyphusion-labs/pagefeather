// Metadata versions are independent of CLI result schema versions.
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
  list: 'read', status: 'read', check: 'read', jobs: 'unknown',
  add: 'write', update: 'write', rollback: 'write', backup: 'write',
  restore: 'write', remove: 'destructive', hostname: 'write',
});

function option(name, declaration) {
  if (!declaration || !['string', 'boolean'].includes(declaration.type)) {
    throw new TypeError('Unknown option type: ' + name);
  }
  // File paths and credentials are supplied by the local operator or server.
  const controlled = /(?:token|password|secret|credential|file|path|dir|state|profile)/i.test(name);
  const result = {
    name: '--' + name, type: declaration.type, required: declaration.required === true,
    multiple: declaration.multiple === true,
    exposure: controlled ? 'server' : 'unclassified',
  };
  if (typeof declaration.description === 'string') result.description = declaration.description;
  if (Array.isArray(declaration.choices) && declaration.choices.every(v => typeof v === 'string')) {
    result.choices = [...declaration.choices];
  }
  if (!controlled && Object.hasOwn(declaration, 'default') &&
      ['string', 'boolean', 'number'].includes(typeof declaration.default)) result.default = declaration.default;
  return result;
}

// Project the same option declarations consumed by the adapter parser.
// Remote exposure requires an explicit decision for each command and input.
export function projectCommand({ id, description, declaration, capability, exposure = 'local', inputs = {} }) {
  const effect = effects[id.split(' ').at(-1)] ?? 'unknown';
  if (!id || !description || !declaration || !capability || effect === 'unknown' && exposure !== 'local') {
    throw new TypeError('Unclassified command');
  }
  const options = Object.entries(declaration.options ?? {}).map(([name, value]) => {
    const item = option(name, value);
    if (item.exposure !== 'server' && ['remote', 'local', 'server'].includes(inputs[name])) item.exposure = inputs[name];
    if (item.exposure === 'unclassified') item.exposure = 'local';
    return item;
  });
  return {
    id, description, effect, exposure: effect === 'unknown' ? 'local' : exposure,
    preflight: effect === 'write' || effect === 'destructive',
    confirmation: effect === 'destructive' ? 'required' : 'unclassified',
    credentials: capability.credentials ?? [], positionals: declaration.positionals ?? null,
    options, capability: { ...capability }, resultSchema: RESULT_SCHEMA,
  };
}
