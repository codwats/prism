// Marks to Clear for split-variant child marks (#423): a child mark an edit no
// longer needs while the variant keeps the card is listed (a stillInDeck row);
// a variant that painted no child mark lists nothing when the card leaves it.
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

const { createPrism, createDeck, createSplitGroup, processCards } = await import('../js/modules/processor.js');
const { isCardDone } = await import('../js/core/utils.js');
const { applySwap, clearRemoval, openRemovals, removalOpenCopies, listedRemovals } = await import('../js/modules/swap.js');
const { planSleeveReuse, completeReuse } = await import('../js/modules/sleeve-reuse.js');
const { mergeRemovedCards } = await import('../js/modules/storage.js');
const { state } = await import('../js/core/state.js');
const { handleEditClick, handleEditConfirm, handleDeleteConfirm, handleUnsplit } = await import('../js/features/deck-list.js');
state.elements = new Proxy({}, { get: (t, k) => (t[k] ??= fakeElement()) });

const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });
const find = (prism, name) => processCards(prism).find((c) => c.name === name);
const solRows = (prism) => openRemovals(prism).filter((r) => r.cardName === 'Sol Ring');
const solListed = (prism) => [...listedRemovals(prism).keys()].filter((r) => r.cardName === 'Sol Ring');

function group(variantCards, splitStyle = 'stripes') {
	const prism = createPrism('T');
	const g = createSplitGroup({ id: 'G', name: 'G', sideAPosition: 1, sideAColor: '#AAAAAA', splitStyle });
	prism.decks = variantCards.map((cards, i) => createDeck({
		id: `G${i + 1}`, name: `G${i + 1}`, bracket: 3, color: `#00000${i + 1}`,
		stripePosition: splitStyle === 'dots' ? null : 48 - i, cards, splitGroupId: 'G',
	}));
	g.childDeckIds = prism.decks.map((d) => d.id);
	prism.splitGroups.push(g);
	return prism;
}
// `deck` saved into the PRISM: how many rows leave Marks to Clear.
function autoClear(deck) {
	const before = listedRemovals(state.currentPrism).size;
	state.currentPrism = { ...state.currentPrism, decks: [...state.currentPrism.decks.filter((d) => d.id !== deck.id), deck] };
	return before - listedRemovals(state.currentPrism).size;
}
const swap = (prism, outgoing, incoming, deckIds) => applySwap(prism, { outgoing, incoming, deckIds }).prism;

test('stripes: a gained variant lists the stale child stripes as stillInDeck rows; the card stays Done', () => {
	const prism = group([[card('Sol Ring')], [card('Sol Ring')], [card('Opt')]]);
	prism.markedCards = ['Sol Ring'];
	const { prism: next, summary } = applySwap(prism, { outgoing: 'Opt', incoming: 'Sol Ring', deckIds: ['G3'] });
	assert.deepEqual(solRows(next).map((r) => [r.deckId, r.stripePosition, r.stillInDeck, removalOpenCopies(r)]),
		[['G1', 48, true, 1], ['G2', 47, true, 1]]);
	assert.equal(summary.staleMarks, 4); // the Swap cost counts them: Opt's two marks plus the G1 and G2 child marks
	const sol = find(next, 'Sol Ring');
	assert.deepEqual(sol.stripes.filter((s) => s.markType !== 'membership').map((s) => s.deckName), ['G']);
	assert.ok(isCardDone(sol, new Set(next.markedCards)));
});

test('dots: the second variant gaining the card lists the first variant\'s dot at the group slot', () => {
	const prism = group([[card('Sol Ring')], [card('Opt')]], 'dots');
	prism.markedCards = ['Sol Ring'];
	const next = swap(prism, 'Opt', 'Sol Ring', ['G2']);
	assert.deepEqual(solRows(next).map((r) => [r.deckId, r.stripePosition, r.stillInDeck]), [['G1', 1, true]]);
	assert.ok(next.markedCards.includes('Sol Ring'));
});

