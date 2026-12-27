// A create call of the service whose reply was lost can still land later, and then an old service has the store
// (#4749). So a step is given up in this order: the provider does not show the name, the store gets the next writer
// generation, and one save of the record has that generation and moves the step to the list "abandoned". A service that
// lands after that holds the old generation, and the store refuses each of its requests.
import { managementStore, newClaimId } from '../store.mjs';
import { commandLine, givenUp, GIVEN_UP_LIMIT, refuse } from './record.mjs';
import { quoted } from './audit-lines.mjs';

const READS = 3;

// tools: what the engine has for its other steps.
export function giveUpSteps({ provider, store, recordPath, save, out, sleep, settleMs, now, accessTo, isGone, seesAccount, stranger }) {
  // Each resource with this name that no step of the record holds: { id, name, ours }. A read that fails is an error.
  async function shown(record, { kind, name }, reads = 1) {
    const held = String(record.steps[kind]?.id);
    let ids = [];
    for (let attempt = 1; attempt <= reads && !ids.length; attempt++) {
      if (attempt > 1) await sleep(1000);
      ids = (await provider.idsOf(kind, name)).filter(id => String(id) !== held);
    }
    // A pull zone is shown to be ours by its link to a script of this name. There can be two of them on Bunny.
    const scripts = kind === 'pullzone' && ids.length ? await provider.idsOf('script', record.name) : [];
    const views = [record, ...scripts.map(id => ({ ...record, steps: { ...record.steps, script: { name: record.name, id } } }))]
      .map(view => kind === 'domain' ? { ...view, origin: `https://${name}` } : view);
    const items = [];
    for (const id of ids) {
      const found = await provider.kinds[kind].read(id);
      const step = { name: found?.name, id };
      let ours = false;
      for (const view of views) ours ||= Boolean(found) && !await stranger(view, kind, step, found);
      items.push({ id, ours });
    }
    return items;
  }

  const hint = provider.listIsHint ? ' A list of Bunny that does not show a name is a hint and not a proof.' : '';
  const foreign = 'It is not shown to be of this install. If it is yours, delete it in the dashboard of the provider.';

  // kinds: the steps to give up. With none, a change of the generation that began is only ended.
  async function giveUp(record, kinds, { command, actor = 'install' }) {
    const again = `Run: ${commandLine(record, recordPath, command)}`;
    const no = text => refuse(`${kinds.join(' and ') || 'The unknown step'} was not ${kinds.length ? 'given up' : 'changed'}. ${text}`);
    // An older package can have changed the store after a run of this command that stopped. Its intent is then of no use.
    if (record.fence && (record.fence.storeId !== record.storeId || record.fence.from !== record.generation)) {
      delete record.fence;
      save(record);
    }
    if (!kinds.length && !record.fence) return;
    const names = kinds.map(kind => ({ kind, name: record.steps[kind].name })), lines = [];
    for (const entry of names) {
      let items;
      try { items = await shown(record, entry, READS); }
      catch { no(`The provider did not say if ${entry.kind} ${entry.name} is there. The store was not changed. ${again}`); }
      for (const { id, ours } of items) {
        lines.push(`${entry.kind} ${entry.name} is there, with id ${quoted(String(id))}. ${ours
          ? `Run: ${commandLine(record, recordPath, `install --resolve-step ${quoted(`${entry.kind}=${id}`)}`)}` : foreign}`);
      }
    }
    if (lines.length) no(`The store was not changed.\n${lines.join('\n')}`);
    const list = record.abandoned ?? [], isNew = ({ kind, name }) => !list.some(item => item.kind === kind && item.name === name);
    if (list.length + names.filter(isNew).length > GIVEN_UP_LIMIT) no(`The record has ${list.length} names that were given up, and it takes no more. The store was not changed. Use a new record.`);

    const { note, generation } = await fence(record, { no, again, actor });
    // One save. Before it the record has the step and the old generation, and a repeat goes on from there.
    if (generation) record.generation = generation;
    delete record.fence;
    record.abandoned = [...list.filter(item => !names.some(({ kind, name }) => item.kind === kind && item.name === name)),
      ...names.map(entry => ({ ...entry, at: now() }))];
    if (!record.abandoned.length) delete record.abandoned;
    for (const kind of kinds) delete record.steps[kind];
    save(record);
    for (const { kind, name } of names) out(`given up: ${kind} ${name}. The provider does not show it.${hint}`);
    out(note);
  }

  // Why no fence is needed, or the generation that the store has now.
  async function fence(record, { no, again, actor }) {
    const step = record.steps.database, api = provider.kinds.database;
    const unread = () => no(`The store was not read. The store was not changed. ${again}`);
    const lost = 'No fence was made: the store is proven gone, so a service that lands late has no store.';
    if (step?.state === 'deleted' && !step.unproven) return { note: lost };
    if (!['created', 'deleted'].includes(step?.state)) no('The record names no store database that can be read. The store was not changed. Run "status".');
    let found, gone = false;
    try {
      found = await api.read(step.id);
      if (!found) gone = await isGone('database', step) && ((record.keyMark ?? record.account) === provider.keyMark || await seesAccount(record));
    } catch { unread(); }
    if (gone) return { note: lost };
    if (!found) no(`The store database ${step.name} was not found, and nothing proves that it is gone. The store was not changed. Use the key of this install. ${again}`);
    if (step.state === 'deleted') no(`The store database ${step.name} is recorded as removed, and it is there. The store was not changed. Delete it in the dashboard of the provider. ${again}`);
    let other, state;
    try {
      other = await stranger(record, 'database', step, found);
      if (!other) state = await store.read(accessTo(record));
    } catch { unread(); }
    if (other) no('The recorded database has another name. The store was not changed. Run "status".');
    const { version, writer } = state;
    if (version > store.version) no('The store has a newer schema than this package. The store was not changed. Use the newer package.');
    if (version === 1) return { note: 'No fence was made: a store of version 1 has no writer generation. If the lost create lands late, that service can use this store. ' +
      'It is off until its host name is on. Look for a service with this name in the dashboard of the provider before you use the store again.' };
    // Such a store takes no request at all. Only a restore gives it rows again, and it gives a later generation too.
    if (!version || !writer) return { note: 'No fence was made: the store has no writer, so it takes no request. A restore of a copy gives it a later writer generation.' };
    if (writer.storeId !== record.storeId) no('The store belongs to another install. The store was not changed. Run "status".');
    if (writer.phase !== 'active') no('The store is paused or retired, and this record has no store move that explains it. A newer record of this install can have it: use that one. The store was not changed. Run "status".');
    const { generation: from } = record, to = from + 1, chain = version === store.version;
    const pending = record.fence && Boolean(record.fence.claimId) === chain ? record.fence : null;
    if (writer.generation !== from && !(pending && writer.generation === to)) wrong(writer.generation);
    store.ready(provider.name);
    if (!pending) {
      // Saved before the call, so that a repeat knows its own change.
      record.fence = { storeId: record.storeId, from, to, ...(chain && { claimId: newClaimId() }) };
      save(record);
    }
    let sent = null, now = null, mine = !chain;
    try {
      const { driver } = await store.open(accessTo(record)), identity = managementStore(driver, { storeId: record.storeId, generation: from });
      if (writer.generation === from) {
        try {
          if (chain) sent = (await identity.writers.advance({ claimId: record.fence.claimId, actor, phase: 'active' })).kind;
          else await driver.atomic([{ sql: "UPDATE writer_authority SET generation = ? WHERE singleton = 1 AND store_id = ? AND generation = ? AND phase = 'active'", params: [to, record.storeId, from] }]);
        } catch { /* the reads below say what the store has */ }
        if (settleMs) await sleep(settleMs);
      }
      now = (await store.read(accessTo(record))).writer;
      if (chain) {
        const claim = await identity.resolve(record.fence.claimId);
        mine = claim.kind === 'won' && claim.event === 'writer.active' && claim.subject === `${record.storeId}/${to}`;
      }
    } catch { now = null; }
    if (now?.storeId === record.storeId && now.generation === to && now.phase === 'active' && mine) {
      return { generation: to, note: `The store has writer generation ${to} now, so it refuses a service that lands late with generation ${from}. Each token, passkey and approval stays, and works again after the next "install". ` +
        'Until then a service that runs answers 503 on each protected route.' };
    }
    // The answer of the store itself: this claim changed nothing, so it goes from the record.
    if (sent === 'refused') {
      delete record.fence;
      save(record);
      if (now?.generation === from) no('The store refused the next writer generation. The store was not changed. Run "status".');
    }
    if (now && now.generation !== from && !(now.generation === to && mine)) wrong(now.generation);
    throw Object.assign(new Error(`not confirmed: the store did not show its new writer generation. The step was not given up. ${again}`), { exitCode: 3 });

    function wrong(seen) {
      no(`The store has writer generation ${seen}, and the record has ${from}. Another command changed it: use the newest record of this install. Run "status".`);
    }
  }

  // For "status". Gives the lines, each with good or not.
  async function namesOf(record) {
    const lines = [];
    for (const entry of givenUp(record)) {
      const { kind, name } = entry;
      let items;
      try { items = await shown(record, entry); }
      catch { lines.push({ good: false, text: `given up by you, and not read: ${kind} ${name}. Run "status" again.` }); continue; }
      if (!items.length) lines.push({ good: true, text: `given up by you: ${kind} ${name}. One read does not show it.${hint}` });
      for (const item of items) lines.push({ good: false, text: `given up by you, and it is there: ${kind} ${name}, with id ${quoted(String(item.id))}. ${item.ours
        ? 'Run "remove", and then "install".' : foreign}` });
    }
    return lines;
  }

  // For "remove": delete each given-up resource that is there and ours, and read that it is gone. true when none is left.
  async function removeNames(record) {
    let good = true, zoneLeft = record.steps.pullzone?.state === 'sent';
    const bad = text => { good = false; out(`not confirmed: ${text}`); };
    // A pull zone is known only by its script, so it goes first.
    const order = kind => [...provider.order].reverse().indexOf(kind);
    for (const entry of givenUp(record).sort((a, b) => order(a.kind) - order(b.kind))) {
      const { kind, name } = entry, fail = text => { bad(text); if (kind === 'pullzone') zoneLeft = true; };
      let items;
      try { items = await shown(record, entry, READS); }
      catch { fail(`${kind} ${name}, which you gave up, was not read. Run "remove" again.`); continue; }
      if (!items.length) out(`given up by you: ${kind} ${name}. The provider does not show it.${hint}`);
      const unknown = record.steps[kind]?.state === 'sent';
      for (const { id, ours } of items) {
        const which = `${kind} ${name}, with id ${quoted(String(id))}`;
        // It can be the one of the later create call that is not known either.
        if (unknown && ours) { fail(`${which}, is there, and the last create of a ${kind} is not known. It was not deleted. Run: ${commandLine(record, recordPath, `remove --resolve-step ${quoted(`${kind}=${id}`)}`)}`); continue; }
        if (!ours) { fail(`${which}, is there, and you gave it up. It was not deleted. ${foreign}`); continue; }
        if (kind === 'script' && zoneLeft) { bad(`${which}, is there, and you gave it up. It was not deleted, because its pull zone is not at its end.`); continue; }
        let gone = false;
        try {
          await provider.kinds[kind].destroy(id);
          for (let read = 0; read < READS; read++) {
            if (read) await sleep(1000);
            gone = !await provider.kinds[kind].read(id) && !(await provider.idsOf(kind, name)).includes(id);
            if (!gone) break;
          }
        } catch { gone = false; }
        if (gone) out(`removed: ${which}, which you had given up`);
        else fail(`the delete of ${which}, which you gave up, was not proven. Run "remove" again.`);
      }
    }
    return good;
  }

  // Where one name can have one resource only, the entry ends when "install" made that name again and it reads back.
  async function endNames(record) {
    if (provider.listIsHint || !record.abandoned) return;
    const left = [];
    for (const entry of record.abandoned) {
      const step = record.steps[entry.kind];
      const made = step?.state === 'created' && step.name === entry.name && await provider.kinds[entry.kind].read(step.id).catch(() => null);
      if (!made || await stranger(record, entry.kind, step, made)) left.push(entry);
    }
    if (left.length === record.abandoned.length) return;
    if (left.length) record.abandoned = left; else delete record.abandoned;
    save(record);
  }

  return { shown, giveUp, namesOf, removeNames, endNames };
}
