// Named mutants for the command table and the preflight (#3232). Each edit removes one
// rule, and the named test must then fail. CI runs all of them. --check reads the
// anchors only. --only=<id> runs one mutant.
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { refuseUnparsed } from './parses.mjs';
import { literal, oneMutant, refuseFailedBaseline, refuseRepeatedIds, refuseSurvivors, survived } from './survivors.mjs';

const source = resolve(import.meta.dirname, '../..');
const read = file => readFileSync(join(source, file), 'utf8');
const table = 'management/commands.mjs', result = 'management/preflight-result.mjs', profile = 'management/tenant-profile.mjs';
const rate = 'management/preflight-rate.mjs', executor = 'management/execution.mjs';
const unit = 'management/commands_test.mjs', packed = 'management/preflight-packed_test.mjs';
const meta = 'deploy/provision/command-metadata_test.mjs';
const client = 'management/client-routes.mjs', auth = 'management/authorize.mjs', http = 'management/http.mjs';
const add = 'management/site-add.mjs', runner = 'management/node-runner.mjs', localHost = 'management/hosts/local.mjs';
const adds = 'management/site-add_test.mjs';
const addClient = 'management/site-add-client_test.mjs', provider = 'tests/integration/site-add-provider.mjs';
const resources = 'tests/integration/site-add-resources.mjs';
const ops = 'management/install/site-add-ops.mjs', alive = 'management/install/site-add-child.mjs';
const account = 'management/install/site-add-account.mjs', opsTests = 'management/site-add-operator_test.mjs';
const routes = 'management/client-routes_test.mjs', writes = 'management/write-routes_test.mjs';
const refused = 'P12 each refused caller';
const projected = 'P16 no text of the CLI', pool = 'P9 one pool of 2', envelope = 'P8 an envelope';
// The count of a start, moved after the wait for the folder check (#4259).
const countFirst = "      rate.started(tenant);\n      // The disk can change after the start (#4249). The folder must pass the start checks again\n      // and have the same real path.\n      const current = (await tenantProfiles(profiles, [...targets.values()], () => {})).get(tenant);\n      if (current?.real !== profile.real) {\n        refused('preflight_state_folder_changed');\n        return { kind: 'unavailable' };\n      }\n";
const countLast = "      // The disk can change after the start (#4249). The folder must pass the start checks again\n      // and have the same real path.\n      const current = (await tenantProfiles(profiles, [...targets.values()], () => {})).get(tenant);\n      if (current?.real !== profile.real) {\n        refused('preflight_state_folder_changed');\n        return { kind: 'unavailable' };\n      }\n      rate.started(tenant);\n";
// [id, file, from, to, test file, part of the test name]
const mutants = [
  ['C01', table, "if (!Object.hasOwn(COMMANDS, id) || id === ADD_COMMAND) return { kind: 'unknown_command' };", "if (id === ADD_COMMAND) return { kind: 'unknown_command' };", unit, 'P1 an id that is not'],
  ['C02', 'management/site-status.mjs', "import { STATUS_COMMAND, commandService } from './commands.mjs';", "import { STATUS_COMMAND, commandService } from './commands.mjs';\nimport './execution.mjs';", unit, 'P1 only the command table'],
  ['C03', table, 'return Object.freeze(value);', 'return value;', unit, 'P1 the table cannot be changed'],
  ['C04', table, "item.preflightExposure === 'remote-preflight'", "item.exposure === 'local'", unit, 'P2 preflight is unavailable'],
  ['C05', table, "item.preflightExposure === 'remote-preflight'", 'item.preflightExposure', unit, 'P2 the class of the preflight'],
  ['C06', 'deploy/provision/discovery.mjs', "row.db === 'sqlite' && ", '', meta, 'P2 only the sqlite preflight'],
  ['C07', table, "if (typeof part === 'string') return word === part;", "if (typeof part === 'string') return true;", unit, 'P3 the second check refuses'],
  ['C08', table, 'argv.length === row.argv.length && ', '', unit, 'P3 the second check refuses'],
  ['C09', table, "if (!checkArgv(id, args)) return { kind: 'invalid_configuration' };", '', unit, 'P3 the second check also reads'],
  ['C10', table, "if (!row.values.name.test(inputs.name)) return { kind: 'invalid_input' };", '', unit, 'P3 a name that is not'],
  ['C11', table, 'Object.keys(inputs).length !== row.input.length ||', '', unit, 'P4 an input with one more key'],
  ['C12', table, 'cwd: workDir ?? packageRoot', 'cwd: packageRoot', unit, 'P5 the child gets'],
  ['C13', executor, "'CLOUDFLARE_ACCOUNT_ID']);", "'CLOUDFLARE_ACCOUNT_ID', 'WFP_KV_ID']);", unit, 'P5 the executor takes no third'],
  ['C14', result, '!noWrite.has(report.writes) || ', '', unit, 'P7 the result is ready only'],
  ['C15', 'deploy/provision/preflight-command.mjs', "      const sub = await read('workers.dev subdomain'", "      await fetch(`https://api.cloudflare.com/client/v4${base}/workers/subdomain`, { method: 'POST' });\n      const sub = await read('workers.dev subdomain'", packed, 'P7 a preflight of the packed CLI'],
  ['C16', 'deploy/provision/site-command.mjs', 'if (shell.preflight || !site) return code;', "if (shell.preflight) writeRecord(dir, { schema: 1, site, edge, db: { engine: 'sqlite' }, credentials: {} });\n      if (shell.preflight || !site) return code;", packed, 'P7 a preflight of the packed CLI'],
  ['C17', result, ' || result.site !== site', '', unit, envelope],
  ['C18', result, "result?.command !== 'site add' || ", '', unit, envelope],
  ['C19', result, "result.code !== reports.get(report.state) || ", '', unit, envelope],
  ['C20', table, 'timeout: 30000,', 'timeout: 60000,', unit, 'P9 the limits of a preflight'],
  ['C21', table, 'const release = pool.take(tenant);\n    if (!release)', 'const release = pool.take(tenant) ?? (() => {});\n    if (!release)', unit, pool],
  ['C22', table, '}, { pool });', '});', unit, pool],
  ['C23', table, '} finally { release(); }', '} finally {}', unit, pool],
  ['C24', table, 'return preflightSite(tenant, inputs.name, signal);', 'return preflightSite(tenant, inputs.name);', unit, 'P9 a caller that leaves'],
  ['C25', table, "if (rate.full(tenant)) return { kind: 'limited' };", '', unit, 'P10 the eleventh preflight'],
  ['C26', rate, 'PREFLIGHT_HOST_STARTS = 30', 'PREFLIGHT_HOST_STARTS = 31', unit, 'P10 the thirty-first preflight'],
  ['C27', 'management/hosts/cloudflare.mjs', "import { edgeHandler } from '../edge.mjs';", "import { edgeHandler } from '../edge.mjs';\nimport '../commands.mjs';", unit, 'P11 the hosted entry files'],
  ['C28', profile, 'mine.accountId === their.accountId ||', '', unit, 'the same account'],
  ['C29', profile, 'mine.tokenEnv === their.tokenEnv ||', '', unit, 'the same token name'],
  ['C30', profile, ' || within(their.dir, mine.dir)', '', unit, 'a state folder inside another'],
  ['C31', profile, 'const info = await lstat(path);', 'const info = await lstat(await realpath(path));', unit, 'a link as the state folder'],
  ['C32', profile, '(info.mode & 0o077) === 0', 'true', unit, 'a state folder open'],
  ['C33', profile, 'else if (!agrees())', 'else if (false)', unit, 'P14 a site entry that disagrees'],
  ['C34', table, 'if (preflight === true) {', 'if (preflight !== false) {', unit, 'P14 preflight is off unless'],
  ['C35', result, 'const id = checkIds.get(item?.check);', 'const id = checkIds.get(item?.check) ?? item?.check;', unit, projected],
  ['C36', result, '!checkStates.has(item.state) || ', '', unit, projected],
  ['C37', table, 'return preflightSite(tenant, inputs.name, signal);', 'return (this.joined ??= preflightSite(tenant, inputs.name, signal));', unit, 'P17 two preflights'],
  // The review of #4241 and #4243, #4244.
  ['C38', profile, "else if (unknown) refused('preflight_state_folder_unknown');", '', unit, 'P14 no preflight when a state folder is not known'],
  ['C39', profile, 'if (!await absent(head) || dirname(head) === head) return UNKNOWN;', 'if (dirname(head) === head) return text(path);', unit, 'P14 no preflight when a state folder is not known'],
  ['C40', profile, "return error?.code === 'ENOENT';", 'return true;', unit, 'a part that is a file'],
  ['C41', table, "refused('work_folder_refused');\n      return { kind: 'work_folder_refused' };", '', unit, '#4243 the work folder is read again'],
  ['C42', table, "if (execution.kind === 'work_folder_refused') return { kind: 'unavailable' };", '', unit, '#4243 the work folder is read again'],
  ['C43', table, 'info.uid === process.getuid() && ', '', unit, '#4243 a work folder of another user'],
  ['C44', table, "if (await overlaps(workDir, path)) throw", 'if (false) throw', unit, '#4243 a work folder '],
  ['C45', table, '!STATE_DIR.test(site.stateDir)', '!isAbsolute(site.stateDir)', unit, 'P14 a state folder with a control character'],
  ['C46', profile, 'STATE_DIR.test(profile.stateDir);', 'isAbsolute(profile.stateDir);', unit, 'P14 a state folder with a control character'],
  ['C47', 'management/hosts/local.mjs', 'return commandService({ packageRoot, version, node, sites, preflight, profiles, workDir, environment, add });', 'return commandService({ ...file, environment });', unit, '#4244 the local host gives named keys'],
  // The state folders are read again (#4249).
  ['C67', table, 'if (current?.real !== profile.real) {', 'if (false) {', unit, '#4249 the state folder is read again'],
  ['C68', table, 'if (current?.real !== profile.real) {', 'if (!current) {', unit, '#4249 the state folder is read again'],
  ['C69', table, countFirst, countLast, unit, '#4259 two preflights at one time'],
  ['C70', table, countFirst, countLast, unit, '#4259 a refused state folder'],
  ['C71', profile, 'real: await exactFolder(profile.stateDir)', 'real: await folder(profile.stateDir)', unit, 'the parent has another case'],
  ['C72', profile, "catch(() => Symbol('unread folder'))", 'catch(() => null)', unit, '#4260 two reads of a folder'],
  // The client routes (#3234).
  ['C48', client, "if (!caller.allowed) return refusal(caller);", 'caller.grants ??= [];', routes, refused],
  ['C49', client, "if (!decision.allowed) return refusal(decision);", '', routes, 'P12 a bad body with no grant'],
  ['C50', client, "[403, { error: { kind: 'forbidden' } }];", "[403, { error: { kind } }];", routes, refused],
  ['C51', client, "if (name === 'sites' && !held.tenantWide && !held.sites.length) return refusal({ kind: 'forbidden' });", '', routes, refused],
  ['C52', client, 'site: null, action: actions.preflight });', 'site: null, action: actions.siteRead });', routes, 'P13 each grant'],
  ['C53', client, 'const held = grantsOf(caller.grants, actions.siteRead);', 'const held = grantsOf(caller.grants, caller.grants[0]?.action);', routes, 'P13 each grant'],
  ['C54', client, 'records.filter(({ id }) => held.tenantWide || held.sites.includes(id))', 'records', routes, 'P15 the site list'],
  ['C55', 'management/sql-store.mjs', "WHERE tenant = ? AND state <> 'removed' ORDER BY id", "WHERE tenant = ? OR 1 ORDER BY id", routes, 'P15 the site list'],
  ['C56', client, "return [200, { kind: 'preflight', ...result.result }];", "return [200, { kind: 'preflight', ...result.result, raw: result }];", routes, 'P16 a reply'],
  ['C57', client, "needs === 'tenant' && !held.tenantWide", 'false', routes, 'P18 capabilities show'],
  ['C58', client, "[...new Set(grants.map(grant => grant.action))].sort()", 'Object.values(actions)', routes, 'P18 capabilities show'],
  ['C59', client, 'Boolean(preflight?.available(tenant))', 'Boolean(preflight)', routes, 'P18 a tenant with no profile'],
  ['C60', client, "if (!preflight?.available(tenant)) return refuse(501, 'capability_unavailable');", "if (!preflight) return refuse(501, 'capability_unavailable');", routes, 'P18 a tenant with no profile'],
  ['C61', table, 'if (preflight !== true || !live.has(PREFLIGHT_COMMAND)) return undefined;', 'if (!live.has(PREFLIGHT_COMMAND)) return undefined;', routes, 'P18 the switch off'],
  ['C62', http, 'preflight: preflight?.schema,\n', "preflight: preflight?.schema && { ...preflight.schema, summary: String(Math.random()) },\n", routes, 'P19 the description'],
  ['C63', client, "const oneName = /^\\s*\\{\\s*\"name\"\\s*:\\s*\"(?:[^\"\\\\]|\\\\.)*\"\\s*\\}\\s*$/;", "const oneName = /name|attach/;", routes, 'the preflight route takes one name'],
  ['C64', 'management/write-routes.mjs', "from './actions.mjs';", "from './actions.mjs';\nimport './commands.mjs';", writes, 'N20: no executor is reachable'],
  ['C65', client, "import { actions } from './actions.mjs';", "import { actions } from './actions.mjs';\nimport './commands.mjs';", routes, 'P20 the client routes'],
  ['C66', auth, "return one.allowed ? { ...one, grants } : one;", "return { ...one, allowed: true, grants: grants ?? [] };", routes, refused],
  // The site add (#4328).
  ['A01', table, "item.addExposure === 'remote-add'", "item.preflightExposure === 'remote-preflight'", adds, 'W9 the preflight class alone'],
  ['A02', table, " || id === ADD_COMMAND) return { kind: 'unknown_command' };", ") return { kind: 'unknown_command' };", adds, 'W9 the preflight class alone'],
  ['A03', table, 'return argv.length === exact.length && exact.every((word, index) => argv[index] === word);', 'return true;', adds, 'W11 the second check'],
  ['A04', add, '!siteName.test(name)', '!name', adds, 'W11 a site name'],
  ['A05', profile, 'return (await lstat(path)).uid === process.getuid() && await realpath(path) === path;', 'return (await lstat(path)).uid === process.getuid();', adds, 'W12 a write root that is '],
  ['A06', profile, 'for (const path of kept) inside ||= await overlaps(profile.writeRoot, path);', '', adds, 'W12 a write root that is '],
  ['A07', profile, 'if (readNames.has(profile.tokenEnv) || ', 'if (', adds, 'add_token_shared: the name of a preflight token with no value'],
  ['A08', profile, 'if (readValues.has(value) || ', 'if (', adds, 'W13 '],
  ['A09', profile, 'if (base.accountId.toLowerCase() !== profile.accountId.toLowerCase() || ', 'if (', adds, 'W13 '],
  ['A10', table, ' && add.siteAdd === SITE_ADD_SWITCH', '', adds, 'W18 one switch off'],
  ['A11', add, "tag === 'v' + version && hex64.test(pin.sha256Wp ?? '')", "tag === 'v' + version", adds, 'W5 a pin that names no bundle'],
  ['A12', add, 'JSON.stringify([version, tag, bundle, ', 'JSON.stringify([version, tag, ', adds, 'W5 each input changes'],
  ['A13', add, 'configRevision: second }));', 'configRevision: revision }));', adds, 'W5 a change of '],
  ['A14', add, "if (claimed.kind !== 'won') return { kind: claimed.kind };", '', adds, 'W6 a claim that is '],
  ['A15', add, 'await mkdir(paths.folder, { mode: 0o700 });', "await mkdir(paths.folder, { mode: 0o700, recursive: true });\n      await writeFile(paths.started, '', { mode: 0o600 });\n      await (await import('node:fs/promises')).rm(paths.started);", adds, 'W6 a private folder that is already there'],
  ['A16', add, 'const some = made.length > 0;', 'const some = false;', adds, 'W15 exit '],
  ['A17', add, "code === 0 ? (some ? 'completed' : 'unknown')", "code === 0 ? 'completed'", adds, 'W15 exit '],
  ['A18', add, 'paths.envelope);', 'paths.envelope).then(value => (log(value.result?.error?.message), value));', adds, 'W16 no reply'],
  ['A19', add, 'if (mine >= TENANT_ADDS || total >= HOST_ADDS) return null;', 'if (total >= HOST_ADDS) return null;', adds, 'W19 one add of a tenant'],
  ['A20', table, 'maxBytes: row.maxBytes, keep });', 'maxBytes: row.maxBytes });', adds, '#4328 an approved add starts'],
  ['A21', runner, "process.on('SIGINT', () => {});", '', adds, 'W14 SIGINT and SIGHUP'],
  ['A22', runner, "for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});", '', adds, 'W14 a supervisor with no parent'],
  ['A23', add, 'while (active.size) await Promise.allSettled([...active]);', '', adds, 'W14 a stop waits'],
  ['A24', add, 'export const SITE_ADD_TIMEOUT = 3000000;', 'export const SITE_ADD_TIMEOUT = 2999999;', adds, 'W14 the time limit is above'],
  ['A25', localHost, "const recovered = await store.operations.recoverAdds({ actor: 'service' });", "const recovered = { kind: 'done', left: [] };", adds, 'W7 at a start'],
  ['A26', localHost, 'if (!await file.tryLock(true)) {', 'if (false) {', adds, 'W7 a second service'],
  ['A27', localHost, '    await service?.stop();\n    lock.close();', '    lock.close();', adds, 'W14 a stop that begins while the claim'],
  ['A28', runner, 'const timer = setTimeout(interrupt, Number(duration));', 'const timer = undefined;', adds, 'W14 the supervisor ends a run at its limit'],
  ['A29', runner, "process.on('SIGTERM', interrupt);", '', adds, 'W14 SIGTERM ends the supervisor'],
  ['A30', table, 'if (!checkArgv(ADD_COMMAND, args) || !checkAddArgv(args, words))', 'if (!checkAddArgv(args, words))', adds, 'W11 a value that does not match'],
  ['A31', table, 'if (!checkArgv(ADD_COMMAND, args) || !checkAddArgv(args, words))', 'if (!checkArgv(ADD_COMMAND, args))', adds, 'W11 a changed row'],
  ['A32', localHost, "for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) Deno.addSignalListener(signal, stop);", '', adds, 'W7 the service takes the store'],
  ['A33', localHost, 'if (adds) {\n    try', 'if (false) {\n    try', adds, 'W7 a service that cannot take'],
  ['A34', localHost, 'switches, path);', 'switches);', adds, 'W12 the local host gives the folder'],
  ['A35', add, ' || !await workFolder()) return null;', ') return null;', adds, 'W12 a file in the work folder before the claim'],
  ['A36', table, "if (!await emptyFolder(workDir)) return refused('work_folder_refused') ?? { kind: 'work_folder_refused' };", '', adds, 'W12 a file in the work folder after the claim'],
  ['A37', add, "await record(real).catch(() => ({ kind: 'refused' }))", 'await record(real)', adds, 'W15 a finish that throws'],
  ['A38', runner, "process.on('SIGQUIT', () => {});", '', adds, 'W14 SIGQUIT'],
  ['A39', runner, 'if (room > 0) process.stderr.write(chunk.subarray(0, room));', 'process.stderr.write(chunk);', adds, 'W14 standard error above the limit'],
  ['A40', table, 'if (add.database !== undefined) apart.push(dirname(await realpath(add.database)));', '', adds, 'W12 a write root that is '],
  ['A41', table, 'const apart = [workDir, packageRoot, cache];', 'const apart = [workDir, packageRoot];', adds, 'W12 a write root in the cache folder'],
  ['A42', table, "try { cache = cliCache(add.home); } catch { refused('add_home_unavailable'); }", 'cache = cliCache(add.home);', adds, 'W18 a service user with no home'],
  ['A43', add, 'home = () => userInfo().homedir)', "home = () => Deno.env.get('HOME'))", adds, 'W12 the cache folder comes from'],
  ['A44', table, "else if (workDir === undefined) refused('add_work_folder_missing');", '', adds, 'W18 the add needs a work folder'],
  ['A45', runner, 'if (replyBytes === 0 || replyBytes > KEPT_BYTES) return;', '', adds, 'SHOULD-1 the supervisor keeps no file for '],
  ['A46', runner, "flag: 'wx', mode: 0o600", 'mode: 0o600', adds, 'SHOULD-1 the supervisor does not replace'],
  ['A47', profile, '(await lstat(path)).uid === process.getuid() && await realpath(path) === path', 'await realpath(path) === path', adds, 'W12 a write root of another user'],
  ['A48', profile, '(await lstat(path)).uid === process.getuid() && await realpath(path) === path', '(await lstat(path)).uid === process.getuid()', adds, 'W12 a write root that is '],
  ['A49', profile, '      list.filter(other => other?.tenant === profile.tenant).length === 1;', '      true;', adds, 'add_profile_invalid: two entries of one tenant'],
  ['A50', localHost, "if (recovered.kind !== 'done' || recovered.left.length) {", "if (recovered.kind !== 'done') {", adds, 'W7 a recovery that does not succeed'],
  ['A51', 'management/execution.mjs', "      keep !== undefined && !(typeof keep === 'string' && isAbsolute(keep) && !keep.includes('\\0')) ||\n", '', adds, 'W14 the executor refuses a reply file'],
  ['A52', table, 'available: (id, tenant) => id !== ADD_COMMAND && live.has(id) &&', 'available: (id, tenant) => live.has(id) &&', adds, 'W9 available() never gives the add'],
  ['A53', localHost, '    void service?.stop();\n', '', adds, 'W14 no new run is accepted while the server drains'],
  // The claim holds the approval two times, in its condition and in the write that uses it. A54 and A55 take both out.
  ['A54', 'management/store.mjs', 'sql`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${approvalId} AND a.operation_id = o.id\n          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${NOW}\n          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token\n          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${configRevision}\n          AND ${approver})`)),\n      won => [\n        sql`UPDATE approvals SET consumed_at = ${NOW}, consumed_claim = ${claimId}\n          WHERE id = ${approvalId} AND consumed_at IS NULL AND ${won}`,', 'sql`1 = 1 OR EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${approvalId} AND a.operation_id = o.id\n          AND a.tenant = o.tenant AND a.site = o.site AND a.consumed_at IS NULL AND a.expires_at > ${NOW}\n          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token\n          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${configRevision}\n          AND ${approver})`)),\n      won => [\n        { optional: sql`UPDATE approvals SET consumed_at = ${NOW}, consumed_claim = ${claimId}\n          WHERE id = ${approvalId} AND consumed_at IS NULL AND ${won}` },', adds, 'W2 with no stored approval'],
  ['A55', 'management/store.mjs', 'a.consumed_at IS NULL AND a.expires_at > ${NOW}\n          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token\n          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${configRevision}\n          AND ${approver})`)),\n      won => [\n        sql`UPDATE approvals SET consumed_at = ${NOW}, consumed_claim = ${claimId}\n          WHERE id = ${approvalId} AND consumed_at IS NULL AND ${won}`,', 'a.expires_at > ${NOW}\n          AND a.requester = o.principal AND a.approver <> o.principal AND a.requester_token = o.requester_token\n          AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${configRevision}\n          AND ${approver})`)),\n      won => [\n        sql`UPDATE approvals SET consumed_at = ${NOW}, consumed_claim = ${claimId}\n          WHERE id = ${approvalId} AND ${won}`,', adds, 'W2 with a used approval'],
  // The condition of the claim alone: the CLI still does not start, and the reply is not 'refused'.
  ['A62', 'management/store.mjs', 'sql`EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${approvalId}', 'sql`1 = 1 OR EXISTS (SELECT 1 FROM approvals a WHERE a.id = ${approvalId}', adds, 'W2 with no stored approval'],
  ['A63', 'management/store.mjs', 'a.consumed_at IS NULL AND a.expires_at > ${NOW}', 'a.expires_at > ${NOW}', adds, 'W2 with a used approval'],
  ['A56', 'management/store.mjs', 'all(startPermitted, tokenApproves, queued, requesterCurrent, revisionsCurrent, siteFree,', 'all(startPermitted, tokenApproves, queued, revisionsCurrent, siteFree,', adds, 'W2 with a revoked token of the requester'],
  ['A57', 'management/store.mjs', '\n          AND ${approver})`)),', ')`)),', adds, 'W2 with a revoked token of the approver'],
  ['A58', 'management/store.mjs', 'sql`NOT EXISTS (SELECT 1 FROM sites WHERE tenant = ${tenant} AND id = ${site})`', 'sql`1 = 1`', adds, 'W3 parallel submissions of one name from two persons'],
  ['A59', table, 'const token = values[tokenEnv];', "const token = values[tokenEnv.replace('READ_', 'WRITE_')];", adds, 'W13 no variable of a preflight child'],
  ['A60', add, "return { kind: 'add', operationId: row.id,", "return { kind: 'add', profile: profiles.get(tenant), operationId: row.id,", adds, 'W16 no secret and no provider fact'],
  ['A61', add, 'paths.envelope);', 'paths.envelope).then(value => (log(JSON.stringify(value.result)), value));', adds, 'W16 no secret and no provider fact'],
  // The operator commands of a site add (#4331).
  ['O01', alive, "return { alive: true, why: `process ${pid} holds the site lock ${siteLock}` };", "", opsTests, "W21 what shows"],
  ['O02', alive, "Math.abs(actual - start) <= SAME_START_MS", "true", opsTests, "W21 what shows"],
  ['O03', alive, "return { alive: true, why: `the site lock ${siteLock} cannot be read` };", "return { alive: false };", opsTests, "W21 what shows"],
  ['O04', alive, "if (marker && start >= since) proof", "if (marker) proof", opsTests, "W21 what shows"],
  ['O05', alive, "return { alive: true, why: `process ${pid} is in the retry lock ${retryLock}` };", ";", opsTests, "W21 what shows"],
  ['O06', alive, "Number.isNaN(actual) || actual >= since", "true", opsTests, "W21 finish removes"],
  ['O07', alive, "reply && reply.mtimeMs >= marker.mtimeMs", "reply", opsTests, "W21 what shows"],
  ['O08', alive, "if (now > end)", "if (true)", opsTests, "W21 a child with no lock yet"],
  ['O09', ops, "if (state.alive) refuse(", "if (false) refuse(", opsTests, "W21 while a child"],
  ['O10', ops, "if ((await rows()).row.state === 'running') {", "if (false) {", opsTests, "W21 an add that the store shows"],
  ['O11', ops, "return locked(mine, async () => {", "return (async (_, work) => work())(mine, async () => {", opsTests, "W21 one operator command"],
  ['O12', ops, "if (verb === 'settle' && !(", "if (false && !(", opsTests, "W8 settle needs"],
  ['O13', ops, "await sleep(ABSENT_GAP_MS);\n    await gone();", "await sleep(ABSENT_GAP_MS);", opsTests, "W8 nothing_left"],
  ['O14', ops, "if (!reading.answered) refuse('The account was not read completely. Nothing was changed.');", "", opsTests, "W8 nothing_left"],
  ['O15', ops, "const empty = reading => reading.found.length === 0 ||", "const empty = reading => true ||", opsTests, "W8 nothing_left"],
  ['O16', account, "answered: problems.length === 0", "answered: true", opsTests, "W8 nothing_left"],
  ['O17', account, "if (nonce && name !== PROBE_PREFIX + nonce) continue;", "if (name !== PROBE_PREFIX + nonce) continue;", opsTests, "W8 with no record of the nonce"],
  ['O20', ops, "if (!login.ok) {", "if (false) {", opsTests, "W8 site_answers"],
  ['O21', account, "reading.found.filter(item => item.ours).sort(", "reading.found.slice().sort(", opsTests, "W21 remove deletes only"],
  ['O22', account, "ours: tagged(tags, nonce),", "ours: true,", opsTests, "W21 remove deletes only"],
  ['O23', account, "ours: tagged(item.tags, nonce) &&", "ours: true &&", opsTests, "W21 remove: a reservation"],
  ['O24', ops, "if (left.length) stop(", "if (false) stop(", opsTests, "W21 remove: a reservation"],
  ['O25', ops, "if (!options.yes) refuse(`Add --yes to delete", "if (false) refuse(`Add --yes to delete", opsTests, "W21 remove deletes only"],
  ['O26', ops, "suffix === '' && (value.name !== site || value.account !== accountId)", "false", opsTests, "SM-18 a retry record"],
  ['O27', ops, "if (held !== null && Number.isSafeInteger(pid) && pid > 0 && running(pid)) refuse(", "if (false) refuse(", opsTests, "W21 finish removes"],
  ['O28', ops, "if (!options.yes) {", "if (false) {", opsTests, "W21 finish removes"],
  ['O29', ops, "args: [...args, '--resume'],", "args,", opsTests, "the guide path"],
  ['O30', ops, "if (row.state !== 'completed' && site !== null) {", "if (false) {", opsTests, "SHOULD 3"],
  ['O31', ops, "parent === profile.writeRoot || parent.startsWith(profile.writeRoot + sep)", "false", opsTests, "SHOULD 3"],
  ['O32', ops, "| constants.O_EXCL ", "", opsTests, "SHOULD 3"],
  ['O33', ops, "// The file is a copy of this command. With no audit row it does not stay.\n    if (target) await unlink(target).catch(() => {});", "", opsTests, "SHOULD 3"],
  ['O34', ops, "if (kept.length !== all.length) writeRecord(", "if (false) writeRecord(", opsTests, "SHOULD 3"],
  ['O35', 'management/store.mjs', "AND o.state IN ('completed', 'refused', 'failed')`), () => []);", "`), () => []);", opsTests, "SHOULD 3"],
  ['O36', 'management/install/operator.mjs', "row.state === 'active' ? '' : ` (${row.state})`", "''", opsTests, "W8 settle needs"],
  ['O37', ops, "${info.size} bytes", "${info.size} bytes ${await smallFile(join(paths.folder, name), 4096)}", opsTests, "W21 hand over to a terminal"],
  ['O38', ops, "await withRecord(profile.stateDir, id, paths.folder, () => give({ paths, out, store, actor, tenant, id, operationId,\n    target, ...held }));", "await give({ paths, out, store, actor, tenant, id, operationId, target, ...held });\n  await withRecord(profile.stateDir, id, paths.folder, async () => {});", opsTests, "SHOULD 3"],
  ['O39', ops, "if (!reading.answered) refuse('The account was not read completely. Nothing was deleted.');", "", opsTests, "W21 remove deletes nothing when"],
  ['O40', ops, "out(`site: ${id}`);", "out(secret);", opsTests, "W21 hand over to a terminal"],
  ['O18', ops, 'nonce ? worker?.ours :', 'nonce ? true :', opsTests, 'W8 site_answers needs the Worker'],
  ['O19', ops, '!worker?.mark || !ofThisAdd', '!ofThisAdd', opsTests, 'W8 with no record of the nonce, site_answers'],
  ['O41', ops, 'worker?.attempts === 1 && await saidCompleted(paths, id);', 'worker?.attempts === 1;', opsTests, 'W8 with no record of the nonce, site_answers'],
  ['O42', ops, 'worker?.attempts === 1 && await saidCompleted(paths, id);', 'await saidCompleted(paths, id);', opsTests, 'W8 with no record of the nonce, site_answers'],
  ['O43', ops, 'worker?.attempts === 1 &&', 'worker?.attempts > 0 &&', opsTests, 'W8 with no record of the nonce, site_answers'],
  ['O44', ops, 'nonce ? worker?.ours :', 'worker?.ours ||', opsTests, 'W8 with no record of the nonce, site_answers'],
  ['O45', ops, ".state === 'completed';", ".state !== 'unknown';", opsTests, 'W8 with no record of the nonce, site_answers'],
  ['O46', ops, 'if ((await lstat(paths.envelope)).mtimeMs < (await lstat(paths.started)).mtimeMs) return false;', '', opsTests, 'W8 with no record of the nonce, site_answers'],
  ['O47', ops, "const held = await secretsOf(paths, id);", "await withRecord(profile.stateDir, id, paths.folder, async () => {});\n  const held = await secretsOf(paths, id);", opsTests, "W21 a refused hand over"],
  // #4350: a retry lock that names no process, and a name that the child removes during a listing.
  ['O48', alive, "if (!marker || now <= end) return", "return", opsTests, "W21 what shows"],
  ['O49', alive, "if (!marker || now <= end) return", "if (false) return", opsTests, "W21 what shows"],
  ['O50', ops, "Number.isSafeInteger(pid) && pid > 0 && running(pid)", "running(pid)", opsTests, "#4350 finish gets past"],
  ['O52', ops, "!options.deleteSite && held", "false && held", opsTests, '#4485 remove refuses a finished install'],
  ['O53', ops, "await retryGone(paths) || completedReply(paths, site);", "completedReply(paths, site);", opsTests, '#4485 a bucket or a KV namespace'],
  ['O54', ops, "await retryGone(paths) || completedReply(paths, site);", "retryGone(paths);", opsTests, '#4485 a completed reply of any age'],
  ['O55', ops, "(ran && (item.kind === 'kv' || item.kind === 'bucket'))", "false", opsTests, '#4485 a bucket or a KV namespace'],
  ['O56', ops, "if (!options.yes) refuse(`Add --yes to delete", "if (!options.yes && !options.deleteSite) refuse(`Add --yes to delete", opsTests, '#4485 the flag does not replace'],
  ['O57', ops, "if (await finished(paths, id)) out(", "if (false) out(", opsTests, '#4485 remove refuses a finished install'],
  ['O58', ops, "if (await finished(paths, id)) {", "if (await retryGone(paths)) {", opsTests, '#4485 finish refuses on a completed reply'],
  ['O59', ops, "const held = own.some(", "const held = own.every(", opsTests, '#4485 a live site with its records'],
  ['O60', ops, "item.kind === 'worker' || ", "", opsTests, '#4485 a deployed Worker always needs'],
  ['O61', ops, "await exists(paths.retry + '.upload') || await finished(paths, id);", "await finished(paths, id);", opsTests, '#4485 before any upload, data goes'],
  ['O62', ops, "await retryGone(paths) || completedReply(paths, site);", "await retryGone(paths) || saidCompleted(paths, site);", opsTests, '#4485 a completed reply of any age'],
  ['O63', ops, 'if (!nonce && reading.found.length) out(NO_NONCE);', '', opsTests, '#4419 with no record'],
  ['O64', ops, 'if (!nonce) out(`the Worker', 'out(`the Worker', opsTests, '#4419 with the record'],
  ['O65', ops, "admin?.user !== 'admin' ||", "", opsTests, '#4488 a saved login that is not of this site'],
  ['O66', ops, "if (!worker?.mark || !ofThisAdd) refuse(", "await takesLogin(ctx, paths, id); if (!worker?.mark || !ofThisAdd) refuse(", opsTests, '#4488 no password goes'],
  ['O67', ops, "redirect: 'manual', signal: AbortSignal.timeout(30000) });", "redirect: 'manual' });", opsTests, '#4488 the subdomain read'],
  ['O68', ops, "|| !/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)", "", opsTests, '#4488 the subdomain read'],
  ['O69', ops, "${finishable", "${false", opsTests, '#4488 an unconfirmed login names finish'],
  ['O70', ops, "finishStates.includes(state) && ", "", opsTests, '#4488 an unconfirmed login with no way to finish'],
  ['O71', ops, "} catch { /* refused below: an error can hold a header value */ }", "} catch (error) { throw error; }", opsTests, '#4488 a failed subdomain read'],
  ['O72', ops, "if (!login.ok) {", "if (login.rejected) {", opsTests, '#4488 only an accepted login'],
  ['O73', ops, "admin.site !== site ||", "", opsTests, '#4488 a saved login that is not of this site'],
  ['O74', account, "if (isEmptyReservation(reply)) return 'empty';", "if (reply.status === 404) return 'empty';", opsTests, '#4505 a reservation with no confirmed answer'],
  ['O75', account, "return reply.status === 200 ? 'deployed' : 'unconfirmed';", "return 'unconfirmed';", opsTests, '#4505 a reservation whose settings answer is 200'],
  ['O76', ops, "if (!none(state, own)) refuse(", "if (false) refuse(", opsTests, '#4505 a reservation with no confirmed answer'],
  ['O77', ops, "await sleep(ABSENT_GAP_MS);\n  }\n  // A run", "}\n  // A run", opsTests, '#4505 an empty reservation goes after two answers'],
  ['O78', ops, "({ reading, own } = await read());\n", "", opsTests, '#4505 the second reading refuses'],
  ['O79', ops, "await read());\n      if (!options.deleteSite) await confirmed(own);\n", "await read());\n", opsTests, '#4505 the second reading refuses'],
  ['O80', ops, "if (!options.deleteSite) await confirmed(own);\n  if (!options.yes)", "await confirmed(own);\n  if (!options.yes)", opsTests, '#4505 a reservation whose settings answer is 200'],
  ['O81', ops, "if (reply?.command !== 'site add' || reply.site !== site) return null;", "", opsTests, '#4503 no text of the reply'],
  ['O82', ops, "`why: ${why}`", "`why: ${json(text).error.message}`", opsTests, '#4503 no text of the reply'],
  ['O83', ops, "(Object.hasOwn(CLI_KINDS, kind) ? CLI_KINDS[kind] : null)", "(CLI_KINDS[kind] ?? null)", opsTests, '#4503 no text of the reply'],
  ['O84', ops, "const next = mode === 'finish' ? known?.next : mode && (known?.last ?? known?.next);", "const next = known?.next;", opsTests, '#4503 finish and inspect say why'],
  ['O85', ops, "if (state !== 'completed') sayWhy(out, reply, { site: id, envelope: paths.envelope, stateDir: profile.stateDir }, mode);", "", opsTests, '#4503 finish and inspect say why'],
  ['O86', ops, "if (later.alive) refuse(`A child of this add can still run: ${later.why}. Nothing was deleted.`);", "", opsTests, '#4505 a run that starts in the wait'],
  ['O87', ops, "const ran = await", "const ran = globalThis.pfRan ??= await", opsTests, '#4505 an upload record made in the wait'],
  ['O88', ops, "await withLock(stateDir, site, () => { held = true; return fn(); });", "await fn();", opsTests, '#4505 the site lock of the CLI is held'],
  ['O89', ops, "own.some(item => item.kind === 'reservation')", "own.every(item => item.kind === 'reservation')", opsTests, '#4505 a reservation with its bucket and KV namespace'],
  ['O90', ops, "({ reading, own } = await read());", "await read();", opsTests, '#4505 what is deleted is what the second reading found'],
  ['O91', ops, "!reasonOf(reply, site)?.installed && ", "", opsTests, '#4503 after the already installed reply'],
  ['O92', ops, "mode && (known?.last ?? known?.next)", "mode && known?.next", opsTests, '#4503 the next step of a reservation'],
  ['O93', ops, "const mode = !open ? null : ", "const mode = ", opsTests, '#4503 the next step of a reservation'],
  ['O94', ops, "finishStates.includes(row.state) ? 'finish' : 'end';", "'finish';", opsTests, '#4503 the next step of a reservation'],
  ['O95', ops, "and ${lock}.steal: remove", ": remove", opsTests, '#4503 a locked site names both lock files'],
  ['O96', ops, "if (!options.deleteSite) await confirmed(own);\n  if (!options.yes)", "if (!options.deleteSite && hasReservation(own)) await confirmed(own);\n  if (!options.yes)", opsTests, '#4505 data of this add stays when the site name answers'],
  ['O97', ops, "if (reply?.command !== 'site add' || ", "if (", opsTests, '#4503 each known sentence prints its own line'],
  ['O98', ops, "&& await runRecords(paths) !== before.records", "&& false", opsTests, '#4505 a run that removed its records'],
  ['O99', ops, "['', '.claim', '.upload'].map(", "['', '.claim'].map(", opsTests, '#4505 an upload record made in the wait stops'],
  ['O100', ops, "await refuseNewRetryLock(retryLock, before.lock);", "", opsTests, '#4505 a retry lock that comes after'],
  ['O101', ops, "held === null || held === before", "held === null", opsTests, '#4505 a retry lock that comes after'],
  ['O102', ops, "if (running(pid)) refuse(`Process", "if (false) refuse(`Process", opsTests, '#4505 with --delete-site too'],
  ['O103', ops, "if (!Number.isSafeInteger(pid) || pid <= 0) refuse(", "if (false) refuse(", opsTests, '#4505 a retry lock that comes after'],
  ['O104', ops, "refuse(`${answer(await settingsState(ctx, id), own)} ${keep}`);", "refuse(keep);", opsTests, '#4505 the refusal that keeps data says'],
  ['O105', ops, "state === 'empty' || (state === 'absent' && !hasReservation(own))", "state !== 'deployed'", opsTests, '#4505 the refusal that keeps data says'],
  ['O106', ops, "add settle --state failed --evidence ${others.length", "add settle --evidence ${others.length", opsTests, '#4505 the printed step after remove'],
  ['O107', ops, "const before = { records: await runRecords(paths), lock: await smallFile(retryLock, 4096) };\n  let { reading, own } = await read();", "let { reading, own } = await read();\n  const before = { records: await runRecords(paths), lock: await smallFile(retryLock, 4096) };", opsTests, '#4505 a records change at the first account request'],
  ['O108', ops, "if (!options.deleteSite && await runRecords", "if (again && await runRecords", opsTests, '#4505 a records change at the first account request'],
  ['O109', ops, "\n  smallFile(paths.envelope, 1048576),", "", opsTests, 'alone, made in the wait'],
  ['O110', ops, "['', '.claim', '.upload'].map(", "['', '.upload'].map(", opsTests, 'alone, made in the wait'],
  ['O111', ops, "if (state === 'deployed') refuse(`${answer(state, own)} ${keep}`);", "if (state === 'deployed') refuse(keep);", opsTests, '#4505 a reservation whose settings answer is 200'],
  ['O112', ops, "if (answered === 'deployed') refuse(", "if (false) refuse(", opsTests, '#4505 nothing_left reads the settings'],
  ['O113', ops, "if (answered !== 'absent' && answered !== 'empty') refuse(", "if (false) refuse(", opsTests, '#4505 nothing_left reads the settings'],
  ['O114', ops, "others.length ? 'left_as_named' : 'nothing_left'", "'nothing_left'", opsTests, '#4505 with a thing of the name that stays'],
  ['O115', ops, 'return CLI_SENTENCES.find(', 'return CLI_SENTENCES.findLast(', opsTests, '#4537 a failed static file check names the update'],
  ['O116', ops, "said: 'ADDED, but the static files were NOT checked'", "said: 'no such line'", opsTests, '#4537 unchecked static files are said'],
  ['O117', ops, 'next: `${SITE_REPAIR}run', 'next: `run', opsTests, '#4537 a failed static file check names the update'],
  ['O118', 'deploy/provision/standalone.mjs', 'a resumed run compared the site with the static files of', 'a resumed run read the static files of', opsTests, '#4503 each known sentence is a sentence of the CLI'],
  ['O119', 'deploy/provision/standalone.mjs', 'ADDED, but the static files were NOT checked', 'ADDED, static files not checked', opsTests, '#4503 each known sentence is a sentence of the CLI'],
  ['O122', 'management/README.md', 'the tenant id as `tenant`, the site name as', 'the site name as', unit, '#4539 an entry with the keys'],
  ['O120', 'management/README.md', 'up to 51 minutes from', 'up to 41 minutes from', opsTests, '#4539 the README gives the minutes'],
  ['O121', 'management/README.md', 'stop time of at least 51', 'stop time of at least 40', opsTests, '#4539 the README gives the minutes'],
  ['O51', ops, "catch (error) { if (error.code === 'ENOENT') continue; throw error; }", "catch (error) { throw error; }", opsTests, "#4350 finish gets past"],
  // The versions in the capabilities reply (#4248).
  ['C90', 'management/execution.mjs', 'return success ? ', 'return true ? ', routes, '#4248 a Node file that gives no version'],
  ['C91', client, '...(versions && { versions })', 'versions: versions ?? {}', routes, '#4248 capabilities name the CLI'],
  ['C92', table, '...(running && { nodejs: running })', 'nodejs: node', routes, '#4248 capabilities name the CLI'],
  ['C93', 'management/execution.mjs', "child.kill('SIGKILL'); } catch { /* already exited */ }\n      await reader?.cancel()", "child.kill('SIGTERM'); } catch { /* already exited */ }\n      await reader?.cancel()", routes, '#4248 a Node file that never ends'],
  ['C94', 'management/execution.mjs', '\\n$/.exec(text)', '/.exec(text)', routes, '#4248 a Node file that gives no version'],
  ['C95', 'management/execution.mjs', '\\.[0-9]{1,4})\\n$', '\\.[0-9]+)\\n$', routes, '#4248 a Node file that gives no version'],
  ['C96', 'management/execution.mjs', 'if (text.length > VERSION_BYTES) return undefined;', '', routes, '#4248 a Node file with endless output'],
  // #4421: the site add client test (#4332). Each one removes what one of its assertions reads.
  ['K01', ops, 'await rm(paths.folder, { recursive: true, force: true });\n  if (await exists(paths.folder)) stop(`not confirmed: ${paths.folder} is still there.`);', '', addClient, 'the site add client adds one site'],
  ['K02', 'management/store.mjs', 'async recoverAdds({ actor }) {\n      check({ actor }, { actor: \'id\' });', 'async recoverAdds({ actor }) {\n      check({ actor }, { actor: \'id\' });\n      return { kind: \'done\', recovered: [], left: [] };', addClient, 'the site add client finishes an add after'],
  ['K03', provider, 'if (fault === \'refuse-reserve\' &&', 'if (fault === \'no-such-fault\' &&', addClient, 'the site add client fails when the provider refuses'],
  ['K04', resources, 'if (!await held()) return', 'if (false) return', addClient, 'the cleanup deletes what the run recorded'],
  ['K05', resources, 'if (identity === undefined) {', 'if (false) {', addClient, 'the cleanup deletes what the run recorded'],
  ['K06', resources, 'now.result?.creation_date === item.created', 'true', addClient, 'the cleanup deletes what the run recorded'],
  ['K07', provider, 'writeFileSync(recordFile + \'.tmp\', JSON.stringify(all, null, 2), { mode: 0o600 });', 'writeFileSync(recordFile + \'.tmp\', JSON.stringify(all, null, 2), { mode: 0o644 });', addClient, 'the cleanup deletes what the run recorded'],
  ['K08', provider, '!existsSync(process.env.PF_CLIENT_SERVICE_PID + \'.killed\') &&', '', addClient, 'the kill fault kills one time'],
  ['K09', provider, 'if (made) note(made);', 'if (made) try { note(made); } catch { /* sent with no record */ }', addClient, 'a record error after a create'],
  ['K10', provider, 'process.stderr.write(`site-add record: the identity of ${made.kind} ${made.name} is not recorded\\n`);', 'throw new Error(\'not recorded\');', addClient, 'a record error after a create'],
  // A claim or a finish with no known result (#4393).
  ['LC01', add, "if (claimed.kind === 'unknown') later(", 'if (false) later(', adds, '#4393 a lost claim that the store has'],
  ['LC02', add, "} catch { claimed = { kind: 'unknown' }; }", '} catch (error) { throw error; }', adds, '#4393 a claim that throws after'],
  ['LC03', add, "if (claimed.kind !== 'won') return { kind: claimed.kind };", "if (claimed.kind !== 'won' && claimed.kind !== 'unknown') return { kind: claimed.kind };", adds, '#4393 a lost claim that the store has'],
  ['LC04', add, 'const { kind } = await record(send);', 'const { kind } = await store.operations.recover(send);', adds, '#4393 a row that runs by another claim'],
  ['LC05', add, "if (kind === 'won' ||", "if (kind === 'won' || kind === 'unavailable' ||", adds, '#4393 a store that is busy'],
  ['LC06', add, 'const { kind } = await record(send);', 'const { kind } = await record({ ...send, claimId: newClaimId() });', adds, '#4393 a finish that fails some times'],
  ['LC07', add, 'const once = async what => settled(await store.operations.finish(what));', 'const once = what => store.operations.finish(what);', adds, '#4393 a stored finish that could not be read'],
  ['LC08', add, "kind === 'refused' && await rowNow(send) === 'ended'", "kind === 'refused'", adds, '#4393 a claim that the store gets late'],
  ['LC09', add, "kind === 'refused' && await rowNow(send) === 'ended'", 'false', adds, '#4393 a row that runs by another claim'],
  ['LC31', add, "if (kind === 'refused' && fallback) send = fallback;", '', adds, '#4393 an outcome that the store refuses'],
  ['LC32', add, "(end.kind === 'refused' ? await record(unknown) : end)", 'end', adds, 'a completed finish that the store refuses'],
  ['O123', ops, " && !free)", ')', opsTests, 'an unknown add whose site row'],
  ['O124', ops, "(site ? 'The site row stays", "(true ? 'The site row stays", opsTests, 'an unknown add with no site row'],
  ['O125', ops, "' + site.state + '", "pending", opsTests, 'an unknown add whose site row'],
  ['LC10', add, "if (row?.state === 'queued') return 'queued';", "if (row?.state === 'queued') return 'ended';", adds, '#4393 a claim that the store does not have'],
  ['LC11', add, "catch { return 'ours'; }", "catch { return 'ended'; }", adds, '#4393 a row that cannot be read'],
  ['LC12', add, "else if (now === 'ours') log('add_row_left_running');", '', adds, '#4393 after the last try'],
  ['LC13', add, '[1000, 5000, 30000, 120000, 600000]', '[1000, 5000, 30000, 120000]', adds, '#4393 after the last try'],
  ['LC14', add, 'followed.delete(send.runClaimId);', '', adds, '#4393 a row that is done frees its room'],
  ['LC15', add, 'followed.size < MOST_RECHECKS', 'true', adds, '#4393 above the limit'],
  ['LC16', add, 'later(real, unknown);', '', adds, '#4393 a store that is busy'],
  ['LC17', add, 'later(real, unknown);', 'later(unknown);', adds, '#4393 a store that is busy'],
  ['LC18', add, "'Invalid store input')) send = fallback;", "'Invalid store input')) send = send;", adds, '#4393 an outcome that the store does not take'],
  ['LC19', add, 'ending.abort();', '', adds, '#4393 a stop ends the wait'],
  ['LC20', add, "        // The service stops. Its next start sets the row to unknown.\n        if (ending.signal.aborted) return;\n", '', adds, '#4393 a stop ends the wait'],
  ['LC21', add, "      if (ending.signal.aborted) return;\n      if (now === 'queued')", "      if (now === 'queued')", adds, 'that write says nothing after it'],
  ['LC22', add, 'later(finishOf({ ...op, runClaimId: claimId }, NOT_KNOWN));', '{ const open = follow(finishOf({ ...op, runClaimId: claimId }, NOT_KNOWN)).finally(() => active.delete(open)); active.add(open); }', adds, 'that write says nothing after it'],
  ['LC23', add, "signal.addEventListener('abort', end);", '', adds, '#4393 the default wait ends'],
  ['LC24', add, "if (claimed.kind !== 'won') return { kind: claimed.kind };", "started = claimed.kind === 'unknown';\n        if (claimed.kind !== 'won') return { kind: claimed.kind };", adds, '#4393 a lost claim holds no place'],
  ['LC25', add, 'follow(send, fallback).catch(() => {});', 'follow(send, fallback);', adds, '#4393 a wait that throws'],
  ['LC26', 'management/commands.mjs', 'wait: add.wait,', '', 'management/add-routes_test.mjs', '#4330 a throw after a write'],
  ['LC27', add, 'const timer = setTimeout(end, ms);', 'const timer = setTimeout(() => {}, ms);', adds, '#4393 the default wait ends when its time passes'],
  ['LC28', add, 'clearTimeout(timer); ', '', adds, '#4393 the default wait ends at the signal'],
  ['LC29', add, "if (fallback && String(error?.message).startsWith('Invalid store input')) send = fallback;", 'if (fallback) send = fallback;', adds, '#4393 another error in a later look'],
  ['LC30', add, 'release();\n        if (!stored) {', 'if (!stored) await follow(real, unknown);\n        release();\n        if (!stored) {', adds, '#4393 a lost finish holds no place'],
  // The identity of the Worker of a site (#4692).
  ['ID01', add, "if (!Object.hasOwn(result, 'identity')) return {};", '', adds, '#4692 a reply with no identity is not a drop'],
  ['ID02', add, "if (Object.keys(found).sort().join() !== 'nonce,workerId') return { dropped: 'member' };", '', adds, 'another member'],
  ['ID03', add, "typeof workerId !== 'string' || ", '', adds, 'a Worker id in a list'],
  ['ID04', add, ' || !/^[a-f0-9]{20}$/.test(nonce)) return', ') return', adds, 'a nonce in capitals'],
  ['ID05', add, 'accountId: accountId.toLowerCase(), workerId', 'accountId, workerId', adds, '#4692 a completed add stores its Worker'],
  ['ID06', add, "if (outcome.state === 'completed') {", 'if (true) {', adds, '#4692 a reply with no identity is not a drop'],
  ['ID07', add, "if (end.kind === 'unavailable') end = await once(send);", '', adds, 'a finish that is unavailable'],
  ['ID08', add, 'end = await once(bare);', 'end = await once(send);', adds, 'a finish that is unavailable'],
  ['ID09', add, "if (end.kind === 'won' && !holds(await identityRow(send), send)) log('identity_dropped_not_read');", '', adds, 'a finish that is unavailable'],
  ['ID10', add, "} else if (end.kind === 'won') await confirm(send);", '}', adds, '#4692 a Worker that another live site has'],
  ['ID11', add, "if (row.account_id === null && row.worker_name === null && row.worker_id === null) return log('identity_dropped_in_use');", '', adds, '#4692 a Worker that another live site has'],
  ['ID12', add, "if (!holds(row, send)) log('identity_dropped_not_first');", '', adds, '#4692 a row that has another identity'],
  ['ID13', add, 'try { return await store.sites.identity(tenant, site); } catch { return null; }', 'return await store.sites.identity(tenant, site);', adds, '#4692 a row that cannot be read back'],
  ['ID14', 'management/install/operator.mjs', "row.state === 'active' && row.confirmed ? 'confirmed' : 'not confirmed'", "'not confirmed'", opsTests, 'W8 settle needs'],
  ['ID15', add, "if (end.kind === 'won' && !holds(await identityRow(send), send))", "if (end.kind === 'won')", adds, '#4692 an identity that an unavailable copy stored'],
  ['ID16', 'management/install/operator.mjs', "row.state === 'active' && row.confirmed", "row.confirmed", opsTests, 'W8 settle needs'],
];

