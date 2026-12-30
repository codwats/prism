// #566: Marks to Clear never asks for a mark (slot and color) a current deck
// still needs on that card, and never drops one no deck needs. Through the real
// saves and two-device sync.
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
const { createPrism, createDeck, createSplitGroup, addDeckToPrism, moveStripeToPosition, processCards } = await import('../js/modules/processor.js');
const { applySwap, listedRemovals, watchListedRemovals, removalKey } = await import('../js/modules/swap.js');
const { planSleeveReuse } = await import('../js/modules/sleeve-reuse.js');
const { state } = await import('../js/core/state.js');
const { isCardDone } = await import('../js/core/utils.js');
const { handleClearRemoved, handleDeleteConfirm, handleEditClick, handleEditConfirm, handleUnsplit } = await import('../js/features/deck-list.js');
const { setPendingSlot } = await import('../js/features/deck-form.js');
state.elements = new Proxy({}, { get: (t, k) => (t[k] ??= fakeElement()) });
await ensureAuthReady();

const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
const RED = '#FF0000';
const BLUE = '#0000FF';
const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });
const deck = (id, stripePosition, color, cards, extra = {}) =>
	createDeck({ id, name: id, bracket: 2, color, stripePosition, cards, ...extra });

function use(decks, splitGroups = []) {
	const prism = createPrism('P');
	Object.assign(prism, { decks, splitGroups });
	S.savePrism(prism);
	S.setCurrentPrism(prism.id);
	state.currentPrism = prism;
	return prism;
}
function del(id) {
	state.deckToDelete = id;
	handleDeleteConfirm();
}
function save(prism) {
	state.currentPrism = prism;
	S.savePrism(prism);
}
const add = (d) => save(addDeckToPrism(state.currentPrism, d));
const move = (id, slot) => save(moveStripeToPosition(state.currentPrism, id, slot).prism);
const swap = (outgoing, incoming, deckIds, extra = {}) =>
	save(applySwap(state.currentPrism, { outgoing, incoming, deckIds, ...extra }).prism);
const NAMES = ['Sol Ring', 'Opt', 'Island'];
// Card names answered from the cache, so no save asks Scryfall.
const cacheNames = () => localStorage.setItem('scryfall_canonical_cache', JSON.stringify(Object.fromEntries(NAMES.map((n) => [n.toLowerCase(), n]))));
async function edit(id, list, color) {
	cacheNames();
	handleEditClick(id);
	if (list) state.elements.deckList.value = list;
	if (color) state.elements.deckColor.value = color;
	await handleEditConfirm();
}
const recolor = (id, color) => edit(id, null, color);
// What Marks to Clear lists for the PRISM in storage: card, slot, color, copies.
const toClear = () => [...listedRemovals(S.getCurrentPrism())]
	.map(([r, copies]) => `${r.cardName} ${r.stripePosition} ${r.deckColor} x${copies}`).sort();

// ---------------------------------------------------------------------------
// Stuck entries
// ---------------------------------------------------------------------------

test('a replacement deck there before the delete, moved to the old slot, closes the entry', () => {
	reset();
	use([deck('Old', 1, RED, [card('Sol Ring'), card('Opt')]), deck('New', 2, RED, [card('Sol Ring')])]);
	del('Old');
	assert.deepEqual(toClear(), [`Opt 1 ${RED} x1`, `Sol Ring 1 ${RED} x1`]);
	move('New', 1);
	assert.deepEqual(toClear(), [`Opt 1 ${RED} x1`]);
});