test('dots: leaving one variant of a card both shared lists nothing (no dot was painted)', () => {
	const prism = group([[card('Sol Ring')], [card('Sol Ring')]], 'dots');
	prism.markedCards = ['Sol Ring'];
	const next = swap(prism, 'Sol Ring', 'Opt', ['G2']);
	assert.deepEqual(solRows(next), []);
	assert.ok(!next.markedCards.includes('Sol Ring')); // G1 now needs its dot
});

test('a stillInDeck row closes when the variant needs its child mark again, and Done holds', () => {
	const prism = group([[card('Sol Ring')], [card('Sol Ring')], [card('Opt')]]);
	prism.markedCards = ['Sol Ring'];
	const shared = swap(prism, 'Opt', 'Sol Ring', ['G3']);
	const back = swap(shared, 'Sol Ring', 'Opt', ['G3']);
	assert.deepEqual(solRows(back), []);
	assert.ok(back.markedCards.includes('Sol Ring')); // G1 and G2 stripes are still painted
});

test('row identity: a stillInDeck row the card then leaves becomes a plain removal row', () => {
	const prism = group([[card('Sol Ring', 2)], [card('Sol Ring', 2)], [card('Opt', 2)]]);
	const shared = applySwap(prism, { outgoing: 'Opt', incoming: 'Sol Ring', deckIds: ['G3'], copies: 2 }).prism;
	assert.equal(solRows(shared).find((r) => r.deckId === 'G1').stillInDeck, true);
	const left = applySwap(shared, { outgoing: 'Sol Ring', incoming: 'Opt', deckIds: ['G1'], copies: 2 }).prism;
	const row = solRows(left).find((r) => r.deckId === 'G1');
	// Every G1 copy left: clear G1's mark from both, and the sleeves count as left.
	assert.equal(row.stillInDeck, undefined);
	assert.equal(removalOpenCopies(row), 2);
	assert.equal(row.newQuantity, 0);
});

test('a copy leaving a variant with a stillInDeck row keeps every stale copy listed', () => {
	const prism = group([[card('Sol Ring', 2)], [card('Sol Ring', 2)], [card('Opt', 2)]]);
	const shared = applySwap(prism, { outgoing: 'Opt', incoming: 'Sol Ring', deckIds: ['G3'], copies: 2 }).prism;
	const one = swap(shared, 'Sol Ring', 'Opt', ['G1']); // G1 keeps 1: both copies still carry the G1 stripe
	const row = solRows(one).find((r) => r.deckId === 'G1');
	assert.equal(row.stillInDeck, true);
	assert.equal(removalOpenCopies(row), 2);
});

test('an open plain row folds into the stillInDeck row: the copy that left and the one that stayed', () => {
	const prism = group([[card('Sol Ring', 2)], [card('Sol Ring', 2)], [card('Opt', 2)]]);
	const oneLeft = swap(prism, 'Sol Ring', 'Opt', ['G1']); // plain row: 1 copy left G1
	assert.equal(removalOpenCopies(solRows(oneLeft).find((r) => r.deckId === 'G1')), 1);
	const shared = applySwap(oneLeft, { outgoing: 'Opt', incoming: 'Sol Ring', deckIds: ['G3'], copies: 2 }).prism;
	const row = solRows(shared).find((r) => r.deckId === 'G1');
	assert.equal(row.stillInDeck, true);
	assert.equal(removalOpenCopies(row), 2);
});

test('a stillInDeck row survives a later edit of the same deck', () => {
	const prism = group([[card('Sol Ring'), card('Opt')], [card('Sol Ring')], [card('Opt')]]);
	const shared = swap(prism, 'Opt', 'Sol Ring', ['G3']);
	const edited = swap(shared, 'Opt', 'Island', ['G1']); // runs clearReturnedRemovals on G1
	assert.deepEqual(solRows(edited).map((r) => r.deckId), ['G1', 'G2']);
	state.currentPrism = edited;
	assert.equal(autoClear(edited.decks[0]), 0);
	assert.equal(solRows(state.currentPrism).length, 2);
});

