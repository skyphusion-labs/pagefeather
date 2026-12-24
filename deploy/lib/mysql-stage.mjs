// #3748. No secret values are returned, logged, forwarded, or persisted.
import { constants, openSync, fstatSync, closeSync, readFileSync } from 'node:fs';
import { directEndpoint } from '../provision/mysql-endpoint.mjs';
import { DIRECT_NAMES, DIRECT_EXPOSURE, mysqlTransport } from '../provision/mysql-transport.mjs';

// Only fixed messages and a three-digit HTTP status may reach stderr.
class Refusal extends Error {}
function requireValid(condition, message) {
  if (!condition) throw new Refusal(message);
}
const fileHelp = 'mysql_stage_refused: use an owned regular MYSQL_DIRECT_SECRETS_FILE with mode 0600, a single link and 1 to 16384 bytes. Do not use a symlink.';
const formatHelp = 'mysql_stage_refused: supply a UTF-8 JSON object with exactly four distinct non-empty strings for MYSQL_DIRECT_HOST, MYSQL_DIRECT_DATABASE, MYSQL_DIRECT_USER and MYSQL_DIRECT_PASSWORD.';
const readHelp = 'mysql_transport_refused: could not verify the Cloudflare response. Check the account, Worker name and API access, then retry.';
const versionHelp = 'mysql_transport_refused: no single version at 100%. Check the latest deployment and wait for rollout to finish.';

function checkFile(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    requireValid(stat.isFile() && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600 &&
      stat.nlink === 1 && stat.size > 0 && stat.size <= 16384, fileHelp);
    let raw, data;
    try {
      raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd));
      data = JSON.parse(raw);
    } catch {
      throw new Refusal(formatHelp);
    }
    // The flat object must have exactly four entries, even before JSON.parse
    // collapses duplicate keys. Strip all quoted strings before counting.
    const shape = raw.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/\s/g, '');
    requireValid(shape === '{' + DIRECT_NAMES.map(() => '"":""').join(',') + '}', formatHelp);
    requireValid(DIRECT_NAMES.every(key => Object.hasOwn(data, key) && data[key].trim().length &&
      !/[\u0000-\u001f\u007f]/.test(data[key])), formatHelp);
    requireValid(directEndpoint(data.MYSQL_DIRECT_HOST),
      'mysql_stage_refused: set MYSQL_DIRECT_HOST to the lowercase Azure MySQL hostname without a port.');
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
  requireValid(action === 'version' || action === 'bindings', readHelp);
  const raw = readFileSync(0, 'utf8');
  const status = raw.match(/\n([0-9]{3})$/)?.[1];
  const step = action === 'version' ? 'deployments' : 'version bindings';
  requireValid(status, readHelp);
  requireValid(status === '200', 'mysql_transport_refused: Cloudflare ' + step + ' read failed (HTTP ' + status +
    '). Check the account, API access and service status, then retry.');
  let reply;
  try {
    reply = JSON.parse(raw.slice(0, -4));
  } catch {
    throw new Refusal('mysql_transport_refused: invalid JSON from Cloudflare ' + step + ' (HTTP 200). Check API availability and retry.');
  }
  requireValid(reply?.success === true, 'mysql_transport_refused: Cloudflare API rejected the ' + step +
    ' read (HTTP 200). Check API access and retry.');
  if (action === 'bindings') {
    const bindings = reply.result?.resources?.bindings;
    requireValid(Array.isArray(bindings), readHelp);
    requireValid(mysqlTransport(bindings) === 'hyperdrive',
      'mysql_transport_refused: this deploy requires exactly one binding named HYPERDRIVE of type hyperdrive and no direct secrets. Check NAME, the Worker variant and its live bindings.');
    return 'hyperdrive';
  }
  const deps = reply.result?.deployments;
  requireValid(Array.isArray(deps) && deps.every(d => Number.isFinite(Date.parse(d?.created_on))), readHelp);
  requireValid(deps.length, versionHelp);
  deps.sort((a,b) => Date.parse(b.created_on) - Date.parse(a.created_on));
  requireValid(deps.length === 1 || Date.parse(deps[0].created_on) > Date.parse(deps[1].created_on), versionHelp);
  const versions = deps[0].versions;
  requireValid(Array.isArray(versions) && versions.length === 1 && versions[0]?.percentage === 100, versionHelp);
  const id = versions[0].version_id;
  requireValid(typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id), readHelp);
  return id;
}

try {
  console.log(run(...process.argv.slice(2)));
} catch (error) {
  console.error(error instanceof Refusal ? error.message : process.argv[2] === 'stage' ? fileHelp : readHelp);
  process.exitCode = 2;
}