test('a replacement deck running fewer copies leaves only the extra ones to clear', () => {
	reset();
	use([deck('Old', 1, RED, [card('Island', 10)])]);
	del('Old');
	add(deck('New', 1, RED, [card('Island', 8)]));
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`]);
	const { freedSleeves, spareSleeves } = planSleeveReuse(state.currentPrism);
	assert.equal([...freedSleeves, ...spareSleeves].reduce((n, s) => n + s.copies, 0), 2, 'Sleeve reuse agrees');
});

test('a change is told how many entries it took off the list, not how much shorter the list is', () => {
	reset();
	use([deck('Old', 1, RED, [card('Sol Ring'), card('Opt')]), deck('Other', 2, BLUE, [card('Island')])]);
	del('Old');
	const countAutoCleared = watchListedRemovals(state.currentPrism);
	add(deck('New', 1, RED, [card('Sol Ring')]));
	del('Other');
	assert.deepEqual(toClear(), [`Island 2 ${BLUE} x1`, `Opt 1 ${RED} x1`]);
	assert.equal(countAutoCleared(state.currentPrism), 1);
});

test('a Swap that brings the card to the deck now on the slot closes the entry', () => {
	reset();
	use([deck('Old', 1, RED, [card('Sol Ring')])]);
	del('Old');
	add(deck('New', 1, RED, [card('Opt')]));
	assert.deepEqual(toClear(), [`Sol Ring 1 ${RED} x1`]);
	swap('Opt', 'Sol Ring', ['New']);
	assert.deepEqual(toClear(), [`Opt 1 ${RED} x1`]);
});

test('an entry already stuck in storage is not listed, with no edit or save', () => {
	reset();
	const stuck = use([deck('New', 1, RED, [card('Sol Ring')])]);
	const data = JSON.parse(localStorage.getItem('prism_data'));
	data.prisms[stuck.id].removedCards = ['Sol Ring', 'Opt'].map((cardName) => (
		{ cardName, deckId: 'Old', deckName: 'Old', deckColor: RED, stripePosition: 1, removedAt: T(0), previousQuantity: 1, newQuantity: 0 }));
	localStorage.setItem('prism_data', JSON.stringify(data));
	assert.deepEqual(toClear(), [`Opt 1 ${RED} x1`]);
});

test('an entry another device still holds open closes when it syncs in', async () => {
	reset();
	await on('A', T(0), async () => {
		use([deck('Old', 1, RED, [card('Sol Ring'), card('Opt')])]);
		del('Old');
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(1), () => S.syncWithSupabase());
	await on('A', T(2), async () => {
		// Before #501 a cleared entry was dropped, not closed.
		state.currentPrism.removedCards = [];
		add(deck('New', 1, RED, [card('Sol Ring')]));
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(3), () => S.syncWithSupabase());
	for (const name of ['A', 'B']) {
		await on(name, T(4), () => assert.deepEqual(toClear(), [`Opt 1 ${RED} x1`], name));
	}
});

test('a card cut on one device and kept by a later edit on the other closes once they sync', async () => {
	reset();
	await on('A', T(0), async () => {
		use([deck('Alpha', 1, RED, [card('Sol Ring'), card('Opt')])]);
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(1), () => S.syncWithSupabase());
	await on('A', T(2), async () => {
		swap('Sol Ring', 'Island', ['Alpha']);
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(3), async () => {
		const p = S.getCurrentPrism();
		Object.assign(p.decks[0], { bracket: 3, updatedAt: T(3) }); // still runs Sol Ring
		p.updatedAt = T(3);
		S.savePrism(p);
		await S.syncWithSupabase();
		assert.deepEqual(toClear(), []);
	});
});

// ---------------------------------------------------------------------------
// Marks still to wipe
// ---------------------------------------------------------------------------

test('the entry stays when the mark is on another slot, in another color, or the deck lacks the card', () => {
	reset();
	use([deck('Old', 1, RED, [card('Sol Ring'), card('Opt')])]);
	del('Old');
	add(deck('Slot', 2, RED, [card('Sol Ring')]));
	add(deck('Color', 1, BLUE, [card('Sol Ring')]));
	add(deck('Card', 3, RED, [card('Island')]));
	assert.deepEqual(toClear(), [`Opt 1 ${RED} x1`, `Sol Ring 1 ${RED} x1`]);
});

test('a deck that moved before the card came back keeps the mark on its old slot listed', async () => {
	reset();
	use([deck('Alpha', 1, RED, [card('Sol Ring'), card('Opt')])]);
	await edit('Alpha', '1 Opt');
	move('Alpha', 2);
	await edit('Alpha', '1 Opt\n1 Sol Ring'); // needs slot 2; the sleeve has slot 1
	assert.deepEqual(toClear(), [`Sol Ring 1 ${RED} x1`]);
});

test('a card a Sleeve swap brings in sits in another sleeve: its old mark stays listed, reload and edits included', async () => {
	reset();
	use([deck('Alpha', 1, RED, [card('Sol Ring'), card('Opt')])]);
	swap('Sol Ring', 'Island', ['Alpha']);
	swap('Opt', 'Sol Ring', ['Alpha'], { sleeve: true });
	assert.deepEqual(toClear(), [`Sol Ring 1 ${RED} x1`]);
	S.savePrism(S.getCurrentPrism());
	await edit('Alpha', '2 Island\n1 Sol Ring');
	assert.deepEqual(toClear(), [`Sol Ring 1 ${RED} x1`]);
	// That sleeve's card leaving adds its own mark to the same entry.
	await edit('Alpha', '2 Island');
	assert.deepEqual(toClear(), [`Sol Ring 1 ${RED} x2`]);
});

// Every Move (deck, group, the slot picker) and recolor saves the PRISM with
// the mark on another slot or color; nothing left a deck, so no entry is written.
for (const [how, onto, off] of [
	['Move', () => move('New', 1), () => move('New', 2)],
	['Move that swaps two decks', () => move('Other', 2), () => move('Other', 1)],
	['recolor in the Edit dialog', () => recolor('New', RED), () => recolor('New', BLUE)],
]) {
	test(`a deck put on an entry's slot and color by ${how}, then off again, lists the entry again`, async () => {
		reset();
		const slot = how.startsWith('recolor') ? 1 : 2;
		use([deck('Old', 1, RED, [card('Sol Ring'), card('Island', 10)]),
			deck('New', slot === 1 ? 3 : 2, slot === 1 ? BLUE : RED, [card('Sol Ring'), card('Island', 8)])]);
		del('Old');
		if (slot === 1) move('New', 1);
		if (how.includes('swaps')) add(deck('Other', 1, BLUE, []));
		const before = [`Island 1 ${RED} x10`, `Sol Ring 1 ${RED} x1`];
		assert.deepEqual(toClear(), before);
		await onto();
		assert.deepEqual(toClear(), [`Island 1 ${RED} x2`]);
		S.savePrism(S.getCurrentPrism()); // any other save in between
		state.currentPrism = S.getCurrentPrism();
		await off();
		assert.deepEqual(toClear(), before);
	});
}