test('Sleeve reuse counts no freed or spare sleeve from a stillInDeck row', () => {
	const prism = group([[card('Sol Ring')], [card('Sol Ring')], [card('Opt')]]);
	const next = swap(prism, 'Opt', 'Sol Ring', ['G3']);
	const plan = planSleeveReuse(next);
	assert.ok(!plan.freedSleeves.some((s) => s.cardName === 'Sol Ring'));
	assert.ok(!plan.spareSleeves.some((s) => s.cardName === 'Sol Ring'));
	assert.equal(plan.prep.stayClears ?? 0, 0);
});

test('sync merge carries stillInDeck on the newer row and drops it when a removal is newer', () => {
	const flagged = { cardName: 'Sol Ring', deckId: 'G1', removedAt: '2026-01-02', previousQuantity: 1, newQuantity: 0, stillInDeck: true };
	const older = { cardName: 'Sol Ring', deckId: 'G1', removedAt: '2026-01-01', previousQuantity: 1, newQuantity: 0 };
	assert.equal(mergeRemovedCards([flagged], [older])[0].stillInDeck, true);
	const newer = { ...older, removedAt: '2026-01-03' };
	assert.equal(mergeRemovedCards([flagged], [newer])[0].stillInDeck, undefined);
	// An old closed plain row on the other device does not zero the newer stillInDeck row.
	const closed = { ...older, previousQuantity: 2, clearedQuantity: 2 };
	assert.equal(removalOpenCopies(mergeRemovedCards([flagged], [closed])[0]), 1);
	assert.equal(removalOpenCopies(mergeRemovedCards([closed], [flagged])[0]), 1);
});

// Through the real build-page handlers: a decklist edit and a variant delete.
async function editDeck(prism, deckId, list) {
	state.currentPrism = prism;
	handleEditClick(deckId);
	state.elements.deckCommander.value = 'Ayula, Queen Among Bears';
	state.elements.deckList.value = `Commander\n1 Ayula, Queen Among Bears\n\n${list}`;
	await handleEditConfirm();
	return state.currentPrism;
}

test('deck edit: gaining the card lists the stale child stripes; leaving a shared variant lists none', async () => {
	const prism = group([[card('Sol Ring')], [card('Sol Ring')], [card('Opt')]]);
	prism.markedCards = ['Sol Ring'];
	const shared = await editDeck(prism, 'G3', 'Deck\n1 Opt\n1 Sol Ring');
	assert.deepEqual(solRows(shared).map((r) => [r.deckId, r.stillInDeck]), [['G1', true], ['G2', true]]);
	assert.ok(shared.markedCards.includes('Sol Ring'));

	const all = group([[card('Sol Ring')], [card('Sol Ring')], [card('Sol Ring')]]);
	const left = await editDeck(all, 'G3', 'Deck\n1 Opt');
	assert.deepEqual(solRows(left), []);
});

test('deck delete: a variant that painted no child mark lists none', () => {
	state.currentPrism = group([[card('Sol Ring')], [card('Sol Ring')], [card('Sol Ring')]]);
	state.deckToDelete = 'G3';
	handleDeleteConfirm();
	assert.deepEqual(solRows(state.currentPrism), []);
});

test('deck delete: the card now shared by every remaining variant lists the stale child stripes (#428)', () => {
	state.currentPrism = group([[card('Sol Ring')], [card('Sol Ring')], [card('Opt')]]);
	state.currentPrism.markedCards = ['Sol Ring'];
	state.deckToDelete = 'G3';
	handleDeleteConfirm();
	assert.deepEqual(solRows(state.currentPrism).map((r) => [r.deckId, r.stripePosition, r.stillInDeck, removalOpenCopies(r)]),
		[['G1', 48, true, 1], ['G2', 47, true, 1]]);
	assert.ok(state.currentPrism.markedCards.includes('Sol Ring'));
});

test('deck delete that unsplits the group lists the survivor\'s stale child stripe at its old slot (#428)', () => {
	state.currentPrism = group([[card('Sol Ring')], [card('Opt')]]);
	state.deckToDelete = 'G2';
	handleDeleteConfirm();
	assert.deepEqual(solRows(state.currentPrism).map((r) => [r.deckId, r.stripePosition, r.deckColor, r.stillInDeck, removalOpenCopies(r)]),
		[['G1', 48, '#000001', true, 1]]);
});

