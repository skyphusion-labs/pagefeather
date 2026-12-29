// #3748. No secret values are returned, logged, forwarded, or persisted.
import { constants, openSync, fstatSync, closeSync, readFileSync } from 'node:fs';
import { isMain } from '../provision/is-main.mjs';
import { directEndpoint } from '../provision/mysql-endpoint.mjs';
import { DIRECT_NAMES, DIRECT_EXPOSURE, mysqlTransport, connectionBudget, siteConnections } from '../provision/mysql-transport.mjs';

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

const budgetHelp = 'mysql_budget_refused: the connection limits could not be read. No configuration was printed.';

// #4438, rule C17. `config` is the rendered configuration, `text` the JSON line of `site_db.py limits`.
export function checkBudget(config, text, say) {
  let limits;
  try {
    limits = JSON.parse(text);
  } catch {
    throw new Refusal(budgetHelp);
  }
  const { maximum, reserve, siteCap, otherCaps } = limits ?? {};
  requireValid([maximum, reserve, siteCap].every(Number.isSafeInteger) && Array.isArray(otherCaps), budgetHelp);
  // The least the site needs to work. Not a forecast: only the database limits the real number.
  const isolates = 1;
  const cronObject = /^A_CRON = "on"$/m.test(config);
  let poolObjects = 0;
  if (/^PHP_OVERFLOW = /m.test(config)) {
    poolObjects = Number(config.match(/^PHP_OVERFLOW_POOL = "([0-9]+)"$/m)?.[1]);
    requireValid(Number.isSafeInteger(poolObjects) && poolObjects > 0, budgetHelp);
  }
  const need = siteConnections({ isolates, cronObject, poolObjects });
  const sum = otherCaps.reduce((total, cap) => total + cap, siteCap + reserve);
  say('mysql_budget: assumed Worker isolates: ' + isolates + '. That is the least the site needs, not a forecast; ' +
    'only the database limits the real number. This site needs ' + need + ' connections and its user limit is ' + siteCap +
    '. All user limits plus the admin reserve of ' + reserve + ': ' + sum + ' of max_connections ' + maximum + '.');
  requireValid(connectionBudget({ maximum, reserve, otherCaps, siteCap, isolates, cronObject, poolObjects }),
    'mysql_budget_refused: ' + (need > siteCap ? 'the site user limit is below what the site needs.'
      : sum > maximum ? 'the user limits plus the admin reserve are above max_connections.' : 'a limit is not a positive number.') +
    ' No configuration was printed.');
  say('mysql_budget: checked now only. The upload by hand is not checked again, and a later change of a limit is not seen.');
}

// #4909: the one value that leaves a version's bindings for deploy.sh: 'none', or 'mode:<value>'.
function sqlMode(bindings) {
  const found = bindings.filter(binding => binding?.name === 'HYPERDRIVE_SQL_MODE');
  if (!found.length) return 'none';
  const [{ type, text }] = found;
  requireValid(found.length === 1 && type === 'plain_text' && typeof text === 'string' && !/[\u0000-\u001f\u007f]/.test(text),
    'mysql_transport_refused: HYPERDRIVE_SQL_MODE of the serving version is not one plain text value.');
  return 'mode:' + text;
}

function run(action, limits) {
  if (action === 'stage') {
    console.error(DIRECT_EXPOSURE);
    checkFile(process.env.MYSQL_DIRECT_SECRETS_FILE);
    return 'checked';
  }
  if (action === 'budget') {
    checkBudget(readFileSync(0, 'utf8'), limits, line => console.error(line));
    return 'checked';
  }
  requireValid(action === 'version' || action === 'bindings' || action === 'sql-mode', readHelp);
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
  if (action === 'bindings' || action === 'sql-mode') {
    const bindings = reply.result?.resources?.bindings;
    requireValid(Array.isArray(bindings), readHelp);
    if (action === 'sql-mode') return sqlMode(bindings);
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

if (isMain(import.meta.url)) {
  try {
    console.log(run(...process.argv.slice(2)));
  } catch (error) {
    const action = process.argv[2];
    console.error(error instanceof Refusal ? error.message : action === 'stage' ? fileHelp : action === 'budget' ? budgetHelp : readHelp);
    process.exitCode = 2;
  }
}