const variants = (style, cards) => {
	const G = createSplitGroup({ id: 'G', name: 'G', sideAPosition: 1, sideAColor: RED, splitStyle: style });
	const decks = cards.map((c, i) => deck(`G${i + 1}`, style === 'dots' ? null : 48 - i, i ? BLUE : RED, c, { splitGroupId: 'G' }));
	G.childDeckIds = decks.map((d) => d.id);
	return use(decks, [G]);
};

test('Unsplit: a dot in the kept deck\'s color is not the stripe that deck needs', () => {
	reset();
	variants('dots', [[card('Sol Ring')], [card('Opt')]]); // the first variant keeps the deck's own color
	handleUnsplit('G');
	assert.ok(toClear().includes(`Sol Ring 1 ${RED} x1`));
	S.savePrism(S.getCurrentPrism());
	assert.ok(toClear().includes(`Sol Ring 1 ${RED} x1`));
});

test('Unsplit: the kept deck\'s old stripe closes once a deck on that slot and color runs the card', () => {
	reset();
	variants('stripes', [[card('Sol Ring')], [card('Opt')]]);
	handleUnsplit('G');
	add(deck('Near', 47, RED, [card('Sol Ring')]));
	assert.ok(toClear().includes(`Sol Ring 48 ${RED} x1`));
	add(deck('New', 48, RED, [card('Sol Ring')]));
	assert.deepEqual(toClear().filter((r) => r.startsWith('Sol')), []);
});

test('a deleted dot variant\'s dot stays listed beside a deck needing that slot and color as a stripe', () => {
	reset();
	variants('dots', [[card('Sol Ring')], [card('Opt')]]);
	del('G1');
	add(deck('New', 2, BLUE, [card('Sol Ring')]));
	swap('Opt', 'Sol Ring', ['G2']); // the group's stripe is needed on Sol Ring again, the dot is not
	assert.deepEqual(toClear().filter((r) => r.startsWith('Sol')), [`Sol Ring 1 ${RED} x1`]);
});

for (const back of ['edit', 'Swap']) {
	test(`a card back in a variant by ${back}, now in every variant, keeps the stripe it no longer needs listed`, async () => {
		reset();
		variants('stripes', [[card('Sol Ring'), card('Opt')], [card('Opt', 2)]]);
		swap('Sol Ring', 'Opt', ['G1']);
		swap('Opt', 'Sol Ring', ['G2']);
		assert.ok(toClear().includes(`Sol Ring 48 ${RED} x1`));
		if (back === 'edit') await edit('G1', '1 Opt\n1 Sol Ring');
		else swap('Opt', 'Sol Ring', ['G1']);
		const stripe = toClear().filter((r) => r.startsWith('Sol Ring 48'));
		assert.deepEqual(stripe, [`Sol Ring 48 ${RED} x1`]);
	});
}

test('putting the right list back reopens an entry the wrong list closed (#565)', async () => {
	reset();
	use([deck('Old', 1, RED, [card('Sol Ring')])]);
	del('Old');
	add(deck('New', 1, RED, [card('Opt')]));
	await edit('New', '1 Opt\n1 Sol Ring');
	assert.deepEqual(toClear(), []);
	await edit('New', '1 Opt');
	assert.deepEqual(toClear(), [`Sol Ring 1 ${RED} x1`]);
});

test('copies that leave the deck now on the slot are listed once, not again on the old entry', async () => {
	reset();
	const start = () => {
		use([deck('Old', 1, RED, [card('Sol Ring'), card('Island', 10)]), deck('Other', 2, BLUE, [card('Opt')])]);
		del('Old');
	};
	const all = [`Island 1 ${RED} x10`, `Sol Ring 1 ${RED} x1`];

	start(); // a deck added, then deleted
	add(deck('New', 1, RED, [card('Sol Ring'), card('Island', 10)]));
	assert.deepEqual(toClear(), []);
	del('New');
	assert.deepEqual(toClear(), all);

	start(); // a Swap, then the Swap reversed
	add(deck('New', 1, RED, [card('Opt')]));
	swap('Opt', 'Sol Ring', ['New']);
	swap('Sol Ring', 'Opt', ['New']);
	assert.deepEqual(toClear(), all);

	start(); // 8 of the 10 needed, then 2 of those cut, then the deck moves off
	add(deck('New', 1, RED, [card('Sol Ring'), card('Island', 8)]));
	await edit('New', '1 Sol Ring\n6 Island');
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`, `Island 1 ${RED} x2`]);
	move('New', 5);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`, `Island 1 ${RED} x8`, `Sol Ring 1 ${RED} x1`]);

	start(); // a Sleeve swap takes the sleeve: its mark is in use on another card
	add(deck('New', 1, RED, [card('Sol Ring')]));
	swap('Sol Ring', 'Opt', ['New'], { sleeve: true });
	assert.deepEqual(toClear(), [`Island 1 ${RED} x10`]);
});

