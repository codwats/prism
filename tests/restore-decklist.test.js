// #565: the wrong list pasted over a deck, then the right one put back, through
// the real Edit dialog save. The PRISM ends up as it was, except where the
// player ticked or cleared a card in between.
import test from 'node:test';
import assert from 'node:assert/strict';
import { on, reset } from './helpers/two-devices.mjs';

// Permissive DOM fakes for the build-page handlers (as in marks-to-clear-review.test.js).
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
Object.assign(globalThis.document, { getElementById: () => fakeElement(), querySelectorAll: () => [], createElement: () => fakeElement(), createTextNode: () => fakeElement(), body: fakeElement() });

const { ensureAuthReady } = await import('../js/modules/auth.js');
const S = await import('../js/modules/storage.js');
const { createPrism, createDeck, createSplitGroup, processCards } = await import('../js/modules/processor.js');
const { isCardDone } = await import('../js/core/utils.js');
const { openRemovals, removalOpenCopies, removalKey, closeRemoval } = await import('../js/modules/swap.js');
const { state } = await import('../js/core/state.js');
const { handleEditClick, handleEditConfirm, setCardMarked, handleClearRemoved } = await import('../js/features/deck-list.js');
state.elements = new Proxy({}, { get: (t, k) => (t[k] ??= fakeElement()) });
await ensureAuthReady();

const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });
const deck = (id, stripePosition, color, cards, extra = {}) =>
	createDeck({ id, name: id, bracket: 2, color, stripePosition, cards, ...extra });

// Two Constructed decks sharing Opt. The wrong list brings Beta's Sol Ring to
// Alpha, a card new to the PRISM (Shock) and two more Islands.
const RIGHT = '1 Opt\n1 Ponder\n10 Island';
const WRONG = '1 Sol Ring\n1 Shock\n12 Island';
function start(marked = ['Opt', 'Ponder', 'Island', 'Sol Ring']) {
	const prism = createPrism('P');
	prism.decks = [
		deck('Alpha', 1, '#FF0000', [card('Opt'), card('Ponder'), card('Island', 10)]),
		deck('Beta', 2, '#0000FF', [card('Opt'), card('Sol Ring')]),
	];
	prism.markedCards = marked;
	return use(prism);
}
function use(prism) {
	S.savePrism(prism);
	S.setCurrentPrism(prism.id);
	state.currentPrism = prism;
	state.processedCards = processCards(prism);
	return prism;
}
// Every name is already canonical, so no save waits on Scryfall.
const NAMES = ['Opt', 'Ponder', 'Island', 'Sol Ring', 'Shock', 'Brainstorm'];
async function paste(list, deckId = 'Alpha') {
	localStorage.setItem('scryfall_canonical_cache', JSON.stringify(Object.fromEntries(NAMES.map((n) => [n.toLowerCase(), n]))));
	handleEditClick(deckId);
	state.elements.deckList.value = list;
	// wa-color-picker gives its value back in lowercase.
	state.elements.deckColor.value = state.elements.deckColor.value.toLowerCase();
	await handleEditConfirm();
	state.processedCards = processCards(state.currentPrism);
}
const reload = () => { state.currentPrism = S.getCurrentPrism(); };
const done = (prism = state.currentPrism) => processCards(prism)
	.filter((c) => isCardDone(c, new Set(prism.markedCards))).map((c) => c.name).sort();
const toClear = (prism = state.currentPrism) => openRemovals(prism)
	.map((r) => `${r.cardName}/${r.deckName} ${removalOpenCopies(r)}`).sort();

test('replace then restore: the same cards are Done and nothing is left to clear', async () => {
	reset();
	start();
	const marks = [...state.currentPrism.markedCards].sort();
	await paste(WRONG);
	assert.deepEqual(done(), ['Opt'], 'the wrong list needs new marks on Sol Ring and Island');
	await paste(RIGHT);
	assert.deepEqual([...state.currentPrism.markedCards].sort(), marks);
	assert.deepEqual(done(), ['Island', 'Opt', 'Ponder', 'Sol Ring']);
	assert.deepEqual(toClear(), []);
});

test('a save that only puts the deck color in lowercase changes no mark', async () => {
	reset();
	start();
	const marks = [...state.currentPrism.markedCards].sort();
	await paste(RIGHT);
	assert.equal(state.currentPrism.decks[0].color, '#ff0000');
	assert.deepEqual([...state.currentPrism.markedCards].sort(), marks);
	assert.deepEqual(toClear(), []);
});

