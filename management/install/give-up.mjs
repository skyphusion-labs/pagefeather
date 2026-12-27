// A create call of the service whose reply was lost can still land later, and then an old service has the store
// (#4749). So a step is given up in this order: the provider does not show the name, the store gets the next writer
// generation, and one save of the record has that generation and moves the step to the list "abandoned". A service that
// lands after that holds the old generation, and the store refuses each of its requests.
import { managementStore, newClaimId } from '../store.mjs';
import { givenUp, GIVEN_UP_LIMIT, NO_FENCE, refuse } from './record.mjs';
import { HIDDEN, quoted } from './audit-lines.mjs';
import { raiseOlder } from './store-restore.mjs';

const READS = 3;

// tools: what the engine has for its other steps.
export function giveUpSteps({ provider, store, needed, isWhole, commandOf, save, out, sleep, settleMs, now, accessTo, isGone, seesAccount, stranger }) {
  // Each resource with this name that no step of the record holds: { id, ours, script, leadsTo }. script: the id of the
  // script that shows a pull zone to be ours. leadsTo: another Worker that a custom domain serves. The lost call can only
  // make a domain of the Worker of this record, so that one is not the lost domain. A read that fails is an error.
  async function shown(record, { kind, name }, reads = 1) {
    const held = String(record.steps[kind]?.id);
    let ids = [];
    for (let attempt = 1; attempt <= reads && !ids.length; attempt++) {
      if (attempt > 1) await sleep(1000);
      ids = (await provider.idsOf(kind, name)).filter(id => String(id) !== held);
    }
    // A pull zone is shown to be ours by its link to a script of this name. There can be two of them on Bunny.
    const scripts = kind === 'pullzone' && ids.length ? await provider.idsOf('script', record.name) : [];
    const views = [...scripts.map(id => ({ ...record, steps: { ...record.steps, script: { name: record.name, id } } })), record]
      .map(view => kind === 'domain' ? { ...view, origin: `https://${name}` } : view);
    const items = [];
    for (const id of ids) {
      const found = await provider.kinds[kind].read(id);
      const step = { name: found?.name, id };
      let mine;
      for (const view of views) if (!mine && found && !await stranger(view, kind, step, found)) mine = view;
      const leadsTo = kind === 'domain' && found?.name === name && typeof found.service === 'string' && found.service.trim() && found.service !== record.name ? found.service : null;
      items.push({ id, ours: Boolean(mine), leadsTo, ...(kind === 'pullzone' && { script: mine?.steps.script?.id }) });
    }
    return items;
  }
  // One command for what one create call made: a script and its own pull zone, or the one that is there.
  function together(items) {
    const ours = items.filter(item => item.ours), of = kind => ours.filter(item => item.kind === kind);
    const zone = of('pullzone').find(item => of('script').some(({ id }) => String(id) === String(item.script)));
    const script = zone ? { kind: 'script', id: zone.script } : of('script')[0];
    return [script, zone ?? (script ? undefined : of('pullzone')[0]), of('domain')[0]].filter(Boolean).map(({ kind, id }) => [kind, id]);
  }

  const hint = provider.listIsHint ? ' A list of Bunny that does not show a name is a hint and not a proof.' : '';
  const foreign = 'It is not shown to be of this install. If it is yours, delete it in the dashboard of the provider.';

  const elsewhere = ({ kind, name }, { leadsTo }) => `${kind} ${name} leads to the Worker ${quoted(leadsTo.replace(HIDDEN, '?'))}. That is not of this install, and this command does not change it.`;

  // An older package can have changed the store after a run of this command that stopped. Its intent is then of no use.
  function dropOldFence(record) {
    if (!record.fence || record.fence.storeId === record.storeId && record.fence.from === record.generation) return;
    delete record.fence;
    save(record);
  }

  // The found resource of a step can be the one of an earlier create that was given up (#4749). The later create can then
  // still land, so the store gets the next generation before the step is taken. The caller saves the record.
  async function raise(record, kinds, options) {
    dropOldFence(record);
    const { note, generation } = await fence(record, { no: text => refuse(`${kinds.join(' and ')} was not accepted. ${text}`),
      again: () => commandOf(record, options), actor: options.actor, undone: 'accepted',
      made: kind => kinds.includes(kind) || record.steps[kind]?.state === 'created' });
    if (generation) record.generation = generation;
    delete record.fence;
    return note;
  }

  // kinds: the steps to give up. With none, a change of the generation that began is only ended. options: those of the
  // command of the owner, for the commands that are printed.
  async function giveUp(record, kinds, options) {
    const again = () => commandOf(record, options);
    const no = text => refuse(`${kinds.join(' and ') || 'The unknown step'} was not ${kinds.length ? 'given up' : 'changed'}. ${text}`);
    dropOldFence(record);
    if (!kinds.length && !record.fence) return;
    const names = kinds.map(kind => ({ kind, name: record.steps[kind].name })), there = [], others = [];
    for (const entry of names) {
      let items;
      try { items = await shown(record, entry, READS); }
      catch { no(`The provider did not say if ${entry.kind} ${entry.name} is there. The store was not changed. ${again()}`); }
      others.push(...items.filter(item => item.leadsTo).map(item => elsewhere(entry, item)));
      there.push(...items.filter(item => !item.leadsTo).map(item => ({ ...item, ...entry })));
    }
    // "install" would then put this host name on the Worker of this install.
    if (others.length && (options.verb ?? 'install') === 'install' && [undefined, record.origin].includes(options.origin)) {
      no(`The store was not changed.\n${others.join('\n')}\nGive "install" another host name with --origin, or give the step up with "remove".`);
    }
    if (there.length) {
      const lines = there.map(({ kind, name, id, ours }) => `${kind} ${name} is there, with id ${quoted(String(id))}.${ours ? '' : ` ${foreign}`}`);
      const found = together(there), rest = kinds.filter(kind => record.steps[kind].state === 'sent' && !there.some(item => item.kind === kind));
      if (found.length) lines.push(commandOf(record, { ...options, resolve: Object.fromEntries(found), abandon: rest }));
      no(`The store was not changed.\n${lines.join('\n')}`);
    }
    const list = record.abandoned ?? [], isNew = ({ kind, name }) => !list.some(item => item.kind === kind && item.name === name);
    if (list.length + names.filter(isNew).length > GIVEN_UP_LIMIT) no(`The record has ${list.length} names that were given up, and it takes no more. The store was not changed. Use a new record.`);

    const { note, generation, noFence } = await fence(record, { no, again, actor: options.actor, undone: 'given up',
      made: kind => !kinds.includes(kind) && record.steps[kind]?.state === 'created' });
    // One save. Before it the record has the step and the old generation, and a repeat goes on from there.
    if (generation) record.generation = generation;
    delete record.fence;
    record.abandoned = [...list.filter(item => !names.some(({ kind, name }) => item.kind === kind && item.name === name)),
      ...names.map(entry => ({ ...entry, at: now(), ...(noFence && { noFence }) }))];
    if (!record.abandoned.length) delete record.abandoned;
    for (const kind of kinds) delete record.steps[kind];
    save(record);
    for (const { kind, name } of names) out(`given up: ${kind} ${name}. The provider does not show it${kind === 'domain' && others.length ? ' for this install' : ''}.${hint}`);
    for (const line of others) out(line);
    out(note);
  }

  // Which commands bring the tokens back to work. made: if this part of the service is recorded as there after this.
  function untilWhen(record, made, chain) {
    const parts = needed.map(made);
    if (parts.some(Boolean) && !parts.every(Boolean)) return chain ? '"remove", and then "install"' : '"remove", then "install" with the older package, and then "upgrade" with this package';
    if (chain) return 'the next "install"';
    return parts.every(Boolean) && record.origin ? '"upgrade", and then "install"' : '"install" with the older package, and then "upgrade" with this package';
  }

  // Why no fence is needed, or the generation that the store has now.
  async function fence(record, { no, again, actor = 'install', undone, made }) {
    const step = record.steps.database, api = provider.kinds.database;
    const unread = () => no(`The store was not read. The store was not changed. ${again()}`);
    const without = (noFence, more = '') => ({ noFence, note: `No fence was made: ${NO_FENCE[noFence]}.${more}` });
    if (step?.state === 'deleted' && !step.unproven) return without('store_gone');
    if (!['created', 'deleted'].includes(step?.state)) no('The record names no store database that can be read. The store was not changed. Run "status".');
    let found, gone = false;
    try {
      found = await api.read(step.id);
      if (!found) gone = await isGone('database', step) && ((record.keyMark ?? record.account) === provider.keyMark || await seesAccount(record));
    } catch { unread(); }
    if (gone) return without('store_gone');
    if (!found) no(`The store database ${step.name} was not found, and nothing proves that it is gone. The store was not changed. Use the key of this install. ${again()}`);
    if (step.state === 'deleted') no(`The store database ${step.name} is recorded as removed, and it is there. The store was not changed. Delete it in the dashboard of the provider. ${again()}`);
    let other, state;
    try {
      other = await stranger(record, 'database', step, found);
      if (!other) state = await store.read(accessTo(record));
    } catch { unread(); }
    if (other) no('The recorded database has another name. The store was not changed. Run "status".');
    const { version, writer } = state;
    if (version > store.version) no('The store has a newer schema than this package. The store was not changed. Use the newer package.');
    if (version === 1) return without('version_1', ' If the lost create lands late, that service can use this store. ' +
      'It is off until its host name is on. Look for a service with this name in the dashboard of the provider before you use the store again.');
    // Such a store takes no request at all. Only a restore gives it rows again, and it gives a later generation too. A
    // store that was never set up is not that: the next set-up gives it the generation of the lost service.
    if (!version || !writer) {
      if (!record.store.setUp) no('The record does not say that the store was set up, and the store has no writer. The next "install" would set it up for the lost service too. The store was not changed. ' +
        'Run "remove --delete-store", and then this command again.');
      return without('no_writer', ' A restore of a copy gives it a later writer generation.');
    }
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
          else await raiseOlder(driver, record.storeId, from);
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
      return { generation: to, note: `The store has writer generation ${to} now, so it refuses a service that lands late with generation ${from}. Each token, passkey and approval stays, and works again after ${untilWhen(record, made, chain)}. A passkey works only while the service has the same host name. ` +
        'Until then a service that runs answers 503 on each protected route.' };
    }
    // The answer of the store itself: this claim changed nothing, so it goes from the record.
    if (sent === 'refused') {
      delete record.fence;
      save(record);
      if (now?.generation === from) no('The store refused the next writer generation. The store was not changed. Run "status".');
    }
    if (now && now.generation !== from && !(now.generation === to && mine)) wrong(now.generation);
    throw Object.assign(new Error(`not confirmed: the store did not show its new writer generation. The step was not ${undone}. ${again()}`), { exitCode: 3 });

    function wrong(seen) {
      no(`The store has writer generation ${seen}, and the record has ${from}. Another command changed it: use the newest record of this install. Run "status".`);
    }
  }

  // The recorded resource has the name of this entry: then that name is there, and only another one can be the lost one.
  const isHeld = (record, { kind, name }) => record.steps[kind]?.state === 'created' &&
    (kind === 'domain' ? record.steps[kind].name === name : true);

  // For "status". Gives the lines, each with good or not.
  async function namesOf(record) {
    const lines = [];
    for (const entry of givenUp(record)) {
      const { kind, name } = entry;
      let items;
      try { items = await shown(record, entry); }
      catch { lines.push({ good: false, text: `given up by you, and not read: ${kind} ${name}. Run "status" again.` }); continue; }
      // Why the store does not refuse it by its generation.
      const why = Object.hasOwn(NO_FENCE, entry.noFence ?? '') ? ` No fence was made then: ${NO_FENCE[entry.noFence]}.` : '';
      if (!items.length) lines.push({ good: true, text: `given up by you: ${kind} ${name}. One read does not show ${isHeld(record, entry) ? `another one than the ${kind} of this install` : 'it'}.${hint}${why}` });
      // Beside a whole service, "remove" would end its host name and passkeys too.
      for (const item of items) lines.push(item.leadsTo ? { good: true, text: `given up by you: ${elsewhere(entry, item)}${why}` } : { good: false, text: `given up by you, and it is there: ${kind} ${name}, with id ${quoted(String(item.id))}. ${!item.ours ? foreign
        : isWhole(record) ? 'The service of this install is another one. Delete only this id in the dashboard of the provider.' : 'Run "remove", and then "install".'}${why}` });
    }
    return lines;
  }

  // For "remove": delete each given-up resource that is there and ours, and read that it is gone. true when none is left.
  async function removeNames(record, options) {
    const lost = [];
    // A zone that is left and has no recorded script is known only by a script that was given up.
    let good = true, zoneLeft = record.steps.pullzone?.state === 'sent' || record.steps.pullzone?.state === 'created' && !record.steps.script?.id;
    const bad = text => { good = false; out(`not confirmed: ${text}`); };
    // A pull zone is known only by its script, so it goes first.
    const order = kind => [...provider.order].reverse().indexOf(kind);
    for (const entry of givenUp(record).sort((a, b) => order(a.kind) - order(b.kind))) {
      const { kind, name } = entry, fail = text => { bad(text); if (kind === 'pullzone') zoneLeft = true; };
      let items;
      try { items = await shown(record, entry, READS); }
      catch { fail(`${kind} ${name}, which you gave up, was not read. Run "remove" again.`); continue; }
      if (!items.length) out(`given up by you: ${kind} ${name}. The provider does not show ${isHeld(record, entry) ? `another one than the ${kind} of this install` : 'it'}.${hint}`);
      const unknown = record.steps[kind]?.state === 'sent';
      for (const item of items) {
        const { id, ours, script } = item;
        if (item.leadsTo) { out(`given up by you: ${elsewhere(entry, item)}`); continue; }
        const which = `${kind} ${name}, with id ${quoted(String(id))}`;
        // It can be the one of the later create call that is not known either.
        if (unknown && ours) { fail(`${which}, is there, and the last create of a ${kind} is not known. It was not deleted.`); lost.push({ kind, id, ours, script }); continue; }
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
    if (lost.length) out(commandOf(record, { ...options, resolve: Object.fromEntries(together(lost)), abandon: [] }));
    return good;
  }

  // Where one name can have one resource only, the entry ends when "install" made that name again and it reads back. A
  // custom domain stays: after a change of the host name, a late call can bring the old one back.
  async function endNames(record) {
    if (provider.listIsHint || !record.abandoned) return;
    const left = [];
    for (const entry of record.abandoned) {
      const step = record.steps[entry.kind];
      const made = entry.kind !== 'domain' && step?.state === 'created' && step.name === entry.name && await provider.kinds[entry.kind].read(step.id).catch(() => null);
      if (!made || await stranger(record, entry.kind, step, made)) left.push(entry);
    }
    if (left.length === record.abandoned.length) return;
    if (left.length) record.abandoned = left; else delete record.abandoned;
    save(record);
  }

  return { giveUp, raise, namesOf, removeNames, endNames };
}
