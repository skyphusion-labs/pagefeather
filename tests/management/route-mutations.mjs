// Named mutants for the write routes, their switch and the status limit (#3234,
// #3577). Each edit removes one rule, and the named test must then fail. CI runs
// all of them. --check reads the anchors only. --only=<id> runs one mutant.
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { refuseUnparsed } from './parses.mjs';
import { literal, oneMutant, refuseFailedBaseline, refuseRepeatedIds, refuseSurvivors, survived } from './survivors.mjs';

const source = resolve(import.meta.dirname, '../../management');
const read = file => readFileSync(join(source, file), 'utf8');
const routes = 'write-routes.mjs', http = 'http.mjs', helper = 'test-change.mjs';
const guard = 'hosts/guard.mjs', local = 'hosts/local.mjs', worker = 'hosts/cloudflare.mjs', bunny = 'hosts/bunny.mjs';
const workerConfig = 'hosts/cloudflare-config.mjs', bunnyConfig = 'hosts/bunny-config.mjs';
const upgrade = '../tests/management/e2e-upgrade.mjs';
const harness = '../tests/management/e2e.mjs', moveSteps = '../tests/management/e2e-move.mjs';
const own = 'write-routes_test.mjs', hostTests = 'hosts_test.mjs', status = 'site-status_test.mjs', mount = 'mount_test.mjs';
const one = 'N20: the routes accept one exact text', refusals = 'N22: a submission has one reply', word = 'N21 only the exact word';
const offSent = 'N21 off is absent on a Worker';
const reads = 'N22: a read gives a requester', cancels = 'N22: a cancel stops', retry = 'N3: a retry with the same key', end = 'test change: a lost completion';
const limit = 'N9: a store with a limit';
const writer = 'writer-check_test.mjs', oneCheck = 'each protected request reads the version and the writer row once';
const notBuilt = 'a hosted service with a store and no check of it is not built';
const warmCopy = 'a warm copy of an old service answers 503 on each protected route', coldCopy = warmCopy.replace('warm', 'cold');
// [id, file, from, to, test file, part of the test name]
const mutants = [
  ['R01', routes, 'return accepted.includes(text) ?', 'return accepted.includes(text.trim()) ?', own, one],
  ['R02', routes, '[testChangeRequest]', `[testChangeRequest, '{"command":"write"}']`, own, one],
  ['R03', routes, 'fatal: true, ignoreBOM: true', 'fatal: true', own, one],
  ['R04', routes, "import { newClaimId } from './store.mjs';", "import { newClaimId } from './store.mjs';\nimport './execution.mjs';", own, 'N20: no executor is reachable'],
  ['R05', routes, "if (request.headers.get('content-type') !== 'application/json') return refuse(415, 'unsupported_media_type');", '', own, refusals],
  ['R06', routes, "if (new URL(request.url).search) return refuse(400, 'invalid_query');", '', own, refusals],
  ['R07', routes, "if (!/^[A-Za-z0-9_-]{1,128}$/.test(key)) return refuse(400, 'invalid_idempotency_key');", '', own, refusals],
  ['R08', routes, 'if (size + value.length > MAX_COMMAND_BYTES)', 'if (size > 4 * MAX_COMMAND_BYTES)', own, 'N22: a body without an end'],
  ['R09', routes, 'reader.cancel().catch(() => {});', '', own, 'N22: a body without an end'],
  ['R10', routes, "return result.kind === 'unknown' ? store.resolve(result.claimId) : result;", 'return result;', own, retry],
  ['R11', routes, 'JSON.stringify([principal, key])', 'JSON.stringify([key])', own, retry],
  ['R12', routes, "if (result.kind === 'existing')", 'if (false)', own, retry],
  ['R13', routes, "refuse(429, 'limited')", "refuse(409, 'limited')", own, 'N22: a person at a limit'],
  ['R14', routes, 'row?.required_action === actions.testChange && row.principal', 'row?.principal', own, reads],
  ['R15', routes, ' && row.principal === caller.principal', '', own, reads],
  ['R16', routes, "if (!isOwnTestChange(row, caller)) return refuse(404, 'not_found');", "if (!row) return refuse(404, 'not_found');", own, cancels],
  ['R17', routes, "if (row.state === 'cancelled') return cancelled;", '', own, cancels],
  ['R18', routes, "refuseBody(request, [''])", "refuseBody(request, ['', ...acceptedCommands])", own, cancels],
  ['R19', http, 'const caller = await authorized(request, tenant, site, actions.testChange);', 'const caller = await authorized(request, tenant, site, actions.write);', own, refusals],
  ['R20', http, 'if (!caller.allowed) return denied(caller);', '', own, refusals],
  ['R21', http, "writeStore && id && decision.kind === 'forbidden'", "id && decision.kind === 'forbidden'", own, reads],
  ['R22', http, "writeStore && id && decision.kind === 'forbidden'", "writeStore && decision.kind === 'forbidden'", own, reads],
  ['R23', http, '(decision.allowed || isOwnTestChange(operation, requester))', 'true', own, reads],
  ['R24', guard, 'value => value === WRITES_ON', 'value => Boolean(value)', own, word],
  ['R25', guard, 'value => value === WRITES_ON', 'value => String(value).toLowerCase().trim() === WRITES_ON', own, word],
  ['R26', worker, 'writeStore: writes ? adapters : undefined', '...(writes ? { writeStore: adapters } : {})', own, 'cloudflare with private adapters: ' + word],
  ['R27', worker, "setting = writes + ' ' + origin.origin", 'setting = origin.origin', own, 'cloudflare with private adapters: ' + word],
  ['R28', bunny, 'writeStore: writesEnabled(writes) ? all : undefined', '...(writesEnabled(writes) ? { writeStore: all } : {})', own, 'bunny with private adapters: ' + word],
  ['R29', local, 'if (!writesEnabled(value)) return undefined;', '', own, 'local: ' + word],
  ['R30', local, "!storeId || ", '', own, 'N4: the local host takes'],
  ['R31', local, "!/^[1-9][0-9]{0,14}$/.test(generation ?? '')", '!generation', own, 'N4: the local host takes'],
  ['R32', local, 'generation: Number(generation) }', 'generation: 1 }', own, 'N4: the local host takes'],
  ['R68', local, 'try { named = storeIdentity(read); }', "try { named = storeIdentity(name => read(name) || '1'); }", hostTests, 'the local service does not start'],
  ['R69', local, 'try { await verifyStore(sqliteDriver(auth.db), named); }', 'try { named; }', hostTests, 'the local service does not start'],
  ['R102', guard, '!driver || writesEnabled(writes) ? driver : closed(driver)', 'driver', hostTests, 'with the write switch off the store gets a driver'],
  ['R33', helper, 'if (row?.required_action !== actions.testChange)', 'if (!row)', own, 'test change: the helper'],
  ['R34', helper, "if (row.state === 'completed') return { kind: 'completed' };", '', own, end],
  ['R35', helper, "now.state === 'completed' ? 'completed' : kind", 'kind', own, 'test change: a completion with a stored'],
  ['R36', guard, "headers.set('x-content-type-options', 'nosniff');", '', hostTests, 'simulated: a page keeps'],
  ['R37', guard, 'if (!headers.has(name)) headers', 'headers', hostTests, 'simulated: a page keeps'],
  ['R38', guard, "frame-ancestors 'none'\"", '"', hostTests, 'N17 only the exact origin'],
  ['R39', guard, "'referrer-policy': 'no-referrer',", '', hostTests, 'N17 only the exact origin'],
  ['R40', workerConfig, "if (writes && (writes.type !== 'plain_text' || !writesEnabled(writes.text))) refuse();", '', hostTests, 'N21 an install list'],
  ['R41', bunnyConfig, "if (!writesEnabled(writes.value) && writes.value !== WRITES_OFF) refuse();", '', hostTests, 'N21 an install list'],
  ['R42', 'status-limit.mjs', ' || own >= STATUS_TENANT_LIMIT', '', status, 'one tenant at its status limit'],
  ['R43', routes, 'claimId: newClaimId(), tenant, site, key,', 'claimId: key, tenant, site, key,', own, 'N3: the service makes each claim ID'],
  ['R44', routes, 'claimId: newClaimId(), tenant, site,\n    operationId: id', 'claimId: request.headers.get("claim-id") ?? newClaimId(), tenant, site,\n    operationId: id', own, 'N3: the service makes each claim ID'],
  ['R45', routes, "...refuse(429, 'limited'), { 'retry-after': String(Math.ceil(result.retryAfter / 1000)) }", "...refuse(429, 'limited')", own, 'N22: a person at a limit'],
  ['R46', routes, '    request: acceptedCommands[0],', `    request: '{"command": "test-change"}',`, own, limit],
  ['R47', routes, ', unsupported: 409 }', ' }', own, limit],
  ['R50', http, 'const pages = writeStore && origin?.rpId', 'const pages = origin?.rpId', mount, 'local: off or a wrong value'],
  ['R63', bunnyConfig, 'value: writes === true ? WRITES_ON : WRITES_OFF }', 'value: writes ? WRITES_ON : WRITES_OFF }', hostTests, offSent],
  ['R64', workerConfig, 'writes === true ? [{', 'writes ? [{', hostTests, offSent],
  ['R65', bunnyConfig, "export const WRITES_OFF = 'off';", "export const WRITES_OFF = '';", hostTests, offSent],
  ['R66', 'hosts/store.mjs', 'await check(); return owner', 'return owner', hostTests, 'the service store has the whole contract'],
  ['R67', 'store-driver.mjs', 'if (enabled !== true) throw', 'if (false) throw', mount, 'shipped driver with writes off'],
  ['R51', http, 'if (page) return page;', '', mount, 'local: on, one test change'],
  ['R52', worker, "setting = writes + ' ' + origin.origin", 'setting = String(writes)', mount, 'the switch decides, not an adapter'],
  ['R53', worker, '{ ...adapters, origin, writeStore: writes ? adapters : undefined }', '{ origin, ...adapters, writeStore: writes ? adapters : undefined }', mount, 'the switch decides, not an adapter'],
  ['R54', bunny, '{ ...all, origin: target, writeStore', '{ ...all, writeStore', mount, 'bunny: on, one test change'],
  ['R55', 'passkeys.mjs', 'accepts = [actions.testChange]', 'accepts = Object.values(actions)', mount, 'local: on, a command other than'],
  ['R56', http, 'writeStore && origin?.rpId', 'writeStore && origin', mount, 'an IP address has no RP ID'],
  ['R57', bunny, "import { edgeHandler } from '../edge.mjs';", "import { edgeHandler } from '../edge.mjs';\nimport '../fixtures/authenticator.mjs';", mount, 'no entry file of a host reaches'],
  ['R103', 'pages.mjs', "import { registerPagePath } from './page-paths.mjs';", "const registerPagePath = /^\\/register\\/([^/]+)\\/([^/]+)$/;", 'operator_test.mjs', 'N18: no registration link before'],
  ['R171', 'install/operator.mjs', "revoked ? 'revoked' : 'off, not revoked'", "'revoked'", 'operator_test.mjs', 'list: a passkey that is off'],
  ['R172', 'install/operator.mjs', "event === 'passkey.disable' && subject === row.credential_id", 'subject === row.credential_id', 'operator_test.mjs', 'list: a passkey that is off'],
  ['R173', 'install/operator.mjs', 'if (version === null) refuse(', 'if (false) refuse(', 'operator_test.mjs', 'a store with no version marker names'],
  ['R174', 'install/operator.mjs', '.catch(() => null) !== 0', '.catch(() => null) !== -1', 'operator_test.mjs', 'a store without the table of the version is an empty store'],
  ['R175', 'install/operator.mjs', 'if (await versionOf(driver).catch(() => null) !== 0) {', 'if (false) {', 'operator_test.mjs', 'a store without the table of the version is an empty store'],
  // One check of the writer row for each protected request (#4076).
  ['R138', 'hosts/store.mjs', 'await verifyWriter(driver, { storeId, generation: Number(generation) });', '', writer, 'cloudflare: ' + warmCopy],
  ['R139', 'hosts/store.mjs', 'const check = () => checked ?? ready();', 'const check = async () => {};', writer, 'two requests at one time in one copy'],
  ['R140', guard, 'ready === SELF_CHECKED ? adapters', 'ready ? adapters', writer, notBuilt],
  ['R141', 'store.mjs', 'row?.store_id === storeId && row.generation === generation', 'row?.generation === generation', writer, 'cloudflare: same generation on another store'],
  ['R142', http, 'store_unavailable: 503', 'store_unavailable: 401', writer, 'cloudflare: ' + warmCopy],
  ['R143', 'passkeys.mjs', "unavailable = () => failure('unavailable')", "unavailable = () => failure('refused')", writer, 'bunny: ' + warmCopy],
  ['R106', 'hosts/store.mjs', 'const ready = () => checked = verify()', 'const ready = () => checked ??= verify()', writer, 'cloudflare: ' + warmCopy],
  ['R107', http, "try { await ready(); } catch { return { allowed: false, kind: 'store_unavailable' }; }", '', writer, 'local: ' + warmCopy],
  ['R108', 'pages.mjs', 'try { await ready(); } catch { return unavailable(); }', '', writer, 'local: ' + warmCopy],
  ['R109', local, 'const ready = () => verifyWriter(sqliteDriver(auth.db), named);', 'const ready = async () => {};', writer, 'the local service that runs answers 503'],
  ['R110', 'edge.mjs', 'siteStatus, writeStore, origin, ready });', 'siteStatus, writeStore, origin });', writer, 'bunny: ' + warmCopy],
  ['R111', http, '? await permitted(request, tenant, site, actions.testChange)', '? await authorized(request, tenant, site, actions.testChange)', writer, oneCheck],
  ['R112', 'hosts/store.mjs', 'await (schema ??= verifySchema(driver));', 'await verifySchema(driver);', writer, oneCheck],
  ['R113', 'hosts/store.mjs', 'schema = undefined; throw error;', 'throw error;', writer, 'another version ends the kept check'],
  ['R170', 'store.mjs', "if (row && String(row.version) !== String(version)) return 'unsupported_schema';", '', writer, 'cloudflare: a warm copy refuses a store of another version'],
  ['R114', 'hosts/store.mjs', 'checked = undefined; throw error;', 'throw error;', writer, 'a check that failed once'],
  ['R115', local, 'preflight, writeStore, siteAdd, versions, origin, ready }),', 'preflight, writeStore, siteAdd, origin }),', writer, 'local: ' + coldCopy],
  // A host with a store and no check of it is not built (#4076).
  ['R116', guard, "adapters.auth && typeof adapters.ready !== 'function'", 'false', writer, notBuilt],
  ['R117', guard, '? checked(createStore(driver)) : {}', '? createStore(driver) : {}', writer, notBuilt],
  ['R118', guard, ': checked({ ...adapters, ready });', ': { ...adapters, ready };', writer, notBuilt],
  ['R119', worker, 'privateAdapters(key)', 'key', writer, notBuilt],
  ['R120', bunny, 'privateAdapters(adapters)', 'adapters', writer, notBuilt],
  ['R124', guard, "console.error('pagefeather management: store_check_missing');", '', writer, notBuilt],
  ['R125', bunny, 'adapters.auth && (driver || createStore)', 'false', writer, 'bunny: private adapters with auth do not go together'],
  // What a move does to the requests of an old copy (#4076).
  ['R121', 'hosts/store.mjs', 'checked = verify()', 'checked = (ready.now ??= verify().finally(() => { ready.now = undefined; }))', writer, 'two requests at one time in one copy'],
  ['R122', 'store.mjs', 'row?.store_id === storeId && row.generation === generation', 'row?.store_id === storeId', writer, 'cloudflare: after a cancelled move'],
  ['R123', 'store.mjs', "AND store_id = ${storeId} AND generation = ${generation} AND phase = 'active')", ')', writer, 'a move that lands during decision/finish'],
  // The end-to-end run itself. These are outside the management folder.
  ['R70', harness, "'--action', 'operations.read'", "'--action', 'sites.read'", 'e2e_test.mjs', 'simulated local: e2e runs the whole order'],
  ['R71', harness, "after.served === JSON.stringify([[after.newest, 100]])", "after.served.includes(after.newest)", 'e2e_test.mjs', 'simulated cloudflare: e2e reads that only the switch changed'],
  ['R72', harness, "'<path>');", "'$&');", 'e2e_test.mjs', 'e2e: the report keeps no file path'],
  ['R73', harness, 'if (!teardownOnly && held()) {', 'if (false) {', 'e2e_test.mjs', 'e2e: a record that is there stops the run'],
  ['R74', harness, 'if (teardownOnly && !held()) {', 'if (false) {', 'e2e_test.mjs', 'e2e: a record that is there stops the run'],
  ['R75', harness, 'clearEnv: true, env,', '', 'e2e_test.mjs', 'e2e: the local service gets no variable of the run'],
  ['R76', harness, "...[...(apart ? [apart] : []), resolve(work), work, homedir()].flatMap(path => [path, path.replace(/^\\//, '')]), userInfo().username,", '', 'e2e_test.mjs', 'e2e: a failed step redacts the home folder'],
  ['R77', harness, "'gi'), '<redacted>')", "'g'), '<redacted>')", 'e2e_test.mjs', 'e2e: the report keeps no home folder'],
  ['R78', harness, "of unknownSteps(record() ?? { steps: {} })) {", 'of []) {', 'e2e_test.mjs', 'simulated cloudflare: e2e names the hand command'],
  ['R104', harness, "[path, path.replace(/^\\//, '')]", '[path]', 'e2e_test.mjs', 'e2e: a failed step redacts the home folder'],
  ['R105', harness, "path.replace(/^\\//, '')", 'path.slice(1)', 'e2e_test.mjs', 'e2e: a relative work folder is redacted as it is'],
  // The end-to-end run: the guards of the upgrade, of the record and of a signal (#4263).
  ['R126', harness, 'if (teardownOnly && !existsSync(mark)) {', 'if (false) {', 'e2e_test.mjs', 'e2e: a record that is there stops the run'],
  ['R127', harness, "writeFileSync(mark, 'tests/management/e2e.mjs made record.json in this folder\\n');", '', 'e2e_test.mjs', 'the reason of a "not run" step is redacted'],
  ['R128', harness, 'why: redact(made.notRun, known())', 'why: made.notRun', 'e2e_test.mjs', 'the reason of a "not run" step is redacted'],
  ['R129', upgrade, 'args, cwd, env, clearEnv: true,', 'args, cwd, env,', 'e2e-upgrade_test.mjs', 'no child of the package build gets a variable of the run'],
  ['R130', upgrade, "must(printed.split('\\n').includes(INSTALLER_LINE), 'the upgrade was not run by the installer of the second package');", '', 'e2e-upgrade_test.mjs', 'an upgrade by the installer of the first package is red'],
  ['R131', harness, 'for (const folder of temporaries) removeTemporary(folder);', '', 'e2e_test.mjs', 'a signal removes the temporary folders of the run'],
  ['R132', harness, "console.error('the run stopped: ' + redact(error.message, [", "console.error('the run stopped: ' + error.message, void redact('', [", 'e2e_test.mjs', 'a package build that fails is printed redacted'],
  ['R133', harness, 'if (teardownOnly && removeDeadLock(recordPath))', 'if (false)', 'e2e_test.mjs', 'takes the lock of a process that is gone'],
  ['R134', 'install/record.mjs', "try { process.kill(pid, 0); return false; }\n  catch (error) { if (error.code !== 'ESRCH') return false; }", '', 'e2e_test.mjs', 'takes the lock of a process that is gone'],
  ['R135', 'install/record.mjs', 'writeFileSync(lock, `${process.pid} ${hostname()}`);', '', 'e2e_test.mjs', 'takes the lock of a process that is gone'],
  ['R136', harness, "try { service.kill('SIGTERM'); } catch { /* it ended */ }\n  }\n  for", "}\n  for", 'e2e_test.mjs', 'what a signal ends includes the local service'],
  ['R137', 'install/record.mjs', "if (error.code !== 'ESRCH') return false;", '', 'e2e_test.mjs', 'a lock of a process of another user stays'],
  ['R144', 'install/record.mjs', 'host !== hostname() || ', '', 'e2e_test.mjs', 'a lock of another machine stays'],
  ['R145', 'install/record.mjs', "if (error.code !== 'ENOENT') throw error;", 'throw error;', 'e2e_test.mjs', 'two --teardown runs on one lock do not cross'],
  ['R146', 'install/record.mjs', 'if (deadLock(mine)) {', 'if (true) {', 'e2e_test.mjs', 'two --teardown runs on one lock do not cross'],
  // The state move in the end-to-end run: each edit takes one check away.
  ['R80', moveSteps, 'if (hosted) return count(await oldCopiesGone(ask, { waits, trail }));', 'if (hosted) return ask();', 'e2e-move_test.mjs', 'an old copy that answers late after the cancel is waited out'],
  ['R81', moveSteps, 'must(paused.status === 409 || paused.status === 503,', 'must(true,', 'e2e-move_test.mjs', 'a write is taken while the move is stopped'],
  ['R82', moveSteps, 'red.status === \'FAIL\' && /^the service', 'true || /^the service', 'e2e-move_test.mjs', 'the service that names the old store is not reported'],
  ['R83', moveSteps, 'expect(await readChange(next, done), kept, \'the completed change\');', 'await readChange(next, done);', 'e2e-move_test.mjs', 'the completed change is not the same after the move'],
  ['R84', moveSteps, 'expect(await stateOf(site, next, waiting), \'cancelled\', \'the queued change\');\n    const', 'const', 'e2e-move_test.mjs', 'the queued change is still queued after the move'],
  ['R85', moveSteps, 'must(printed.split(\'\\n\').includes(`audit: the first ${pair[1]} rows are the rows of the kept pair`),', 'must(true,', 'e2e-move_test.mjs', 'an audit row is not the row from before the move'],
  ['R86', moveSteps, 'expect(await status(token, done), 401, \'a read with the old bearer token\');', '', 'e2e-move_test.mjs', 'the old bearer token reads'],
  ['R87', moveSteps, 'expect((await submit(site, token, \'move-old-token\')).status, 401, \'a write with the old bearer token\');', 'await submit(site, token, \'move-old-token\');', 'e2e-move_test.mjs', 'the old bearer token writes'],
  ['R88', moveSteps, 'expect((await finish(unused.begun, unused.input)).status, 403,', 'expect(await finish(unused.begun, unused.input).then(() => 403), 403,', 'e2e-move_test.mjs', 'a decision that was not sent is taken after the move'],
  ['R89', moveSteps, 'expect((await finish(used.begun, used.input)).status, 403,', 'expect(await finish(used.begun, used.input).then(() => 403), 403,', 'e2e-move_test.mjs', 'a used decision is taken after the move'],
  ['R90', moveSteps, '    await replays(\'with the passkey on\');\n', '', 'e2e-move_test.mjs', 'a used decision is taken once the passkey is on'],
  ['R91', moveSteps, 'expect((await decide(owner, site, id)).status, 403, \'the passkey after the move\');', 'await decide(owner, site, id);', 'e2e-move_test.mjs', 'the passkey is on after the move'],
  ['R92', moveSteps, 'expect((await decide(owner, site, id)).status, 403, \'the passkey after the first "passkey enable"\');', 'await decide(owner, site, id);', 'e2e-move_test.mjs', 'the first "passkey enable" already turns the passkey on'],
  ['R93', moveSteps, 'unchanged(await withStore(before.where, countsIn), old, \'the rows of the old store\');', '', 'e2e-move_test.mjs', 'a new write is in the old store too'],
  ['R94', moveSteps, 'expect(await sent(before), \'refused\', name + \' of the old writer\');', 'await sent(before);', 'e2e-move_test.mjs', 'the old store takes a write of the old writer'],
  ['R95', moveSteps, 'expect(await sent(latest), \'refused\', name + \' of the old writer with the newest generation\');', 'await sent(latest);', 'e2e-move_test.mjs', 'the old store takes a write with its newest generation'],
  ['R96', moveSteps, 'must(refused === 401 || refused === 403, `the old store answered ${refused}`);', '', 'e2e-move_test.mjs', 'the old store still takes its credential'],
  ['R97', moveSteps, 'expect(await storeStatus(credential), 200, \'the control: the new credential reads the new store\');', '', 'e2e-move_test.mjs', 'the new credential does not read'],
  ['R98', harness, 'expect(await databases.there(), 0, \'databases that are still there\');', '', 'e2e-move_test.mjs', 'a database that is still there after remove is reported'],
  ['R99', moveSteps, 'expect((await finish(first, used.input)).status, 200, \'confirm\');\n    // After the last confirm, so that its audit rows are in the pair.\n    pair = auditPair(await manage([\'status\'], { allow: [0, 3] }));', 'pair = auditPair(await manage([\'status\'], { allow: [0, 3] }));\n    expect((await finish(first, used.input)).status, 200, \'confirm\');', 'e2e-move_test.mjs', 'an audit row of the last confirm is not the row from before the move'],
  ['R100', moveSteps, '    await servesNew();\n', '', 'e2e-move_test.mjs', 'the service still reads the old store after the move'],
  ['R101', moveSteps, 'expect(await status(next, done), 200, \'the control: the new bearer token\');', '', 'e2e-move_test.mjs', 'an old copy answers late after the move'],
  ['R58', guard, "if (!plain) headers.set('strict-transport-security', HSTS);", '', mount, 'cloudflare: off or a wrong value'],
  ['R59', guard, "refusal(503, 'unavailable', plain)", "refusal(503, 'unavailable')", mount, 'HTTPS only is '],
  ['R60', guard, 'if (!plain) headers', 'headers', mount, 'local: off or a wrong value'],
  // The site add routes (#4330) and the site state in the list (#4375).
  ['R147', 'add-routes.mjs', 'if (decision.allowed) return { digest: decision.digest, holds: true };', 'return { digest: decision.digest ?? \'\', holds: true };', 'add-routes_test.mjs', 'W18 with a switch off'],
  ['R148', 'add-routes.mjs', 'return { reply: name === \'submit\' ? refuse(403, \'forbidden\') : notFound() };', 'return { reply: refuse(403, \'forbidden\') };', 'add-routes_test.mjs', 'W20 no grant, another tenant'],
  ['R149', 'add-routes.mjs', 'if (!siteAdd) return caller.holds ? refuse(501, \'capability_unavailable\') : notFound();', 'if (!siteAdd) return refuse(501, \'capability_unavailable\');', 'add-routes_test.mjs', 'W18 with a switch off'],
  ['R150', 'add-routes.mjs', 'if (!siteAdd.available(tenant)) return refuse(501, \'capability_unavailable\');\n    const { body, reply } = await bodyOf(request, oneName);', 'const { body, reply } = await bodyOf(request, oneName);', 'add-routes_test.mjs', 'W18 a tenant with no write profile'],
  ['R151', 'add-routes.mjs', 'if (!siteAdd.available(tenant)) return refuse(501, \'capability_unavailable\');\n    if (!uuid', 'if (!uuid', 'add-routes_test.mjs', 'W18 a tenant with no write profile'],
  ['R152', 'add-routes.mjs', '  if (new URL(request.url).search) return refuse(400, \'invalid_query\');\n', '', 'add-routes_test.mjs', '#4330 submit takes one closed body'],
  ['R153', 'add-routes.mjs', 'if (request.headers.get(\'content-type\') !== \'application/json\')', 'if (false)', 'add-routes_test.mjs', 'W4 an approval needs another person'],
  ['R154', 'add-routes.mjs', 'if (!shape.test(text)) return', 'if (false) return', 'add-routes_test.mjs', '#4330 submit takes one closed body'],
  ['R155', 'add-routes.mjs', 'if (!idempotencyKey.test(key)) return', 'if (false) return', 'add-routes_test.mjs', '#4330 submit takes one closed body'],
  ['R156', 'add-routes.mjs', 'String(Math.ceil(result.retryAfter / 1000))', 'String(result.retryAfter - result.retryAfter)', 'add-routes_test.mjs', 'W19 a person at the submit limit'],
  ['R157', 'add-routes.mjs', 'return refuse(503, kind === \'busy\' || kind === \'unknown\' ? kind : \'unavailable\');', 'return refuse(503, \'unavailable\');', 'add-routes_test.mjs', 'W19 a person at the submit limit'],
  ['R158', 'add-routes.mjs', 'if (text !== \'\') return', 'if (false) return', 'add-routes_test.mjs', 'W20 the requester cancels'],
  ['R159', 'add-routes.mjs', 'oneDigest = /^\\s*\\{\\s*"digest"\\s*:\\s*"[0-9a-f]{64}"\\s*\\}\\s*$/;', 'oneDigest = /digest/;', 'add-routes_test.mjs', 'W4 an approval needs another person'],
  ['R160', 'site-add.mjs', 'return { kind: [\'refused\', \'unknown\'].includes(result.kind) ? result.kind : \'unavailable\' };', 'return { kind: \'cancelled\', operationId };', 'add-routes_test.mjs', 'W20 the requester cancels'],
  ['R161', 'commands.mjs', 'live: writers.size > 0', 'live: true', 'add-routes_test.mjs', 'P19 OpenAPI lists the add routes'],
  ['R162', 'http.mjs', 'adds ? addRoutePaths() : {}', 'addRoutePaths()', 'add-routes_test.mjs', 'P19 OpenAPI lists the add routes'],
  ['R163', 'client-routes.mjs', 'Boolean(siteAdd?.available(tenant)), \'tenant\']],\n    [actions.siteAddApprove]', 'true, \'tenant\']],\n    [actions.siteAddApprove]', 'add-routes_test.mjs', '#4330 capabilities name the add actions'],
  ['R164', 'client-routes.mjs', '.map(({ id, state }) => ({ siteId: id, state })) }];', '.map(({ id }) => ({ siteId: id, state: \'active\' })) }];', 'add-routes_test.mjs', '#4330 a site add goes from submit'],
  ['R165', 'store.mjs', "sql`o.state = 'queued' AND ${requester}`", "sql`${requester}`", 'add-routes_test.mjs', 'W20 a cancel on a running add'],
  ['R166', 'store.mjs', "sql`o.state = 'queued' AND ${requester}`", "sql`${requester}`", 'add-routes_test.mjs', 'W20 a cancel on a partial'],
  ['R167', 'add-routes.mjs', 'return [200, { kind: \'add\', operationId, site, state,', 'return [200, { kind: \'add\', operationId, site, state: \'completed\',', 'add-routes_test.mjs', '#4330 partial, refused'],
  ['R168', 'add-routes.mjs', 'const result = await siteAdd.approve(digest, tenant, id, body.digest);', 'const result = request.signal.aborted ? { kind: \'unavailable\' } : await siteAdd.approve(digest, tenant, id, body.digest);', 'add-routes_test.mjs', 'W14 a client that leaves'],
  ['R169', 'add-routes.mjs', 'route.name === \'lookup\' ? \'unavailable\' : \'unknown\'', '\'unavailable\'', 'add-routes_test.mjs', 'a throw after a write gives unknown'],
];