test('Clear takes only the listed copies: the rest are listed once the deck moves off', () => {
	reset();
	use([deck('Old', 1, RED, [card('Island', 10)])]);
	del('Old');
	add(deck('New', 1, RED, [card('Island', 8)]));
	const [row] = listedRemovals(state.currentPrism).keys();
	handleClearRemoved('Island', removalKey(row));
	assert.deepEqual(toClear(), []);
	move('New', 5);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x8`]);
});

test('sync: a deck moved onto an entry on one device and off it on the other lists the entry on both', async () => {
	reset();
	await on('A', T(0), async () => {
		use([deck('Old', 1, RED, [card('Sol Ring')]), deck('New', 2, RED, [card('Sol Ring')])]);
		del('Old');
		move('New', 1);
		await S.forceSyncCurrentPrism();
		assert.deepEqual(toClear(), []);
	});
	await on('B', T(1), async () => {
		await S.syncWithSupabase();
		assert.deepEqual(toClear(), []);
		state.currentPrism = S.getCurrentPrism();
		move('New', 2);
		await S.forceSyncCurrentPrism();
	});
	await on('A', T(2), () => S.syncWithSupabase());
	for (const name of ['A', 'B']) {
		await on(name, T(3), () => assert.deepEqual(toClear(), [`Sol Ring 1 ${RED} x1`], name));
	}
});

test('sync: an entry no deck needs stays open on both devices', async () => {
	reset();
	await on('A', T(0), async () => {
		use([deck('Old', 1, RED, [card('Sol Ring')]), deck('Beta', 2, BLUE, [card('Sol Ring')])]);
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(1), () => S.syncWithSupabase());
	await on('A', T(2), async () => {
		state.currentPrism = S.getCurrentPrism();
		del('Old');
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(3), () => S.syncWithSupabase());
	await on('A', T(4), () => S.syncWithSupabase());
	for (const name of ['A', 'B']) {
		await on(name, T(5), () => assert.deepEqual(toClear(), [`Sol Ring 1 ${RED} x1`], name));
	}
});

// ---------------------------------------------------------------------------
// A slot picked in Edit deck, saved with the list
// ---------------------------------------------------------------------------

async function editAndMove(id, list, slot) {
	cacheNames();
	handleEditClick(id);
	state.elements.deckList.value = list;
	setPendingSlot(slot);
	await handleEditConfirm();
}

test('a card back in a deck that moves in the same save keeps its old mark listed and is not Done', async () => {
	reset();
	use([deck('A', 1, RED, [card('Sol Ring'), card('Opt')])]);
	state.currentPrism.markedCards = ['Sol Ring', 'Opt'];
	save(state.currentPrism);
	await edit('A', '1 Sol Ring');
	assert.deepEqual(toClear(), [`Opt 1 ${RED} x1`]);
	localStorage.removeItem('prism_recent_list_edits'); // a list put back is another path (#565)
	state.currentPrism.markedCards = ['Sol Ring', 'Opt'];
	save(state.currentPrism);

	await editAndMove('A', '1 Sol Ring\n1 Opt', 5);
	assert.equal(state.currentPrism.decks[0].stripePosition, 5);
	assert.deepEqual(toClear(), [`Opt 1 ${RED} x1`]);
	assert.deepEqual(state.currentPrism.markedCards, ['Sol Ring']);
});

test('the same for a dot variant, whose whole group moves: its dot and the group stripe stay listed', async () => {
	reset();
	const g = createSplitGroup({ name: 'G', sideAPosition: 1, sideAColor: BLUE, splitStyle: 'dots' });
	g.childDeckIds = ['V', 'W'];
	use([deck('V', null, RED, [card('Sol Ring'), card('Opt')], { splitGroupId: g.id }), deck('W', null, '#00FF00', [card('Sol Ring')], { splitGroupId: g.id })], [g]);
	await edit('V', '1 Sol Ring');
	const listed = toClear();
	assert.equal(listed.length, 2, 'dot and stripe');
	localStorage.removeItem('prism_recent_list_edits');

	await editAndMove('V', '1 Sol Ring\n1 Opt', 5);
	assert.equal(state.currentPrism.splitGroups[0].sideAPosition, 5);
	assert.deepEqual(toClear(), listed);
});

// #617: V gains Opt, so W's own mark on it goes stale; both cards are then ticked.
const GREEN = '#00FF00';
async function useStaleSibling(splitStyle, extra = []) {
	const g = createSplitGroup({ name: 'G', sideAPosition: 1, sideAColor: BLUE, splitStyle });
	g.childDeckIds = ['V', 'W'];
	const [v, w] = splitStyle === 'dots' ? [null, null] : [30, 31];
	use([deck('V', v, RED, [card('Sol Ring'), ...extra], { splitGroupId: g.id }), deck('W', w, GREEN, [card('Sol Ring'), card('Opt')], { splitGroupId: g.id })], [g]);
	await edit('V', ['Sol Ring', 'Opt', ...extra.map((c) => c.name)].map((n) => `1 ${n}`).join('\n'));
	assert.deepEqual(toClear(), [`Opt ${w ?? 1} ${GREEN} x1`]);
	localStorage.removeItem('prism_recent_list_edits');
	state.currentPrism.markedCards = ['Sol Ring', 'Opt'];
	save(state.currentPrism);
}

test('a card leaving a dot variant in the save that moves the group keeps the other variant\'s old dot listed (#617)', async () => {
	reset();
	await useStaleSibling('dots');
	await editAndMove('V', '1 Sol Ring', 5);
	assert.equal(state.currentPrism.splitGroups[0].sideAPosition, 5);
	assert.deepEqual(toClear(), [`Opt 1 ${GREEN} x1`]);
	assert.deepEqual(S.getCurrentPrism().markedCards, ['Sol Ring']);
});

test('the same save still lists the marks of a card that leaves at the slot they are painted on', async () => {
	reset();
	await useStaleSibling('dots', [card('Island')]);
	await editAndMove('V', '1 Sol Ring', 5);
	assert.deepEqual(toClear().toSorted(), [`Island 1 ${BLUE} x1`, `Island 1 ${RED} x1`, `Opt 1 ${GREEN} x1`]);
});

test('with no move the other variant\'s dot is needed where it is: nothing to clear, still Done', async () => {
	reset();
	await useStaleSibling('dots');
	await edit('V', '1 Sol Ring');
	assert.deepEqual(toClear(), []);
	assert.deepEqual(S.getCurrentPrism().markedCards, ['Sol Ring', 'Opt']);
});

test('a stripe variant that moves leaves the other variant\'s stripe in place: nothing to clear, still Done', async () => {
	reset();
	await useStaleSibling('stripes');
	await editAndMove('V', '1 Sol Ring', 40);
	assert.equal(state.currentPrism.decks[0].stripePosition, 40);
	assert.deepEqual(toClear(), []);
	assert.deepEqual(S.getCurrentPrism().markedCards, ['Sol Ring', 'Opt']);
});

// ---------------------------------------------------------------------------
// Copies back in a multi-batch card (#618)
// ---------------------------------------------------------------------------

const SHARED = 'Island|#b|A,B|1';
const EXTRA = 'Island|#b|A|2';
const forgetListEdits = () => localStorage.removeItem('prism_recent_list_edits'); // a list put back is another path (#565)
const islandDone = () => {
	const p = S.getCurrentPrism();
	return isCardDone(processCards(p).find((c) => c.name === 'Island'), new Set(p.markedCards));
};
function useIslands() {
	const prism = use([deck('A', 1, RED, [card('Island', 3)]), deck('B', 2, BLUE, [card('Island')])]);
	prism.markedCards = [SHARED, EXTRA];
	save(prism);
	assert.equal(islandDone(), true);
}
async function cutIslands() {
	useIslands();
	await edit('A', '1 Island');
	forgetListEdits();
}

test('copies back in a deck that moved are not Done; the batch that stayed keeps its tick', async () => {
	reset();
	await cutIslands();
	move('A', 7);
	await edit('A', '3 Island');
	assert.equal(islandDone(), false);
	assert.deepEqual(S.getCurrentPrism().markedCards, [SHARED]);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`]);
});

