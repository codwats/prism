// Pool mark (#548): a dot on every sleeve of a pool batch, behind the PRISM's
// Pool marks toggle. Its Done tick is its own, per batch; a ticked pool batch
// that turns core lists its stale Pool mark under Marks to Clear.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/scryfall-timers.mjs';

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
	clear: () => store.clear(),
};
// Permissive DOM fakes for the build-page handlers (as in deck-source-url-forms.test.js).
function fakeElement() {
	const own = { value: '', querySelectorAll: () => [], querySelector: () => null, closest: () => null };
	const el = new Proxy(function () {}, {
		get: (_, key) => {
			if (key in own) return own[key];
			if (key === Symbol.toPrimitive) return () => '';
			if (typeof key === 'symbol') return undefined;
			return el;
		},
		set: (_, key, v) => { own[key] = v; return true; },
		apply: () => el,
	});
	return el;
}
globalThis.document = { getElementById: () => fakeElement(), querySelector: () => null, querySelectorAll: () => [], createElement: () => fakeElement(), createTextNode: () => fakeElement(), body: fakeElement(), head: { querySelector: () => null } };
globalThis.window = { location: { hash: '' }, addEventListener: () => {}, removeEventListener: () => {} };
globalThis.fetch = async () => new Response('{}', { status: 500 });

const { createPrism, createDeck, processCards } = await import('../js/modules/processor.js');
const { applySwap, openRemovals, removalOpenCopies, removalKey } = await import('../js/modules/swap.js');
const { poolMarkKey } = await import('../js/modules/pool-mark.js');
const { planSleeveReuse } = await import('../js/modules/sleeve-reuse.js');
const { state } = await import('../js/core/state.js');
const { handleDeleteConfirm, handleClearRemoved } = await import('../js/features/deck-list.js');
const { openAddDeckDialog, handleDeckFormSubmit } = await import('../js/features/deck-form.js');
const elements = new Proxy({}, { get: (t, k) => (t[k] ??= fakeElement()) });
state.elements = elements;

const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });
const find = (prism, name) => processCards(prism).find((c) => c.name === name);
const poolRows = (prism) => openRemovals(prism).filter((r) => r.poolMark);
// The Pool mark tick of Sol Ring's pool batch, as the Pool marks to add view keys it.
const poolTick = (prism) => {
	const sol = find(prism, 'Sol Ring');
	return poolMarkKey(sol, sol.batches.find((b) => b.isPool));
};

// Sol Ring shared by Alpha and Beta: one pool batch, stripes and Pool mark ticked.
function sharedSolRing() {
	const prism = createPrism('T');
	prism.usePoolMarks = true;
	prism.decks = [
		createDeck({ id: 'A', name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [card('Sol Ring'), card('Opt')] }),
		createDeck({ id: 'B', name: 'Beta', bracket: 3, color: '#00FF00', stripePosition: 2, cards: [card('Sol Ring')] }),
	];
	prism.markedCards = ['Sol Ring', poolTick(prism)];
	return prism;
}

test('deleting a deck so a ticked pool batch turns core opens one Pool mark row; re-adding the deck closes it', async () => {
	state.currentPrism = sharedSolRing();
	state.deckToDelete = 'B';
	handleDeleteConfirm();
	const rows = poolRows(state.currentPrism);
	assert.deepEqual(rows.map((r) => [r.cardName, removalOpenCopies(r)]), [['Sol Ring', 1]]);

	openAddDeckDialog();
	elements.deckName.value = 'Beta again';
	elements.deckCommander.value = 'Ayula, Queen Among Bears';
	elements.deckList.value = 'Commander\n1 Ayula, Queen Among Bears\n\nDeck\n1 Sol Ring';
	elements.deckColor.value = '#0000FF';
	await handleDeckFormSubmit();
	assert.equal(state.currentPrism.decks.length, 2, 'the deck was added');
	assert.deepEqual(poolRows(state.currentPrism), [], 'Sol Ring is a pool batch again');
	assert.ok(state.currentPrism.markedCards.includes(poolTick(state.currentPrism)), 'its Pool mark is still painted');
});