refuseRepeatedIds(mutants);
for (const [id, file, from, , tests, name] of mutants) {
  if (read(file).split(from).length !== 2 || !(read(tests) + read('fixtures/mount.mjs')).includes(name.replace(/^(cloudflare|bunny|local)( with private adapters)?: /, ''))) {
    throw new Error('Invalid mutation anchor or test: ' + id);
  }
}
const only = oneMutant(mutants);
const chosen = mutants.filter(([id]) => !only || id === only);
refuseUnparsed(chosen.map(([id, file, from, to]) => ['Route rule ' + id, file, read(file).split(from).join(to)]));

function run(directory, tests, name) {
  const args = ['test', '-A', '--reporter=tap'];
  if (name) args.push('--filter=' + name);
  args.push(join(directory, tests));
  return spawnSync('deno', args, { encoding: 'utf8', timeout: 120000, env: { ...process.env, NO_COLOR: '1' } });
}
const line = (verdict, name) => new RegExp('^' + verdict + ' \\d+ - .*' + literal(name), 'm');
if (process.argv.includes('--check')) {
  console.log('Verified ' + mutants.length + ' unique route mutation anchors and named tests');
} else {
  const baselines = {};
  for (const [id, file, from, to, tests, name] of chosen) {
    baselines[tests] ??= run(source, tests, only && name);
    const baseline = baselines[tests];
    refuseFailedBaseline(tests, baseline);
    if (!line('ok', name).test(baseline.stdout)) throw new Error('The test for ' + id + ' did not run');
    const scratch = mkdtempSync(join(tmpdir(), 'pf-route-mutant-'));
    try {
      const directory = join(scratch, 'management');
      // The end-to-end run packs the npm package of the copy (#3866), so the copy holds what the package ships.
      // Loaded here, so that a copy of this script with no tests/package runs its other rules.
      if (tests.startsWith('e2e')) (await import('../package/lib.mjs')).copyPackage(resolve(source, '..'), scratch);
      cpSync(source, directory, { recursive: true });
      // The operator tests also read these, outside the management folder.
      if (tests.startsWith('e2e')) {
        for (const name of ['management', 'package']) {
          cpSync(resolve(source, '../tests', name), join(scratch, 'tests', name), { recursive: true });
        }
      }
      if (tests === 'operator_test.mjs' || tests.startsWith('e2e')) {
        for (const name of ['deploy', 'package.json']) cpSync(resolve(source, '..', name), join(scratch, name), { recursive: true });
      }
      writeFileSync(join(directory, file), read(file).split(from).join(to));
      const result = run(directory, tests, name);
      if (result.status !== 1 || !line('not ok', name).test(result.stdout)) {
        survived('Route rule ' + id, name, result);
      } else console.log('Route rule ' + id + ' failed as expected');
    } finally { rmSync(scratch, { recursive: true }); }
  }
  refuseSurvivors();
}
