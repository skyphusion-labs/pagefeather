// CI runs all of them. --check reads the anchors only. --only=<id> runs one mutant.
import { cpSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { refuseUnparsed } from './parses.mjs';
import { literal, oneMutant, refuseFailedBaseline, refuseRepeatedIds, refuseSurvivors, survived } from './survivors.mjs';

const snapshot = 'state-snapshot.mjs';
const move = 'state-move.mjs';
const store = 'store.mjs';
// The state move (#3543). Each edit removes one rule, and the named case of
// state-move_test.mjs must fail. Each edit must occur exactly once.
// "manage move-store". The named case of move-store_test.mjs must fail.
const verb = 'install/move-store.mjs';
const verbMutants = [
  ['V01', verb, 'if (!move.pointed) await activate(move);', 'if (!move.digest) await activate(move);', 'simulated \\w+: a repeat ends a move that stopped at writer.open'],
  ['V02', verb, "if (row.phase === 'paused' && (await newestEvent(source.driver))?.event === 'writer.moved') {", 'if (false) {', 'simulated \\w+: a cancel after the old store is retired'],
  ['V03', verb, 'const left = made ? await close(move) : null;', 'const left = null;', 'simulated \\w+: a cancel before the old store is retired'],
  ['V05', 'install/local.mjs', "which === 'new' && !", 'false && !', 'simulated \\w+: remove after a cancel deletes the new store'],
  ['V06', 'install/local.mjs', '(other.open || other.copy)', 'other.open', 'simulated \\w+: remove after a cancel deletes the new store'],
  ['V04', verb, 'if (snapshot.digest !== digest) bad();', '', 'simulated \\w+: a snapshot file that is not the one of the move'],
  ['V26', 'install/engine.mjs', 'const seen = await lasting(', 'const seen = await until(', 'simulated \\w+: a late reply of an old copy'],
  ['V27', 'install/engine.mjs', 'const response = await freshImpl(`${record.origin}/api/v1/tenants/', 'const response = await fetchImpl(`${record.origin}/api/v1/tenants/', 'simulated \\w+: a late reply of an old copy'],
  ['V07', verb, 'if (move.pointed) {', 'if (false) {', 'simulated \\w+: a move is not confirmed while an old copy answers'],
  ['V08', verb, 'if (record.move.cancelling) refuse(', 'if (false) refuse(', 'simulated \\w+: a cancel does not say that a new store that is open'],
  ['V09', verb, 'move.digest = read.digest;\n        save();', 'move.digest = read.digest;', 'simulated \\w+: a snapshot file that is not the one of the move'],
  ['V10', verb, "constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);", "constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644);", 'simulated \\w+: a snapshot file that is not the one of the move'],
  ['V11', verb, 'if (snapshotLeft(recordPath)) bad();', '', 'simulated \\w+: a link at the snapshot name'],
  ['V12', verb, '(stat.mode & 0o077) !== 0 ||', 'false ||', 'simulated \\w+: a snapshot file that is not the one of the move'],
  ['V13', verb, 'stat.uid !== process.getuid()', 'false', 'simulated \\w+: a snapshot file that is not the one of the move'],
  ['V14', verb, 'await settle();\n      let row', 'let row', 'simulated \\w+: a cancel waits out the loss window'],
  ['V15', verb, 'newStoreMayBeGone: true', 'newStoreMayBeGone: false', 'simulated \\w+: a cancel goes on when the new database is gone'],
  ['V16', verb, 'if (!made && !remake) {', 'if (false) {', 'simulated \\w+: a new database that is gone after the retire'],
  ['V17', verb, 'const lines = [unserved, target.stale?.(record)]', 'const lines = [unserved]', 'simulated \\w+: a move with a store token that may be valid'],
  ['V18', 'install/engine.mjs', "|| !(await isGone('database', step));", ';', 'simulated \\w+: one read that does not show the new database'],
  ['V19', verb, "const left = await target.end(record, 'old');", 'const left = null;', 'simulated \\w+: a move ends the service token of the old database'],
  ['V20', verb, 'unserved || same && (await target.uses?.(record) ?? true) ? [] : await target.publish(record)', '[]', 'simulated \\w+: a late reply of an old copy starts the proof after a cancel'],
  ['V21', verb, 'await target.again(record, { ...options, newStoreMayBeGone: true });', 'going();\n      await target.again(record, { ...options, newStoreMayBeGone: true });', 'simulated \\w+: a new database that is gone after the retire'],
  ['V22', verb, 'out(`Keep ${snapshotPath(recordPath)} and the new database until this move ends.`);', '', 'simulated \\w+: the command says what to keep'],
  ['V23', verb, 'target.remakes ? NEW_STORE_REMADE : `not confirmed', 'false ? NEW_STORE_REMADE : `not confirmed', 'simulated \\w+: a new database that is gone after the retire'],
  ['V24', verb, 'const remake = target.remakes && move.cancelling;', 'const remake = false;', 'simulated \\w+: a cancel that stopped at writer.abandoned'],
  ['V25', verb, 'if (remake && (!staged', 'if (false && (!staged', 'simulated \\w+: a cancel that stopped at writer.abandoned'],
  // The dead ends of a move (#4802, #4804).
  ['U371', 'install/engine.mjs', 'if (problems.length) refuse(`The service is not', 'if (false) refuse(`The service is not', 'simulated \\w+: move-store with a wrong route changes nothing'],
  ['U372', 'install/engine.mjs', 'await provider.route(record, ensureIn(record));', '', 'simulated \\w+: an open move sets a wrong route itself'],
  ['U373', verb, 'same && (await target.uses?.(record) ?? true) ?', 'same ?', 'simulated \\w+: a cancel before the pause publishes the service again'],
  ['U374', 'install/engine.mjs', ' &&\n        Boolean(await readsStore(record).catch(() => false)),', ',', 'simulated \\w+: a move gives a service that cannot read its store a new token'],
  ['U375', 'install/engine.mjs', 'canInstall && !record.move ? problem', 'canInstall ? problem', 'simulated \\w+: an open move sets a wrong route itself'],
  ['U401', 'install/engine.mjs', '!(await provider.check(record)).length && await running', 'await running', 'simulated \\w+: a cancel before the pause sets a wrong setting again'],
  ['U402', 'install/engine.mjs', "...wantsDomain(record) ? ['domain'] : []].map", '].map', 'simulated \\w+: an open move does not take a custom domain'],
  ['U403', 'install/engine.mjs', 'if (why) refuse(`The recorded ${kind} has another name.', 'if (false) refuse(`The recorded ${kind} has another name.', 'simulated \\w+: an open move does not take a custom domain'],
  // A move keeps off what is off, and it gives a new token to a service that does not read its store (#4839).
  ['U404', 'install/engine.mjs', '    if (live) return;\n', '    return;\n', 'simulated \\w+: a move does not turn on writes that were turned off'],
  ['U405', 'install/engine.mjs', 'live = await provider.liveWrites(record); }\n    catch (cause)', 'live = await provider.liveWrites(record).catch(() => true); }\n    catch (cause)', 'simulated \\w+: a move publishes nothing after a failed read of the switch'],
  ['U407', 'install/engine.mjs', 'await keepOff(record);\n          if (provider.service', 'if (provider.service', 'simulated \\w+: a move does not turn on writes that were turned off'],
  ['U408', 'install/engine.mjs', ' && await running(record) === (record.writes === true ? \'on\' : \'off\')', '', 'simulated \\w+: a cancel before the pause publishes a switch that the running service'],
  ['U409', 'install/engine.mjs', 'if (!provider.serviceCredential || !problems', 'if (true || !problems', 'simulated \\w+: a move gives a service that cannot read its store a new token'],
  ['U410', 'install/engine.mjs', ' || wrong || await serviceReads', ' || await serviceReads', 'simulated \\w+: a cancel makes no new token while a setting stays wrong'],
  ['U411', 'install/engine.mjs', ' || wrong || await serviceReads(record))', ' || wrong)', 'simulated \\w+: a move is not confirmed while an old copy answers'],
  ['U412', 'install/engine.mjs', 'const unproven = await revoke(record);\n        return', 'const unproven = null;\n        return', 'simulated \\w+: a move gives a service that cannot read its store a new token'],
  ['U413', 'install/engine.mjs', 'return unproven === NOT_SENT ? [', 'return false ? [', 'simulated \\w+: a cancel sends no revoke and no new token when no test token is made'],
  ['U414', 'install/engine.mjs', 'record.move.pointed ? \'new\' : \'old\';', '\'new\';', 'simulated \\w+: a cancel sends no revoke and no new token when no test token is made'],
  ['U415', 'install/bunny.mjs', 'if (!script) throw new ProviderError(\'lost\');\n      return switchOn', 'return switchOn', 'simulated \\w+: a move publishes nothing after a failed read of the switch'],
  ['U416', verb, 'unserved || same && (await', 'unserved || (await', 'simulated \\w+: a cancel after the pause prints the start command'],
  ['U376', 'install/engine.mjs', '(await provider.check(record)).map(noInstall)', 'await provider.check(record)', 'simulated \\w+: a cancel does not say that the service uses the old store'],
];
const siteRowTest = 'the snapshot keeps the Worker of a site';
const moveMutants = [
  // The rows of a site in a snapshot of version 4, and a passkey of a removed site.
  ['S138', snapshot, "!identityFits(r) ||", 'false ||', siteRowTest],
  ['S139', snapshot, 'unique(live, r => [r.account_id, r.worker_id]);', '', siteRowTest],
  ['S140', snapshot, 'unique(live, r => [r.account_id, r.worker_name]);', '', siteRowTest],
  ['S141', snapshot, "add?.required_action !== actions.siteAdd", '!add', siteRowTest],
  ['S142', snapshot, ' || !known.has(r.action)', '', siteRowTest],
  ['S143', snapshot, 'r.action !== actions.operationsRead && ofRemoved(r)', 'false', siteRowTest],
  ['S144', snapshot, 'r.enabled === 1 && ofRemoved(r)', 'false', siteRowTest],
  ['S145', snapshot, "r.state === 'active' && ofRemoved(r)", 'false', siteRowTest],
  ['S146', snapshot, "['queued', 'running'].includes(r.state) && ofRemoved(r)", 'false', siteRowTest],
  ['S149', snapshot, "[r.account_id, r.worker_name, r.worker_id].every(v => typeof v === 'string') &&", '', siteRowTest],
  ['S150', snapshot, "add.tenant !== r.tenant || ", '', 'the snapshot refuses a site with the add of another site'],
  ['S151', snapshot, " || add.site !== r.id", '', 'the snapshot refuses a site with the add of another site'],
  ['S152', move, "s.state === 'active' && !ready", "s.state !== 'pending' && !ready", 'a removed site needs no binding'],
  ['S153', snapshot, "r.state !== 'removed' && r.account_id !== null", 'r.account_id !== null', siteRowTest],
  ['S129', store, "k.enabled = 0 AND ${siteIs(tenant, site, 'active')}", 'k.enabled = 0', 'a passkey of the source is refused after the move'],
  ['M01', snapshot, "row.state === 'queued' ? { ...row, state: 'cancelled', updated: at } : row", 'row', 'the copy keeps the history'],
  ['M02', snapshot, 'revoked_at: row.revoked_at ?? at', 'revoked_at: row.revoked_at', 'the copy keeps the history'],
  ['M03', snapshot, 'expires_at: 0 }', 'expires_at: Math.min(row.expires_at, at) }', 'the copy keeps the history'],
  ['M04', snapshot, '{ ...row, enabled: 0 }', 'row', 'a passkey of the source is refused'],
  ['M05', snapshot, 'enrollments: tables.enrollments.map(row => ({ ...row, revision: row.revision + 1 }))', 'enrollments: tables.enrollments', 'the copy keeps the history'],
  ['M06', snapshot, 'policies: tables.policies.map(row => ({ ...row, revision: row.revision + 1 }))', 'policies: tables.policies', 'the copy keeps the history'],
  ['M07', snapshot, "column === 'request' && !requests", 'false', 'the snapshot has no secret'],
  ['M08', snapshot, 'if (JSON.stringify(projected(row, value)) !== row.result)', 'if (false)', 'the snapshot has no secret'],
  ['M09', move, "snapshot.cutoff.phase !== 'paused'", 'false', 'a copy of a store that was not paused'],
  ['M10', move, 'content(now) !== content(snapshot)', 'false', 'the snapshot has no secret'],
  ['M11', store, '${nothingRuns} AND ${headIs(last)}', '${nothingRuns}', 'each step of a move'],
  ['M12', store, "${lastMove} = 'store.restore' AND ${headIs(last)}", "${lastMove} = 'store.restore'", 'each step of a move'],
  ['M13', store, "'writer.open') AND ${headIs(last)}", "'writer.open')", 'each step of a move'],
  ['M14', store, "${lastMove} = 'writer.moved' AND ${headIs(last)}", "${lastMove} = 'writer.moved'", 'each step of a move'],
  ['M15', store, "${lastMove} = 'store.restore' AND", '', 'each step of a move'],
  ['M16', store, "${lastMove} = 'writer.moved' AND", '', 'each step of a move'],
  ['M17', store, 'AND ${notParked} AND (${Number', 'AND (${Number', 'after the move no kind'],
  ['M18', store, '(${Number(!idle)} = 1 OR ${nothingRuns})', '1 = 1', 'a running operation stops'],
  ['M19', store, 'WHERE revoked_at IS NULL AND ${won}` });\nconst headIs', 'WHERE 1 = 0 AND ${won}` });\nconst headIs', 'after the move no kind'],
  ['M20', snapshot, "if (parked(tables.audit)) transferError('authority', 'This store was moved, or it is a copy that is not open.');\n  const value", 'const value', 'after the move no kind'],
  ['M21', snapshot, "snapshot.tables.operations.some(row => row.state === 'running')", 'false', 'a running operation stops'],
  ['M22', snapshot, ' || expectedStoreId === snapshot.storeId', '', 'staging that stops'],
  ['M23', snapshot, "store_id = ${expectedStoreId} AND generation = ${generation} AND phase = 'paused')", '1 = 1)', 'a staging request that arrives'],
  ['M38', store, "AND (SELECT ${from} FROM audit r WHERE r.event = 'store.restore' ORDER BY r.seq DESC LIMIT 1) = ${host}", '', 'a passkey stays off after a move from another'],
  ['M39', store, "AND NOT EXISTS (SELECT 1 FROM audit r WHERE r.event = 'store.restore' AND ${from} <> ${host}\n            AND r.at > k.created - ${HOST_CHANGE_MARGIN})", '', 'a passkey stays off after a move from another'],
  ['M40', store, 'r.at > k.created - ${HOST_CHANGE_MARGIN}', 'r.at > k.created', 'a passkey stays off after a move from another'],
  ['M41', store, "AND NOT EXISTS (SELECT 1 FROM audit d WHERE d.event = 'passkey.disable' AND d.tenant = k.tenant\n            AND d.site = k.site AND d.subject = k.credential_id)", '', 'a passkey of the source is refused'],
  ['M42', store, 'SET enabled = 1 WHERE ${match} AND', 'SET enabled = 1 WHERE k.tenant = ${tenant} AND', 'a passkey of the source is refused'],
  ['M43', 'install/passkey-enable.mjs', 'if (created !== time) {', 'if (false) {', 'passkey enable: the operator sees'],
  ['M44', move, "    if (!given) transferError('reconcile', notConfirmed);\n", '', 'each lost request, one at a time: cancelMove'],
  ['M45', move, "  await confirm(source, generation, 'paused');\n  if (!await lastStep(source, 'writer.moved', destination.storeId, snapshot.digest)) transferError('reconcile', notConfirmed);\n", '', 'each lost request, one at a time: activateMove'],
  ['M37', snapshot, 'WHERE ${count(name)} = ${offset + first} AND EXISTS', 'WHERE EXISTS', 'a staging request that arrives'],
  ['M24', snapshot, 'WHERE ${sql([empty])}', 'WHERE 1 = 1', 'staging that stops'],
  ['M25', snapshot, 'COUNTED_TABLES.some(name => read[name] !== 0)', 'false', 'staging that stops'],
  ['M26', snapshot, 'canonical(normalizeTables(read.tables)) !== canonical(expected)', 'false', 'staging that stops'],
  ['M27', snapshot, 'canonical(await chainOf(tables.audit)) !== canonical(snapshot.audit)', 'false', 'the snapshot has no secret'],
  ['M28', snapshot, ' || await digest(value) !== claimed', '', 'the snapshot has no secret'],
  ['M29', snapshot, 'canonical(same) !== canonical(now) ||', '', 'a store with other rules'],
  ['M30', move, 'await settled(side);\n  let row;', 'let row;', 'a write lost inside the window: the end of the source'],
  ['M31', move, 'await settled(destination);\n  const copy', 'const copy', 'a write lost inside the window: the last part of the copy'],
  ['M48', store, '(enabled = 1 OR NOT EXISTS (SELECT 1 FROM audit d', '(enabled = 1 AND NOT EXISTS (SELECT 1 FROM audit d', 'a passkey that the move turned off can be revoked'],
  ['M49', store, "WHERE d.event = 'passkey.disable' AND d.tenant = ${tenant}", 'WHERE false AND d.tenant = ${tenant}', 'a passkey that the move turned off can be revoked'],
  ['M46', move, 'await settled(destination);\n    given', 'given', 'a write lost inside the window: the end of the copy'],
  ['M47', move, 'LOSS_WINDOW = 15000', 'LOSS_WINDOW = 9000', 'a write lost inside the window: the pause'],
  ['M32', move, 'row?.store_id !== side.storeId || row.generation !== generation || row.phase !== phase', 'false', 'a write that the provider loses'],
  ['M33', move, "if (!await lastStep(source, 'writer.moved', destination.storeId, snapshot.digest)) transferError('reconcile', notConfirmed);", '', 'a source that goes on'],
  ['M34', move, "if (missing(snapshot.tables.sites, bindings).length) transferError('bindings');", '', 'missing bindings'],
  ['M35', move, ' || snapshot.host !== source.host', '', 'missing bindings'],
  ['M36', move, '!open && row?.generation !== generation', 'false', 'after a write of the copy'],
];

// The store contract (#3864). Each edit removes one rule from the store, and the
// named case of store_test.mjs must fail.
const storeMutants = [
  ['S165', store, "AND worker_name IS NOT NULL AND worker_id IS NOT NULL) AS confirmed", "AND worker_name IS NOT NULL) AS confirmed", 'site identity: a completed add writes it'],
  ['S166', store, "if (!adds || state !== 'completed') throw", "if (!adds) throw", 'site identity: only a completed add takes it'],
  ['S167', store, "check(identity, { accountId: 'hex32', workerId: 'hex32', nonce: 'hex20' });", '', 'site identity: only a completed add takes it'],
  ['S169', store, "AND state = 'active' AND account_id IS NULL", "AND state = 'active'", 'site identity: a second write does not change the first'],
  ['S171', store, 'AND (add_id IS NULL OR add_id = ${operationId}) AND ${won}\n              AND NOT EXISTS', 'AND (add_id IS NULL OR add_id = ${operationId})\n              AND NOT EXISTS', 'site identity: a second write does not change the first'],
  ['S172', store, "AND x.state <> 'removed'\n", '\n', 'site identity: a Worker of a removed site is free again'],
  ['S173', store, '(x.worker_id = ${identity.workerId} OR x.worker_name = ${site})', '(x.worker_name = ${site})', 'site identity: a Worker in use keeps the row without one'],
  ['S174', store, '(x.worker_id = ${identity.workerId} OR x.worker_name = ${site})', '(x.worker_id = ${identity.workerId})', 'site identity: a Worker in use keeps the row without one'],
  ['S175', store, "AND store_id = ${storeId} AND generation = ${generation} AND phase = 'active')", "AND generation = ${generation} AND phase = 'active')", 'site identity: a service of another store id writes none'],
  ['S01', store, 'WHERE ${fence} AND ${where}`', 'WHERE ${where}`', 'N4: after the generation moves'],
  ['S02', store, 'AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${configRevision}\n          AND ${approver})`',
    'AND a.action = o.required_action AND a.digest = o.digest AND a.config_revision = ${configRevision})`', 'N1: a withdrawal'],
  ['S03', store, 'a.consumed_at IS NULL AND a.expires_at > ${NOW}', 'a.consumed_at IS NULL', 'N1: a withdrawal'],
  ['S04', store, 'SELECT 0 WHERE changes() = 0 AND ${won}', 'SELECT 0 WHERE 1 = 0 AND ${won}', 'N2: if the second statement fails'],
  ['S05', store, "error.kind !== 'unavailable') return { kind: 'unknown', claimId };", "error.kind !== 'unavailable') return { kind: 'refused' };", 'N3: a lost reply'],
  ['S06', store, 'AND c.change_digest = o.digest AND', 'AND', 'N1 N23: a withdrawal'],
  ['S07', store, 'e.revision = o.enrollment_revision AND p.revision = o.policy_revision', 'e.revision = o.enrollment_revision', 'N1 N23: a withdrawal'],
  ['S08', store, 'AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${NOW}',
    'AND c.policy_revision = o.policy_revision AND c.used_claim IS NULL AND c.expires_at > ${Date.now()}', 'N6: the database clock'],
  ['S09', store, "' AND expires_at > ' + NOW.sql", "''", 'N6: the database clock'],
  ['S10', 'schema.sql', 'CREATE UNIQUE INDEX IF NOT EXISTS operations_active', 'CREATE INDEX IF NOT EXISTS operations_active', 'N7: constraints refuse'],
  ['S11', store, '(await sha256(publicKey))', "(await sha256('key'))", 'N11: a dump of the store'],
  ['S12', store, '(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)\n', 'NULL\n', 'N12: each kind of write'],
  ['S13', store, 'startPermitted, onePersonConfirms, ', 'startPermitted, ', 'N23: without a policy for one person'],
  ['S14', store, '(${signCount} > k.sign_count OR', '(1 = 1 OR', 'passkeys: policy, counter and purpose'],
  ['S15', store, 'sql`${approver} <> o.principal`', 'sql`1 = 1`', 'N1: an approval binds'],
  ['S16', store, 'r.short_code = ${code} AND ', '', 'passkeys: a link and challenge work once'],
  ['S17', store, 'if (requiredAction(request) !== (packaged ? null : action))', 'if (false)', 'operations: retry, cancel'],
  ['S18', store, "sql`o.state = 'queued' AND ${requester}`", "sql`o.state = 'queued'`", 'operations: retry, cancel'],
  ['S19', 'schema.mjs', 'versions.length !== 1 || ![1, 2, 3].includes(versions[0])', 'false', 'migration refuses a store'],
  ['S20', 'sqlite.mjs', "db.exec('BEGIN IMMEDIATE');", '', 'driver: a transaction is whole'],
  ['S21', store, 'queued, tokenApproves, requesterCurrent', 'queued, requesterCurrent', 'N23: two bearer tokens'],
  ['S22', store, 'startPermitted, tokenApproves, queued, ', 'startPermitted, queued, ', 'N23: two bearer tokens'],
  ['S23', 'schema.mjs', 'params: [from] }, sameObjects(statements)]);', 'params: [from] }]);', 'N7: a store without the rules'],
  ['S24', 'schema.mjs', 'await schemaDigest(driver) !== SCHEMA_DIGEST', 'false', 'N7: a store without the rules'],
  ['S25', store, 'passkeyGranted, requesterCurrent', 'requesterCurrent', 'N23: a passkey confirms only with a current grant'],
  // The writes of #3887, the audit of #3888 and the limits of #3894.
  ['S26', store, '${tenantExists(tenant)} AND NOT EXISTS (SELECT 1 FROM principals', 'NOT EXISTS (SELECT 1 FROM principals', 'tenants: a tenant'],
  ['S27', store, '${tenantExists(tenant)} AND NOT EXISTS (SELECT 1 FROM sites', 'NOT EXISTS (SELECT 1 FROM sites', 'tenants: a tenant'],
  ['S28', store, 'AND site IS ${site} ORDER BY principal', 'ORDER BY principal', 'tenants: a tenant'],
  ['S29', store, 'row.subject, row.actor]', 'row.subject]', 'audit: verify reports'],
  ['S30', store, "if (row.previous !== last) return { reason: 'previous' };", '', 'audit: verify reports'],
  ['S31', store, "if (row.digest !== await auditDigest(row)) return { reason: 'digest' };", '', 'audit: verify reports'],
  ['S32', store, 'if (page.length < limit) {', 'if (true) {', 'audit: verify reports'],
  ['S50', store, 'row.at, row.digest, row.previous]', 'row.digest, row.previous]', 'audit: a digest kept outside'],
  ['S51', store, "if (end !== null) return { ok: false, seq: null, claimId: null, reason: 'count' };", '', 'audit: a digest kept outside'],
  ['S52', store, 'Math.min(pageSize, end - chain.count)', 'pageSize', 'audit: a digest kept outside'],
  ['S33', store, "sql`o.enrollment_revision IS NOT NULL`,\n          belowLimit(sql`operation_id = ${operationId}`)", 'sql`o.enrollment_revision IS NOT NULL`', 'challenges: the number'],
  ['S63', store, ' AND NOT ${belowLimit(match)}', '', 'challenges: the wait at the limit'],
  ['S64', store, 'SELECT 0 WHERE changes() <> 1 AND ${won}', 'SELECT 0 WHERE 1 = 0 AND ${won}', 'N3: a used claim ID'],
  ['S65', store, "row?.digest === digest ? 'stored' : 'unavailable'", "'unavailable'", 'N3: a second copy of one request'],
  ['S66', store, "row?.digest === digest ? 'stored'", "row ? 'stored'", 'N3: a used claim ID'],
  ['S67', store, "} catch { return { kind: 'unknown', claimId }; }\n    }", "} catch { return { kind: 'unavailable' }; }\n    }", 'N3: if the store cannot say'],
  ['S68', store, "none === result ? { kind: 'unavailable' } : none", "{ kind: 'unavailable' }", 'N3: if the store cannot say'],
  ['S34', store, ' AND ${belowLimit(sql`link_digest = ${linkDigest}`)}', '', 'challenges: the number'],
  ['S35', store, '${match} AND used_claim IS NULL AND expires_at > ${NOW}', '${match} AND used_claim IS NULL', 'challenges: the number'],
  ['S36', store, 'used_claim IS NULL AND expires_at <= ${NOW} ORDER', 'used_claim IS NULL ORDER', 'challenges: a new challenge removes'],
  ['S37', store, 'DELETE FROM challenges WHERE ${won} AND digest', 'DELETE FROM challenges WHERE digest', 'challenges: a new challenge removes'],
  ['S38', store, 'ORDER BY expires_at LIMIT ${EXPIRED_BATCH})', 'ORDER BY expires_at)', 'challenges: a new challenge removes'],
  ['S39', store, "{ kind: 'page', name: actor }", 'actor', 'audit: each row names'],
  ['S40', store, "{ kind: 'passkey', name: credentialId }", "{ kind: 'passkey', name: 'any' }", 'audit: each row names'],
  ['S41', 'schema.sql', "\n  OR (NEW.request IS NOT OLD.request AND NEW.request <> '')", '', 'approvals: a changed approval'],
  ['S42', store, 'adds ? addResult(site, state, result) : publicResult(result)', 'adds ? addResult(site, state, result) : result', 'operations: a finish keeps only'],
  ['S43', store, 'row.requester_token === requesterDigest && ', '', 'operations: retry, cancel'],
  ['S44', store, 'AND a.digest = o.digest AND', 'AND', 'approvals: a changed approval'],
  ['S45', store, 'a.requester = o.principal AND ', '', 'approvals: a changed approval'],
  ['S46', store, ' AND a.requester_token = o.requester_token', '', 'approvals: a changed approval'],
  ['S47', store, 'ELSE g.site = ${site} END', 'ELSE (g.site = ${site} OR g.site IS NULL) END', 'approvals: an approval needs'],
  // The limits and the completion for the write routes (#3234).
  // Only a queued row becomes running (#4393).
  ['S121', store, 'startPermitted, tokenApproves, queued, requesterCurrent', 'startPermitted, tokenApproves, requesterCurrent', 'only a queued row becomes running'],
  ['S122', store, 'const conditions = [queued, revisionsCurrent, passkey, challenge];', 'const conditions = [revisionsCurrent, passkey, challenge];', 'only a queued row becomes running'],
  ['S53', store, "AND state = 'queued' AND expires_at > ${NOW}`;\n      const inWindow", "AND state = 'queued'`;\n      const inWindow", 'submissions: the number'],
  ['S54', store, 'queueWait, MAX_QUEUED_OPERATIONS]', 'queueWait, 1000000]', 'submissions: the number'],
  ['S55', store, 'windowWait, MAX_SUBMISSIONS]', 'windowWait, 1000000]', 'submissions: the number'],
  ['S56', store, "inQueue = sql`tenant = ${tenant} AND state", 'inQueue = sql`state', 'submissions: the number'],
  ['S57', store, ' AND created > ${NOW} - ${SUBMISSION_WINDOW}`', '`', 'submissions: the number'],
  ['S58', store, 'AS wait WHERE ${all(...conditions)}', 'AS wait WHERE 1 = 1', 'submissions: the number'],
  ['S69', store, 'queueWait, MAX_QUEUED_PER_PERSON]', 'queueWait, 1000000]', 'submissions: one person has a share'],
  ['S70', store, 'windowWait, MAX_SUBMISSIONS_PER_PERSON]', 'windowWait, 1000000]', 'submissions: one person has a share'],
  ['S71', store, 'LIMIT 1 OFFSET ${most - 1}', 'LIMIT 1 OFFSET ${most * 0}', 'submissions: one person has a share'],
  ['S72', store, 'SELECT max(${waits}) AS wait', 'SELECT coalesce(${waits}) AS wait', 'submissions: one person has a share'],
  ['S73', store, "c.event = 'operation.confirm'\n          AND ", '', 'test change: the service'],
  ['S74', store, ' AND c.subject = o.id)', ')', 'test change: the service'],
  ['S75', store, '      await operations.completeLeftTest({ tenant, site });\n', '', 'test change: one that was left'],
  ['S76', store, "\n          AND state = 'running' AND required_action = ${actions.testChange}", "\n          AND state = 'running'", 'test change: one that was left'],
  ['S77', store, 'get: (tenant, site, id) => one(sql`SELECT * FROM operations', 'get: async (tenant, site, id) => await operations.completeLeftTest({ tenant, site }) && one(sql`SELECT * FROM operations', 'test change: one that was left'],
  ['S78', store, '\n          AND c.digest = ${challengeDigest}\n', '\n', 'challenges: only the challenge and the passkey'],
  ['S79', store, 'JOIN challenges c ON c.used_claim = o.run_claim', 'JOIN challenges c ON c.operation_id = o.id', 'challenges: only the challenge and the passkey'],
  ['S80', store, "\n          AND a.actor = ${'passkey:' + credentialId}", '', 'challenges: only the challenge and the passkey'],
  ['S81', store, 'WHERE o.id = ${operationId} AND o.tenant = ${tenant} AND o.site = ${site}\n          AND c.digest', 'WHERE o.tenant = ${tenant} AND o.site = ${site}\n          AND c.digest', 'challenges: only the challenge and the passkey'],
  ['S82', store, 'AND o.tenant = ${tenant} AND o.site = ${site}\n          AND c.digest', 'AND o.site = ${site}\n          AND c.digest', 'challenges: only the challenge and the passkey'],
  ['S83', store, 'AND o.tenant = ${tenant} AND o.site = ${site}\n          AND c.digest', 'AND o.tenant = ${tenant}\n          AND c.digest', 'challenges: only the challenge and the passkey'],
  ['S62', 'actions.mjs', 'JSON.parse(request)?.command', 'JSON.parse(request.toLowerCase())?.command', 'operations: the action of a row'],
  ['S59', store, "o.run_claim = ${runClaimId}\n        AND", "${runClaimId} <> ''\n        AND", 'test change: the service'],
  ['S60', store, '\n        AND o.required_action = ${actions.testChange}', '', 'test change: the service'],
  ['S48', 'operations.mjs', 'return get.get(', "db.exec('DELETE FROM operations'); return get.get(", 'only the store contract'],
  ['S49', 'operations.mjs', 'return get.get(', "db.prepare('SELECT generation FROM writer_authority').get(); return get.get(", 'the service takes its generation'],
  ['S91', store, 'work === WORK.any ||\n', 'work !== WORK.testChange ||\n', 'N9: a driver with a limit'],
  ['S92', store, 'action === actions.testChange && request', 'request', 'N9: a driver with a limit'],
  ['S93', store, ' && request === testChangeRequest)', ')', 'N9: a driver with a limit'],
  ['S94', store, "      if (!permits(action, request)) return { kind: 'unsupported' };\n", '', 'N9: a driver with a limit'],
  ['S95', store, 'o.required_action = ${actions.testChange} AND o.request', 'o.request', 'N9: a driver with a limit'],
  ['S96', store, ' AND o.request = ${testChangeRequest}', '', 'N9: a driver with a limit'],
  ['S84', store, ': sql`1 = 0`;', ': sql`1 = 1`;', 'N9: a driver with a limit'],
  ['S85', store, 'all(startPermitted, queued, tokenApproves', 'all(queued, tokenApproves', 'N9: a driver with a limit'],
  ['S86', store, 'all(startPermitted, tokenApproves', 'all(tokenApproves', 'N9: a driver with a limit'],
  ['S87', store, 'conditions.push(startPermitted, ', 'conditions.push(', 'N9: a driver with a limit'],
  ['S88', 'store.mjs', 'writers, audit, resolve,', 'writers: { ...writers, ...steps }, audit, resolve,', 'only state-move.mjs can use the steps'],
  ['S89', 'operations.mjs', 'return get.get(', "'moveSteps'; return get.get(", 'only state-move.mjs can use the steps'],
  ['S90', 'state-snapshot.mjs', "nextLink } from './store.mjs';", "nextLink } from './store.mjs';\nexport * as all from './store.mjs';", 'only state-move.mjs can use the steps'],
  ['S97', store, "AND state = 'suspended' AND admin_origin = ${adminOrigin})", ')', 'operator: a resume needs'],
  ['S98', store, "AND state = 'suspended' AND admin_origin", 'AND admin_origin', 'operator: a resume needs'],
  ['S99', store, 'tokens WHERE tenant = t.id AND revoked_at IS NULL AND', 'tokens WHERE tenant = t.id AND', 'operator: the tenant list counts'],
  ['S100', 'hosts/cloudflare.mjs', "import { edgeHandler } from '../edge.mjs';\n", "import { edgeHandler } from '../edge.mjs';\nimport { passkeyFlow } from '../passkeys.mjs';\nexport const wider = store => passkeyFlow({ store, origin: 'https://a.example', rpId: 'a.example', accepts: [] });\n", 'only the passkey module says'],
  ['S101', store, '? sql`(o.required_action <> ${actions.siteAdd} OR ${addsHere} = 1)`', '? sql`1 = 1`', 'site add: a host that does not list'],
  ['S102', store, 'conditions.push(sql`${addsHere} = 1`,', 'conditions.push(sql`1 = 1`,', 'site add: a host that does not list'],
  ['S103', store, 'AND ${Number(site === null || !tenantActions.includes(action))} = 1', 'AND 1 = 1', 'site add: only the two tenant'],
  ['S104', store, 'conditions.push(siteIs(tenant, site, \'active\'));', 'conditions.push(sql`1 = 1`);', 'site add: the submission makes'],
  ['S105', store, 'AND o.required_action = ${actions.siteAdd} AND o.run_claim IS NULL)` });', 'AND o.required_action = ${actions.siteAdd} AND 1 = 0)` });', 'site add: a cancelled or expired'],
  ['S106', store, '(o.digest = ${digest} OR (${digest} IS NULL AND o.required_action <> ${actions.siteAdd}))', '1 = 1', 'site add: an approval binds'],
  ['S107', store, 'AND NOT EXISTS (SELECT 1 FROM operations r WHERE r.tenant = o.tenant AND r.state IN', 'AND NOT EXISTS (SELECT 1 FROM operations r WHERE 1 = 0 AND r.tenant = o.tenant AND r.state IN', 'site add: one add runs'],
  ['S108', store, '< ${MAX_RUNNING_SITE_ADDS}', '< 99', 'site add: one add runs'],
  ['S109', store, '...(adds && state === \'completed\' ?', '...(adds ?', 'site add: only completed'],
  ['S110', store, 'if (adds && !stored) throw', 'if (false) throw', 'site add: only completed'],
  ['S111', store, 'sql`o.state = \'unknown\' AND o.required_action IS NOT ${actions.siteAdd}`', 'sql`o.state = \'unknown\'`', 'site add: the operator settles'],
  ['S112', store, ' || !ADD_EVIDENCE[evidence].includes(state)', '', 'site add: the operator settles'],
  ['S113', store, '...(evidence === \'nothing_left\' ?', '...(false ?', 'site add: the operator settles'],
  ['S114', store, 'AND required_action = ${actions.siteAdd} ORDER BY created, id', 'ORDER BY created, id', 'site add: at a start'],
  ['S115', store, 'AND (t.principal = o.principal OR EXISTS', 'AND (1 = 1 OR EXISTS', 'site add: the requester and a holder'],
  ['S116', store, 'limits.push([all(inWindow, added), windowWait, MAX_SITE_ADDS],', 'limits.push(', 'site add: a tenant and a person'],
  ['S117', store, '          [all(inWindow, own, added), windowWait, MAX_SITE_ADDS_PER_PERSON]);', '          );', 'site add: a tenant and a person'],
  ['S118', store, 'r.tenant = o.tenant AND r.state IN (\'running\', \'unknown\')', 'r.tenant = o.tenant AND r.state IN (\'running\')', 'site add: an unknown add holds'],
  ['S119', store, 'IN (\'unknown\', \'refused\', \'failed\', \'partial\')`, evidence', 'IN (\'unknown\', \'refused\', \'failed\', \'partial\', \'running\')`, evidence', 'site add: the operator settles'],
  ['S120', store, '(stored.steps.length === 0) !== (state === \'refused\' || state === \'failed\')', 'false', 'site add: only completed'],
  // Store version 4: a removed site, and the owner of a pending site row.
  ['S123', store, "WHEN ${actions.siteAdd} THEN 'pending' ELSE 'active' END)`;", "WHEN ${actions.siteAdd} THEN 'pending' ELSE s.state END)`;", 'site state: a removed site'],
  ['S124', store, 'requesterCurrent, revisionsCurrent, opOpen,', 'requesterCurrent, revisionsCurrent,', 'site state: a removed site'],
  ['S125', store, 'requesterCurrent, siteFree, opOpen);', 'requesterCurrent, siteFree);', 'site state: a removed site'],
  ['S126', store, "purpose === 'confirm' ? opOpen : sql`1 = 1`", 'sql`1 = 1`', 'site state: a removed site'],
  ['S127', store, "e.revision = ${revision}\n      AND ${siteIs(tenant, site, 'active')})`", 'e.revision = ${revision})`', 'site state: a removed site'],
  ['S128', store, "state = 'active')\n          AND ${siteIs(tenant, site, 'active')}`,", "state = 'active')`,", 'site state: a removed site'],
  ['S130', store, "tenant = t.id AND state <> 'removed') AS sites", 'tenant = t.id) AS sites', 'site state: a removed site'],
  ['S131', store, "adds && state === 'completed' ? owns(tenant, site, operationId) : sql`1 = 1`", 'sql`1 = 1`', 'site add: an add changes only'],
  ['S132', store, "sql`(o.state = 'unknown' OR ${own})` : own", 'own : own', 'site add: an add changes only'],
  ['S133', store, "sql`(o.state = 'unknown' OR ${own})` : own", "sql`(o.state = 'unknown' OR ${own})` : sql`1 = 1`", 'site add: an add changes only'],
  ['S134', store, "'pending', ${claimId} WHERE ${won}", "'pending', NULL WHERE ${won}", 'site add: an add changes only'],
  ['S135', store, "grantInput(input, 'word')", 'grantInput(input)', 'grants: an old word'],
  ['S148', store, "grantInput(input, 'word')", "grantInput(input, 'id')", 'grants: a removal takes only a word'],
  ['S154', store, "AND s.state = 'pending' AND (s.add_id IS NULL OR s.add_id = ${id}))", "AND (s.add_id IS NULL OR s.add_id = ${id}))",
    'site add: a late finish does not complete'],
  ['S136', 'sql-store.mjs', "s.id = grants.site AND s.state = 'removed'", "s.id = grants.site AND s.state = 'gone'", 'site state: a removed site'],
  ['S147', 'schema.mjs', "'UPDATE sites SET state_next = state', ", '', 'a version 3 store moves to version 4'],
  // The guards of the move to version 4 (#4692).
  ['S155', 'schema.mjs', "!/^[0-9a-f]{64}$/.test(backup?.sha256) || backup.from !== from ||", 'backup?.from !== from ||', 'move: no store above version 0 moves without'],
  ['S156', 'schema.mjs', "backup.from !== from || (from", '(from', 'move: no store above version 0 moves without'],
  ['S157', 'schema.mjs', 'if (from !== 1) before.unshift(headGuard(backup.head));', '', 'move: a write after the copy stops the move'],
  ['S158', 'schema.mjs', '(SELECT digest FROM audit ORDER BY seq DESC LIMIT 1)', '(SELECT 1)', 'move: a write after the copy stops the move'],
  ['S159', 'schema.mjs', 'json_array(store_id, generation, phase)', 'json_array(store_id)', 'move: a write after the copy stops the move'],
  ['S160', 'schema.mjs', 'await backup.unchanged?.() !== true', 'false', 'move: a version 1 store that is not the one of the copy'],
  ['S161', 'schema.mjs', "if (backup.reserved === undefined && (await reservedGrants(driver)).text !== '[]') {", 'if (false) {', 'move: a grant of a reserved word stops the move'],
  ['S162', 'schema.mjs', "after.push(guard(STOPPED_LIST, backup.reserved ?? '[]'));", '', 'move: a reserved grant that came after the list'],
  ['S163', 'schema.mjs', "OR length(CAST(action AS BLOB)) > 64 OR length(CAST(action AS BLOB)) <> length(action)", '', 'move: a word of another form'],
  ['S164', 'schema.mjs', "OR action NOT GLOB '[a-z]*' OR action GLOB '*[^a-z0-9_.]*'", '', 'move: a word of another form'],
  ['S137', 'sql-store.mjs', "site IS NULL OR action = 'operations.read'", 'site IS NULL', 'site state: a removed site'],
];

// The hosted drivers and the race test (N8). The named case of race_test.mjs must fail.
const raceMutants = [
  ['R96', 'race/race.mjs', 'if (refused < Math.max(1, Math.ceil(round.replies.length / 2)))', 'if (false)', 'the judge requires refusals'],
  ['R01', 'store-driver.mjs', 'if (enabled !== true) throw', 'if (false) throw', 'hosted writes: a gate that is not'],
  ['R02', 'store-driver.mjs', 'if (enabled !== true) throw', 'if (!enabled) throw', 'hosted writes: a gate that is not'],
  ['R50', 'store-driver.mjs', 'gated(driver, enabled)', 'gated(driver, enabled = true)', 'hosted writes: a gate that is not'],
  ['R51', 'd1-driver.mjs', ', D1_WRITES_ENABLED);', ', true);', 'hosted writes: a driver with no live result'],
  ['R52', 'bunny-driver.mjs', '// https://github.com/skyphusion-labs/pagefeather/issues/3864#issuecomment-7941832715\n', '', 'hosted writes: a driver with no live result'],
  ['R53', 'sql-store.mjs', 'export function authStore(', "import { gated } from './store-driver.mjs';\nexport const third = driver => gated(driver, true);\nexport function authStore(", 'hosted writes: a driver with no live result'],
  ['R54', 'bunny-driver.mjs', 'work: WORK.testChange,', 'work: WORK.any,', 'hosted writes: Bunny Database permits only the test change'],
  ['R55', 'store-driver.mjs', 'return Object.freeze({\n    work: driver.work,', 'return ({\n    work: driver.work,', 'hosted writes: Bunny Database permits only the test change'],
  ['R56', 'store-driver.mjs', 'work: driver.work,', 'work: driver.work ?? WORK.any,', 'hosted writes: Bunny Database permits only the test change'],
  ['R57', 'sql-store.mjs', 'export function authStore(', "export const wide = driver => ({ ...driver, work: 'any' });\nexport function authStore(", 'hosted writes: a driver with no live result'],
  ['R03', 'store-driver.mjs', '/constraint/i.test(message) ?', 'true ?', 'a driver says unavailable only'],
  ['R04', 'bunny-driver.mjs', 'steps.push({ condition: ok(steps.length - 1), stmt: { sql, args', 'steps.push({ stmt: { sql, args', 'Bunny driver: one whole transaction'],
  ['R05', 'race/race.mjs', 'if (stored.length > 1) fault(', 'if (false) fault(', 'the judge reads the stored rows'],
  ['R06', 'race/race.mjs', 'stored.some(row => row.seq > revoked.seq)', 'false', 'the judge reads the stored rows'],
  ['R07', 'race/race.mjs', "if (faults.length) throw new RunStopped('A transaction is not whole', { cause: error });", '', 'race: a transaction that is not whole'],
  ['R08', 'race/record.mjs', "if (resource.state !== 'planned') throw", 'if (false) throw', 'a lost create reply stops'],
  ['R09', 'race/record.mjs', "resource.lost ? 'unknown' : 'deleted'", "'deleted'", 'a lost reply to the Worker upload'],
  ['R10', 'race/record.mjs', 'if (!found.owned) {', 'if (false) {', 'a resource with another name'],
  ['R11', 'race/record.mjs', '.includes(r.state)) && witness.confirmed;', '.includes(r.state));', 'a delete without its proof'],
  ['R12', 'race/record.mjs', "before[row.name] !== true ? 'unproven, not used'", "false ? 'unproven, not used'", 'live run: names and ids'],
  ['R13', 'race/providers.mjs', "api('?page=1&per_page=100')", "api('')", 'live run: names and ids'],
  ['R14', 'race/cli.mjs', 'if (control !== 200) throw', 'if (false) throw', 'the control call of the teardown must work'],
  ['R15', 'race/providers.mjs', 'replicas: regionsOf(body.db.replicas_regions)', 'replicas: wanted.replicas_regions', 'the result shows only the regions'],
  ['R16', 'race/race.mjs', "error.kind !== 'unknown' || ", '', 'a wrong answer or unavailable is never tried again'],
  ['R17', 'race/race.mjs', "if (!lostBy(error)) return { verdict: 'fail', count, error };", '', 'a wrong answer or unavailable is never tried again'],
  ['R18', 'race/race.mjs', 'count >= CHECK_AGAIN || ', '', 'a check with no reply stops the run'],
  ['R19', 'race/race.mjs', ' || report.triedAgain >= RUN_AGAIN', '', 'a check with no reply stops the run'],
  ['R20', 'race/noreply.mjs', "if (response.status >= 500) throw new NoReply('HTTP ' + response.status, ms());", '', 'the cause of a failure: a broken connection'],
  ['R21', 'race/race.mjs', '(count ? again : run)', '(run)', 'a lost reply in a check, then a pass'],
  ['R22', 'race/providers.mjs', 'url.hostname.toLowerCase()', 'url.hostname', 'live run: names and ids'],
  ['R23', 'race/providers.mjs', ' || url.username || url.password', '', 'a database address of another form'],
  ['R24', 'store-driver.mjs', 'driver.read(checkRead(statement))', 'driver.read(statement)', 'a hosted read refuses each statement'],
  ['R25', 'store-driver.mjs', "replace(quoted, ' x ')", "replace(/$^/, '')", 'a hosted read refuses each statement'],
  ['R26', 'd1-driver.mjs', "if (reply?.meta?.changed_db !== false || reply.meta.rows_written !== 0) {", 'if (false) {', 'D1 driver: a read whose reply shows a write'],
  ['R27', 'bunny-driver.mjs', "[statement], 'ROLLBACK'", "[statement], 'COMMIT'", 'Bunny driver: a read that writes is rolled back'],
  ['R28', 'race/worker.mjs', '!env.RACE_KEY || ', '', 'the test Worker answers only with its key'],
  ['R29', 'race/worker.mjs', "request.headers.get('authorization') !== 'Bearer ' + env.RACE_KEY", 'false', 'the test Worker answers only with its key'],
  ['R30', 'race/worker.mjs', '!(Date.now() < Number(env.RACE_END))', 'false', 'the test Worker answers only with its key'],
  ['R31', 'race/providers.mjs', 'Date.now() + WORKER_LIFE', 'Date.now() + 99 * WORKER_LIFE', 'live D1 run: one database and one Worker'],
  ['R32', 'serve.mjs', 'import { startLocal }', "import './race" + "/call.mjs';\nimport { startLocal }", 'only the race test uses the ungated drivers'],
  ['R33', 'race/providers.mjs', 'status === 401 || status === 403', 'status >= 400 && status < 500 && status !== 404', 'a delete without its proof'],
  ['R34', 'race/providers.mjs', 'status === 404 && gone', 'status === 404', 'the test secret: refused is 401 or 403'],
  ['R35', 'race/providers.mjs', 'secrets.worked === digestOf(address, secret) && ', '', 'the test secret: refused is 401 or 403'],
  ['R36', 'race/providers.mjs', ' && resource.provenInOneProcess === true', '', 'the test secret: refused is 401 or 403'],
  ['R37', 'race/race.mjs', 'claims.some(f => /: \\d+ claims are stored$/.test(f))', 'claims.length', 'the control is red only for the two faults'],
  ['R38', 'race/record.mjs', '!provider.credential || resource.readWith !== provider.credential', 'false', 'down trusts a 404 only with the same key'],
  ['R39', 'race/record.mjs', 'if (proof.control !== 200) return', 'if (false) return', 'down trusts a 404 only with the same key'],
  ['R40', 'race/record.mjs', "startsWith('..' + sep)", "startsWith('..')", 'down finishes a run that stopped'],
  ['R41', 'race/providers.mjs', 'if (found !== 404) throw', 'if (false) throw', 'no Worker is uploaded if its name'],
  ['R42', 'race/providers.mjs', ": 'no secret was recorded' }; },\n  };\n}\n\n// Only", ": 'no secret was made' }; },\n  };\n}\n\n// Only", 'a run that made no secret says'],
  ['R44', 'd1-driver.mjs', 'inTime(prepare(statement).all(), timeout)', 'prepare(statement).all()', 'each hosted call has a time limit'],
  ['R45', 'd1-driver.mjs', 'inTime(binding.batch(prepared), timeout)', 'binding.batch(prepared)', 'each hosted call has a time limit'],
  ['R46', 'bunny-driver.mjs', ' signal: AbortSignal.timeout(timeout),', '', 'each hosted call has a time limit'],
  ['R47', 'race/race.mjs', "if (stored !== 1) fault(", 'if (false) fault(', 'the judge of two copies'],
  ['R48', 'race/race.mjs', "if (count(kinds, kind => kind === 'won') > 1) fault(", 'if (false) fault(', 'the judge of two copies'],
  ['R49', 'race/race.mjs', "if (after && kinds[1] !== 'unknown') fault(", 'if (false) fault(', 'the judge of two copies'],
  ['R90', 'race/providers.mjs', 'if (i) await wait(READY_WAIT);', '', 'a new Worker is ready only after 5'],
  ['R91', 'race/providers.mjs', 'reply.body?.ok ? good + 1 : 0', 'reply.body?.ok ? good + 1 : good', 'a new Worker is ready only after 5'],
  ['R92', 'race/providers.mjs', "query({ connection: 'close' })", 'query()', 'a new Worker is ready only after 5'],
  ['R70', 'store-driver.mjs', ' || /[$@#:]/.test(text)', '', 'a hosted read refuses each statement'],
  ['R71', 'race/race.mjs', 'if (stored > 0 && !kinds.some(toldOrUnsure)) fault(', 'if (false) fault(', 'the judge of two copies'],
  ['R72', 'race/race.mjs', 'if (after && !toldOrUnsure(kinds[0])) fault(', 'if (false) fault(', 'the judge of two copies'],
  ['R43', 'bunny-driver.mjs', 'url.port || url.username || url.password ||', '', 'Bunny driver: the token goes only'],
  ['R60', 'race/move.mjs', "if (paused) faults.push(", 'if (false) faults.push(', 'move test: the judge reads'],
  ['R61', 'race/move.mjs', 'if (stale.has(claim)) faults.push(', 'if (false) faults.push(', 'move test: the judge reads'],
  ['R62', 'race/move.mjs', "kind === 'won' && !stored.has(claimId)", 'false', 'move test: the judge reads'],
  ['R63', 'race/move.mjs', "kind === 'refused' && stored.has(claimId)", 'false', 'move test: the judge reads'],
  ['R64', 'race/move.mjs', 'after && value.red.length === WRITE_KINDS', 'after && value.red.length', 'move test: a provider on which'],
  ['R65', 'race/move.mjs', 'verdict: after && value', 'verdict: value', 'move test: a provider on which'],
  ['R66', 'race/move.mjs', "report.control?.verdict !== 'red, as expected' ?", 'false ?', 'move test: a provider on which'],
  ['R67', 'race/move.mjs', 'result.bothOrders >= Math.ceil(plan.pauses * MIN_BOTH)', 'true', 'move test: a pause that no write meets'],
  ['R68', 'race/move.mjs', 'usage().written + rows > maxRows', 'false', 'move test: a pause that no write meets'],
  ['R69', 'race/move.mjs', 'if (count >= CHECK_AGAIN) throw', 'if (true) throw', 'move test: a case with a lost reply'],
  ['R86', 'race/race.mjs', "declared: main.driver.work ?? 'no limit is declared', used", 'declared: WORK.any, used', 'race: a transaction that is not whole'],
  ['R73', 'race/move.mjs', "declared: given.work ?? 'no limit is declared'", 'declared: hosted.work', 'move test: a provider on which'],
  ['R74', 'race/rehearse.mjs', 'SQLD_CHECKPOINT_INTERVAL_S: CHECKPOINT_INTERVAL,', '', 'the local libSQL server does no automatic checkpoint'],
  ['R75', 'race/cli.mjs', "if (report.verdict !== 'pass') showLog(first);", '', 'the local libSQL server does no automatic checkpoint'],
  ['R76', 'race/cli.mjs', "report.verdict = 'fail'; showLog(second);", "report.verdict = 'fail';", 'the local libSQL server does no automatic checkpoint'],
  ['R104', 'race/cli.mjs', 'if (test.contract) {\n      const second = await target();', 'const second = await target();\n    if (test.contract) {', 'a rehearsal with no contract starts one server'],
  ['R77', 'race/cli.mjs', " + (first.setting ? ' ' + first.setting : '')", '', 'the local libSQL server does no automatic checkpoint'],
  ['R87', 'race/flow.mjs', "notRed.length ? 'NOT RED'", "false ? 'NOT RED'", 'passkey test: a broken provider fails'],
  ['R88', 'race/flow.mjs', "report.failed ? 'fail' :", "false ? 'fail' :", 'passkey test: a broken provider fails'],
  ['R89', 'race/flow.mjs', 'main.usage().written + CASE_ROWS > maxRows', 'false', 'passkey test: a lost reply'],
  ['R105', 'race/flow.mjs', '    under.add(found);', '    if (lost) under.add(found);', 'passkey test: a failed case names'],
  ['R106', 'race/move.mjs', '    under.add(found);', '    if (lost) under.add(found);', 'move test: a failed case names'],
  ['R107', 'race/race.mjs', '    under.add(found);', '    if (lost) under.add(found);', 'race: a failed case and a run that stopped name'],
  ['R108', 'race/race.mjs', "sinceStart: Date.now() - started, failures: under.take() };", 'sinceStart: Date.now() - started };', 'race: a failed case and a run that stopped name'],
  ['R109', 'race/connect.mjs', "if (response.status === 404 && !ours) throw", 'if (false) throw', 'a new address: a 404 without the mark starts'],
  ['R110', 'race/connect.mjs', 'response.status === 404 && !ours', 'response.status === 404', 'a new address: a 404 with the mark is an answer'],
  ['R111', 'race/connect.mjs', 'response.status === 404 && !ours', '!response.ok && !ours', 'a new address: only a 404 without the mark'],
  ['R112', 'race/worker.mjs', "reply.headers.set(MARK, '1');", '', 'the test Worker answers only with its key'],
  ['R113', 'race/flow.mjs', "if (count >= CHECK_AGAIN) throw new RunStopped('A case got no reply', { cause: caught });", 'if (count >= CHECK_AGAIN) break;', 'a new address: a constant 404 stops'],
  ['R114', 'race/flow.mjs', 'if (!lostBy(caught)) {', 'if (count) {', 'passkey test: a failed case names'],
  ['R115', 'race/noreply.mjs', '=== NOT_OURS ? NOT_OURS_WAIT : 0', '=== NOT_OURS ? 0 : 0', 'a new address: a constant 404 stops'],
  ['R116', 'race/providers.mjs', 'if (used + rows > D1_DAILY_ROWS)', 'if (used > D1_DAILY_ROWS)', 'a D1 run that could pass the daily limit'],
  ['R141', 'race/providers.mjs', 'used = Math.max(...readings);', 'used = readings[0];', 'the rows written today are read 3 times'],
  ['R142', 'race/providers.mjs', 'const ROWS_READINGS = 3;', 'const ROWS_READINGS = 1;', 'the rows written today are read 3 times'],
  ['R117', 'race/providers.mjs', 'status !== 200 || body?.errors?.length || !rows', 'status !== 200 || !rows', 'a D1 run that could pass the daily limit'],
  ['R118', 'race/cli.mjs', "maxRows, verdict: 'not run'", "maxRows, verdict: 'fail'", 'a D1 run that could pass the daily limit'],
  ['R119', 'race/operator.mjs', 'if (usage.written + most > limit)', 'if (false)', 'the operator suite stops at its limit'],
  ['R122', 'race/race.mjs', 'result.refusalsValid && result.rounds', 'result.rounds', 'race: missing refusals make both first-commit verdicts invalid'],
  ['R123', 'race/race.mjs', 'old.refusalsValid && old.rounds', 'old.rounds', 'race: missing refusals make both first-commit verdicts invalid'],
  ['R121', 'race/operator.mjs', 'log, scrub, ', 'log, ', 'the live operator suite keeps no database name'],
  ['R139', 'race/operator.mjs', "left.replaceAll(secret, '<secret>')", 'left', 'the live operator suite keeps no key of the provider'],
  ['R140', 'race/noreply.mjs', '(?:${PREFIX}|${SUITE_PREFIX})', '(?:${PREFIX})', 'the cause of a failure: a broken connection'],
  ['R120', 'race/providers.mjs', 'body?.errors?.length', 'body.errors?.length', 'a D1 run that could pass the daily limit'],
  ['R78', 'race/flow.mjs', 'if (count >= CHECK_AGAIN) throw', 'if (true) throw', 'passkey test: a lost reply'],
  ['R79', 'race/flow.mjs', 'liftedFor: limited ? liftedCases : []', 'liftedFor: []', 'passkey test: only the named cases'],
  ['R80', 'race/flow.mjs', 'liftedCases.includes(name) ? { ...one.driver', 'true ? { ...one.driver', 'passkey test: only the named cases'],
  ['R81', 'race/flow.mjs', '...(limited ? Object.entries(limitCases) : [])', '', 'passkey test: only the named cases'],
  ['R82', 'fixtures/passkeys-contract.mjs', "name.startsWith('_cf_')", "name.includes('_cf')", 'passkey test: the dump leaves out'],
  // S85 to S87 are the same edits on the local store.
  ['R93', 'race/call.mjs', 'LIFTED_FOR.includes(method) ? {', 'true ? {', 'race: only the claim runs'],
  ['R94', 'race/call.mjs', 'LIFTED_FOR.includes(method) ? {', 'false ? {', 'race: only the claim runs'],
  ['R95', 'race/connect.mjs', '({ work: driver.work, ...Object', '({ work: WORK.any, ...Object', 'race: only the claim runs'],
  ['R83', store, 'all(startPermitted, queued, tokenApproves', 'all(queued, tokenApproves', 'Bunny limit: approve refuses other work'],
  ['R84', store, 'all(startPermitted, tokenApproves', 'all(tokenApproves', 'Bunny limit: claim refuses other work'],
  ['R85', store, 'conditions.push(startPermitted, ', 'conditions.push(', 'Bunny limit: confirm refuses other work'],
];

// The operator command suite itself (#3867): it must not pass a run that shows nothing.
const suiteMutants = [
  ['OS01', 'fixtures/operator-contract.mjs', "if (state.mode === 'lose') {", "if (state.mode === 'never') {", 'operator suite on local SQLite'],
  ['OS02', 'fixtures/operator-contract.mjs', "const complete = results.map(row => row.name).join('\\n') === CASE_NAMES.join('\\n');", 'const complete = true;', 'a run is not valid if'],
  ['OS03', 'fixtures/operator-contract.mjs', 'red = why(error) === SEEDED_RED;', 'red = true;', 'a run is not valid if'],
  ['OS08', 'fixtures/operator-contract.mjs', 'const all = [await read("SELECT name FROM sqlite_master', 'const all = [], unused = [("SELECT name FROM sqlite_master', 'a refused command that makes a table'],
  ['OS04', 'fixtures/operator-contract.mjs', '.map(match => match[1]));', ".map(match => match[1]).filter(name => name !== 'approvals'));", 'a refused command that writes to the approvals'],
  // The grant for the tenant only (#4255): its removal keeps the grant of the site, and list says which is which.
  ['OS05', 'store.mjs', 'won => [sql`DELETE FROM grants WHERE ${match} AND ${won}`]);',
    'won => [sql`DELETE FROM grants WHERE tenant = ${tenant} AND principal = ${input.principal} AND action = ${input.action} AND ${won}`]);',
    'operator suite on local SQLite'],
  ['OS06', 'install/operator.mjs', "row.site === null ? 'the tenant' : 'this site'", "'this site'", 'operator suite on local SQLite'],
  // The other direction (#4278): the removal of the grant of a site also takes the grant for the tenant.
  ['OS07', 'store.mjs', 'won => [sql`DELETE FROM grants WHERE ${match} AND ${won}`]);',
    'won => [sql`DELETE FROM grants WHERE tenant = ${tenant} AND principal = ${input.principal} AND action = ${input.action} AND (site IS ${site} OR site IS NULL) AND ${won}`]);',
    'operator suite on local SQLite'],
];
// The hosts. The named case of bunny-names_test.mjs must fail.
const hostMutants = [
  ['H01', 'hosts/bunny.mjs', '!Array.isArray(environmentNames)', 'environmentNames === null', 'the Bunny host serves only'],
];

// The install command. The named case of new-key_test.mjs must fail.
const installMutants = [
  ['I01', 'install/api.mjs', 'read && newKey && waits', 'newKey && waits', 'a write that gets 401 is sent once'],
  ['I02', 'install/engine.mjs', 'await provider.awaitKey?.();\n      if (!record) {', 'if (!record) {', 'install waits for a new API token'],
];
// The pull zone of the Bunny install. The named case of pull-zone_test.mjs must fail.
const zoneMutants = [
  ['Z01', 'install/bunny.mjs', 'if (!ruleProblem(found)) return;', '', 'simulated bunny: install gives the zone one header rule'],
  ['Z02', 'install/bunny.mjs', '...(mine && { Guid: mine.Guid }), ', '', 'simulated bunny: upgrade adds the header rule'],
  ['Z03', 'install/bunny.mjs', 'rule.Enabled === true && ', '', 'simulated bunny: status names a zone'],
  ['Z04', 'install/bunny.mjs', 'rule.ActionParameter2 === NO_CACHE && ', '', 'simulated bunny: status names a zone'],
  ['Z05', 'install/bunny.mjs', "rule.Triggers[0].PatternMatches?.join() === '*'", 'true', 'simulated bunny: status names a zone'],
  ['Z06', 'install/bunny.mjs', 'if (rule) problems.push', 'if (false) problems.push', 'simulated bunny: status names a zone'],
  ['Z07', 'install/bunny.mjs', 'if (!await visitorHeader(record, status ? 1 : HEADER_READS)) problems.push', 'if (false) problems.push', 'simulated bunny: install is not done while'],
  ['Z08', 'install/engine.mjs', 'await provider.keepHeaders?.(record);', '', 'simulated bunny: upgrade adds the header rule'],
  ['Z09', 'install/bunny.mjs', "zone, { json: { CacheControlMaxAgeOverride: 0, CacheControlPublicMaxAgeOverride: 0 } });", "zone, { json: {} });", 'simulated bunny: install sets both overrides'],
  ['Z10', 'install/bunny.mjs', 'status ? otherRules(zone) : []', '[]', 'simulated bunny: status names each enabled rule'],
  ['Z11', 'install/bunny.mjs', '!rule.ExtraActions?.length && ', '', 'simulated bunny: a header rule with one more action'],
  ['Z12', 'install/bunny.mjs', '!rule.ActionParameter3 && ', '', 'simulated bunny: a header rule with one more action'],
  ['Z13', 'install/bunny.mjs', '!rule.Triggers?.[0]?.Parameter1 &&', '', 'simulated bunny: a header rule with one more action'],
  ['Z14', 'install/bunny.mjs', 'response.status === 200 && fromService', 'fromService', 'simulated bunny: only the 200 health reply'],
  ['Z15', 'install/bunny.mjs', 'fromService(response, null) &&', '', 'simulated bunny: only the 200 health reply'],
  ['Z16', 'install/bunny.mjs', 'status ? 1 : HEADER_READS', 'HEADER_READS', 'simulated bunny: a failing status reads'],
];
const revokeMutants = [
  ['B01', 'install/record.mjs', 'randomBytes(8)', 'randomBytes(9)', 'a database name has at most 16'],
  ['B02', 'install/bunny.mjs', "storageRegion = 'us-east-1'", "storageRegion = 'eu-central-1'", 'install makes the database in the default regions'],
  ['B03', 'install/api.mjs', ".split(value.replace(/^Bearer /, '')).join('[redacted]')", '', 'a refusal text is shown only when asked'],
  ['B04', 'install/engine.mjs', 'if (!await until(() => store.refuses(access, probe))) return unproven;', 'if (!await store.refuses(access, probe)) return unproven;', 'remove revokes and reads the refusal'],
  ['B05', 'install/engine.mjs', "if (attempt > 1) await sleep(1000);\n      try { if", "try { if", 'remove revokes and reads the refusal'],
  ['B06', 'install/engine.mjs', 'else if (ended) await drop', "else if (true) await drop", 'a database that '],
  ['B08', 'install/engine.mjs', 'response.status === 401 && fromService(response, body) && response.connection;', 'response.status === 401 && response.connection;', 'a rotation is not confirmed by a 401'],
  ['B07', 'install/engine.mjs', 'return response.status === 401 && fromService(response, body) && response.connection;', 'return true;', 'a rotation is not confirmed when the service'],
];

// The quiet wait after a change of the service. The named case of quiet_test.mjs must fail.
const quietMutants = [
  ['Q01', 'install/quiet.mjs', 'QUIET_READS = 20', 'QUIET_READS = 2', 'quiet wait: 30 s with too few'],
  ['Q02', 'install/quiet.mjs', '&& span >= QUIET_MS', '', 'quiet wait: slow reads end good'],
  ['Q03', 'install/quiet.mjs', 'Math.max(at - last, QUIET_GAP_MS)', 'QUIET_GAP_MS', 'quiet wait: slow reads end good'],
  ['Q04', 'install/quiet.mjs', 'QUIET_GAP_MS) : 0;', 'QUIET_GAP_MS) : span;', 'quiet wait: an old reply at 14 s'],
  ['Q05', 'install/quiet.mjs', ' && connections.size >= reads', '', 'quiet wait: reads that share a connection'],
  ['Q06', 'install/quiet.mjs', 'each.every(connection => connection instanceof Socket)', 'each.every(Boolean)', 'quiet wait: only a socket counts'],
  ['Q07', 'install/quiet.mjs', '[await read()].flat()', '[await read()].flat(Infinity)', 'quiet wait: only a socket counts'],
];

// The reader of the quiet wait. The named case of fresh-read_test.mjs must fail.
const freshMutants = [
  ['F01', 'install/quiet.mjs', 'ca, agent: false }', 'ca, agent: undefined }', 'https: each read is on a connection of its own'],
  ['F02', 'install/quiet.mjs', 'fetchImpl === fetch ? freshFetch : fetchImpl', 'fetchImpl', 'the real fetch is read through new connections'],
];

// The write switch of the install command. The named case of write-switch_test.mjs must fail.
const switchMutants = [
  ['W90', 'install/engine.mjs', "if (!fromService(response, body)) return 'unknown';", '', 'cloudflare: a reply that the service did not send'],
  ['W91', 'install/api.mjs', "response.headers.get('x-content-type-options') === 'nosniff' &&", '', 'bunny: a reply that the service did not send'],
  ['W01', 'install/local.mjs', "record.writes = options.writes === 'on';", 'record.writes = false;', 'local: the write switch adds'],
  ['W02', 'install/cloudflare.mjs', 'if (switchOn(settings) !== (record.writes === true)) problems.push', 'if (false) problems.push', 'cloudflare: the deployed service gets the write switch'],
  ['W03', 'install/cloudflare.mjs', 'writes: record.writes === true }', 'writes: false }', 'cloudflare: the deployed service gets the write switch'],
  ['W04', 'hosts/bunny-config.mjs', 'value: writes === true ? WRITES_ON', 'value: writes ? WRITES_ON', 'only true turns the switch on'],
  ['W05', 'install/record.mjs', 'write switch: ${record.writes === true', 'write switch: ${record.writes', 'only true turns the switch on'],
  ['W06', 'install/local.mjs', '(record.writes === true ?', '(record.writes ?', 'only true turns the switch on'],
  ['W07', 'install/record.mjs', "record.writes !== undefined && typeof record.writes !== 'boolean'", 'false', 'local: a write switch in the record'],
  ['W08', 'install/engine.mjs', 'if (options.writes === undefined) await sameSwitch(record);', '', 'cloudflare: a repeat and an upgrade stop'],
  ['W09', 'install/engine.mjs', "await present(record);\n      await sameSwitch(record);", 'await present(record);', 'bunny: a repeat and an upgrade stop'],
  ['W10', 'install/engine.mjs', 'if (record.writes === true) {\n        try', 'if (false) {\n        try', 'bunny: upgrade does not send'],
  ['W11', 'install/engine.mjs', "if (options.writes === 'off' && record", "if (options.writes === 'never' && record", 'cloudflare: --writes off works'],
  ['W12', 'install/engine.mjs', 'if (publish) await provider.publish(record);', 'if (false) await provider.publish(record);', 'bunny: --writes off works'],
  ['W13', 'install/bunny.mjs', 'await set({ name: gate.name, value: WRITES_OFF });', 'if (!writesEnabled(gate.value)) await set(gate);', 'bunny: off is sent before all other'],
  ['W14', 'install/bunny.mjs', 'if (!writesEnabled(gate.value)) return;', 'return;', 'bunny: off is sent before all other'],
  ['W15', 'store.mjs', "AND store_id = ${storeId} AND generation = ${generation} AND phase = 'active')", "AND phase = 'active')", 'bunny: a running service writes nothing'],
  ['W16', 'install/engine.mjs', 'if (publish) await provider.publish(record);', 'if (true) await provider.publish(record);', 'bunny: --writes off over other code'],
  ['W17', 'hosts/cloudflare-config.mjs', 'if (databaseId !== undefined && database.id !== databaseId) refuse();', '', 'cloudflare: a binding to another database'],
  ['W18', 'install/engine.mjs', "for (const problem of problems) out(`not confirmed: ${problem}`);\n    return !stopped ||", 'return !stopped ||', 'cloudflare: --writes off over other code'],
  ['W20', 'hosts/store.mjs', "if (why) throw new Error(why);", '', 'the service store refuses a read of another store'],
  ['W19', 'install/engine.mjs', 'await provider.writesOn(record, draft);', '', 'bunny: off is sent before all other'],
  ['W21', 'install/bunny.mjs', "deployed: record => codeAt(record, 'releases/active'),", "deployed: record => codeAt(record, 'code'),", 'bunny: a publish that takes nothing'],
  ['W22', 'install/engine.mjs', 'if (publish && !await isRecorded(provider.draft)) {', 'if (false) {', 'bunny: a changed draft is not published'],
  ['W23', 'install/engine.mjs', 'published = await isRecorded(provider.deployed);', 'published = true;', 'bunny: a draft that changes between'],
  ['W24', 'install/quiet.mjs', 'QUIET_MS = 30_000', 'QUIET_MS = 2_000', 'cloudflare: an old copy that answers late'],
  ['W92', 'install/quiet.mjs', 'QUIET_GAP_MS = 500', 'QUIET_GAP_MS = 100', 'cloudflare: an old copy that answers late'],
  ['W25', 'install/quiet.mjs', 'row = seen ? row + 1 : 0;', 'row = seen ? row + 1 : row;', 'bunny: an old copy that answers late'],
  ['W93', 'install/engine.mjs', 'const response = await freshImpl(record.origin + SWITCH_PATH', 'const response = await fetchImpl(record.origin + SWITCH_PATH', 'bunny: an old copy that answers late'],
  ['W26', 'install/engine.mjs', "if (published && !live && (publish || !provider.publish)) stopped = !lost && await serves(record, 'off');", 'stopped = !live;', 'cloudflare: a service that goes on taking writes'],
  ['W27', 'install/engine.mjs', "record.writes === true && !await serves(record, 'on')", 'false', 'bunny: a service that does not show'],
  ['W28', 'install/engine.mjs', 'await draft();\n      try {', 'try {', 'bunny: "on" is not sent over a draft'],
  ['W29', 'install/engine.mjs', "if (seen !== (record.writes === true ? 'on' : 'off')) {", 'if (false) {', 'cloudflare: a service that goes on taking writes'],
  ['W30', 'install/engine.mjs', 'if (published && !live', 'if (!live', 'bunny: a draft that changes between'],
  ['W31', 'install/engine.mjs', "if (!publish) out('Only", "out('Only", 'bunny: --writes off says'],
  ['W32', 'install/bunny.mjs', 'await checkDraft();', '', 'bunny: a draft that changes while'],
  ['W33', 'install/engine.mjs', 'await backToOff(record, draft);', '', 'bunny: a last read of the published code that fails'],
  ['W34', 'install/engine.mjs', 'inTime: () => clock() < end, clock', 'clock', 'bunny: the wait for the running service ends'],
  ['W35', 'install/engine.mjs', 'const end = clock() + SWITCH_WAIT_MS;', 'clock = () => Date.parse(now()); const end = clock() + SWITCH_WAIT_MS;', 'bunny: a wall clock that jumps'],
];

// The operator commands. The named case of operator-commands_test.mjs must fail.
const commands = 'install/command.mjs';
const operator = 'install/operator.mjs';
// The private copy of an old store, "manage upgrade" and "manage restore" (#4692). The named case of
// store-copy_test.mjs or store-upgrade_test.mjs must fail.
const copyMutants = [
  ['C01', 'install/store-copy.mjs', 'if (from === 1 || await storeHead(driver) === head) return', 'if (true) return', 'copy: a store that changes while'],
  ['C02', 'install/store-copy.mjs', 'if (!same(digests, await tableDigests(driver))) damaged(\'rows\');', '', 'copy: a file that is not equal'],
  ['C03', 'install/store-copy.mjs', '&& same(digests, await tableDigests(driver)) };', '};', 'copy: a changed row with the same count'],
  ['C04', 'install/store-copy.mjs', 'if (!await privateRoot(folder)) {', 'if (false) {', 'copy: a folder that others can open'],
  ['C05', 'install/store-copy.mjs', '    dropped(entry);\n', '', 'copy: the record names the file before'],
  ['C06', 'install/store-copy.mjs', 'if (!trail.ok) refuse', 'if (false) refuse', 'copy: a store with an audit trail'],
  ['C07', 'install/store-copy.mjs', 'if (sha256(bytes) !== entry.sha256) refuse', 'if (false) refuse', 'copy: only the file that the record names'],
  ['C08', 'install/store-copy.mjs', 'if (!gone(file)) stop(\'is still there\');', '', 'copy: a copy is deleted by the path'],
  ['C10', 'install/store-copy.mjs', "writers: typeof writers === 'string' ? JSON.parse(writers) : writers };", 'writers };', 'copy: a head in the form of D1'],
  ['C11', 'install/store-copy.mjs', "if (!sameHead(await storeHead(copy), source.head)) damaged('head');", '', 'copy: a head in the form of D1'],
  ['C09', 'install/store-copy.mjs', 'for (const { type, sql } of objects) if (type === \'table\') db.exec(sql);', 'for (const { sql } of objects) db.exec(sql);', 'copy: a version 3 store gives one'],
  ['C12', 'install/store-copy.mjs', "if (await schemaDigest(copy) !== await schemaDigest(driver)) damaged('schema');", '', 'copy: a schema that changes after the read'],
  ['C13', 'install/store-copy.mjs', "if (db.prepare('PRAGMA foreign_key_check').all().length) damaged('foreign keys');", '', 'copy: a schema that changes after the read'],
  ['C14', 'install/store-copy.mjs', "if (!await privateRoot(folder)) stop('is in", "if (false) stop('is in", 'copy: a copy is deleted by the path'],
];
const upgradeMutants = [
  ['U01', 'install/store-upgrade.mjs', 'if (options.confirmStoreVersion !== String(SCHEMA_VERSION)) {', 'if (options.confirmStoreVersion === undefined) {', 'local: without the right --confirm-store-version'],
  ['U02', 'install/store-upgrade.mjs', 'if (owner && !isWriter(writer, owner.record)) {', 'if (false) {', 'local: a version 3 store of another install'],
  ['U03', 'install/store-upgrade.mjs', 'if (dropping && !options.dropReservedGrants) {', 'if (false) {', 'local: reserved grants stop the move'],
  ['U04', 'install/store-upgrade.mjs', '  save();\n  return () => {', '  return () => {', 'cloudflare: a move whose reply was lost ends'],
  ['U05', 'install/store-upgrade.mjs', '  await settled();\n  if (!await readsBack(async () => JSON', '  if (!await readsBack(async () => JSON', 'bunny: a move that the provider lost'],
  ['U06', 'install/store-upgrade.mjs', 'if (moved.from !== from) throw new Error(\'another command moved the store\');', '', 'a refused move names one cause'],
  ['U07', 'install/store-upgrade.mjs', '  } catch { return late ?? { code: \'unknown\' }; }', '  } catch { return { code: \'store_altered\' }; }', 'a refused move names one cause'],
  ['U08', 'install/store-upgrade.mjs', '(OLD_DIGESTS[from] ?? rules) !== digest', 'false', 'a refused move names one cause'],
  ['U09', 'install/store-upgrade.mjs', 'await storeHead(driver) !== head) return { code: \'late_write\' };', 'false) return { code: \'late_write\' };', 'a refused move names one cause'],
  ['U10', 'schema.mjs', '  if (from === 1) after.push(...backup.writer ?? []);\n', '', 'local: a version 1 store moves in one batch'],
  ['U47', 'install/store-restore.mjs', 'sameHead(await storeHead(driver), head)', 'await storeHead(driver) === head', 'cloudflare, file: restore gives the rows'],
  ['U11', 'install/store-restore.mjs', 'let state = open ? await leftAs(host.live, copy, entry, record) : \'open\';', 'let state = \'open\';', 'restore: a version 3 bookmark restore that landed'],
  ['U12', 'install/store-restore.mjs', 'const landed = state === \'landed\' && from === \'file\';', 'const landed = false;', 'restore: a version 3 bookmark restore that landed'],
  ['U13', 'install/store-restore.mjs', 'if (toFile && state === \'other\') refuse(', 'if (false) refuse(', 'restore: from bookmark to file, a store'],
  ['U14', 'install/store-restore.mjs', ' && one.digest === two.digest) return', ') return', 'restore: from bookmark to file, a store'],
  ['U15', 'install/store-restore.mjs', 'if (toFile && state === \'unread\') refuse(', 'if (false) refuse(', 'restore: from bookmark to file, a store'],
  ['U16', 'install/store-restore.mjs', 'Object.assign(restore, { from: \'file\', switched: true });\n      save();', 'Object.assign(restore, { from: \'file\', switched: true });', 'restore: from bookmark to file is saved'],
  ['U17', 'install/store-restore.mjs', 'Object.assign(restore, { from: \'file\', switched: true });', 'Object.assign(restore, { switched: true });', 'restore: from bookmark to file is saved'],
  ['U18', 'install/store-restore.mjs', '    await checkedCopy(copy, entry);\n', '', 'restore: from bookmark to file is saved'],
  ['U19', 'install/store-restore.mjs', 'await settled(Boolean(restore.switched));', 'await settled(false);', 'restore: a Time Travel call that lands'],
  ['U20', 'install/store-restore.mjs', 'if (!open && from === \'bookmark\' && !(', 'if (false && !(', 'restore: a bookmark that can be too old'],
  ['U21', 'install/store-restore.mjs', 'const now = error.first && head', 'const now = head', 'restore: a version 3 bookmark restore that landed'],
  ['U22', 'install/store-restore.mjs', 'if (!digest || row?.digest !== digest) return {};', '', 'restore: a live store without the head'],
  ['U23', 'install/store-restore.mjs', 'if (writer && writer.storeId !== record.storeId) refuse(', 'if (false) refuse(', 'restore: a live store of another install'],
  ['U24', 'install/store-restore.mjs', 'if (confirmLostWrites !== String(restore.count)) {', 'if (confirmLostWrites === undefined) {', 'local, file: restore gives the rows'],
  ['U25', 'install/store-restore.mjs', 'Math.max(made, record.generation) + 1', 'Math.max(made, record.generation)', 'bunny, file: restore gives the rows'],
  ['U26', 'install/store-restore.mjs', '    await settled(Boolean(restore.switched));\n    return sameAsCopy(await open(), copy.driver, entry, restore.generation);', '    return true;', 'bunny: a restore that the provider lost'],
  ['U27', 'install/store-restore.mjs', '[...noWriter, ...head ? [headGuard(head)] : late, ...last', '[...noWriter, ...last', 'bunny: a write after the count'],
  ['U28', 'install/store-restore.mjs', 'if (entry.storeId !== record.storeId) refuse(', 'if (false) refuse(', 'local, file: a changed copy file'],
  ['U29', 'install/store-restore.mjs', 'const adds = event === \'operation.submit\' && action === actions.siteAdd;', 'const adds = false;', 'restore: a site add that was sent'],
  ['U30', 'install/store-restore.mjs', 'const word = checks.word(event) ? event : \'(a word of another form)\';', 'const word = event;', 'restore: a lost event with a word of another form'],
  ['U31', 'install/store-rights.mjs', 'value !== \'\' && value.search(HIDDEN) < 0;', 'value !== \'\';', 'restore: a value that a shell'],
  ['U32', 'install/store-restore.mjs', 'db.exec(\'PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE\');\n      await closeStore(sqliteDriver(db), head);', '', 'local: a store that another program holds'],
  ['U33', 'install/store-restore.mjs', '      mergeRights(record, restore.rights);\n      save();', '      mergeRights(record, restore.rights);', 'restore: the list is in the record before'],
  ['U34', 'install/engine.mjs', '  async function restore(options) {\n    return locked(recordPath, async () => {\n      const record = openCurrent() ?? refuse(\'There is no record. Nothing was run.\');\n      if (record.move) refuse(record.restore ? OLD_MOVE : await wayNow(record) ?? UNFINISHED);', '  async function restore(options) {\n    return locked(recordPath, async () => {\n      const record = openCurrent() ?? refuse(\'There is no record. Nothing was run.\');', 'restore: an open store move is refused'],
  ['U35', 'install/engine.mjs', 'if (!await serviceOff(record)) {\n            refuse(\'The record,', 'if (false) {\n            refuse(\'The record,', 'bunny: restore needs writes off'],
  ['U36', 'install/local.mjs', 'for (const file of half) deleteFile(file);', '', 'remove --delete-store also deletes'],
  ['U37', 'install/record.mjs', '  if (record?.restore) refuse(', '  if (false) refuse(', 'local, file: a restore that stops'],
  ['U38', 'install/engine.mjs', '    if (version && version < store.version) refuse(whyOld(record));', '', 'bunny: install and move-store on an older store'],
  ['U39', 'install/engine.mjs', 'if (version !== store.version && !(key === next && version === 0)) refuse(OLD_MOVE);', '', 'bunny: an open move of an older package'],
  ['U40', 'install/local.mjs', '        if (await versionOf(driver) !== SCHEMA_VERSION) refuse(OLD_STORE);', '', 'local: install and move-store on an older store'],
  ['U41', 'install/local.mjs', 'if (existsSync(old) && await versionAt(old) !== SCHEMA_VERSION || ![0, SCHEMA_VERSION].includes(made)) refuse(OLD_MOVE);', '', 'local: an open move of an older package'],
  ['U42', 'install/engine.mjs', 'if (version === 1 && !await serviceOff(record)) {', 'if (false) {', 'bunny: a version 1 store moves only'],
  ['U43', 'install/engine.mjs', "provider.liveWrites(record) && await serves(record, 'off');", 'provider.liveWrites(record);', 'bunny: a version 1 store moves only'],
  ['U44', 'install/engine.mjs', '        entry.bookmark = { id, at: now() };\n', '', 'cloudflare: the bookmark is read after the checked copy'],
  ['U45', 'install/engine.mjs', '        catch { refuse(\'Cloudflare gave no bookmark of the database, so there is no second way back. The store was not changed.\'); }', '        catch { return; }', 'cloudflare: with no bookmark'],
  ['U46', 'install/operator.mjs', '${checks.word(row.action) ? row.action : \'(a word of another form)\'}', '${row.action}', 'list does not print a stored action word'],
  ['U48', 'install/store-restore.mjs', 'const counts = ![\'closed\', \'loaded\', \'landed\', \'done\'].includes(state);', 'const counts = !open;', 'cloudflare, file: an open restore whose store is not closed'],
  ['U49', 'install/store-restore.mjs', '      head = lost?.head ?? null;', '      head = open ? null : lost?.head ?? null;', 'cloudflare, file: an open restore whose store is not closed'],
  ['U51', 'install/store-restore.mjs', 'STATE[left] ?? \'A new read shows that the store is not closed.\'', 'STATE.closed', 'cloudflare, file: an open restore whose store is not closed'],
  ['U52', 'install/store-restore.mjs', 'if (chain.reason) return {};', '', 'restore: with a broken audit chain'],
  ['U53', 'install/store-rights.mjs', '.filter(([key]) => !known || sure(key)', '.filter(([key]) => sure(key)', 'restore: with a broken audit chain'],
  ['U54', 'install/store-rights.mjs', 'revoked_at IS NULL AND expires_at > ${now}', 'expires_at > ${now}', 'cloudflare: restore names each right'],
  ['U55', 'install/store-rights.mjs', 'revoked_at IS NULL AND expires_at > ${now}', 'revoked_at IS NULL', 'restore: a token that ended by its time'],
  ['U56', 'install/store-rights.mjs', "WHERE event = 'passkey.disable' AND", 'WHERE false AND', 'restore: a passkey that is off stays'],
  ['U57', 'install/store-rights.mjs', 'where: "state = \'active\'"', 'where: \'true\'', 'cloudflare: restore names each right'],
  ['U58', 'install/store-rights.mjs', 'where: \'self_confirm = 1\'', 'where: \'true\'', 'cloudflare: restore names each right'],
  ['U59', 'install/store-rights.mjs', '!store.has(key) && (known', '(known', 'cloudflare: restore names each right'],
  ['U60', 'install/store-rights.mjs', ' || !item.maybe) all.set', ') all.set', 'restore: a right that is known to come back'],
  ['U61', 'install/store-rights.mjs', 'new Map((record.openRights ?? []).map(item => [keyOf(item), item]))', 'new Map()', 'restore: a second restore keeps'],
  ['U62', 'install/store-rights.mjs', 'record.openRights.filter(item => now.has(keyOf(item)))', 'record.openRights', 'restore: a second restore keeps'],
  ['U63', 'install/store-rights.mjs', 'if (!record.restore) await settleRights(record, driver);', 'await settleRights(record, driver);', 'cloudflare, file: an open restore whose store is not closed'],
  ['U64', 'install/store-restore.mjs', 'else if (!record.openRights?.length) out(\'The compare', 'else out(\'The compare', 'restore: a second restore keeps'],
  ['U65', 'install/store-rights.mjs', 'if (older && !(site', 'if (!(site', 'restore: a right that is known to come back'],
  ['U66', 'install/store-rights.mjs', 'if (older && !(site === null ? tenantGrants : Object.values(actions)).includes(action)) return null;', '', 'restore: a grant that the upgrade deleted'],
  ['U67', 'install/record.mjs', 'path === defaultRecord(provider) ? \'\'', 'true ? \'\'', 'cloudflare: restore names each right'],
  ['U68', 'install/store-restore.mjs', 'Object.assign(record, { openRights, settledRights });', 'Object.assign(record, { settledRights });', 'bunny: a write after the count'],
  ['U69', 'install/store-rights.mjs', 'AND rowid > ? ORDER BY rowid LIMIT ${PAGE}', 'AND rowid > ? ORDER BY rowid LIMIT 2', 'restore: a token that ended by its time'],
  ['U50', 'install/command.mjs', '    if (writesStore(options)) noOpenRestore(record, recordPath);\n    const add', '    const add', 'local, file: an open restore whose store is not closed'],
  ['U70', 'install/command.mjs', '    if (writesStore(options)) noOpenRestore(record, recordPath);\n    return store.open', '    return store.open', 'cloudflare: a restore that starts after'],
  // A mark in the record ends a move whose reply was lost.
  ['U71', 'install/engine.mjs', 'if (state.version < store.version || record.schemaMove) {', 'if (state.version < store.version) {', 'cloudflare: a move whose reply was lost ends'],
  ['U72', 'install/store-upgrade.mjs', '      await settled();\n', '', 'bunny: a move whose reply was lost ends'],
  ['U73', 'install/store-upgrade.mjs', "item.state = item.copy === copy ? 'done' : 'not done';", "item.state = 'done';", 'a move that is refused leaves no mark'],
  ['U74', 'install/store-upgrade.mjs', 'if (!await readsBack(async () => isWriter(writerIn(await storeHead(driver)), owner.record))) throw notSeen();', '', 'bunny: a move whose reply was lost ends'],
  ['U75', 'install/engine.mjs', 'if (!record.schemaMove) return;', 'return;', 'cloudflare: a move whose reply was lost ends'],
  ['U76', 'install/store-upgrade.mjs', "if (code === 'late_write' || late) { delete entry.bookmark; undo(); }", '', 'a move that is refused leaves no mark'],
  ['U77', 'install/store-restore.mjs', 'atomic([...once(live), ...named(live', 'atomic([...named(live', 'cloudflare: the first load request of an earlier run'],
  ['U78', 'install/store-restore.mjs', 'for (const file of sideFiles(storePath)) unlinkIfThere(file);', '', 'local: a journal that an older store file left'],
  ['U79', 'install/store-restore.mjs', 'for (const file of [path, ...sideFiles(path)]) unlinkIfThere(file);', 'unlinkIfThere(path);', 'local: a journal that an older store file left'],
  ['U80', 'install/store-restore.mjs', 'try { return await sameAsCopy(sqliteDriver(store), copy.driver, entry, restore.generation); } finally { store.close(); }', 'store.close(); return true;', 'local: the restored store is read again'],
  ['U81', 'install/store-restore.mjs', "if (sha256(bytes) !== entry.sha256) throw new Error('the private file changed');", '', 'local: the restored store is read again'],
  ['U82', 'install/store-restore.mjs', 'PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE', 'PRAGMA busy_timeout = 0', 'local: a store that another program has open in WAL mode'],
  ['U83', 'install/store-restore.mjs', 'Math.max(made, record.generation) + 1', 'made + 1', 'restore: a second restore from the oldest copy'],
  ['U84', 'install/store-restore.mjs', 'if (JSON.stringify(one) !== JSON.stringify(other)) return false;', '', 'cloudflare: a load that loses one row'],
  ['U85', 'install/engine.mjs', 'record.writes !== true && !await provider.liveWrites(record) && await serves', 'record.writes !== true && await serves', 'cloudflare: a switch that is on in the settings'],
  ['U86', 'install/store-upgrade.mjs', 'readsBack(async () => JSON.stringify(writerIn(await storeHead(driver))) === JSON.stringify(writer))', 'readsBack(async () => true)', 'a move that reads back with another writer row'],
  ['U87', 'install/store-copy.mjs', "if (typeof node.StatementSync.prototype.columns === 'function') return", 'if (true) return', 'without columns() in node:sqlite'],
  ['U88', 'install/engine.mjs', 'for (const key of [old, next]) {\n          const step', 'for (const key of [old]) {\n          const step', 'cloudflare: a stopped store move with an old store'],
  ['U89', 'install/local.mjs', ' || ![0, SCHEMA_VERSION].includes(made)) refuse(OLD_MOVE);', ') refuse(OLD_MOVE);', 'local: a stopped store move with an old store'],
  ['U90', 'install/local.mjs', '    const files = [path, ...sideFiles(path)], main =', '    for (const entry of record.copies ?? []) await deleteCopy(record, recordPath, entry, out, unlink);\n    const files = [path, ...sideFiles(path)], main =', 'local: remove checks the main store'],
  ['U91', 'install/store-upgrade.mjs', "if (writer && writer.phase !== 'active') refuse(MOVING);", '', 'migrate: a paused store of a move'],
  ['U92', 'install/store-upgrade.mjs', "if (from !== 1 && writerIn(entry.head) && writerIn(entry.head).phase !== 'active') refuse(MOVING);", '', 'a store that is paused while it is copied'],
  ['U93', 'install/store-upgrade.mjs', 'if (await versionOf(driver).catch(() => from) !== from) refuse(', 'if (false) refuse(', 'a store that is paused while it is copied'],
  ['U94', 'install/local.mjs', 'startCommand(record, OLDER_SERVE)', 'startCommand(record)', 'local, file: restore gives the rows'],
  ['U95', 'install/store-upgrade.mjs', 'commandLine(owner.record, owner.path, ', 'commandLine(owner.record, \'other\', ', 'cloudflare: the notice gives a complete command'],
  ['U96', 'install/engine.mjs', 'record.store.setUp || state.writer ? whyOld(record) : HALF_STORE', 'whyOld(record)', 'cloudflare: an older install that stopped'],
  ['U97', 'install/local.mjs', 'if (![2, 3].includes(version) || writerIn(await storeHead(driver))) return;', 'return;', 'local: an older install that stopped'],
  ['U98', 'install/local.mjs', 'if (!record.store.setUp && existsSync(record.storePath) && [1, 2, 3].includes(await versionAt(record.storePath))) refuse(OLD_STORE);', '', 'local: an older store with its writer row'],
  ['U99', 'install/local.mjs', 'The switch in the record is off. ${old}', '${old}', 'local: "install --writes off" on an older store'],
  ['U100', 'install/store-rights.mjs', '(enabled = 1 OR (tenant,', '(enabled = 1 AND (tenant,', 'restore: a passkey that is off stays'],
  ['U101', 'install/store-rights.mjs', 'principal, action, origin]);', 'principal, action]);', 'restore: an enrollment with another admin origin'],
  ['U103', 'install/store-rights.mjs', "if (!right) throw new Error('not the store of the record');", '', 'restore: a store that is not the one of the record'],
  ['U104', 'install/store-rights.mjs', 'found === 1 ? version === 1 :', 'found === 1 ? true :', 'restore: a version 1 store ends an item'],
  ['U105', 'install/local.mjs', 'if (!existsSync(path)) refuse(`The store ${path} is not there. Nothing was changed.`);', '', 'restore: a store that is not the one of the record'],
  ['U106', 'install/store-restore.mjs', 'if (record.openRights) out(NOT_READ);', '', 'restore: a list that cannot be read again'],
  ['U107', 'install/store-restore.mjs', 'mergeWork(record.restored?.again, ', 'mergeWork(', 'restore: the work of an earlier restore'],
  ['U108', 'install/store-restore.mjs', 'open?.again, lost?.again', 'lost?.again', 'restore: the work that can run again stays'],
  ['U109', 'install/store-restore.mjs', 'lost?.others ?? open?.others', 'lost?.others', 'restore: the work that can run again stays'],
  ['U110', 'install/store-restore.mjs', ' ?? record.restored?.others', '', 'restore: the work of an earlier restore'],
  ['U111', 'install/store-rights.mjs', '!(older && off)', 'true', 'restore: a passkey that is off stays'],
  ['U113', 'install/store-restore.mjs', '[...once(objects), ...batch]', 'batch', 'cloudflare: a request with only grants'],
  ['U114', 'install/store-restore.mjs', 'if (left === 0) return;', '', 'cloudflare: a request with only grants'],
  ['U115', 'install/store-restore.mjs', '[headGuard(head)] : late, ', '[headGuard(head)] : [], ', 'cloudflare: a request to close the store'],
  ['U116', 'install/store-restore.mjs', 'if (writer?.generation >= restore.generation) {', 'if (false) {', 'cloudflare: a load that loses one row'],
  ['U117', 'install/store-restore.mjs', " AND generation < ?', [generation, storeId, generation]", "', [generation, storeId]", 'cloudflare: the writer row request of an earlier restore'],
  ['U118', 'install/store-restore.mjs', "entry, restore.generation)) return 'done';", "entry, restore.generation)) return 'loaded';", 'cloudflare: a version 3 restore whose last reply'],
  ['U119', 'install/store-restore.mjs', "? travelled ? 'landed' : 'done' : 'other'", "? travelled ? 'landed' : 'loaded' : 'other'", 'cloudflare: a version 1 restore whose last reply'],
  ['U120', 'install/store-restore.mjs', 'writer.generation > record.generation && writer.generation <= restore.generation', 'writer.generation === restore.generation', 'cloudflare: a load that loses one row'],
  ['U121', 'install/store-restore.mjs', '    record.writes = false;\n    out(`restored', '    out(`restored', 'local: each way to the end of a restore'],
  ['U122', 'install/store-restore.mjs', "item.copy === record.schemaMove?.copy ? 'restored' : 'not done'", "'not done'", 'restore: the mark of a move whose reply was lost'],
  ['U123', 'install/store-restore.mjs', '    delete record.schemaMove;\n', '', 'restore: the mark of a move whose reply was lost'],
  ['U124', 'install/store-restore.mjs', 'if (!done && !await replaceFile', 'if (!await replaceFile', 'local: each way to the end of a restore'],
  ['U125', 'install/store-restore.mjs', 'if (!landed && !done) await closeStore', 'if (!landed) await closeStore', 'cloudflare: a version 3 restore whose last reply'],
  ['U126', 'install/store-restore.mjs', 'if (done) { /* only the wait and the read */ }\n    else if', 'if', 'cloudflare: a version 3 restore whose last reply'],
  ['U127', 'install/store-restore.mjs', "'landed', 'done']", "'landed']", 'cloudflare: a version 3 restore whose last reply'],
  ['U128', 'install/store-upgrade.mjs', 'if (!from && owner?.record.store.setUp) refuse(`${EMPTY_STORE} ${NOTHING}`);', '', 'local: a set up store that is empty'],
  ['U129', 'install/local.mjs', ': !version ? EMPTY_STORE : version', ': version', 'local: a set up store that is empty'],
  ['U130', 'install/local.mjs', '    ownStores([record.storePath]);\n', '', 'local: upgrade does not follow a link'],
  ['U131', 'install/store-upgrade.mjs', 'if (mark) record.schemaMove = mark; else delete', 'delete', 'a move that is refused keeps the mark'],
  ['U132', 'install/engine.mjs', '\'restored\', \'schemaMove\', \'droppedGrants\', \'fence\'];', '\'restored\'];', 'cloudflare: remove keeps and names each copy'],
  ['U133', 'install/store-upgrade.mjs', '  try {\n    const version = await versionOf(driver), digest', '  if (late) return late;\n  try {\n    const version = await versionOf(driver), digest', 'cloudflare: a version 1 store that another command moved'],
  ['U134', 'install/store-upgrade.mjs', 'return late ?? { code: \'unknown\' }', 'return { code: \'unknown\' }', 'version 1: a write after the copy is named'],
  ['U135', 'install/store-upgrade.mjs', 'if (code === \'late_write\' || late) {', 'if (code === \'late_write\') {', 'cloudflare: a version 1 store that another command moved'],
  ['U136', 'install/store-upgrade.mjs', 'owner?.record.provider !== \'cloudflare\' ?', '!owner ?', 'bunny: without the right --confirm-store-version'],
  ['U137', 'install/record.mjs', '  if (record?.restore && record.move) refuse(OLD_MOVE);\n', '', 'cloudflare: a move that an older package started while'],
  ['U138', 'install/engine.mjs', '      if (record.move) refuse(record.restore ? OLD_MOVE : await wayNow(record) ?? UNFINISHED);\n      store.ready', '      if (record.move) refuse(await wayNow(record) ?? UNFINISHED);\n      store.ready', 'cloudflare: a move that an older package started while'],
  ['U139', 'install/operator.mjs', 'record.restore ? restoreLine(record, path)\n  : ', '', 'cloudflare: the advice for a store of another version'],
  ['U140', 'install/command.mjs', 'operate({ command: verb, options, record, recordPath, driver:', 'operate({ command: verb, options, record, driver:', 'cloudflare: the advice for a store of another version'],
  ['U141', 'install/store-restore.mjs', 'if (open && entry.storeId !== record.storeId) {', 'if (false) {', 'local: a restore of the store before a finished move'],
  ['U142', 'install/store-restore.mjs', '...back ? { known: false } : {}, ', '', 'local, file: a store of an earlier generation'],
  ['U143', 'install/store-rights.mjs', '(known || before.has(key))', 'known', 'restore: the list of rights that can come back'],
  ['U144', 'install/store-rights.mjs', '|| sure(key) || before.has(key))', '|| sure(key))', 'local, file: a store of the same generation'],
  ['U145', 'install/store-rights.mjs', '  keepSettled(record, record.openRights.filter(item => !now.has(keyOf(item))));\n', '', 'local, file: a store of an earlier generation'],
  ['U146', 'install/store-rights.mjs', 'if (await wentBack({ record, path, save, driver, out })) return;', '', 'local, file: a store of an earlier generation'],
  ['U147', 'install/engine.mjs', 'if (isBehind(record, state.writer) || state.version === 1 && record.settledRights) {', 'if (false) {', 'bunny, file: a store of an earlier generation'],
  ['U148', 'install/local.mjs', 'if (await wentBack({ record, path: recordPath, save: () => saveRecord(recordPath, record), driver, out })) refuse(WENT_BACK);', '', 'local, file: a store of an earlier generation'],
  ['U149', 'install/store-rights.mjs', 'mergeRights(record, behind ? again : again.map(item => ({ ...item, maybe: true })));', '', 'local, file: a store of an earlier generation'],
  ['U150', 'install/store-rights.mjs', '.filter(({ until }) => !(until <= Date.now()))', '', 'restore: the rights that are settled stay'],
  ['U151', 'install/store-rights.mjs', '  put(record, \'settledRights\', [...all.values()]);', '  put(record, \'settledRights\', record.copies?.length ? [...all.values()] : []);', 'restore: the rights that are settled stay'],
  ['U152', 'install/store-restore.mjs', 'if (state === \'unread\') state = await leftAs(host.live, copy, entry, record);', '', 'bunny, file: a restore that stopped keeps'],
  ['U153', 'install/store-copy.mjs', 'copy: last ?? good.at(-1)', 'copy: good.at(-1)', 'restore: a store that went back names'],
  ['U155', 'install/store-rights.mjs', 'writer.generation < record.generation;', 'writer.generation !== record.generation;', 'restore: the list of rights that can come back'],
  ['U156', 'install/store-rights.mjs', 'if (record.restore || !behind &&', 'if (!behind &&', 'restore: a store that went back names'],
  ['U158', 'install/store-restore.mjs', 'lost?.store, known, record.settledRights)', 'lost?.store, known)', 'local, file: a store of the same generation'],
  ['U159', 'install/store-restore.mjs', 'driver.atomic([...noWriter, ', 'driver.atomic([', 'cloudflare: a version 1 copy over a version 1 store: a request to close it'],
  ['U160', 'install/store-restore.mjs', "last.includes('writer_authority') ? []", "last.length ? []", 'bunny: a version 1 copy over a version 1 store: a request to close it'],
  ['U161', 'fixtures/fake-providers.mjs', "if (db.isTransaction) db.exec('ROLLBACK');", '', 'bunny: the fake server ends a transaction'],
  ['U162', 'install/store-rights.mjs', "safe(value) && !value.startsWith('--')", 'safe(value)', 'restore: a value that "pagefeather manage" reads'],
  ['U163', 'install/store-rights.mjs', '(plain(id) || isPasskeyId(id))', 'plain(id)', 'restore: a value that "pagefeather manage" reads'],
  ['U164', 'install/store-rights.mjs', '(plain(id) || isPasskeyId(id))', 'safe(id)', 'restore: a value that "pagefeather manage" reads'],
  ['U165', 'install/store-copy.mjs', 'if (!await privateRoot(folder) || (lstatSync(folder).mode & 0o777) !== 0o700) {', 'if (false) {', 'restore: a folder of copies that is a link'],
  ['U166', 'install/store-copy.mjs', ' || (lstatSync(folder).mode & 0o777) !== 0o700', '', 'restore: a folder of copies with mode'],
  ['U167', 'install/engine.mjs', 'record.copies?.length ? EMPTY_STORE : ', '', 'cloudflare: "upgrade" of a set up store that is empty, with a copy'],
  ['U168', 'install/engine.mjs', 'record.copies?.length ? EMPTY_STORE : ', 'true ? EMPTY_STORE : ', 'cloudflare: "upgrade" of a set up store that is empty with no copy'],
  ['U169', 'install/engine.mjs', ' || state.version === 1 && record.settledRights', '', 'cloudflare: a version 1 store that went back is not moved'],
  ['U170', 'install/store-rights.mjs', '!behind && (writer || !version || !record.settledRights)', '!behind', 'local: a version 1 store that went back is not moved'],
  ['U171', 'install/store-rights.mjs', 'if (!behind && !again.length) return false;', '', 'local: a version 1 store that went back is not moved'],
  ['U172', 'install/store-rights.mjs', 'again.map(item => ({ ...item, maybe: true }))', 'again', 'local: a version 1 store that went back is not moved'],
  ['U173', 'install/store-restore.mjs', 'if (entry.from === 1) refuse(', 'if (false) refuse(', 'cloudflare: a version 1 copy is not put back from its bookmark'],
  ['U174', 'install/store-restore.mjs', 'if (!await host.ownCode()) refuse(', 'if (false) refuse(', 'cloudflare: while the service of an older package'],
  ['U175', 'install/engine.mjs', 'return true; } catch { return false; }', 'return true; } catch { return true; }', 'cloudflare: while the service of an older package'],
  ['U180', 'install/store-rights.mjs', 'put(record, \'openRights\', (record.openRights ?? []).map(asRead(now)));', '', 'restore: a passkey that is off in a store'],
  ['U181', 'install/store-copy.mjs', 'last ?? good.at(-1)', 'last', 'restore: a store that went back names the newest'],
  ['U182', 'install/store-copy.mjs', 'sha256 && storeId === record.storeId', 'sha256', 'restore: a store that went back names the newest'],
  ['U183', 'install/store-copy.mjs', '}) => sha256 && storeId', '}) => storeId', 'restore: a store that went back names the newest'],
  ['U184', 'install/store-copy.mjs', 'older: !last', 'older: false', 'restore: a store that went back names the newest'],
  ['U185', 'install/store-rights.mjs', ' && (!record.store.setUp || record.store.revoked)', '', 'cloudflare: a store from before a cancelled store move'],
  ['U186', 'install/store-rights.mjs', '(!record.store.setUp || record.store.revoked)', '!record.store.setUp', 'cloudflare: a store from before a cancelled store move'],
  ['U187', 'install/store-rights.mjs', 'record.provider === \'local\'\n', 'false\n', 'local: a store from before a cancelled store move'],
  ['U188', 'install/store-rights.mjs', 'record.openRights ? NOT_READ : \'The store was not read, so it is not known if it went back to an earlier state.\'', 'NOT_READ', 'cloudflare: a store from before a cancelled store move'],
  ['U189', 'install/store-copy.mjs', 'if (gone(folder)) refuse(', 'if (false) refuse(', 'restore: a folder of copies that is not there'],
  ['U190', 'install/engine.mjs', 'if (state.version > 1 && !state.writer && record.store.setUp) refuse(`${noWriterRow(record, recordPath)} Nothing was changed.`);', '', 'cloudflare: a version 3 store with no writer row'],
  ['U191', 'install/store-upgrade.mjs', 'if (owner && !writer) refuse(`${noWriterRow(owner.record, owner.path)} Nothing was changed.`);', '', 'local: a version 3 store with no writer row'],
  ['U192', 'install/engine.mjs', '\'openRights\', \'settledRights\',', '\'openRights\',', 'cloudflare: remove keeps and names each copy'],
  ['U193', 'install/store-rights.mjs', 'kind === \'enrollment\' ? `suspend ${at}`', 'kind === \'enrollment\' ? `resume ${at}`', 'restore: an enrollment with another admin origin'],
  ['U194', 'install/store-rights.mjs', 'if (items.some(({ kind }) => kind === \'enrollment\')) out(', 'if (false) out(', 'restore: an enrollment with another admin origin'],
  ['U195', 'install/store-restore.mjs', 'if (known) origins =', 'if (lost?.store) origins =', 'local: with an unknown count no admin origin'],
  ['U196', 'install/store-restore.mjs', ' && item.origin !== row.origin;', ';', 'restore: a store of the same generation that has'],
  ['U197', 'install/store-rights.mjs', ' && !open.has(keyOf(item)));', ');', 'restore: a right is in one of the two lists'],
  ['U198', 'install/store-rights.mjs', '  put(record, \'settledRights\', (record.settledRights ?? []).filter(item => !all.has(keyOf(item))));\n', '', 'restore: a right is in one of the two lists'],
  ['U199', 'install/store-restore.mjs', 'Object.assign(record, { openRights, settledRights });', 'Object.assign(record, { openRights });', 'restore: a right is in one of the two lists'],
  ['U200', 'install/engine.mjs', 'if (!unproven) Object.assign(record, { storeId: randomUUID(), generation: 1 });', 'if (!unproven);', 'cloudflare: "remove --delete-store" and "install" start again'],
  ['U201', 'install/engine.mjs', '{ storeId: randomUUID(), generation: 1 }', '{ generation: 1 }', 'cloudflare: "remove --delete-store" and "install" start again'],
  ['U202', 'install/engine.mjs', 'if (!unproven) Object.assign(record, { storeId: randomUUID(), generation: 1 });\n        else', 'Object.assign(record, { storeId: randomUUID(), generation: 1 });\n        if (unproven)', 'cloudflare: a database whose delete was not proven'],
  ['U203', 'install/store-ops.mjs', 'if (!state.writer) {', 'if (false) {', 'cloudflare: a database whose delete was not proven'],
  ['U204', 'install/store-copy.mjs', 'local = record.provider === \'local\';', 'local = false;', 'local: a version 3 store with no writer row and no copy'],
  ['U205', 'install/store-copy.mjs', '...sideFiles(record.storePath), path]', 'path]', 'local: a version 3 store with no writer row and no copy'],
  ['U206', 'install/store-rights.mjs', 'if (version > 1) out(noWriterRow(record, path));', 'if (false) {}', 'local: a version 3 store with no writer row and no copy'],
  ['U112', 'install/store-rights.mjs', 'row.off ? { ...rest, off: true } : rest', 'rest', 'restore: a passkey that is off stays'],
];
// Each state that "remove" leaves (#4692). A test walks every content of the store for one way that the command ends.
const removeMutants = [
  ['U207', 'install/engine.mjs', '        for (const item of OF_STORE) delete record[item];', '', 'cloudflare: the lists of a restore leave the record in the save'],
  ['U211', 'install/engine.mjs', "if (options.from !== 'file') refuse(", 'if (false) refuse(', 'cloudflare: with a deleted service, a restore takes only the file'],
  ['U212', 'install/engine.mjs', 'if (there) refuse(`${there} Nothing', 'if (false) refuse(`${there} Nothing', 'bunny: with a deleted service, a restore takes only the file'],
  ['U216', 'install/engine.mjs', '          await notOld(record);\n        } catch', '        } catch', 'bunny: an older store with no service names the version'],
  ['U217', 'install/engine.mjs', 'catch (error) { if (error.exitCode === 2) throw error; }\n        refuse(', 'catch (error) { throw error; }\n        refuse(', 'bunny: an older store with no service names the version'],
  ['U220', 'install/record.mjs', 'release && !restored &&', 'release &&', 'cloudflare: an older store with no service names the version'],
  ['U222', 'install/engine.mjs', "out(deleted ? 'After that work", "out(false ? 'After that work", 'bunny: with a deleted service, a restore takes only the file'],
  ['U215', 'install/engine.mjs', "else lines.push('With the database,", "else void ('With the database,", 'bunny: a database that you accept as deleted takes its lists'],
  ['U225', 'install/engine.mjs', 'const lost = key === \'pullzone\' && dropOrigin(record);', 'const lost = null;', 'bunny: after "remove", "install" takes the host name'],
  ['U226', 'install/engine.mjs', '    if (line) { save(record); out(line); dropped = true; }\n', '', 'bunny: an older store with an old host name'],
  ['U227', 'install/engine.mjs', 'record.origin = record.hostAccepted = null;', 'record.origin = null;', 'bunny: after "remove --delete-store", "install" takes the host name'],
  ['U228', 'install/record.mjs', ' && pullzone.name === zone)', ')', 'bunny: a record of an earlier package with the host name'],
  ['U229', 'install/record.mjs', 'new RegExp(`^https://(${name}-[a-z0-9]{1,16})\\\\.b-cdn\\\\.net$`)', 'new RegExp(\'^https://(.*)\\\\.b-cdn\\\\.net$\')', 'bunny: a record of an earlier package with the host name'],
  ['U230', 'install/record.mjs', 'return Boolean(zone) && !(', 'return Boolean(origin) && !(', 'bunny: a host name of your own stays in the record'],
  ['U231', 'install/engine.mjs', 'if (lost) bad(`origin:', 'if (false) bad(`origin:', 'bunny: a record of an earlier package with the host name'],
  ['U232', 'install/engine.mjs', 'if (lost) lines.push(lost);', '', 'bunny: remove says which host name went'],
  ['U233', 'install/engine.mjs', 'Boolean(record.origin) && needed.every(', 'needed.every(', 'bunny: a store that the older package removed the service of'],
  // An open move with no complete service, and a delete that stopped.
  ['U234', 'install/engine.mjs', "const open = stores.some(({ state }) => ['created', 'sent'].includes(state));", 'const open = false;', 'cloudflare: remove --delete-store whose database delete fails keeps the move'],
  ['U235', 'install/move-store.mjs', 'host: record.move.host ?? new URL', 'host: new URL', 'bunny: a move that stopped, then remove and install, takes writes again'],
  ['U236', 'install/engine.mjs', ' && (record.restore || !wayOut(record))) refuse(', ') refuse(', 'cloudflare: a move that stopped, then remove and install, takes writes again'],
  ['U237', 'install/engine.mjs', '        if (way) refuse(way);\n', '', 'bunny: a move that stopped, then remove and install, takes writes again'],
  ['U238', 'install/store-restore.mjs', '    delete record.store.deleting;\n', '', 'local: a restore after a delete that stopped'],
  ['U239', 'install/local.mjs', 'record.copies?.length && !record.move ? ', 'false ? ', 'local: a restore after a delete that stopped'],
  ['U240', 'install/local.mjs', 'out(main ? `removed:', 'out(true ? `removed:', 'local: a delete that ends with no store'],
  ['U241', 'install/engine.mjs', '} else if (lost) {', '} else if (false) {', 'bunny: install --writes off with a deleted pull zone'],
  ['U247', 'install/engine.mjs', '    if (stopped) out(SWITCH_DELAY);', '    if (lost) return 3;\n    if (stopped) out(SWITCH_DELAY);', 'bunny: install --writes off with a deleted pull zone'],
  ['U248', 'install/move-store.mjs', "move.cancelling ? '", "false ? '", 'cloudflare: a move that stopped, then remove and install, takes writes again'],
  ['U249', 'install/store-upgrade.mjs', 'delete entry.bookmark; undo()', 'undo()', 'cloudflare: the bookmark of an upgrade that was refused'],
  ['U250', 'install/store-restore.mjs', "' If this comes again,", "'' && ' If this comes again,", 'cloudflare: the bookmark of an upgrade that was refused'],
  ['U251', 'install/store-copy.mjs', 'if (gone(folder)) return [];', "if (gone(folder)) return [];\n  if (folder !== dirname(entry.path)) stop('is in another folder');", 'local: the folder of the record is'],
  ['U252', 'install/local.mjs', 'for (const entry of record.copies ?? []) await checkCopy(recordPath, entry);', '', 'local: no delete starts'],
  ['U253', 'install/engine.mjs', 'if (options.deleteStore) for (const entry of record.copies ?? []) await checkCopy(recordPath, entry);', '', 'cloudflare: no delete starts'],
  ['U242', 'install/engine.mjs', 'record.origin && !lost) hostText', 'record.origin) hostText', 'bunny: a lost host name gets no advice'],
  ['U243', 'install/record.mjs', '!record?.origin || lostOrigin(record)', '!record?.origin', 'bunny: a lost host name gets no advice'],
  ['U244', 'install/engine.mjs', 'if (dropped || changed) error.message', 'if (false) error.message', 'bunny: a refusal after the old host name was dropped'],
  ['U245', 'install/move-store.mjs', "target.way?.(record) ?? 'The", "'The", 'bunny: a move that stopped, then remove and install, takes writes again'],
  ['U246', 'install/engine.mjs', 'refuse(await wayNow(record) ?? UNFINISHED);\n      installFirst', 'refuse(UNFINISHED);\n      installFirst', 'cloudflare: a move that stopped, then remove and install, takes writes again'],
  ['U255', 'install/move-store.mjs', 'if (record.move.schema === SCHEMA_VERSION) return null;', 'return null;', 'cloudflare: a plain remove keeps a move of the older package'],
  ['U256', 'install/engine.mjs', 'const open = stores.some(', 'const open = stores.every(', 'cloudflare: a new database that you gave up'],
  ['U257', 'install/engine.mjs', "        if (stays) {", '        if (false) {', 'cloudflare: remove --delete-store whose database delete fails keeps the move'],
  ['U258', 'install/engine.mjs', '=> deleteStore ? `Run:', '=> false ? `Run:', 'bunny: remove --delete-store whose database delete fails keeps the move'],
  ['U259', 'install/move-store.mjs', "if (record.steps?.database?.state === 'deleted') {", 'if (false) {', 'cloudflare: remove --delete-store whose database delete fails keeps the move'],
  ['U260', 'install/engine.mjs', '${said && `', "${'' && `", 'cloudflare: a database that you accept as deleted'],
  ['U261', 'install/move-store.mjs', "(lost('pullzone') || record.steps", '(false || record.steps', 'bunny: a plain remove keeps a move of the older package'],
  ['U262', 'install/move-store.mjs', "lost('script') || lost('pullzone') ?", 'false ?', 'cloudflare: a plain remove keeps a move of the older package'],
  ['U263', 'install/engine.mjs', "writer.phase === 'active' && sameTurn ? ''", "true ? ''", 'cloudflare: status is never 0 for a store'],
  ['U264', 'install/local.mjs', 'if (record.move) out(keptMove(', 'if (false) out(keptMove(', 'local: a plain remove keeps a move of the older package'],
  ['U265', 'install/local.mjs', 'there: (await checkOther(other)).includes(other.path)', 'there: true', 'local: a new store of a move that is not this one'],
  ['U266', 'install/local.mjs', 'const done = [];', 'const done = [];\n    delete record.move;\n    dropSnapshot(recordPath);', 'local: remove --delete-store that stops keeps the move'],
  ['U267', 'install/move-store.mjs', 'if ((await storeObjects(copy.driver)).length) {', 'if (true) {', 'cloudflare: a new database with no table'],
  ['U268', 'install/move-store.mjs', 'if ((await storeObjects(copy.driver)).length) {', 'if ((await storeObjects(copy.driver).catch(() => [])).length) {', 'bunny: a new database that is not read'],
  ['U269', 'install/record.mjs', 'join(copiesFolder(recordPath), copyName(entry))', 'entry.path', 'cloudflare: the folder of the record is'],
  ['U270', 'install/store-copy.mjs', 'out(files.includes(path) ?', 'out(true ?', 'bunny: a copy that is not there'],
  ['U271', 'install/record.mjs', 'if (entry && !gone(copyPath(path, entry))) return null;', 'if (entry) return null;', 'cloudflare: an open restore whose copy file'],
  ['U272', 'install/store-restore.mjs', 'if (lost) refuse(', 'if (false) refuse(', 'bunny: an open restore whose copy file'],
  ['U273', 'install/store-copy.mjs', 'done.push(file);', '', 'local: a file of a restore that cannot be deleted'],
  ['U274', 'install/local.mjs', 'if (!record.store.deleting || writerIn(await storeHead(driver))?.storeId !== record.storeId) return;', 'return;', 'local: the right store ends the mark'],
  ['U275', 'install/local.mjs', 'if (!record.store.deleting || writerIn(await storeHead(driver))?.storeId !== record.storeId) return;', 'if (!record.store.deleting) return;', 'local: the right store ends the mark'],
  ['U276', 'install/move-store.mjs', "?.state === 'abandoned' ? 'given", "?.state === '' ? 'given", 'cloudflare: a new database that you gave up, and a retired'],
  ['U277', 'install/command.mjs', 'record.restore && restoreLine(record, recordPath), record.move', 'false, record.move', 'local: an open restore whose copy file'],
  ['U278', 'install/local.mjs', 'record.copies?.length && !record.move ?', 'record.copies?.length ?', 'local: a lost store file and an open move'],
  ['U279', 'install/local.mjs', 'if (record?.store.setUp && !existsSync(record.storePath)) refuse(noStore(record));', '', 'local: a lost store file and an open move'],
];
// The mutants whose named test is in store-remove-states_test.mjs.
const removeStateMutants = [
  ['U209', 'install/engine.mjs', "|| left === 'none' && !deleted) refuse(", "|| left === 'none') refuse(", 'cloudflare: remove, database is kept'],
  ['U210', 'install/engine.mjs', "      if (left === 'part') refuse(PART_LEFT);\n", '', 'cloudflare: remove, a part stays'],
  ['U213', 'install/record.mjs', "${partGone(record) || ", '${', 'cloudflare: remove, database is kept'],
  ['U214', 'install/engine.mjs', 'record => canUpgrade(record) ? OLD_SCHEMA', 'record => true ? OLD_SCHEMA', 'cloudflare: remove, database is kept'],
  ['U223', 'install/local.mjs', 'for (const entry of [...record.copies ?? []]) await deleteCopy(record, recordPath, entry, out, { unlink, done });', '', 'local: remove, stops at a copy'],
  ['U224', 'install/local.mjs', "' A delete did not end. Run", "'' && ' A delete did not end. Run", 'local: remove, stops at the record'],
];
// The mutants whose named test is in store-remove-gone_test.mjs.
const removeGoneMutants = [
  ['U208', 'install/engine.mjs', "const keep = !options.deleteStore || record.steps.database?.state === 'created';", 'const keep = !options.deleteStore;', 'bunny: remove, token stays'],
  ['U218', 'install/engine.mjs', 'if (canUpgrade(record)) refuse(`An', 'if (true) refuse(`An', 'bunny: remove, database is kept'],
  ['U219', 'install/engine.mjs', 'record => canUpgrade(record) ? STALE_TOKEN :', 'record => true ? STALE_TOKEN :', 'bunny: remove, token stays'],
  ['U280', 'install/engine.mjs', "step.deleteSent === undefined ? 'The record", "false ? 'The record", 'cloudflare: the script is gone after another hand'],
  ['U281', 'install/engine.mjs', "Run \"remove\", and then \"install\".`;", "`;", 'bunny: the pullzone is gone after a cut-off remove'],
  ['U282', 'install/engine.mjs', "['database', 'script', 'pullzone', 'domain']", "['database', 'script', 'pullzone']", 'cloudflare: the domain is gone after another hand'],
  ['U283', 'install/engine.mjs', '`. To have a service, run "install".$', '`$', 'cloudflare: the script is gone after another hand'],
  ['U284', 'install/engine.mjs', 'if (accepted && said.length) {', 'if (false) {', 'bunny: the script is gone after another hand'],
  ['U285', 'install/engine.mjs', 'if (accepted && store.length) {', 'if (false) {', 'bunny: the pullzone is gone after another hand'],
  ['U286', 'install/engine.mjs', "    allMade(record, needed);\n", '', 'bunny: install refuses a part of a service'],
  ['U287', 'install/engine.mjs', 'canMakeAll(record);', 'false && canMakeAll(record);', 'bunny: install refuses a part of a service'],
  // #4801 and #4750: a store of the record is gone.
  ['U346', 'install/engine.mjs', 'if (onWord && !options.deleteStore) return fail', 'if (false) return fail', 'cloudflare: a kept store that is seen again after the check'],
  ['U347', 'install/engine.mjs', '!(options.deleteStore && accept.has(\'database\')) && !await provider.kinds.database.read(active.id)', 'false && !await provider.kinds.database.read(active.id)', 'bunny: a key that sees no database proves nothing'],
  ['U348', 'install/engine.mjs', 'if (!options.deleteStore && isNewStore(record, kind) && !blocksOlder(record, kind)) {', 'if (false) {', 'cloudflare: your word is not taken for the new store'],
  ['U349', 'install/engine.mjs', 'The service does not use this store. If it is gone, run "remove ${word}".', 'The service does not use this store. If it is gone, run "remove --delete-store ${word}".', 'cloudflare: a second move is open and the store of the first one is gone'],
  ['U350', 'install/engine.mjs', 'return record.steps[key]?.state === \'deleted\' ? null : endCredential(record, key);', 'return endCredential(record, key);', 'bunny: the old store of an almost finished move is gone'],
  ['U351', 'install/engine.mjs', '          if (ends) delete record.move;\n', '', 'cloudflare: the old store of a move of the older package is gone'],
  ['U352', 'install/engine.mjs', 'if (!ACCEPTABLE.includes(kindOf(kind)) || step?.state', 'if (!ACCEPTABLE.includes(kind) || step?.state', 'cloudflare: a kept store that is gone: the printed commands end it'],
  ['U353', 'install/engine.mjs', 'const lostStore = [...absent].some(key => kindOf(key) === \'database\');', 'const lostStore = absent.has(\'database\') || absent.has(record.move?.key);', 'bunny: a second move is open and the store of the first one is gone'],
  ['U354', 'install/engine.mjs', 'if (steps.database?.state !== \'created\') return `${why}If it is gone', 'if (false) return `${why}If it is gone', 'cloudflare: remove --delete-store of a move took the store of the service'],
  ['U355', 'install/engine.mjs', '      if (onWord && !options.deleteStore) record.steps[key] = step;\n', '', 'cloudflare: the word for a move of the older package whose save fails'],
  ['U356', 'install/engine.mjs', 'if (absent.has(key) && (!options.deleteStore || stays)) {', 'if (absent.has(key) && !options.deleteStore) {', 'cloudflare: remove --delete-store keeps an old store that is there'],
  ['U357', 'install/engine.mjs', 'const canInstall = !absent.size,', 'const canInstall = true,', 'cloudflare: status names no "install" while something'],
  ['U358', 'install/engine.mjs', 'if (absent.has(\'database\') && !(options.deleteStore && ended)) await notThere(\'database\');\n        else if', 'if', 'cloudflare: remove never says that an absent store is kept'],
  ['U359', 'install/engine.mjs', 'if (why && why !== \'name\') {', 'if (false) {', 'bunny: the script is gone: install says that as its reason'],
  ['U360', 'install/engine.mjs', 'other ? `${other}Then give', 'false ? `${other}Then give', 'bunny: a second script with the same name: the text names the dashboard'],
  ['U361', 'install/engine.mjs', 'let again = onWord ?', 'let again = false ?', 'bunny: a kept store under your word'],
  ['U362', 'install/engine.mjs', '!(options.deleteStore && accept.has(\'database\')) && !await', '!accept.has(\'database\') && !await', 'cloudflare: a key that sees no database proves nothing'],
  ['U363', 'install/engine.mjs', ': seen.writer?.storeId !== record.storeId', ': false', 'bunny: your word ends a move of the older package only for its old store'],
  ['U364', 'install/engine.mjs', 'record.move?.key === key && !isNewStore(record, key) && record.steps.database?.state === \'created\' && Boolean(', 'record.move && !isNewStore(record, key) && record.steps.database?.state === \'created\' && Boolean(', 'cloudflare: your word ends a move of the older package only for its old store'],
  ['U365', 'install/engine.mjs', 'record.move?.key === key && !isNewStore(record, key) && record.steps.database?.state === \'created\' && Boolean(', 'record.move?.key === key && !isNewStore(record, key) && Boolean(', 'cloudflare: remove --delete-store of a move took the store of the service'],
  ['U366', 'install/engine.mjs', '          dropSnapshot(recordPath);\n          out(\'The store move of the older', '          out(\'The store move of the older', 'cloudflare: your word ends a move of the older package only for its old store'],
  ['U367', 'install/engine.mjs', 'stays ||= record', 'stays = record', 'cloudflare: your word for two kept stores in one command'],
  ['U368', 'install/engine.mjs', 'if (!options.deleteStore && isNewStore(record, kind) && !blocksOlder(record, kind)) {', 'if (isNewStore(record, kind)) {', 'cloudflare: remove --delete-store takes your word for the new store'],
  ['U369', 'install/engine.mjs', 'canInstall && !record.move ? problem : noInstall(problem)', '!record.move ? problem : noInstall(problem)', 'cloudflare: status names no "install" while something'],
  ['U370', 'install/engine.mjs', 'store.some(([kind]) => absent.has(kind)) ? \'\' : \', which is kept\'', '\', which is kept\'', 'bunny: the pull zone and the store are gone'],
  // Another database with the name of the new store (#4829), and a move of the older package with no service (#4830).
  ['U377', 'install/engine.mjs', 'step, undefined, await otherStore(kind, step))', 'step)', 'cloudflare: the new store of a move is gone and another database has its name'],
  ['U378', 'install/engine.mjs', 'absent, await otherStore(kind, step))', 'absent)', 'cloudflare: the new store of a move is gone and another database has its name'],
  ['U379', 'install/engine.mjs', 'absent, await otherStore(key, record.steps[key]))', 'absent)', 'cloudflare: your word for the new store of a move of the older package'],
  ['U380', 'install/engine.mjs', 'if (blocksOlder(record, key)) return', 'if (false) return', 'cloudflare: a move of the older package has no service and no new store'],
  ['U381', 'install/engine.mjs', 'isNewStore(record, kind) && !blocksOlder(record, kind)) {', 'isNewStore(record, kind)) {', 'cloudflare: a move of the older package has no service and no new store'],
  ['U382', 'install/engine.mjs', 'key && !isNewStore(record, key) && record.steps', 'key && record.steps', 'cloudflare: your word for the new store of a move of the older package'],
  ['U383', 'install/engine.mjs', "(record.steps[kind]?.state ?? 'deleted') === 'deleted'", 'true', 'cloudflare: your word for the new store of a move of the older package'],
  ['U384', 'install/engine.mjs', " === 'created' && Boolean(notOurMove(record, recordPath)) &&\n", " === 'created' &&\n", 'cloudflare: your word for the new store of a move of the older package'],
  ['U385', 'install/engine.mjs', '(ends || blocksOlder(record, kind))', 'ends', 'cloudflare: your word for the new store of a move of the older package'],
  ['U386', 'install/engine.mjs', '${ends ? `The snapshot', '${true ? `The snapshot', 'cloudflare: your word for the new store of a move of the older package'],
  ['U387', 'install/engine.mjs', 'if (!blocksOlder(record, key) || await', 'if (true || await', 'cloudflare: your word for the new store of a move of the older package'],
  ['U388', 'install/engine.mjs', 'if (gone) {', 'if (false) {', 'cloudflare: your word for the new store of a move of the older package'],
  ['U389', 'install/engine.mjs', 'absent.has(record.move.key) && blocksOlder(record, record.move.key) ?', 'false ?', 'cloudflare: a move of the older package has no service and no new store'],
  ['U390', 'install/move-store.mjs', " || record.steps?.[record.move.key]?.state === 'deleted')", ')', 'cloudflare: your word for the new store of a move of the older package'],
  ['U391', 'install/engine.mjs', "isNewStore(record, key) && record.steps[key]?.state === 'created' &&", 'isNewStore(record, key) &&', 'cloudflare: your word for the new store of a move of the older package'],
  // The id of the other database is masked, and a retired old store takes no word (#4829, #4830).
  ['U392', 'install/engine.mjs', '.map(item => shown(item.id))', '.map(item => quoted(String(item.id)))', 'cloudflare: the id of another database with the name of the new store'],
  ['U393', 'install/engine.mjs', 'The record holds id ${shown(step.id)}', 'The record holds id ${quoted(String(step.id))}', 'cloudflare: the id of another database with the name of the new store'],
  ['U394', 'install/engine.mjs', 'if (!ends && retired) refuse(', 'if (false) refuse(', 'cloudflare: a move of the older package whose old store is retired'],
  ['U395', 'install/engine.mjs', 'if (!retired) refuse(gone', 'if (true) refuse(gone', 'cloudflare: a move of the older package whose old store is retired'],
  ['U396', 'install/engine.mjs', 'seen?.event === \'writer.moved\' }', 'Boolean(seen) }', 'cloudflare: a move of the older package has no service and no new store'],
  ['U397', 'install/engine.mjs', 'if (await isGone(\'database\', step).catch(() => false)) refuse(`The move did', 'if (true) refuse(`The move did', 'cloudflare: a move of the older package whose old store is retired'],
  ['U398', 'install/engine.mjs', '${back ? `If the new one', '${true ? `If the new one', 'cloudflare: a move of the older package whose old store is retired'],
  ['U399', 'install/engine.mjs', '      way: wayNow,', '      way: wayOut,', 'cloudflare: a move of the older package whose old store is retired'],
  ['U417', 'install/engine.mjs', 'step) => kindOf(key) === \'database\' ? twins', 'step) => true ? twins', 'cloudflare: the script is gone: status does not name the store'],
  ['U400', 'install/engine.mjs', 'if (why) refuse(`The new store of the move', 'if (false) refuse(`The new store of the move', 'cloudflare: a move of the older package whose old store is retired'],
];
// A create of the service that is not known, and the word of the owner that it was not made (#4749).
const fenceMutants = [
  ['U290', 'install/engine.mjs', '    if (record.move) refuse(`${kind} was not ${undone}', '    if (false) refuse(`${kind} was not ${undone}', 'cloudflare: an open move (planned)'],
  ['U291', 'install/engine.mjs', 'Boolean(record.move.pointed || options.cancel)', 'false', 'bunny: an open move (retired)'],
  ['U292', 'install/engine.mjs', 'Boolean(record.move.pointed || options.cancel)', 'true', 'cloudflare: an open move (staged)'],
  ['U293', 'install/engine.mjs', "record.move.pointed ? '\"move-store\"' : '\"move-store --cancel\"'}: it ends", "record.move.pointed ? '\"move-store --cancel\"' : '\"move-store --cancel\"'}: it ends", 'cloudflare: an open move (pointed)'],
  ['U294', 'install/move-store.mjs', 'const problems = unserved ? [] : await', 'const problems = await', 'cloudflare: an open move (pointed)'],
  ['U295', 'install/move-store.mjs', 'const problems = unserved || same', 'const problems = same', 'bunny: an open move (paused)'],
  ['U296', 'install/give-up.mjs', 'if (there.length) {', 'if (false) {', 'cloudflare: a service that is there is not given up'],
  ['U297', 'install/give-up.mjs', 'catch { no(`The provider did not say', 'catch { items = []; if (!items) no(`The provider did not say', 'bunny: a name that was not read is not given up'],
  ['U298', 'install/give-up.mjs', '      save(record);\n    }\n    let sent', '    }\n    let sent', 'bunny: a stop '],
  ['U299', 'install/give-up.mjs', "mine = claim.kind === 'won' &&", "mine = true || claim.kind === 'won' &&", 'cloudflare: a saved change that was not sent'],
  ['U300', 'install/give-up.mjs', 'if (writer.generation !== from && !(pending && writer.generation === to)) wrong(writer.generation);', '', 'bunny: a store one generation ahead by another cause'],
  ['U301', 'install/give-up.mjs', '    if (generation) record.generation = generation;\n    delete record.fence;\n    record.abandoned', '    delete record.fence;\n    record.abandoned', 'cloudflare: a given up service: the store refuses the late one'],
  ['U302', 'install/give-up.mjs', "actor, phase: 'active' }", "actor, phase: 'active', idle: true }", 'cloudflare: a test change that runs does not stop the fence'],
  ['U303', 'install/give-up.mjs', "if (writer.phase !== 'active') no(", 'if (false) no(', 'bunny: a store that '],
  ['U304', 'install/give-up.mjs', 'if (writer.storeId !== record.storeId) no(', 'if (false) no(', 'cloudflare: a store that '],
  ['U305', 'install/give-up.mjs', 'if (version > store.version) no(', 'if (false) no(', 'bunny: a store that '],
  ['U306', 'install/give-up.mjs', "    if (gone) return without('store_gone');\n", '', 'cloudflare: a store that was deleted by hand needs no fence'],
  ['U307', 'install/give-up.mjs', "if (sent === 'refused') {", 'if (false) {', 'cloudflare: a store that is '],
  ['U308', 'install/store-restore.mjs', '[from + 1, storeId, from]', '[from, storeId, from]', 'cloudflare: a version 3 store gets a fence too'],
  ['U309', 'install/give-up.mjs', 'if (version === 1) return', 'if (false) return', 'bunny: a version 1 store has no generation'],
  ['U310', 'install/give-up.mjs', 'if (!ours) { fail(', 'if (false) { fail(', 'cloudflare: a given up custom domain that lands late'],
  ['U311', 'install/give-up.mjs', 'if (unknown && ours) {', 'if (false) {', 'bunny: a given up service and a later create that is not known either'],
  ['U312', 'install/give-up.mjs', "if (kind === 'script' && zoneLeft) {", 'if (false) {', 'bunny: a delete of a given up service that is not proven'],
  ['U313', 'install/engine.mjs', '      if (old.length || record.fence) {', '      if (false) {', 'bunny: a step that an older package gave up'],
  ['U314', 'install/engine.mjs', '(ok ? out : bad)(text)', 'out(text)', 'cloudflare: a given up custom domain stays visible after the origin changed'],
  ['U315', 'install/engine.mjs', '      confirmed = namesGone && confirmed;\n', '', 'bunny: a given up name that was not read'],
  ['U316', 'install/engine.mjs', '      await names.endNames(record);\n', '', 'cloudflare: a given up service: the store refuses the late one'],
  ['U317', 'install/engine.mjs', " || record.steps[kind]?.state !== 'created' && givenUp(record).some(item => item.kind === kind)", '', 'bunny: an empty store and a step that is given up'],
  ['U318', 'install/engine.mjs', 'return ids.length ? `The list', 'return false ? `The list', 'bunny: a delete that a second script with the same name hides'],
  ['U319', 'install/record.mjs', 'if (!goodNames(record) || !goodFence(record.fence)) refuse', 'if (!goodFence(record.fence)) refuse', 'cloudflare: a changed list of given up names ('],
  ['U320', 'install/record.mjs', 'if (!goodNames(record) || !goodFence(record.fence)) refuse', 'if (!goodNames(record)) refuse', 'cloudflare: a changed step of the older form'],
  ['U321', 'install/record.mjs', 'isHost(name) : name === record.name', 'isHost(name) : true', 'bunny: a changed list of given up names ('],
  ['U322', 'install/record.mjs', ' && list.length <= GIVEN_UP_LIMIT &&', ' &&', 'cloudflare: a changed list of given up names ('],
  // The review of #4800: no text leads to a circle, and no lost create keeps a valid generation.
  ['U323', 'install/engine.mjs', 'if (openFence(record)) refuse(`${OPEN_FENCE} Nothing was changed.`);\n    const old', 'const old', 'cloudflare: an open change of the generation ('],
  ['U324', 'install/engine.mjs', 'if (openFence(record)) refuse(`${OPEN_FENCE} Nothing was changed.`);\n      // A step', '// A step', 'bunny: an open change of the generation: '],
  ['U325', 'install/engine.mjs', 'if (record?.move && record.fence) {', 'if (false) {', 'cloudflare: "install" with an open move drops'],
  ['U326', 'install/engine.mjs', 'if (old.length) refuse(`An older package gave up', 'if (false) refuse(`An older package gave up', 'bunny: an old form of a given up step'],
  ['U327', 'install/engine.mjs', 'if (both(needed.filter(isSent)) &&', 'if (false &&', 'bunny: one of the two parts of a lost create'],
  ['U328', 'install/engine.mjs', 'const early = given.map(([kind]) => kind)', 'const early = []', 'cloudflare: a found service with a name that was given up gets'],
  ['U329', 'install/engine.mjs', "for (const kind of early) heldStore(record, kind, 'accepted');", '', 'bunny: a found service with a name that was given up is not accepted'],
  ['U330', 'install/engine.mjs', "if (!record.steps.script?.id && givenUp(record)", 'if (false && givenUp(record)', 'bunny: only the script is in the list'],
  ['U331', 'install/engine.mjs', "...wantsDomain(record) ? ['domain'] : []].map(", "...record.steps.domain ? ['domain'] : []].map(", 'cloudflare: a custom domain of an earlier origin'],
  ['U332', 'install/engine.mjs', "if (missing && record.steps.script", 'if (false && record.steps.script', 'cloudflare: a custom domain that was not made'],
  ['U333', 'install/give-up.mjs', "entry.kind !== 'domain' && step?.state", 'step?.state', 'cloudflare: a given up custom domain stays visible'],
  ['U334', 'install/give-up.mjs', "isWhole(record) ? 'The service", "false ? 'The service", 'bunny: the printed commands end: a service that lands after it was given up'],
  ['U335', 'install/engine.mjs', 'beside = Boolean(record.restore) &&', 'beside = false &&', 'cloudflare: an open restore and an unknown service step'],
  ['U336', 'install/give-up.mjs', 'if (!record.store.setUp) no(', 'if (false) no(', 'bunny: a store without a writer that the record'],
  ['U337', 'install/record.mjs', "(!Object.hasOwn(item, 'noFence') || typeof item.noFence === 'string' && Object.hasOwn(NO_FENCE, item.noFence)) && ", '', 'cloudflare: an entry keeps why no fence was made'],
  ['U338', 'install/engine.mjs', 'const problems = await provider.check(record);\n        if (problems.length) refuse(', 'const problems = [];\n        if (problems.length) refuse(', 'cloudflare: the printed commands end: a found service'],
  ['U339', 'install/give-up.mjs', '    if (generation) record.generation = generation;\n    delete record.fence;\n    return note', '    delete record.fence;\n    return note', 'bunny: a found service with a name that was given up gets'],
  ['U340', 'install/engine.mjs', 'if (dropped || changed) error', 'if (dropped) error', 'cloudflare: a found id that is saved: "remove"'],
  // The second review of #4800.
  // It was in the lists of "remove". "status" names the missing domain too now, so the walk of the states ends without it.
  ['U221', 'install/engine.mjs', 'if (missing) problems.push(missing);', '', 'cloudflare: a custom domain that was not made'],
  ['U341', 'install/give-up.mjs', "const leadsTo = kind === 'domain' &&", 'const leadsTo = false &&', 'cloudflare: a given up custom domain that another Worker has now ('],
  ['U342', 'install/give-up.mjs', "typeof found.service === 'string' && found.service.trim() && found.service !== record.name ? found.service : null", "found.service !== record.name ? String(found.service) : null", 'cloudflare: a given up custom domain that another Worker has now ('],
  ['U343', 'install/give-up.mjs', "if (others.length && (options.verb", 'if (false && (options.verb', 'cloudflare: a custom domain that another Worker has: install does not take it'],
  ['U344', 'install/record.mjs', "...origin && needsDomain(origin) ? ['domain'] : []", "'domain'", 'cloudflare: an open restore from a bookmark, and a deleted'],
  ['U345', 'install/record.mjs', "typeof item.noFence === 'string' && ", '', 'cloudflare: an entry keeps why no fence was made'],
];
const operatorMutants = [
  ['OS11', operator, 'options.tenantOnly && !old && ', 'options.tenantOnly && ', '--tenant-only takes only the actions'],
  ['OS09', operator, "old && name === 'action' ? 'word' : kind", 'kind', 'grant remove takes an old word'],
  ['OS10', operator, "old && name === 'action' ? 'word' : kind", "old && name === 'action' ? 'id' : kind", 'grant remove refuses a word of another form'],
  ['O01', commands, 'if (writesStore(options)) store.ready(options.provider);', '', 'writes off refuses a write before any provider call'],
  ['O02', commands, "['status', 'list', 'site list', 'tenant list', 'passkey pending', 'add inspect']", "['status', 'list', 'tenant list', 'passkey pending', 'add inspect']", 'commands that only read work with writes off'],
  ['O03', commands, 'auditCount === undefined && auditFull === undefined', 'auditCount === undefined || auditFull === undefined', 'a kept pair needs both values'],
  ['O04', operator, 'return lines.every(line => line.good) ? 0 : 3;', 'return 0;', 'local status is red for a changed pair'],
  ['O05', operator, 'const rows = await store.sites.list(tenant);', 'const rows = [];', 'the add commands add'],
  ['O06', operator, ', ...await store.grants.list(tenant, site)]) {', ']) {', 'list shows the grants of the site'],
  ['O07', operator, 'row.principal === principal && row.action === options.action', 'false', 'grant remove is not confirmed while the grant is there'],
  // A grant for the tenant only (#4246).
  ['O29', 'actions.mjs', 'actions.siteRead, ...tenantActions]', 'actions.siteRead]', 'grant with --tenant-only gives a grant'],
  ['O30', operator, "command === 'grant add' && !options.tenantOnly && tenantActions.includes(options.action)", 'false', 'grant add of a site add action refuses'],
  ['O21', operator, "if (options.tenantOnly && options.site !== undefined) refuse", 'if (false) refuse', 'grant refuses both and neither of'],
  ['O22', operator, '!tenantGrants.includes(options.action)', 'false', '--tenant-only takes only the actions'],
  ['O23', operator, "name !== 'site' || !options.tenantOnly)", 'name)', 'grant with --tenant-only gives a grant'],
  ['O24', operator, "if (granting && !options.tenantOnly && options.site === undefined) {", 'if (false) {', 'grant refuses both and neither of'],
  ['O25', operator, '!(await store.grants.list(tenant, on))', "!(await store.grants.list(tenant, 's'))", 'grant remove --tenant-only reads'],
  ['O26', operator, '!(await store.grants.list(tenant, on))', "![...await store.grants.list(tenant, null), ...await store.grants.list(tenant, 's')]", 'grant remove is confirmed while the other grant stays'],
  ['O27', 'store.mjs', 'DELETE FROM grants WHERE ${match} AND ${won}', 'DELETE FROM grants WHERE tenant = ${tenant} AND principal = ${input.principal} AND action = ${input.action} AND ${won}', 'grant remove takes only the grant of'],
  ['O28', 'store.mjs', "event: 'grant.remove', tenant, site, subject", "event: 'grant.remove', tenant, site: site ?? 'all', subject", 'the audit row of a grant for the tenant'],
  ['O08', commands, 'readOnly: !writesStore(options)', 'readOnly: false', 'an operator command that only reads'],
  ['O09', operator, 'out(`pending ${row.id}: ${row.principal}, ` +', 'out(`pending ${row.id}: ${row.principal}, ${row.short_code} ` +', 'passkey pending does not print'],
  ['O10', operator, '!isLinkName(options[made])', 'false', 'a tenant or a site with an id'],
  ['O11', operator, "try { registerLink(record.origin, options.tenant, options.site, ''); }", 'try {}', 'passkey link writes nothing'],
  ['O12', operator, "if (current?.state === 'suspended') refuse", 'if (false) refuse', 'a suspended site takes no enroll'],
  ['O13', 'store.mjs', "(resume ? 'resumed' : state)", 'state', 'a suspended site takes no enroll'],
  ['O14', operator, 'const out = line => print(line.replace(', 'const out = line => print(line || line.replace(', 'a value from the store cannot'],
  ['O15', commands, "(target === 'local' ? userInfo().username : 'operator')", 'userInfo().username', 'the audit chain of a hosted store'],
  ['O16', operator, 'const rows = await store.tenants.list();', 'const rows = [];', 'tenant list and status show'],
  ['O17', 'install/engine.mjs', 'of await store.tenants(access, record))', 'of [])', 'tenant list and status show'],
  ['O18', commands, 'actor.search(HIDDEN) >= 0', 'false', 'the audit chain of a hosted store'],
  ['O19', 'install/engine.mjs', "out(tenantLine(row).replace(HIDDEN, '?'));", 'out(tenantLine(row));', 'a value from the store cannot'],
  ['O20', commands, "!(name === 'credential' && isPasskeyId(value))", 'true', 'a passkey id that starts with two dashes is a value'],
  ['LR1', 'install/local-port.mjs', "if (open) refuse(", "if (false) refuse(", 'local remove refuses while a program answers'],
  ['LR2', 'install/local.mjs', "db.exec('BEGIN EXCLUSIVE');", "db.exec('BEGIN');", 'local remove refuses a store that another program'],
  ['LR3', 'install/local.mjs', 'if (!stat.isFile() ||', 'if (false &&', 'local remove refuses a link and a directory'],
  ['LR4', 'install/local.mjs', 'if (found !== record.storeId && !(record.restore && found === null))', 'if (false)', 'local remove refuses a store of another install'],
  ['LR5', 'install/local.mjs', 'if (mark?.storeId !== record.storeId || !Array.isArray(mark.files)) {', 'if (false) {', 'local remove refuses a missing store'],
  ['LR6', 'install/local.mjs', 'if (!options.deleteStore) {', 'if (false) {', 'local remove keeps the store'],
  ['LR7', 'install/local.mjs', 'if (other) refuse(', 'if (false) refuse(', 'local remove refuses a missing store'],
  ['LR8', 'install/local.mjs', '    const files = [path, ...sideFiles(path)], main =', '    const files = [...sideFiles(path), path], main =', 'local remove says what a failed delete left'],
  ['LR9', 'install/local.mjs', "if (!gone(file)) stopped(file, 'is still there');", '', 'local remove says what a failed delete left'],
  ['LR10', 'install/local.mjs', 'catch (error) { stopped(file,', 'catch (error) { throw error; stopped(file,', 'local remove says what a failed delete left'],
  ['LR11', 'install/local.mjs', 'if (record.store.deleting && !gone(path)) {', 'if (false) {', 'local remove says what a failed delete left'],
  ['LR12', 'install/local.mjs', 'ownFile(file, why => stopped(file, why))', 'ownFile(file)', 'local remove says what was deleted when a side file changes'],
  ['P01', 'install/provider-reason.mjs', 'for (const value of [...secrets, ...ids.filter(id => String(id).length >= 12)]) {', 'for (const value of []) {', 'a refused store read shows the reason of the provider'],
  ['P02', 'install/provider-reason.mjs', "if (provider === 'cloudflare' && /daily [a-z ]*limit/i.test(text)) {", 'if (false) {', 'a refused store read shows the reason of the provider'],
  ['P03', commands, "{ exitCode: known ? (done.length || unread ? 3 : 2) : error.exitCode }", '{ exitCode: error.exitCode }', 'a refused read in install names the steps'],
  ['P04', operator, '{ exitCode: 2, cause });', '{ exitCode: 2 });', 'a refused store read shows the reason of the provider'],
  ['P05', 'install/engine.mjs', "bad(why ? `store: not read; ${why.text}` : 'store: not read');", "bad('store: not read');", 'a refused store read shows the reason of the provider'],
  ['P06', 'http.mjs', 'const denied = ({ kind }) => json({ unauthenticated: 401, forbidden: 403, store_unavailable: 503 }[kind] ?? 503, { error: { kind } });', "const denied = ({ kind }) => json({ unauthenticated: 401, forbidden: 403, store_unavailable: 503 }[kind] ?? 503, { error: { kind, reason: 'D1' } });", 'the running service gives no text of the provider'],
  ['P07', 'install/store-ops.mjs', 'ids: [access.databaseId, new URL(endpoint).hostname] }) });', 'ids: [access.databaseId] }) });', 'a host name of the store database is not printed'],
  ['P08', 'install/provider-reason.mjs', ".replace(/[A-Za-z0-9_+/=%-]{24,}/g, long)", '', 'a long run that can be a part of a secret'],
  ['P09', commands, '} catch { unread = true; }', '} catch (broken) { throw broken; }', 'a damaged record does not hide the store error'],
];

// The security rules of install, upgrade and remove. The named case of engine-guards_test.mjs must fail.
const engine = 'install/engine.mjs';
const engineMutants = [
  ['E01', 'install/record.mjs', '!/^pf-mgmt-[a-z2-7]{8}$/.test(record.name)', 'false', 'a record with a name that install'],
  ['E02', engine, '(provider.fits?.(record, kind, step.name) ?? step.name === provider.names(record)[kind]);', 'true;', 'cloudflare: a changed record'],
  ['E03', 'install/cloudflare.mjs', 'found.service === record.name', 'true', 'cloudflare: a custom domain'],
  ['E04', 'install/bunny.mjs', 'if (live) return (live.LinkedPullZones', 'if (live) return true || (live.LinkedPullZones', 'bunny: a changed pull zone id is refused'],
  ['E17', 'install/bunny.mjs', 'return record.steps.pullzone?.link === `${script.id}/${value}`;', 'return true;', 'bunny: after the script is gone'],
  ['E18', 'install/bunny.mjs', '[a-z0-9]{1,16}$', '.*$', 'bunny: a lost create reply takes only'],
  ['E19', 'install/bunny.mjs', "kind === 'pullzone' ? isZone(record.name", "kind !== 'none' ? isZone(record.name", 'bunny: the looser name rule'],
  ['E20', engine, "const why = kind === 'script' &&", 'const why = false &&', 'bunny: the script stays while'],
  ['E21', engine, 'zone.link = provider.linkMark(record);', '', 'bunny: after the script is gone'],
  ['E22', engine, 'absent = await api.read(step.id) ? 0 : absent + 1;', 'absent = await api.read(step.id) ? 0 : DELETE_READS;', 'bunny: two false 404 reads'],
  ['E23', engine, 'return !(await api.list()).some(item => item.id === step.id || item.name === step.name);', 'return true;', 'bunny: a resource that a list shows'],
  ['E24', engine, 'record.steps[key] = step;\n          save(record);', '', 'bunny: two false 404 reads'],
  ['E25', engine, "if (key === 'database' && record.store.rotation) {", 'if (false) {', 'bunny: a removed database with an unproven'],
  ['E26', engine, 'if (other && !accepted) {', 'if (false) {', 'bunny: a delete that was sent with another key'],
  ['E27', 'install/bunny.mjs', 'const live = await readScript(script.id);', "const live = script.state === 'created' ? await readScript(script.id) : null;", 'bunny: a hand-written link'],
  ['E28', engine, 'confirmed = false;\n          out(`removed by your choice', 'out(`removed by your choice', 'bunny: a delete that was sent with another key'],
  ['E29', engine, "unproven ? 'recorded as removed, not proven' : 'removed'", "'removed'", 'bunny: a delete that was sent with another key'],
  ['E30', engine, 'if (!onlyZone) return [', 'if (false) return [', 'bunny: the record is not to be deleted while'],
  ['E31', engine, "if (record.store.revoked && !record.store.rotation) {", 'if (false) {', 'bunny: after a revoke, status and remove'],
  ['E32', engine, 'const there = await stillThere(record, kindOf(kind), step);\n        if (!there) continue;', 'const there = null;\n        if (!there) continue;', 'bunny: a script that is there and that the record'],
  ['E33', engine, "return seen.script ? 'unlinked' : 'no-script';", "return 'no-script';", 'bunny: status says which pull zone'],
  ['E34', engine, 'try { neverSent = await isGone(kindOf(kind), step); }', 'try { neverSent = true; }', 'bunny: a pull zone that cannot be shown to be ours'],
  ['E35', 'install/record.mjs', 'if (!record.store.revoked) return;', 'return;', 'bunny: a store used after a revoke'],
  ['E36', 'install/command.mjs', 'issuing: () => reopen(recordPath, record) },\n', 'issuing: () => {} },\n', 'bunny: after a revoke, each operator command'],
  ['E37', 'install/command.mjs', 'checkArguments(verb, options, { record, terminal });', '', 'bunny: a command with a missing or wrong argument'],
  ['E38', engine, '&& !await seesAccount(record)) {', '&& false) {', 'bunny: a pull zone is not accepted when nothing'],
  ['E40', engine, '(record.keyMark ?? record.account) !== provider.keyMark && ', '', 'bunny: a database that was deleted by hand is accepted'],
  ['E41', engine, "if (gone && accept.has('database') &&", 'if (false &&', 'bunny: a database that was deleted by hand is accepted'],
  ['E42', engine, 'try { await provider.kinds[kindOf(kind)].list(); }', 'try {}', 'bunny: nothing is accepted with a key'],
  ['E43', engine, 'another name.${nothing()}`);\n      // The key reads a resource of this record. A replaced key of the same account is kept this way.\n      record.keyMark = provider.keyMark;', 'another name.${nothing()}`);', 'bunny: the record holds the digest'],
  ['E44', 'install/store-ops.mjs', 'access.issuing();\n', '', 'bunny: a store used after a revoke'],
  ['E45', engine, 'reopen(recordPath, record);\n      probe =', 'probe =', 'bunny: the mark of a revoke is off'],
  ['E39', engine, 'await linkedScript(record, step)) {', 'false) {', 'bunny: a pull zone is not accepted while the script'],
  ['E05', engine, "installFirst(record);\n      if (unknownSteps(record).length)", "installFirst(record);\n      if (false)", 'an unknown step stops'],
  ['E06', engine, 'if (!found || !await owned(view, kind, { ...step, name: found.name, id }, found)) {', 'if (!found) {', 'resolve takes only'],
  ['E07', 'install/store-ops.mjs', 'if (response.status === 401 || response.status === 403) return false;', 'if (!response.ok) return false;', 'only 401 or 403'],
  ['E08', engine, 'store.ready(provider.name);\n      if (options.origin', 'if (!record?.store.setUp) store.ready(provider.name);\n      if (options.origin', 'with hosted writes off, a record'],
  ['E09', engine, 'if (!earlier) delete record.store.rotation;', 'delete record.store.rotation;', 'a rotation that stops after the revoke'],
  ['E10', engine, 'record.store.rotation ??= { started: now() };\n    save(record);\n    await', 'save(record);\n    await', 'a token that was made and not placed'],
  ['E11', engine, 'record, { expiresAt: new Date(Date.parse(now()) + PROBE_TOKEN_MS).toISOString() }', 'record, {}', 'the token that tests a revoke'],
  ['E12', engine, '} catch { return NOT_SENT; }', "} catch { return 'the database did not refuse the token'; }", 'a revoke that was not sent'],
  ['E13', 'install/store-ops.mjs', "readOnly ? 'read-only' : 'full-access'", "'full-access'", 'a command that only reads'],
  ['E14', engine, 'if (step.deleteSent === undefined)', 'if (true)', 'cloudflare: a delete whose last read'],
  ['E15', engine, 'const other = step.deleteSent !== provider.keyMark;', 'const other = false;', 'bunny: a lost delete'],
  ['E16', 'install/record.mjs', '(stat.mode & 0o077) !== 0 ||', '', 'a record that is a link'],
];

// Check the complete lists before filtering by ID.
const lists = { verbMutants, moveMutants, storeMutants, raceMutants, hostMutants, installMutants,
  zoneMutants, revokeMutants, operatorMutants, engineMutants, switchMutants, quietMutants, freshMutants, suiteMutants,
  copyMutants, upgradeMutants, removeMutants, removeStateMutants, removeGoneMutants, fenceMutants };
for (const [name, list] of Object.entries(lists)) {
  if (!list.length) throw new Error('Empty mutation list: ' + name);
}

const root = resolve(import.meta.dirname, '../..');
const source = join(root, 'management');
refuseRepeatedIds([...verbMutants, ...moveMutants, ...storeMutants, ...raceMutants, ...hostMutants, ...installMutants,
  ...zoneMutants, ...revokeMutants, ...operatorMutants, ...engineMutants, ...switchMutants, ...quietMutants, ...freshMutants, ...suiteMutants,
  ...copyMutants, ...upgradeMutants, ...removeMutants, ...removeStateMutants, ...removeGoneMutants, ...fenceMutants]);
const read = file => readFileSync(join(source, file), 'utf8');
const moveTests = read('state-move-contract.mjs') + read('state-move_test.mjs');
const verbTests = read('move-store_test.mjs');
for (const [number, file, from, , name] of verbMutants) {
  if (read(file).split(from).length !== 2 || !verbTests.includes(name.replace('simulated \\w+: ', '').split(' at writer.')[0])) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
for (const [number, file, from, , name] of moveMutants) {
  if (read(file).split(from).length !== 2 || !moveTests.includes("'" + name)) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
const storeTests = read('store-contract.mjs') + read('store_test.mjs');
for (const [number, file, from, , name] of storeMutants) {
  if (read(file).split(from).length !== 2 || !storeTests.includes("'" + name)) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
// The driver tests have a name for each provider, so the file holds only the end of it.
const raceTests = read('race_test.mjs');
for (const [number, file, from, , name] of raceMutants) {
  if (read(file).split(from).length !== 2 || !(raceTests.includes("'" + name) || raceTests.includes("'" + name.replace(/^\w+/, '')))) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
const hostTests = read('bunny-names_test.mjs');
for (const [number, file, from, , name] of hostMutants) {
  if (read(file).split(from).length !== 2 || !hostTests.includes("'" + name)) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
const installTests = read('new-key_test.mjs');
for (const [number, file, from, , name] of installMutants) {
  if (read(file).split(from).length !== 2 || !installTests.includes("'" + name)) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
const zoneTests = read('pull-zone_test.mjs');
for (const [number, file, from, , name] of zoneMutants) {
  if (read(file).split(from).length !== 2 || !zoneTests.includes("'" + name)) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
const revokeTests = read('revoke_test.mjs');
for (const [number, file, from, , name] of revokeMutants) {
  if (read(file).split(from).length !== 2 || !(revokeTests.includes("'" + name) || revokeTests.includes('`' + name))) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
const quietTests = read('quiet_test.mjs');
for (const [number, file, from, , name] of quietMutants) {
  if (read(file).split(from).length !== 2 || !quietTests.includes("'" + name)) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
const freshTests = read('fresh-read_test.mjs');
for (const [number, file, from, , name] of freshMutants) {
  if (read(file).split(from).length !== 2 || !freshTests.includes("'" + name)) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
const switchTests = read('write-switch_test.mjs');
for (const [number, file, from, , name] of switchMutants) {
  if (read(file).split(from).length !== 2 || !(switchTests.includes("'" + name) || switchTests.includes('`' + name) ||
    switchTests.includes('`${host}: ' + name.replace(/^\w+: /, '')))) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
for (const [testFile, list] of [['store-copy_test.mjs', copyMutants], ['store-upgrade_test.mjs', upgradeMutants], ['store-remove_test.mjs', removeMutants], ['store-remove-states_test.mjs', removeStateMutants], ['store-remove-gone_test.mjs', removeGoneMutants], ['service-fence_test.mjs', fenceMutants]]) {
  const text = read(testFile);
  for (const [number, file, from, , name] of list) {
    // A test of each host has a template for the host and the way at the start of its name.
    const rest = name.replace(/^\w+(, \w+)?: /, ''), forms = ["'" + name, '`' + name, '`${host}: ' + rest, '`${host}, ${from}: ' + rest,
      '`' + name.replace(/version \d/, 'version ${version}'), '`${host}: ' + rest.replace(/version \d/, 'version ${version}')];
    // The table of "remove" has one test for each way that the command ends.
    const way = /^(\w+): remove, (.+)$/.exec(name);
    // The ways of the walks are in the fixture of the two files that run them.
    const row = way && (text.includes(`'${way[2]}'`) || read('fixtures/store-remove.mjs').includes(`'${way[2]}'`)) &&
      (text.includes('`${host}: remove, ${how}: ') && way[1] !== 'local' || text.includes('`local: remove, ${how}: ') && way[1] === 'local');
    // The open moves have one test for each host and stop.
    const move = /^(\w+): an open move \((\w+)\)$/.exec(name);
    const stop = move && text.includes('`${host}: an open move (${stop})') && text.includes(`'${move[2]}'`);
    // The table of the lost parts has one test for each host, part and cause.
    const lost = /^(\w+): the (\w+) is gone after (.+)$/.exec(name);
    const part = lost && text.includes('`${host}: the ${kind} is gone after ${by}: ') &&
      text.includes(`['${lost[1]}', '${lost[2]}', `) && text.includes(`'${lost[3]}'`);
    if (read(file).split(from).length !== 2 || !(row || part || stop || forms.some(form => text.includes(form)))) {
      throw new Error('Invalid mutation anchor or test: ' + number);
    }
  }
}
const operatorTests = read('operator-commands_test.mjs');
for (const [number, file, from, , name] of operatorMutants) {
  if (read(file).split(from).length !== 2 || !(operatorTests.includes("'" + name) || operatorTests.includes('`' + name))) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
const engineTests = read('engine-guards_test.mjs');
for (const [number, file, from, , name] of engineMutants) {
  if (read(file).split(from).length !== 2 || !(engineTests.includes("'" + name) || engineTests.includes('`' + name) ||
    engineTests.includes('`${provider}: ' + name.replace(/^\w+: /, '')))) {
    throw new Error('Invalid mutation anchor or test: ' + number);
  }
}
const all = [...storeMutants, ...raceMutants, ...moveMutants, ...verbMutants, ...hostMutants, ...installMutants, ...zoneMutants,
  ...revokeMutants, ...operatorMutants, ...engineMutants, ...switchMutants, ...quietMutants, ...freshMutants, ...suiteMutants, ...copyMutants, ...upgradeMutants, ...removeMutants, ...removeStateMutants, ...removeGoneMutants, ...fenceMutants];
const only = oneMutant(all);
const chosen = list => list.filter(([number]) => !only || number === only);
refuseUnparsed(chosen(all).map(([number, file, from, to]) => ['Store rule ' + number, file, read(file).split(from).join(to)]));
if (process.argv.includes('--check')) {
  console.log('Verified ' + all.length + ' unique mutation anchors and named tests');
} else {
  // One named test must end in a minute. The unmodified file runs all of its tests, so it gets more.
  const ONE_TEST = 60, WHOLE_FILE = 300;
  // A name is literal text, but for \w+: it stands for the provider of a simulated test.
  const pattern = name => name.split('\\w+').map(literal).join('\\w+');
  // What ended before a limit stopped a run: a slow run has many tests and new ones, a stuck run does not (#5153).
  const endedTests = tap => {
    const tests = [...(tap ?? '').matchAll(/^((?:not )?ok \d+ - .*)$(?:\n  ---\n  duration_ms: ([\d.]+))?/gm)]
      .map(([, line, ms]) => ms ? `${line} (${Math.round(ms)} ms)` : line);
    return [`Tests that ended before the limit: ${tests.length}${tests.length ? '. The last ones:' : ''}`, ...tests.slice(-5)].join('\n');
  };
  function runStore(directory, name, file = 'store_test.mjs') {
    const seconds = name ? ONE_TEST : WHOLE_FILE;
    const args = ['--test', '--test-reporter=tap'];
    if (name) args.push('--test-name-pattern=^(local SQLite: |move: )?' + pattern(name));
    args.push(join(directory, file));
    // A red test can print far more than the 1 MiB that spawnSync takes by default.
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: seconds * 1000, maxBuffer: 256 * 1024 * 1024 });
    // A run that did not end by itself is not a red test.
    if (result.error?.code === 'ETIMEDOUT') throw new Error(`${file}, ${name ?? 'the unmodified file'}: stopped after the limit of ${seconds} s\n${endedTests(result.stdout)}`);
    if (result.error || result.signal) throw new Error(`${file}, ${name ?? 'the unmodified file'}: did not end by itself: ${result.error?.code ?? result.signal}`);
    return result;
  }
  for (const [testFile, list] of [['store_test.mjs', storeMutants], ['race_test.mjs', raceMutants], ['state-move_test.mjs', moveMutants], ['move-store_test.mjs', verbMutants],
    ['bunny-names_test.mjs', hostMutants], ['new-key_test.mjs', installMutants],
    ['quiet_test.mjs', quietMutants], ['fresh-read_test.mjs', freshMutants], ['pull-zone_test.mjs', zoneMutants], ['revoke_test.mjs', revokeMutants], ['engine-guards_test.mjs', engineMutants],
    ['operator-commands_test.mjs', operatorMutants], ['write-switch_test.mjs', switchMutants],
    ['operator-suite_test.mjs', suiteMutants], ['store-copy_test.mjs', copyMutants], ['store-upgrade_test.mjs', upgradeMutants], ['store-remove_test.mjs', removeMutants], ['store-remove-states_test.mjs', removeStateMutants], ['store-remove-gone_test.mjs', removeGoneMutants], ['service-fence_test.mjs', fenceMutants]]) {
    if (only && !chosen(list).length) continue;
    const storeBaseline = runStore(source, only && chosen(list)[0][4], testFile);
    refuseFailedBaseline(testFile, storeBaseline);
    for (const [number, file, from, to, name] of chosen(list)) {
      if (!new RegExp('^ok \\d+ - (local SQLite: |move: )?' + pattern(name), 'm').test(storeBaseline.stdout)) {
        throw new Error('The store test for ' + number + ' did not run');
      }
      const scratch = mkdtempSync(join(tmpdir(), 'pf-store-mutant-'));
      try {
        const directory = join(scratch, 'management');
        cpSync(source, directory, { recursive: true });
        // The install command also reads these, outside the management folder.
        cpSync(join(root, 'deploy'), join(scratch, 'deploy'), { recursive: true });
        cpSync(join(root, 'package.json'), join(scratch, 'package.json'));
        writeFileSync(join(directory, file), read(file).split(from).join(to));
        const result = runStore(directory, name, testFile);
        if (result.status !== 1 || !new RegExp('^not ok \\d+ - (local SQLite: |move: )?' + pattern(name), 'm').test(result.stdout)) {
          survived('Store rule ' + number, name, result);
        } else console.log('Store rule ' + number + ' failed as expected');
      } finally { rmSync(scratch, { recursive: true }); }
    }
  }
  refuseSurvivors();
}