refuseRepeatedIds(mutants);
for (const [id, file, from, , tests, name] of mutants) {
  if (read(file).split(from).length !== 2 || !read(tests).includes(name)) throw new Error('Invalid mutation anchor or test: ' + id);
}
const only = oneMutant(mutants);
const chosen = mutants.filter(([id]) => !only || id === only);
refuseUnparsed(chosen.map(([id, file, from, to]) => ['Command rule ' + id, file, read(file).split(from).join(to)]));

function run(root, tests, name) {
  const args = tests === meta
    ? ['node', ['--test', '--test-reporter=tap', ...name ? ['--test-name-pattern=' + literal(name)] : [], join(root, tests)]]
    : ['deno', ['test', '-A', '--reporter=tap', ...name ? ['--filter=' + name] : [], join(root, tests)]];
  return spawnSync(...args, { cwd: root, encoding: 'utf8', timeout: 120000, env: { ...process.env, NO_COLOR: '1' } });
}
const line = (verdict, name) => new RegExp('^' + verdict + ' \\d+ - .*' + literal(name), 'm');
if (process.argv.includes('--check')) {
  console.log('Verified ' + mutants.length + ' unique command mutation anchors and named tests');
} else {
  const baselines = {};
  for (const [id, file, from, to, tests, name] of chosen) {
    baselines[tests] ??= run(source, tests, only && name);
    const baseline = baselines[tests];
    refuseFailedBaseline(tests, baseline);
    if (!line('ok', name).test(baseline.stdout)) throw new Error('The test for ' + id + ' did not run');
    const scratch = mkdtempSync(join(tmpdir(), 'pf-command-mutant-'));
    try {
      // The client packs the package and runs from tests/integration, so it gets the whole tree.
      // No name from the header here: survivors-test.mjs runs this part with its own list.
      const parts = tests.endsWith('/site-add-client_test.mjs') ? readdirSync(source).filter(part => !['.git', 'node_modules'].includes(part))
        : ['management', 'deploy', 'bin', 'package.json'];
      for (const part of parts) {
        cpSync(join(source, part), join(scratch, part), { recursive: true, filter: path => !path.endsWith('/node_modules') });
      }
      writeFileSync(join(scratch, file), read(file).split(from).join(to));
      const changed = run(scratch, tests, name);
      if (changed.status !== 1 || !line('not ok', name).test(changed.stdout)) {
        survived('Command rule ' + id, name, changed);
      } else console.log('Command rule ' + id + ' failed as expected');
    } finally { rmSync(scratch, { recursive: true }); }
  }
  refuseSurvivors();
}