test('Unsplit lists the survivor\'s stale child marks and the cards of the variants it drops (#428)', () => {
	state.currentPrism = group([[card('Sol Ring'), card('Opt')], [card('Opt'), card('Island')], [card('Opt')]]);
	handleUnsplit('G');
	const rows = openRemovals(state.currentPrism).map((r) => [r.cardName, r.deckId, r.stripePosition, !!r.stillInDeck]);
	// Island's parent stripe (slot 1) is stale too: the kept deck at slot 1 doesn't run it (#509).
	assert.deepEqual(rows, [['Island', 'G2', 47, false], ['Sol Ring', 'G1', 48, true], ['Island', 'G', 1, false]]);
});

// #545: the auto-clear closes only rows of the deck being saved (or of a deleted
// deck whose slot and color the saved deck now paints), never another deck's.
function twoDecks() {
	const prism = createPrism('T');
	prism.decks = [
		createDeck({ id: 'A', name: 'A', bracket: 3, color: '#000001', stripePosition: 1, cards: [card('Sol Ring')] }),
		createDeck({ id: 'B', name: 'B', bracket: 3, color: '#000002', stripePosition: 2, cards: [card('Sol Ring')] }),
	];
	return prism;
}

test('#545: the saved deck\'s own row with copies cleared still closes once the card is back', () => {
	const cut = swap(twoDecks(), 'Sol Ring', 'Opt', ['A']);
	Object.assign(solRows(cut)[0], { previousQuantity: 2, clearedQuantity: 1 }); // 1 of 2 copies cleared: clearReturnedRemovals skips it
	state.currentPrism = cut;
	const back = { ...cut.decks.find((d) => d.id === 'A'), cards: [card('Sol Ring', 2)] };
	assert.equal(autoClear(back), 1);
	assert.equal(solListed(state.currentPrism).length, 0);
});

test('a stale child mark folds in only the row for that mark; a cut copy painted another color keeps its row', () => {
	const prism = group([[card('Sol Ring', 2), card('Opt', 2)], [card('Opt', 2)]]);
	const cut = swap(prism, 'Sol Ring', 'Opt', ['G1']); // G1 row at 48, #000001
	cut.decks.find((d) => d.id === 'G1').color = '#0000AA';
	const shared = swap(cut, 'Opt', 'Sol Ring', ['G2']); // G1's child mark goes stale at the new color
	assert.deepEqual(solRows(shared).filter((r) => r.deckId === 'G1').map((r) => [r.deckColor, !!r.stillInDeck, removalOpenCopies(r)]).sort(),
		[['#000001', false, 1], ['#0000AA', true, 1]]);
});

// #647: a variant's row counts the copies its child mark is on, not the deck's.
// Forest: G1 runs 14, G2 runs 12, so 12 carry only the parent stripe and 2 also G1's mark.
const forests = (splitStyle, g1 = 14, g2 = 12) => group([[card('Forest', g1), card('Opt')], [card('Forest', g2), card('Opt')]], splitStyle);
const forestRow = (prism, deckId = 'G1') => openRemovals(prism).filter((r) => r.cardName === 'Forest' && r.deckId === deckId)
	.map((r) => [r.previousQuantity, r.newQuantity, !!r.stillInDeck]);
const forestListed = (prism, deckId = 'G1') => [...listedRemovals(prism)]
	.filter(([r]) => r.cardName === 'Forest' && r.deckId === deckId).reduce((n, [, copies]) => n + copies, 0);
const cutBySwap = (prism, copies, deckIds = ['G1']) => applySwap(prism, { outgoing: 'Forest', incoming: 'Island', deckIds, copies }).prism;
const backBySwap = (prism, copies, deckIds = ['G1']) => applySwap(prism, { outgoing: 'Island', incoming: 'Forest', deckIds, copies }).prism;