test('the same when the deck moves in the save that brings the copies back', async () => {
	reset();
	await cutIslands();
	await editAndMove('A', '3 Island', 7);
	assert.equal(islandDone(), false);
	assert.deepEqual(S.getCurrentPrism().markedCards, [SHARED]);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`]);
});

test('copies back in a deck recolored since are not Done', async () => {
	reset();
	await cutIslands();
	await recolor('A', '#00FF00');
	await edit('A', '3 Island');
	assert.equal(islandDone(), false);
	assert.deepEqual(S.getCurrentPrism().markedCards, [SHARED]);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`]);
});

test('copies back after their old marks were cleared are not Done, at the same slot too', async () => {
	reset();
	await cutIslands();
	handleClearRemoved('Island', removalKey(state.currentPrism.removedCards[0]));
	assert.deepEqual(toClear(), []);
	await edit('A', '3 Island');
	assert.equal(islandDone(), false);
	assert.deepEqual(S.getCurrentPrism().markedCards, [SHARED]);
});

test('copies a Swap brings back to a deck that moved are not Done', () => {
	reset();
	useIslands();
	swap('Island', 'Opt', ['A'], { copies: 2 });
	move('A', 7);
	swap('Opt', 'Island', ['A'], { copies: 2 });
	assert.equal(islandDone(), false);
	assert.deepEqual(S.getCurrentPrism().markedCards, [SHARED]);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`, `Opt 7 ${RED} x2`]);
});

test('copies back at the same slot and color, old marks still painted, stay Done (#307)', async () => {
	reset();
	await cutIslands();
	await edit('A', '3 Island');
	assert.equal(islandDone(), true);
	assert.deepEqual(toClear(), []);
});

test('a deck that only moves un-ticks nothing', () => {
	reset();
	useIslands();
	move('A', 7);
	assert.equal(islandDone(), true);
});

test('sync: the tick returned copies lost stays off on both devices', async () => {
	reset();
	await on('A', T(0), async () => {
		await cutIslands();
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(1), async () => {
		await S.syncWithSupabase();
		assert.deepEqual(S.getCurrentPrism().markedCards.toSorted(), [SHARED, EXTRA].toSorted());
	});
	await on('A', T(2), async () => {
		state.currentPrism = S.getCurrentPrism();
		move('A', 7);
		await edit('A', '3 Island');
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(3), async () => {
		// An unrelated change made before B hears of it
		const p = S.getCurrentPrism();
		p.name = 'Renamed';
		S.savePrism(p);
		await S.syncWithSupabase();
	});
	await on('A', T(4), () => S.syncWithSupabase());
	for (const name of ['A', 'B']) {
		await on(name, T(5), () => {
			assert.deepEqual(S.getCurrentPrism().markedCards, [SHARED], name);
			assert.equal(islandDone(), false, name);
		});
	}
});

test('the save message counts cards unchecked, not their ticks', async () => {
	reset();
	const prism = use([deck('A', 1, RED, [card('Sol Ring'), card('Island', 2)])]);
	prism.markedCards = ['Sol Ring', 'Island', 'Island|#b|A|2'];
	save(prism);
	await edit('A', '1 Sol Ring');
	forgetListEdits();
	move('A', 7);
	const messages = [];
	const { querySelector } = document;
	document.querySelector = (q) => (q === '#toast-container' ? { create: (m) => messages.push(m) } : querySelector(q));
	try {
		await edit('A', '1 Sol Ring\n2 Island');
	} finally {
		document.querySelector = querySelector;
	}
	assert.deepEqual(S.getCurrentPrism().markedCards, ['Sol Ring']);
	assert.match(messages.at(-1), / 1 card unchecked/);
});

// ---------------------------------------------------------------------------
// An outdated batch tick after copies that were never ticked (#619)
// ---------------------------------------------------------------------------

const tick = (...keys) => {
	state.currentPrism.markedCards = [...new Set([...state.currentPrism.markedCards, ...keys])];
	save(state.currentPrism);
};
const marked = () => S.getCurrentPrism().markedCards.toSorted();
// Steps 1 to 4 of the issue: A back on 4 Island at slot 7, the new copies not ticked.
async function addUnticked() {
	await cutIslands();
	move('A', 7);
	await edit('A', '4 Island');
	forgetListEdits();
	assert.equal(islandDone(), false);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`]);
}

