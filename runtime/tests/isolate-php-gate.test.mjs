import test from 'node:test';
import assert from 'node:assert/strict';
import { engineSrc } from './engine-src.mjs';
import { createIsolatePhpGate } from '../isolate-php-gate.mjs';

test('a reader turn cannot disable the actor gate with its request environment', () => {
	const source = engineSrc();
	assert.match(source, /engine\.rt\.isolateGateOn = readers > 0/);
	assert.match(source, /if \(readers\) \{\s*engine\.rt\.readerIndex = readerIndex\(env, ctx\.id\);\s*engine\.rt\.objectIdentity = ctx\.id\.toString\(\);\s*ensureIsolatePhpGate\(\)\.register/);
	assert.match(source, /let isolatePhpGate = null/);
	assert.match(source, /rt\.isolateGateOn === true/);
	assert.doesNotMatch(source, /const gateOn = readerCount\(ENV\)/);
});

function actor(retire = async () => true) {
	const owner = { retire };
	return owner;
}

test('one actor keeps its permit through a run and can enter again', async () => {
	const gate = createIsolatePhpGate();
	const first = actor();
	const release = await gate.enter(first, first.retire);
	assert.equal(typeof release, 'function');
	assert.equal(gate.assertOwner(first), true);
	assert.equal(await gate.enter(first, first.retire), null, 'the active permit cannot overlap itself');
	release();
	release();
	assert.equal(gate.assertOwner(first), false);
	const again = await gate.enter(first, first.retire);
	assert.equal(typeof again, 'function');
	again();
	assert.equal(gate.failed, false);
});

test('a second actor waits for an exact checked retirement before boot', async () => {
	let finish;
	const first = actor(() => new Promise(resolve => { finish = resolve; }));
	const second = actor();
	const gate = createIsolatePhpGate();
	const firstRelease = await gate.enter(first, first.retire);
	firstRelease();
	const switchAttempt = gate.enter(second, second.retire);
	assert.equal(gate.assertOwner(first), false, 'retirement is not a boot permit');
	assert.equal(gate.assertOwner(second), false, 'switch has not been checked');
	assert.equal(await gate.enter(first, first.retire), null, 'another run cannot start during retirement');
	finish(true);
	const secondRelease = await switchAttempt;
	assert.equal(typeof secondRelease, 'function');
	assert.equal(gate.assertOwner(second), true);
	assert.equal(gate.assertOwner(first), false);
	secondRelease();
});

test('failed or thrown retirement closes readers but lets the primary recover', async () => {
	for (const retirement of [async () => false, async () => { throw new Error('drain failed'); }]) {
		const gate = createIsolatePhpGate();
		const first = actor(retirement);
		const second = actor();
		const release = await gate.enter(first, first.retire, { reader: true });
		release();
		assert.equal(await gate.enter(second, second.retire, { reader: true }), null);
		assert.equal(gate.failed, true);
		assert.equal(await gate.enter(first, first.retire, { reader: true }), null);
		const recovered = await gate.enter(first, first.retire);
		assert.equal(typeof recovered, 'function', 'the primary must recover');
		assert.equal(gate.assertOwner(first), true);
		recovered();
	}
});

test('a PHP boot failure refuses readers but permits a primary recovery', async () => {
	const gate = createIsolatePhpGate();
	const first = actor();
	const release = await gate.enter(first, first.retire);
	assert.equal(gate.fail(first, 'boot-failed', { token: gate.leaseToken(first) }), true);
	assert.equal(gate.assertOwner(first), false);
	release();
	assert.equal(await gate.enter(first, first.retire, { reader: true }), null);
	const recovered = await gate.enter(first, first.retire);
	assert.equal(typeof recovered, 'function');
	recovered();
});

test('a late boot failure cannot revoke a newer lease on the same actor', async () => {
	const gate = createIsolatePhpGate();
	const primary = actor();
	const firstRelease = await gate.enter(primary, primary.retire);
	const oldToken = gate.leaseToken(primary);
	firstRelease();
	const secondRelease = await gate.enter(primary, primary.retire);
	assert.notEqual(gate.leaseToken(primary), oldToken);
	assert.equal(gate.fail(primary, 'late-boot-failure', { token: oldToken }), false);
	assert.equal(gate.assertOwner(primary), true);
	assert.equal(gate.failed, false);
	secondRelease();
});

test('an unoffered primary memory closes readers but keeps the current lease through boot', async () => {
	const gate = createIsolatePhpGate();
	const primary = actor();
	const release = await gate.enter(primary, primary.retire);
	assert.equal(gate.fail(primary, 'unoffered-primary-memory', { token: gate.leaseToken(primary), fence: false }), true);
	assert.equal(gate.assertOwner(primary), true);
	assert.equal(gate.canReaderEnter(actor()), false);
	assert.equal(gate.readerRefusalReason(actor()), 'unsafe');
	release();
	const recovered = await gate.enter(primary, primary.retire);
	assert.equal(typeof recovered, 'function');
	recovered();
});

test('a primary reset after an unoffered drop fences its surviving lease', async () => {
	const gate = createIsolatePhpGate();
	const oldPrimary = actor();
	const newPrimary = actor();
	const oldRelease = await gate.enter(oldPrimary, oldPrimary.retire, { identity: 'php-0' });
	const token = gate.leaseToken(oldPrimary);
	assert.equal(gate.fail(oldPrimary, 'unoffered-primary-memory', { token, fence: false }), true);
	assert.equal(gate.assertOwner(oldPrimary), true);
	assert.equal(gate.register(newPrimary, 'php-0'), true);
	assert.equal(gate.assertOwner(oldPrimary), false);
	const newRelease = await gate.enter(newPrimary, newPrimary.retire, { identity: 'php-0' });
	assert.equal(typeof newRelease, 'function', 'the new primary must not wait behind the dead lease');
	oldRelease();
	assert.equal(gate.assertOwner(newPrimary), true, 'the old finally cannot release the new lease');
	newRelease();
});

test('a reader boot refusal clears only its idle memory ownership', async () => {
	const gate = createIsolatePhpGate();
	const first = actor();
	const second = actor();
	const release = await gate.enter(first, first.retire, { identity: 'pf-reader-0', reader: true });
	assert.equal(gate.clearOwner(first), true);
	assert.equal(gate.assertOwner(first), true, 'the refused turn still holds its lease until finally');
	assert.equal(gate.failed, false);
	release();
	const next = await gate.enter(second, second.retire, { identity: 'pf-reader-1', reader: true });
	assert.equal(typeof next, 'function', 'the next reader need not retire a runtime that never booted');
	assert.equal(gate.failed, false);
	next();
});

test('a missing retirement callback refuses a reader with a live prior owner', async () => {
	const refs = [];
	const gate = createIsolatePhpGate({ weakRef: value => {
		const ref = { value, deref() { return this.value; } };
		refs.push(ref);
		return ref;
	} });
	const first = actor();
	const second = actor();
	const release = await gate.enter(first, first.retire, { reader: true });
	release();
	refs[1].value = undefined;
	assert.equal(await gate.enter(second, second.retire, { reader: true }), null);
	assert.equal(gate.failed, true);
});

test('a collected idle owner lets another reader ask the boot ledger', async () => {
	const refs = [];
	const events = [];
	const gate = createIsolatePhpGate({ weakRef: value => {
		const ref = { value, deref() { return this.value; } };
		refs.push(ref);
		return ref;
	}, log: event => events.push(event) });
	const first = actor();
	const second = actor();
	const release = await gate.enter(first, first.retire, { identity: 'pf-reader-0', reader: true });
	release();
	refs[0].value = undefined;
	assert.equal(gate.canReaderEnter(second), true);
	const next = await gate.enter(second, second.retire, { identity: 'pf-reader-1', reader: true });
	assert.equal(typeof next, 'function');
	assert.equal(gate.failed, false);
	assert.equal(events.filter(event => event.event === 'collected-owner-cleared').length, 1);
	next();
});

test('a replacement instance of the same object fences an aborted PHP lease', async () => {
	const events = [];
	const gate = createIsolatePhpGate({ log: event => events.push(event) });
	const oldPrimary = actor();
	const newPrimary = actor();
	const staleRelease = await gate.enter(oldPrimary, oldPrimary.retire, { identity: 'php-0' });
	assert.equal(gate.register(newPrimary, 'php-0'), true);
	assert.equal(gate.assertOwner(oldPrimary), false);
	assert.equal(gate.failed, true);
	const recovered = await gate.enter(newPrimary, newPrimary.retire, { identity: 'php-0' });
	assert.equal(typeof recovered, 'function');
	staleRelease();
	assert.equal(gate.assertOwner(newPrimary), true, 'old finally must not release the new lease');
	assert.equal(events.at(-1).reason, 'same-object-replaced');
	recovered();
});

test('an idle object replacement keeps reader admission available', async () => {
	const events = [];
	const gate = createIsolatePhpGate({ log: e => events.push(e) });
	const oldReader = actor();
	const newReader = actor();
	const release = await gate.enter(oldReader, oldReader.retire, { identity: 'pf-reader-0', reader: true });
	release();
	assert.equal(gate.register(newReader, 'pf-reader-0'), true);
	assert.equal(gate.failed, false);
	assert.equal(gate.canReaderEnter(newReader), true);
	const next = await gate.enter(newReader, newReader.retire, { identity: 'pf-reader-0', reader: true });
	assert.equal(typeof next, 'function');
	assert.equal(events.at(-1).event, 'idle-object-replaced');
	next();
});

test('a reader preflight refuses a warm primary without changing ownership', async () => {
	const gate = createIsolatePhpGate();
	const primary = actor();
	const reader = actor();
	const release = await gate.enter(primary, primary.retire, { identity: 'php-0' });
	assert.equal(gate.canReaderEnter(reader), false);
	assert.equal(gate.readerRefusalReason(reader), 'active-other');
	release();
	assert.equal(gate.canReaderEnter(reader), false);
	assert.equal(gate.readerRefusalReason(reader), 'warm-primary');
	assert.equal(gate.failed, false);
});

test('reader preflight admits another request to its own active or reserved actor', async () => {
	const gate = createIsolatePhpGate();
	const reader = actor();
	const other = actor();
	const first = await gate.enter(reader, reader.retire, { identity: 'pf-reader-0', reader: true });
	assert.equal(gate.canReaderEnter(reader), true, 'the second request waits on the same actor lock');
	assert.equal(gate.canReaderEnter(other), false);
	assert.equal(gate.readerRefusalReason(other), 'active-other');
	first();
	const hold = await gate.enter(other, other.retire, { identity: 'pf-reader-1', reader: true });
	const pending = gate.enter(reader, reader.retire, { identity: 'pf-reader-0', reader: true, waitMs: 100 });
	hold(); // reader is reserved for a later microtask
	assert.equal(gate.canReaderEnter(reader), true);
	const next = await pending;
	assert.equal(typeof next, 'function');
	next();
});

test('reconstructing an idle reader does not fence a primary admission', async () => {
	let finishRetirement;
	const oldReader = actor(() => new Promise(resolve => { finishRetirement = resolve; }));
	const newReader = actor();
	const primary = actor();
	const gate = createIsolatePhpGate();
	const readerRelease = await gate.enter(oldReader, oldReader.retire, { identity: 'pf-reader-0', reader: true });
	readerRelease();
	const pendingPrimary = gate.enter(primary, primary.retire, { identity: 'php-0', waitMs: 100 });
	assert.equal(gate.register(newReader, 'pf-reader-0'), true);
	assert.equal(gate.failed, false);
	finishRetirement(true);
	const primaryRelease = await pendingPrimary;
	assert.equal(typeof primaryRelease, 'function');
	assert.equal(gate.assertOwner(primary), true);
	primaryRelease();
});

test('new instance removes a dead primary waiter before the reader releases', async () => {
	const gate = createIsolatePhpGate();
	const reader = actor();
	const oldPrimary = actor();
	const newPrimary = actor();
	const release = await gate.enter(reader, reader.retire, { identity: 'pf-reader-0', reader: true });
	const oldWait = gate.enter(oldPrimary, oldPrimary.retire, { identity: 'php-0', waitMs: 1000, priority: true });
	assert.equal(gate.register(newPrimary, 'php-0'), true);
	assert.equal(await oldWait, null);
	release();
	const next = await gate.enter(newPrimary, newPrimary.retire, { identity: 'php-0' });
	assert.equal(typeof next, 'function');
	next();
});

test('a primary retries a busy reader retirement within its wait bound', async () => {
	let attempts = 0;
	const reader = actor(async () => ++attempts < 3 ? 'busy' : true);
	const primary = actor();
	const gate = createIsolatePhpGate();
	const release = await gate.enter(reader, reader.retire, { identity: 'pf-reader-0', reader: true });
	release();
	const next = await gate.enter(primary, primary.retire, { identity: 'php-0', waitMs: 1000, priority: true });
	assert.equal(typeof next, 'function');
	assert.equal(attempts, 3);
	assert.equal(gate.failed, false);
	next();
});

test('a primary stops retrying an always-busy reader and recovers', async () => {
	const reader = actor(async () => 'busy');
	const primary = actor();
	const gate = createIsolatePhpGate();
	const release = await gate.enter(reader, reader.retire, { identity: 'pf-reader-0', reader: true });
	release();
	const next = await gate.enter(primary, primary.retire, { identity: 'php-0', waitMs: 2, priority: true });
	assert.equal(typeof next, 'function');
	assert.equal(gate.failed, true);
	next();
});

test('abandoning a hung run releases its lease and fences a late finally', async () => {
	const gate = createIsolatePhpGate();
	const primary = actor();
	const staleRelease = await gate.enter(primary, primary.retire, { identity: 'php-0' });
	assert.equal(gate.forceRelease(primary, 'abandon-run'), true);
	const freshRelease = await gate.enter(primary, primary.retire, { identity: 'php-0' });
	assert.equal(typeof freshRelease, 'function');
	staleRelease();
	assert.equal(gate.assertOwner(primary), true);
	freshRelease();
});

test('abandoning a run during retirement fences its future admission', async () => {
	let finishRetirement;
	const reader = actor(() => new Promise(resolve => { finishRetirement = resolve; }));
	const primary = actor();
	const gate = createIsolatePhpGate();
	const firstRelease = await gate.enter(reader, reader.retire, { identity: 'pf-reader-0', reader: true });
	firstRelease();
	const pending = gate.enter(primary, primary.retire, { identity: 'php-0' });
	assert.equal(gate.forceRelease(primary, 'abandon-run'), true);
	const recovered = await gate.enter(primary, primary.retire, { identity: 'php-0' });
	assert.equal(typeof recovered, 'function');
	finishRetirement(true);
	assert.equal(await pending, null);
	assert.equal(gate.assertOwner(primary), true);
	recovered();
});

test('a new instance replaces an old admission still waiting for retirement', async () => {
	let finishRetirement;
	const reader = actor(() => new Promise(resolve => { finishRetirement = resolve; }));
	const oldPrimary = actor();
	const newPrimary = actor();
	const gate = createIsolatePhpGate();
	const firstRelease = await gate.enter(reader, reader.retire, { identity: 'pf-reader-0', reader: true });
	firstRelease();
	const oldAdmission = gate.enter(oldPrimary, oldPrimary.retire, { identity: 'php-0' });
	assert.equal(gate.register(newPrimary, 'php-0'), true);
	const recovered = await gate.enter(newPrimary, newPrimary.retire, { identity: 'php-0' });
	assert.equal(typeof recovered, 'function');
	finishRetirement(true);
	assert.equal(await oldAdmission, null);
	assert.equal(gate.assertOwner(newPrimary), true);
	recovered();
});

test('a reserved waiter cannot enter after its object is replaced', async () => {
	const gate = createIsolatePhpGate();
	const reader = actor();
	const oldPrimary = actor();
	const newPrimary = actor();
	const readerRelease = await gate.enter(reader, reader.retire, { identity: 'pf-reader-0', reader: true });
	const waiting = gate.enter(oldPrimary, oldPrimary.retire, { identity: 'php-0', waitMs: 100, priority: true });
	readerRelease(); // reserves the old instance, which has not resumed yet
	assert.equal(gate.register(newPrimary, 'php-0'), true);
	assert.equal(await waiting, null);
	const recovered = await gate.enter(newPrimary, newPrimary.retire, { identity: 'php-0' });
	assert.equal(typeof recovered, 'function');
	recovered();
});

test('a reader leaves a warm primary running and falls back', async () => {
	let retired = 0;
	const primary = actor(async () => { retired++; return true; });
	const reader = actor();
	const gate = createIsolatePhpGate();
	const primaryRelease = await gate.enter(primary, primary.retire, { identity: 'php-0' });
	primaryRelease();
	assert.equal(await gate.enter(reader, reader.retire, { identity: 'pf-reader-0', reader: true }), null);
	assert.equal(retired, 0);
	const nextCart = await gate.enter(primary, primary.retire, { identity: 'php-0' });
	assert.equal(typeof nextCart, 'function');
	nextCart();
});

test('a reader aborted while holding the gate cannot starve the primary forever', async () => {
	const gate = createIsolatePhpGate();
	const reader = actor();
	const primary = actor();
	const staleRelease = await gate.enter(reader, reader.retire, { identity: 'pf-reader-0', reader: true });
	const nextCart = await gate.enter(primary, primary.retire, { identity: 'php-0', waitMs: 1, priority: true });
	assert.equal(typeof nextCart, 'function');
	assert.equal(gate.failed, true);
	staleRelease();
	assert.equal(gate.assertOwner(primary), true);
	nextCart();
});

test('a dead reader reservation remains a reader after its prior owner is reconstructed', async () => {
	const gate = createIsolatePhpGate();
	const oldReader = actor(() => new Promise(() => {}));
	const waitingReader = actor();
	const rebuiltReader = actor();
	const primary = actor();
	const release = await gate.enter(oldReader, oldReader.retire, { identity: 'pf-reader-0', reader: true });
	release();
	void gate.enter(waitingReader, waitingReader.retire, { identity: 'pf-reader-1', reader: true });
	gate.register(rebuiltReader, 'pf-reader-0');
	const cart = await gate.enter(primary, primary.retire, { identity: 'php-0', waitMs: 5, priority: true });
	assert.equal(typeof cart, 'function', 'primary recovers from the dead reader reservation');
	assert.equal(gate.failed, true);
	cart();
});

test('a waiting primary reserves the next permit before a reader can cut ahead', async () => {
	const gate = createIsolatePhpGate();
	const reader = actor();
	const primary = actor();
	const firstRelease = await gate.enter(reader, reader.retire);
	const waitingPrimary = gate.enter(primary, primary.retire, { waitMs: 100, priority: true });
	assert.equal(await gate.enter(reader, reader.retire), null);
	firstRelease();
	assert.equal(await gate.enter(reader, reader.retire), null, 'release reserves the primary place synchronously');
	const primaryRelease = await waitingPrimary;
	assert.equal(typeof primaryRelease, 'function');
	assert.equal(gate.assertOwner(primary), true);
	primaryRelease();
});

test('priority waiters are granted before earlier ordinary waiters', async () => {
	const gate = createIsolatePhpGate();
	const owner = actor();
	const ordinary = actor();
	const priority = actor();
	const firstRelease = await gate.enter(owner, owner.retire);
	const ordinaryPromise = gate.enter(ordinary, ordinary.retire, { waitMs: 100 });
	const priorityPromise = gate.enter(priority, priority.retire, { waitMs: 100, priority: true });
	firstRelease();
	const priorityRelease = await priorityPromise;
	assert.equal(typeof priorityRelease, 'function');
	assert.equal(gate.assertOwner(priority), true);
	priorityRelease();
	const ordinaryRelease = await ordinaryPromise;
	assert.equal(typeof ordinaryRelease, 'function');
	ordinaryRelease();
});

test('timed-out wait is removed and cannot take a later permit', async () => {
	const gate = createIsolatePhpGate();
	const first = actor();
	const late = actor();
	const next = actor();
	const firstRelease = await gate.enter(first, first.retire);
	assert.equal(await gate.enter(late, late.retire, { waitMs: 1, priority: true }), null);
	firstRelease();
	const nextRelease = await gate.enter(next, next.retire);
	assert.equal(typeof nextRelease, 'function');
	assert.equal(gate.assertOwner(late), false);
	nextRelease();
});

test('an aborted primary wait leaves the queue and an already aborted request never enters', async () => {
	const gate = createIsolatePhpGate();
	const first = actor();
	const departed = actor();
	const next = actor();
	const controller = new AbortController();
	const firstRelease = await gate.enter(first, first.retire);
	const waiting = gate.enter(departed, departed.retire, { waitMs: 100, priority: true, signal: controller.signal });
	controller.abort();
	assert.equal(await waiting, null);
	firstRelease();
	assert.equal(await gate.enter(departed, departed.retire, { signal: controller.signal }), null);
	const nextRelease = await gate.enter(next, next.retire);
	assert.equal(typeof nextRelease, 'function');
	assert.equal(gate.assertOwner(next), true);
	nextRelease();
});