for (const style of ['stripes', 'dots']) {
	test(`#647 ${style}, Swap: 14 -> 13 lists one child mark, and 13 -> 14 none`, () => {
		const cut = cutBySwap(forests(style), 1);
		assert.deepEqual(forestRow(cut), [[2, 1, false]]);
		assert.deepEqual([forestListed(cut), forestListed(cut, 'G')], [1, 1]);
		const back = backBySwap(cut, 1);
		assert.deepEqual([forestListed(back), forestListed(back, 'G')], [0, 0]);
	});

	test(`#647 ${style}, Swap: a cut of shared and variant-only copies lists only the variant-only ones`, () => {
		const cut = cutBySwap(forests(style), 3); // G1 11, G2 12
		assert.deepEqual(forestRow(cut), [[2, 0, false]]);
		assert.deepEqual([forestListed(cut), forestListed(cut, 'G')], [2, 2]);
		assert.equal(forestListed(backBySwap(cut, 3)), 0);
	});

	test(`#647 ${style}, Swap: every copy leaving lists the two that had the mark`, () => {
		assert.deepEqual(forestRow(cutBySwap(forests(style), 14)), [[2, 0, false]]);
	});

	test(`#647 ${style}, Swap: a shared copy leaving both variants lists no child mark`, () => {
		const cut = cutBySwap(forests(style), 1, ['G1', 'G2']); // 13 and 11: both G1-only copies still need the mark
		assert.deepEqual([forestListed(cut), forestListed(cut, 'G2'), forestListed(cut, 'G')], [0, 0, 1]);
	});

	test(`#647 ${style}, deck edit: 14 -> 13 -> 14, and 14 -> 11`, async () => {
		const one = await editDeck(forests(style), 'G1', 'Deck\n13 Forest\n1 Opt');
		assert.deepEqual(forestRow(one), [[2, 1, false]]);
		assert.equal(forestListed(one), 1);
		assert.equal(forestListed(await editDeck(one, 'G1', 'Deck\n14 Forest\n1 Opt')), 0);
		assert.deepEqual(forestRow(await editDeck(forests(style), 'G1', 'Deck\n11 Forest\n1 Opt')), [[2, 0, false]]);
	});
}

test('#647: cuts one after another add up to the copies painted, and no more', () => {
	assert.deepEqual(forestRow(cutBySwap(cutBySwap(forests(), 1), 1)), [[2, 0, false]]);
	assert.deepEqual(forestRow(cutBySwap(cutBySwap(forests(), 1), 13)), [[2, 0, false]]);
});

test('#647: a stale copy another variant puts back to use is not counted twice when that ends', () => {
	const cut = cutBySwap(forests(), 1); // G1 13, G2 12: one stale
	const used = cutBySwap(cut, 1, ['G2']); // G2 11: G1's mark is needed on 2 again
	assert.equal(forestListed(used), 0);
	const again = backBySwap(used, 1, ['G2']);
	assert.deepEqual(forestRow(again), [[2, 1, true]]);
	assert.equal(forestListed(again), 1);
});

test('#647: deleting a variant, or Unsplit dropping it, lists only the copies with its mark', () => {
	state.currentPrism = forests('stripes', 12, 14);
	state.deckToDelete = 'G2';
	handleDeleteConfirm();
	assert.deepEqual(forestRow(state.currentPrism, 'G2'), [[2, 0, false]]);
	state.currentPrism = forests('stripes', 12, 14);
	handleUnsplit('G');
	assert.deepEqual(forestRow(state.currentPrism, 'G2'), [[2, 0, false]]);
});

test('#647: the save message still counts the cards a variant lost copies of', async () => {
	const toasts = [];
	const { querySelector } = document;
	document.querySelector = (s) => (s === '#toast-container' ? { create: (m) => toasts.push(m) } : null);
	await editDeck(forests(), 'G1', 'Deck\n13 Forest\n1 Opt');
	document.querySelector = querySelector;
	assert.match(toasts.at(-1), / 1 card marked for removal\./);
});

test('#647: Sleeve reuse frees the copies a variant lost, not only those with its mark', () => {
	const prism = forests();
	prism.markedCards = processCards(prism).flatMap((c) => c.batches.map((b) => b.key));
	const freed = planSleeveReuse(cutBySwap(prism, 3)).freedSleeves.filter((s) => s.cardName === 'Forest');
	// 14 sleeves held the card and 12 do now: the two with G1's mark come free.
	assert.deepEqual(freed.map((s) => [s.copies, s.marks.map((m) => m.position)]), [[2, [1, 48]]]);
});