test('a cleared row and a later removal that differ in color case both survive a sync', async () => {
	reset();
	start();
	await paste('1 Ponder\n10 Island'); // the row says #FF0000, the deck is #ff0000 from here on
	handleClearRemoved('Opt', removalKey(openRemovals(state.currentPrism)[0]));
	await paste(RIGHT);
	setCardMarked('Opt', true);
	await paste('1 Ponder\n10 Island');
	assert.deepEqual(toClear(), ['Opt/Alpha 1']);
	const { removedCards } = state.currentPrism;
	assert.deepEqual(removedCards.map((r) => r.deckColor), ['#FF0000', '#ff0000']);
	const merged = S.mergeRemovedCards(removedCards, structuredClone(removedCards));
	assert.deepEqual(toClear({ removedCards: merged }), ['Opt/Alpha 1']);
});

test('a card another tab added to a deck meanwhile stays not Done', async () => {
	reset();
	start();
	await paste('1 Opt\n1 Ponder\n10 Island\n1 Sol Ring'); // un-ticks Sol Ring
	const stored = JSON.parse(localStorage.getItem('prism_data'));
	stored.prisms[state.currentPrism.id].decks.push(deck('Gamma', 3, '#00FF00', [card('Sol Ring')]));
	localStorage.setItem('prism_data', JSON.stringify(stored)); // this page never sees it
	await paste(RIGHT);
	const saved = S.getPrism(state.currentPrism.id);
	assert.equal(saved.decks.length, 3);
	assert.deepEqual(done(saved), ['Island', 'Opt', 'Ponder'], 'Gamma still needs its mark on Sol Ring');
});

test('a page behind another tab still restores when no deck gained a mark', async () => {
	const elsewhere = (change) => {
		const stored = JSON.parse(localStorage.getItem('prism_data'));
		change(stored.prisms[state.currentPrism.id]);
		localStorage.setItem('prism_data', JSON.stringify(stored));
	};
	const all = ['Island', 'Opt', 'Ponder', 'Sol Ring'];
	const cases = {
		'Beta moved first': [(p) => { p.decks[1].stripePosition = 5; }, null, all],
		'Alpha moved in between': [null, (p) => { p.decks[0].stripePosition = 5; }, all],
		'Alpha deleted in between': [null, (p) => { p.decks.shift(); }, all],
		'Beta deleted in between': [null, (p) => { p.decks.pop(); }, null],
	};
	for (const [name, [first, between, expected]] of Object.entries(cases)) {
		reset();
		start();
		if (first) elsewhere(first);
		await paste(WRONG);
		if (between) elsewhere(between);
		await paste(RIGHT);
		const saved = S.getPrism(state.currentPrism.id);
		if (expected) assert.deepEqual(done(saved), expected, name);
		assert.deepEqual(toClear(saved), [], name);
	}
});

test('a page reload and a second wrong list in between change nothing', async () => {
	reset();
	start();
	await paste(WRONG);
	reload();
	await paste('1 Sol Ring\n1 Brainstorm\n14 Island');
	reload();
	await paste(RIGHT);
	assert.deepEqual(done(), ['Island', 'Opt', 'Ponder', 'Sol Ring']);
	assert.deepEqual(toClear(), []);
	// Pasted over again, the cards that leave are listed: their marks are painted.
	await paste(WRONG);
	assert.deepEqual(toClear(), ['Opt/Alpha 1', 'Ponder/Alpha 1']);
});

test('a card ticked, un-ticked or cleared in between keeps that newer state', async () => {
	reset();
	start(['Opt', 'Ponder', 'Island']);
	await paste('1 Sol Ring\n1 Shock\n1 Brainstorm\n12 Island');
	setCardMarked('Sol Ring', true); // sleeved with both decks' marks
	setCardMarked('Shock', true); // ticked, then un-ticked: touched all the same
	setCardMarked('Shock', false);
	setCardMarked('Opt', false);
	const ponder = openRemovals(state.currentPrism).find((r) => r.cardName === 'Ponder');
	handleClearRemoved('Ponder', removalKey(ponder)); // Alpha's mark wiped off
	await paste(RIGHT);
	assert.deepEqual(done(), ['Island', 'Sol Ring']);
	assert.deepEqual(toClear(), ['Shock/Alpha 1', 'Sol Ring/Alpha 1']);
});

test('a card the right list no longer has is still listed', async () => {
	reset();
	start();
	await paste('1 Ponder\n1 Sol Ring\n10 Island'); // Opt leaves here, Ponder with the next list
	await paste('9 Island');
	assert.deepEqual(toClear(), ['Island/Alpha 1', 'Opt/Alpha 1', 'Ponder/Alpha 1']);
	assert.deepEqual(done(), ['Island', 'Opt', 'Sol Ring']);
});