test('un-ticked copies added, then one taken out by an edit: not Done (#619)', async () => {
	reset();
	await addUnticked();
	await edit('A', '3 Island');
	assert.equal(islandDone(), false);
	assert.deepEqual(marked(), [SHARED]);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`, `Island 7 ${RED} x1`]);
});

test('the same by a Swap (#619)', async () => {
	reset();
	await addUnticked();
	swap('Island', 'Opt', ['A']);
	assert.equal(islandDone(), false);
	assert.deepEqual(marked(), [SHARED]);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`, `Island 7 ${RED} x1`]);
});

test('un-ticked copies taken out and partly put back do not count as painted (#619)', async () => {
	reset();
	await addUnticked();
	await edit('A', '1 Island');
	forgetListEdits();
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`, `Island 7 ${RED} x3`]);
	await edit('A', '3 Island');
	assert.equal(islandDone(), false);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`, `Island 7 ${RED} x1`]);
});

test('neither route reads Done through the restore of a pasted-over list (#565, #619)', async () => {
	reset();
	useIslands();
	await edit('A', '1 Island');
	move('A', 7);
	await edit('A', '4 Island');
	await edit('A', '3 Island');
	assert.equal(islandDone(), false);
	await edit('A', '4 Island');
	await edit('A', '1 Island');
	await edit('A', '3 Island');
	assert.equal(islandDone(), false);
});