test('#647: a row saved before the fix keeps its open copies, and adds no more than a later cut leaves', () => {
	const prism = forests();
	// Saved when rows counted the deck's copies: one copy open.
	prism.removedCards = [{ cardName: 'Forest', deckId: 'G1', deckName: 'G1', deckColor: '#000001', stripePosition: 48,
		removedAt: '2026-01-01T00:00:00Z', previousQuantity: 15, newQuantity: 14, isCommander: false }];
	assert.equal(forestListed(cutBySwap(prism, 1)), 2);
	assert.equal(forestListed(cutBySwap(prism, 14)), 3);
});

test('#647: a row saved before the fix, still held by another device, does not inflate the row that took it over', () => {
	const old = { cardName: 'Forest', deckId: 'G1', deckName: 'G1', deckColor: '#000001', stripePosition: 48,
		removedAt: '2026-01-01T00:00:00Z', previousQuantity: 15, newQuantity: 14, isCommander: false };
	const cut = cutBySwap({ ...forests(), removedCards: [{ ...old }] }, 1);
	for (const [a, b] of [[cut.removedCards, [old]], [[old], cut.removedCards]]) {
		assert.equal(forestListed({ ...cut, removedCards: mergeRemovedCards(a, b) }), 2);
	}
});

test('#647: reusing a sleeve without a variant\'s child mark leaves that mark listed', () => {
	// One Forest is shared and carries only the group's stripe; G2 has 5 more with its own.
	const prism = group([[card('Forest', 1)], [card('Forest', 6)]]);
	prism.markedCards = processCards(prism).flatMap((c) => c.batches.map((b) => b.key));
	const all = applySwap(prism, { outgoing: 'Forest', incoming: 'Island', deckIds: ['G2'], copies: 6 }).prism;
	const next = swap(all, 'Forest', 'Plains', ['G1']);
	const freed = (p) => [...planSleeveReuse(p).freedSleeves, ...planSleeveReuse(p).spareSleeves]
		.filter((s) => s.cardName === 'Forest').reduce((n, s) => n + s.copies, 0);
	assert.deepEqual([forestListed(next, 'G2'), forestListed(next, 'G'), freed(next)], [5, 6, 6]);

	const match = planSleeveReuse(next).matches.find((m) => m.incomingBatch.cardName === 'Plains');
	assert.deepEqual(match.freedSleeves.map((s) => [s.copies, s.marks.map((m) => m.position)]), [[1, [1]]]);
	const reused = completeReuse(next, match.id).prism;
	assert.deepEqual([forestListed(reused, 'G2'), forestListed(reused, 'G'), freed(reused)], [5, 5, 5]); // and not offered twice
	assert.equal(forestListed(reused, 'G1'), 0); // G1's one sleeve is the one reused
});

// Another device's copy of a row merges with this one's, whichever side is local.
const mergedForest = (prism, theirs) => [[prism.removedCards, theirs], [theirs, prism.removedCards]]
	.map(([a, b]) => forestListed({ ...prism, removedCards: mergeRemovedCards(a, b) }));
const later = (prism) => ({ ...prism, removedCards: prism.removedCards.map((r) => ({ ...r, removedAt: '2027-01-01T00:00:00Z' })) });

test('#647: a Clear on another device counts when this one goes on to change the row', () => {
	const cut = cutBySwap(forests(), 1); // one G1 stripe to clear
	const cleared = cut.removedCards.map((r) => ({ ...r, clearedQuantity: r.previousQuantity - r.newQuantity }));
	const shared = later(applySwap(cut, { outgoing: 'Opt', incoming: 'Forest', deckIds: ['G2'] }).prism); // G1 13, G2 13
	assert.deepEqual(forestRow(shared), [[2, 0, true]]);
	assert.deepEqual(mergedForest(shared, cleared), [1, 1]);
});