test('a deck joining a ticked pool batch keeps the tick; more copies needing the mark retire it', () => {
	const joined = applySwap(sharedSolRing(), { outgoing: 'Opt', incoming: 'Sol Ring', deckIds: ['A'] }).prism;
	assert.ok(!joined.markedCards.includes(poolTick(joined)), 'Alpha\'s 2nd copy is core: Sol Ring has two batches');

	const prism = sharedSolRing();
	prism.decks.push(createDeck({ id: 'C', name: 'Gamma', bracket: 3, color: '#0000FF', stripePosition: 3, cards: [card('Ponder')] }));
	const third = applySwap(prism, { outgoing: 'Ponder', incoming: 'Sol Ring', deckIds: ['C'] }).prism;
	assert.ok(third.markedCards.includes(poolTick(third)), 'Gamma joined the same sleeve: still painted');

	prism.decks[1].cards.push(card('Ponder'));
	const twoEach = applySwap(applySwap(prism, { outgoing: 'Opt', incoming: 'Sol Ring', deckIds: ['A'] }).prism,
		{ outgoing: 'Ponder', incoming: 'Sol Ring', deckIds: ['B'] }).prism;
	assert.equal(find(twoEach, 'Sol Ring').batches.length, 1, 'one pool batch of two copies');
	assert.ok(!twoEach.markedCards.includes(poolTick(twoEach)), 'the second copy needs its Pool mark');
});

test('a plain Swap that turns the pool batch core lists the Pool mark only when it was ticked', () => {
	const ticked = applySwap(sharedSolRing(), { outgoing: 'Sol Ring', incoming: 'Arcane Signet', deckIds: ['B'] }).prism;
	assert.deepEqual(poolRows(ticked).map((r) => [r.cardName, r.previousQuantity, r.newQuantity]), [['Sol Ring', 1, 0]]);

	const unticked = sharedSolRing();
	unticked.markedCards = ['Sol Ring'];
	assert.deepEqual(poolRows(applySwap(unticked, { outgoing: 'Sol Ring', incoming: 'Arcane Signet', deckIds: ['B'] }).prism), []);
});

test('a card leaving every deck lists its Pool mark, and Sleeve reuse frees its sleeve by the deck marks alone', () => {
	const next = applySwap(sharedSolRing(), { outgoing: 'Sol Ring', incoming: 'Arcane Signet', deckIds: ['A', 'B'] }).prism;
	assert.equal(poolRows(next).length, 1);
	const freed = planSleeveReuse(next).freedSleeves.filter((s) => s.cardName === 'Sol Ring');
	assert.deepEqual(freed.map((s) => s.marks.map((m) => m.deckName).sort()), [['Alpha', 'Beta']]);
});

test('a Pool mark back in the same pool batch stays ticked, unless its row was cleared', () => {
	const key = poolTick(sharedSolRing());
	const out = (prism) => applySwap(prism, { outgoing: 'Sol Ring', incoming: 'Arcane Signet', deckIds: ['B'] }).prism;
	const back = (prism) => applySwap(prism, { outgoing: 'Arcane Signet', incoming: 'Sol Ring', deckIds: ['B'] }).prism;

	const returned = back(out(sharedSolRing()));
	assert.deepEqual(poolRows(returned), []);
	assert.ok(returned.markedCards.includes(key), 'still painted');

	state.currentPrism = out(sharedSolRing());
	const [row] = poolRows(state.currentPrism);
	handleClearRemoved(row.cardName, removalKey(row));
	const cleared = back(state.currentPrism);
	assert.ok(!cleared.markedCards.includes(key), 'cleared off the sleeve, so to add again');
});

test('a Pool mark tick left over from one batch never reads Done over copies painted since', () => {
	// Alpha and Beta run one Sol Ring; its Pool mark is painted on that one sleeve.
	const prism = sharedSolRing();
	prism.decks[1].cards.push(card('Ponder'));
	prism.decks.push(createDeck({ id: 'C', name: 'Gamma', bracket: 3, color: '#0000FF', stripePosition: 3, cards: [card('Ponder', 2)] }));
	const swap = (p, outgoing, deckId, copies = 1) => applySwap(p, { outgoing, incoming: 'Sol Ring', deckIds: [deckId], copies }).prism;
	const alpha2 = swap(prism, 'Opt', 'A'); // two batches: Pool A+B, Core A
	const gamma2 = swap(alpha2, 'Ponder', 'C', 2); // two Pool batches, two Pool copies
	const beta2 = swap(gamma2, 'Ponder', 'B'); // one batch of two Pool copies
	assert.equal(find(beta2, 'Sol Ring').batches.length, 1);
	assert.ok(!beta2.markedCards.includes(poolTick(beta2)), 'only one of the two copies has its Pool mark');
});

test('a card with two batches that leaves Pool lists the Pool mark its one-batch tick stood for', () => {
	const alpha2 = applySwap(sharedSolRing(), { outgoing: 'Opt', incoming: 'Sol Ring', deckIds: ['A'] }).prism;
	const core = applySwap(alpha2, { outgoing: 'Sol Ring', incoming: 'Arcane Signet', deckIds: ['B'] }).prism;
	assert.deepEqual(poolRows(core).map((r) => [r.cardName, r.previousQuantity, r.newQuantity]), [['Sol Ring', 1, 0]]);
});