test('A cut to 2 Island and ticked before it moves: only the tick for more copies than were painted goes (#619)', async () => {
	reset();
	useIslands();
	await edit('A', '2 Island');
	forgetListEdits();
	tick('Island|#b|A|1');
	assert.equal(islandDone(), true);
	move('A', 7);
	await edit('A', '4 Island');
	forgetListEdits();
	assert.deepEqual(marked(), [SHARED, 'Island|#b|A|1'].toSorted());
	assert.deepEqual(planSleeveReuse(state.currentPrism).needsFreshSleeve.map((n) => n.copyCount), [2], 'Sleeve reuse agrees');
	await edit('A', '3 Island');
	assert.equal(islandDone(), false);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x1`, `Island 7 ${RED} x1`]);
	forgetListEdits();
	await edit('A', '2 Island');
	assert.equal(islandDone(), true, 'the 2 copies ticked');
});

test('copies added to a ticked card and taken out again, with no move: Done again (#619)', async () => {
	reset();
	useIslands();
	await edit('A', '5 Island');
	forgetListEdits();
	assert.equal(islandDone(), false);
	await edit('A', '3 Island');
	assert.equal(islandDone(), true);
	assert.deepEqual(marked(), [SHARED, EXTRA].toSorted());
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`]);
});

test('the same when older ticks are left from other counts (#619)', async () => {
	reset();
	useIslands();
	// Ticked at A 2 and at B 2 too, then back to where useIslands left it
	for (const [id, list, key] of [['A', '2 Island', 'Island|#b|A|1'], ['A', '3 Island'], ['B', '2 Island', 'Island|#b|A,B|2'], ['B', '1 Island']]) {
		await edit(id, list);
		forgetListEdits();
		if (key) tick(key);
		assert.equal(islandDone(), true, `${id} ${list}`);
	}
	await edit('A', '5 Island');
	forgetListEdits();
	await edit('A', '3 Island');
	assert.equal(islandDone(), true);
});

// Which outdated ticks stay when A goes to 5 decides whether A back on 3 is Done.
async function raiseAndLowerA() {
	assert.equal(islandDone(), true);
	await edit('A', '5 Island');
	forgetListEdits();
	assert.equal(islandDone(), false);
	await edit('A', '3 Island');
	assert.equal(islandDone(), true);
}

test('ticks that were batches just before are kept over older ones (#619)', async () => {
	reset();
	use([deck('A', 1, RED, [card('Island', 3)]), deck('B', 2, BLUE, [card('Island', 2)])]);
	tick('Island|#b|A,B|2', 'Island|#b|A|1');
	await edit('B', '1 Island');
	forgetListEdits();
	tick(SHARED, EXTRA);
	await raiseAndLowerA();
});

test('ticks for the same deck at two counts are one claim (#619)', async () => {
	reset();
	useIslands();
	await edit('A', '2 Island');
	forgetListEdits();
	tick('Island|#b|A|1');
	await raiseAndLowerA();
});

test('a tick naming a deleted deck costs no other tick (#619)', async () => {
	reset();
	use([deck('A', 1, RED, [card('Island', 3)]), deck('B', 2, BLUE, [card('Island')]), deck('C', 3, GREEN, [card('Island')])]);
	tick('Island|#b|A,B,C|1', EXTRA);
	del('C');
	tick(SHARED);
	await edit('A', '2 Island');
	forgetListEdits();
	tick('Island|#b|A|1');
	await raiseAndLowerA();
});

test('the same for a split variant, whose own stripe is on fewer copies than its group\'s (#619)', async () => {
	reset();
	const g = createSplitGroup({ name: 'G', sideAPosition: 1, sideAColor: BLUE, splitStyle: 'stripes' });
	g.childDeckIds = ['V', 'W'];
	use([deck('V', 30, RED, [card('Island', 3)], { splitGroupId: g.id }), deck('W', 31, GREEN, [card('Island')], { splitGroupId: g.id })], [g]);
	tick('Island|#b|V,W|1', 'Island|#b|V|2');
	assert.equal(islandDone(), true);
	await edit('V', '5 Island');
	forgetListEdits();
	assert.equal(islandDone(), false);
	await edit('V', '3 Island');
	assert.equal(islandDone(), true);
});

test('lowering the count of a ticked card un-ticks nothing (#619)', async () => {
	reset();
	useIslands();
	await edit('A', '2 Island');
	assert.deepEqual(marked(), [SHARED, EXTRA].toSorted());
	assert.deepEqual(toClear(), [`Island 1 ${RED} x1`]);
});