test('#647: a Clear of a stillInDeck row from before the fix counts too', () => {
	const old = { cardName: 'Forest', deckId: 'G1', deckName: 'G1', deckColor: '#000001', stripePosition: 48,
		removedAt: '2026-01-01T00:00:00Z', previousQuantity: 3, newQuantity: 1, isCommander: false, stillInDeck: true };
	const cut = later(cutBySwap({ ...forests('stripes', 13, 12), removedCards: [{ ...old }] }, 1));
	assert.deepEqual(mergedForest(cut, [{ ...old, clearedQuantity: 2 }]), [1, 1]);
});

test('#647: a cut after a merge keeps every painted copy listed', () => {
	// G1 14, G2 9: 5 painted. One device cut G1 to 13 (5 -> 4) while another gave G2 three more.
	const cut = cutBySwap(forests('stripes', 14, 9), 1);
	assert.deepEqual(forestRow(cut), [[5, 4, false]]);
	cut.decks.find((d) => d.id === 'G2').cards.find((c) => c.name === 'Forest').quantity = 12;
	assert.deepEqual(forestRow(cutBySwap(cut, 1)), [[5, 0, false]]);
});

test('#647: reusing every sleeve a variant had leaves none of its marks to clear', () => {
	const prism = group([[card('Forest', 5)], [card('Forest', 4)]]);
	prism.markedCards = processCards(prism).flatMap((c) => c.batches.map((b) => b.key));
	const out = applySwap(prism, { outgoing: 'Forest', incoming: 'Island', deckIds: ['G1'], copies: 5 }).prism;
	const next = applySwap(out, { outgoing: 'Forest', incoming: 'Plains', deckIds: ['G2'], copies: 4 }).prism;
	const match = planSleeveReuse(next).matches.find((m) => m.incomingBatch.cardName === 'Plains');
	assert.deepEqual(match.freedSleeves.map((s) => [s.copies, s.marks.map((m) => m.position)]), [[4, [1]]]);
	const reused = completeReuse(next, match.id).prism;
	assert.deepEqual([forestListed(reused, 'G1'), forestListed(reused, 'G2'), forestListed(reused, 'G')], [1, 0, 1]);
});

test('#647: a Clear of a row from before the fix, made on another device, counts when this one takes the row over', () => {
	const old = { cardName: 'Forest', deckId: 'G1', deckName: 'G1', deckColor: '#000001', stripePosition: 48,
		removedAt: '2026-01-01T00:00:00Z', previousQuantity: 15, newQuantity: 14, isCommander: false };
	const cut = cutBySwap({ ...forests(), removedCards: [{ ...old }] }, 14); // the old open copy and the two painted
	assert.deepEqual(mergedForest(cut, [{ ...old, clearedQuantity: 1 }]), [2, 2]);
});

test('#647: marks cleared once do not hide the ones painted since', () => {
	const prism = group([[card('Forest', 1), card('Opt', 9)], [card('Forest', 4), card('Opt', 9)]]);
	const back = (p, copies) => applySwap(p, { outgoing: 'Opt', incoming: 'Forest', deckIds: ['G2'], copies }).prism;
	const cut = cutBySwap(back(cutBySwap(prism, 3, ['G2']), 1), 1, ['G1']); // G2 runs 2 and needs its stripe on both
	for (const [row, copies] of listedRemovals(cut)) if (row.deckId === 'G2') clearRemoval(cut, row, copies);
	assert.equal(forestListed(cut, 'G2'), 0);
	assert.equal(forestListed(cutBySwap(back(cut, 2), 1, ['G2']), 'G2'), 1); // all 4 painted again, one leaves
});

test('#647: a sleeve reused once does not hide a later cut from an ordinary deck', () => {
	const prism = createPrism('T');
	prism.decks = [createDeck({ id: 'A', name: 'A', bracket: 3, color: '#000001', stripePosition: 1, cards: [card('Forest', 5), card('Opt', 9)] })];
	const cut = cutBySwap(prism, 2, ['A']);
	cut.removedCards.find((r) => r.cardName === 'Forest').clearedQuantity = 1; // as a Sleeve reuse of one leaves it
	const back = applySwap(cut, { outgoing: 'Opt', incoming: 'Forest', deckIds: ['A'], copies: 2 }).prism;
	assert.equal(forestListed(cutBySwap(back, 1, ['A']), 'A'), 1);
});
