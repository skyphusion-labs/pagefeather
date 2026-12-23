// #3748. No secret values are returned, logged, forwarded, or persisted.
import { constants, openSync, fstatSync, closeSync, readFileSync } from 'node:fs';
import { directEndpoint } from '../provision/mysql-endpoint.mjs';
import { DIRECT_NAMES, DIRECT_EXPOSURE, mysqlTransport } from '../provision/mysql-transport.mjs';

function requireValid(condition) {
  if (!condition) throw new Error('refused');
}

function checkFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireValid(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600 &&
      stat.nlink === 1 && stat.size > 0 && stat.size <= 16384);
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd));
    const data = JSON.parse(raw);
    // The flat object must have exactly four entries, even before JSON.parse
    // collapses duplicate keys. Strip all quoted strings before counting.
    const shape = raw.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\s/g, '');
    requireValid(shape === '{' + DIRECT_NAMES.map(() => '"":""').join(',') + '}');
    requireValid(DIRECT_NAMES.every(key => Object.hasOwn(data, key) && data[key].trim().length &&
      !/[\u0000-\u001f\u007f]/.test(data[key])));
    requireValid(directEndpoint(data.MYSQL_DIRECT_HOST));
  } finally {
    closeSync(fd);
  }
}

function run(action) {
  if (action === 'stage') {
    console.error(DIRECT_EXPOSURE);
    checkFile(process.env.MYSQL_DIRECT_SECRETS_FILE);
    return 'checked';
  }
  const reply = JSON.parse(readFileSync(0, 'utf8'));
  requireValid(reply.success === true);
  if (action === 'bindings') {
    const bindings = reply.result.resources.bindings;
    requireValid(Array.isArray(bindings) && mysqlTransport(bindings) === 'hyperdrive');
    return 'hyperdrive';
  }
  requireValid(action === 'version');
  const deps = reply.result.deployments;
  requireValid(Array.isArray(deps) && deps.length && deps.every(d => Number.isFinite(Date.parse(d.created_on))));
  deps.sort((a,b) => Date.parse(b.created_on) - Date.parse(a.created_on));
  requireValid(deps.length === 1 || Date.parse(deps[0].created_on) > Date.parse(deps[1].created_on));
  const versions = deps[0].versions;
  requireValid(Array.isArray(versions) && versions.length === 1 && versions[0].percentage === 100);
  const id = versions[0].version_id;
  requireValid(typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id));
  return id;
}

try {
  console.log(run(...process.argv.slice(2)));
} catch {
  process.exitCode = 2;
}