test('copies back at the same slot and color with more on top: the painted count is Done (#307, #619)', async () => {
	reset();
	await cutIslands();
	await edit('A', '4 Island');
	forgetListEdits();
	assert.equal(islandDone(), false);
	assert.deepEqual(toClear(), []);
	await edit('A', '3 Island');
	assert.equal(islandDone(), true);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x1`]);
});

test('a deck recolored and back before its copies return is still Done (#307, #619)', async () => {
	reset();
	await cutIslands();
	await recolor('A', GREEN);
	await recolor('A', RED);
	await edit('A', '3 Island');
	assert.equal(islandDone(), true);
	assert.deepEqual(toClear(), []);
});

test('sync: an outdated tick dropped stays off on both devices (#619)', async () => {
	reset();
	await on('A', T(0), async () => {
		await cutIslands();
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(1), async () => {
		await S.syncWithSupabase();
		assert.deepEqual(marked(), [SHARED, EXTRA].toSorted());
	});
	await on('A', T(2), async () => {
		state.currentPrism = S.getCurrentPrism();
		move('A', 7);
		await edit('A', '4 Island');
		forgetListEdits();
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(3), async () => {
		// An unrelated change made before B hears of it
		const p = S.getCurrentPrism();
		p.name = 'Renamed';
		S.savePrism(p);
		await S.syncWithSupabase();
		// The count comes down on the device that did not drop the tick
		state.currentPrism = S.getCurrentPrism();
		await edit('A', '3 Island');
		await S.forceSyncCurrentPrism();
	});
	await on('A', T(4), () => S.syncWithSupabase());
	for (const name of ['A', 'B']) {
		await on(name, T(5), () => {
			assert.deepEqual(marked(), [SHARED], name);
			assert.equal(islandDone(), false, name);
			assert.deepEqual(toClear(), [`Island 1 ${RED} x2`, `Island 7 ${RED} x1`], name);
		});
	}
});

// #626: V's own old dot, in the color W still needs at the slot the group leaves.
function useDotPair(vOpt, wOpt, wColor) {
	const g = createSplitGroup({ name: 'G', sideAPosition: 1, sideAColor: BLUE, splitStyle: 'dots' });
	g.childDeckIds = ['V', 'W'];
	const cards = (opt) => [card('Sol Ring'), ...(opt ? [card('Opt', opt)] : [])];
	use([deck('V', null, RED, cards(vOpt), { splitGroupId: g.id }), deck('W', null, wColor, cards(wOpt), { splitGroupId: g.id })], [g]);
}

// W gains Opt, so V's own mark on it goes stale; both cards are then ticked.
async function useStaleOwn(wColor) {
	useDotPair(1, 0, wColor);
	await edit('W', '1 Sol Ring\n1 Opt');
	localStorage.removeItem('prism_recent_list_edits');
	state.currentPrism.markedCards = ['Sol Ring', 'Opt'];
	save(state.currentPrism);
}

for (const wColor of [RED, GREEN]) {
	test(`a card leaving a dot variant in the save that moves the group keeps its own old dot listed, W ${wColor} (#626)`, async () => {
		reset();
		await useStaleOwn(wColor);
		await editAndMove('V', '1 Sol Ring', 5);
		assert.deepEqual(toClear(), [`Opt 1 ${RED} x1`]);
		assert.deepEqual(S.getCurrentPrism().markedCards, ['Sol Ring']);
	});

	// V drops from `from` copies of Opt to `to` while W keeps its one, with the move.
	// The copy W shares never had V's dot (#647), so V 2, W 1 is one dot painted.
	for (const [from, to, dots] of [[2, 0, 1], [3, 2, 1], [3, 0, 2], [4, 2, 2]]) {
		test(`${from} Opt to ${to} in a moving save lists ${dots} old dots on one row, W ${wColor} (#626)`, async () => {
			reset();
			useDotPair(from, 1, wColor);
			await editAndMove('V', to ? `1 Sol Ring\n${to} Opt` : '1 Sol Ring', 5);
			assert.deepEqual(toClear().filter((row) => row.includes(RED)), [`Opt 1 ${RED} x${dots}`]);
		});
	}
}

test('sync: the own old dot kept by a moving save stays listed on both devices (#626)', async () => {
	reset();
	await on('A', T(0), async () => {
		await useStaleOwn(RED);
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(1), () => S.syncWithSupabase());
	await on('A', T(2), async () => {
		state.currentPrism = S.getCurrentPrism();
		await editAndMove('V', '1 Sol Ring', 5);
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(3), () => S.syncWithSupabase());
	await on('A', T(4), () => S.syncWithSupabase());
	for (const name of ['A', 'B']) {
		await on(name, T(5), () => assert.deepEqual(toClear(), [`Opt 1 ${RED} x1`], name));
	}
});

test('a card leaving after earlier cuts does not list the group stripe row twice (#626)', async () => {
	reset();
	useDotPair(2, 2, RED);
	state.currentPrism.markedCards = ['Sol Ring', 'Opt'];
	save(state.currentPrism);
	await edit('W', '1 Sol Ring');
	await edit('V', '1 Sol Ring\n1 Opt');
	localStorage.removeItem('prism_recent_list_edits');
	await editAndMove('V', '1 Sol Ring', 5);
	assert.deepEqual(toClear(), [`Opt 1 ${BLUE} x2`, `Opt 1 ${RED} x2`]);
});