test('Marks to Clear already open before the wrong list come back as they were', async () => {
	reset();
	start();
	await paste('1 Opt\n1 Ponder\n8 Island');
	const before = toClear();
	assert.deepEqual(before, ['Island/Alpha 2']);
	await paste('1 Opt\n1 Ponder\n12 Island\n1 Sol Ring');
	await paste('1 Opt\n1 Ponder\n8 Island');
	assert.deepEqual(toClear(), before);
	assert.deepEqual(done(), ['Island', 'Opt', 'Ponder', 'Sol Ring']);
});

test('a card another deck gave paint work in between stays not Done', async () => {
	reset();
	start();
	await paste(WRONG);
	await paste('1 Opt\n2 Sol Ring', 'Beta');
	await paste(RIGHT);
	assert.deepEqual(done(), ['Island', 'Opt', 'Ponder']);
});

test('split variants: child and parent marks never painted are not listed', async () => {
	reset();
	const prism = createPrism('P');
	const g = createSplitGroup({ id: 'G', name: 'G', sideAPosition: 1, sideAColor: '#AAAAAA' });
	prism.decks = [
		deck('G1', 48, '#000001', [card('Opt'), card('Ponder')], { splitGroupId: 'G' }),
		deck('G2', 47, '#000002', [card('Opt'), card('Shock')], { splitGroupId: 'G' }),
		deck('Beta', 2, '#0000FF', [card('Sol Ring')]),
	];
	g.childDeckIds = ['G1', 'G2'];
	prism.splitGroups.push(g);
	prism.markedCards = ['Opt', 'Ponder', 'Shock', 'Sol Ring'];
	use(prism);
	await paste('1 Sol Ring\n1 Shock', 'G1');
	assert.deepEqual(done(), ['Shock']);
	await paste('1 Opt\n1 Ponder', 'G1');
	assert.deepEqual(done(), ['Opt', 'Ponder', 'Shock', 'Sol Ring']);
	assert.deepEqual(toClear(), []);
});

test('a stale variant mark open before the wrong list is still listed after', async () => {
	reset();
	const prism = createPrism('P');
	const g = createSplitGroup({ id: 'G', name: 'G', sideAPosition: 1, sideAColor: '#AAAAAA' });
	prism.decks = [
		deck('G1', 48, '#000001', [card('Opt'), card('Ponder')], { splitGroupId: 'G' }),
		deck('G2', 47, '#000002', [card('Shock')], { splitGroupId: 'G' }),
	];
	g.childDeckIds = ['G1', 'G2'];
	prism.splitGroups.push(g);
	use(prism);
	await paste('1 Shock\n1 Opt', 'G2'); // both variants run Opt now: G1's own mark on it is stale
	assert.deepEqual(toClear(), ['Opt/G1 1']);
	await paste('1 Sol Ring', 'G1');
	await paste('1 Opt\n1 Ponder', 'G1');
	assert.deepEqual(toClear(), ['Opt/G1 1']);
});

test('the restored ticks and the list survive a two-device sync', async () => {
	reset();
	await on('A', T(0), async () => { start(); await S.forceSyncCurrentPrism(); });
	await on('B', T(1), () => S.syncWithSupabase());
	await on('A', T(10), async () => { await paste(WRONG); await S.forceSyncCurrentPrism(); });
	await on('B', T(11), () => S.syncWithSupabase()); // B holds the wrong list, un-ticked
	await on('A', T(20), async () => { reload(); await paste(RIGHT); await S.forceSyncCurrentPrism(); });
	for (const device of ['B', 'A']) {
		await on(device, T(device === 'B' ? 21 : 22), async () => {
			await S.syncWithSupabase();
			assert.deepEqual(done(S.getCurrentPrism()), ['Island', 'Opt', 'Ponder', 'Sol Ring'], device);
			assert.deepEqual(toClear(S.getCurrentPrism()), [], device);
		});
	}
});

test('a tick and a clear made on the other device in between win', async () => {
	reset();
	await on('A', T(0), async () => { start(); await S.forceSyncCurrentPrism(); });
	await on('A', T(10), async () => { await paste(WRONG); await S.forceSyncCurrentPrism(); });
	await on('B', T(11), async () => {
		await S.syncWithSupabase();
		const prism = S.getCurrentPrism();
		prism.markedCards.push('Sol Ring');
		closeRemoval(openRemovals(prism).find((r) => r.cardName === 'Ponder'));
		prism.updatedAt = T(11);
		S.savePrism(prism);
		await S.forceSyncCurrentPrism();
	});
	await on('A', T(20), async () => {
		await S.syncWithSupabase();
		reload();
		await paste(RIGHT);
		await S.forceSyncCurrentPrism();
		assert.deepEqual(done(S.getCurrentPrism()), ['Island', 'Opt', 'Sol Ring']);
		assert.deepEqual(toClear(S.getCurrentPrism()), ['Sol Ring/Alpha 1']);
	});
});
