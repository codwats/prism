// #566: Marks to Clear never asks for a mark (slot and color) a current deck
// still needs on that card, and never drops one no deck needs. Through the real
// saves, page load and two-device sync.
import test, { mock } from 'node:test';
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
const { createPrism, createDeck, createSplitGroup, addDeckToPrism, moveStripeToPosition } = await import('../js/modules/processor.js');
const { applySwap, openRemovals, removalOpenCopies } = await import('../js/modules/swap.js');
const { state } = await import('../js/core/state.js');
const { init } = await import('../js/features/init.js');
const { handleDeleteConfirm, handleEditClick, handleEditConfirm, handleSwitchPrism, handleUnsplit } = await import('../js/features/deck-list.js');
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
async function edit(id, list) {
	localStorage.setItem('scryfall_canonical_cache', JSON.stringify(Object.fromEntries(NAMES.map((n) => [n.toLowerCase(), n]))));
	handleEditClick(id);
	state.elements.deckList.value = list;
	await handleEditConfirm();
}
// [card, slot, open copies] as storage holds them.
const toClear = () => openRemovals(S.getCurrentPrism())
	.map((r) => `${r.cardName} ${r.stripePosition} ${r.deckColor} x${removalOpenCopies(r)}`).sort();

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
	S.savePrism(state.currentPrism);
	assert.deepEqual(toClear(), [`Island 1 ${RED} x2`], 'saving again changes nothing');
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

for (const how of ['the build page loads', 'the player switches to its PRISM']) {
	test(`an entry already stuck in storage closes when ${how}`, async () => {
		reset();
		const stuck = use([deck('New', 1, RED, [card('Sol Ring')])]);
		const other = use([deck('Other', 1, BLUE, [])]);
		const data = JSON.parse(localStorage.getItem('prism_data'));
		data.prisms[stuck.id].removedCards = ['Sol Ring', 'Opt'].map((cardName) => (
			{ cardName, deckId: 'Old', deckName: 'Old', deckColor: RED, stripePosition: 1, removedAt: T(0), previousQuantity: 1, newQuantity: 0 }));
		data.currentPrismId = how === 'the build page loads' ? stuck.id : other.id;
		localStorage.setItem('prism_data', JSON.stringify(data));
		if (how === 'the build page loads') {
			const { elements } = state;
			// The fake page ends where init wires its listeners: loading and rendering are done.
			document.addEventListener = () => { throw new Error('page rendered'); };
			const loaded = init();
			mock.timers.tick(100);
			await assert.rejects(loaded, /page rendered/);
			state.elements = elements;
		} else {
			state.currentPrism = S.getCurrentPrism();
			handleSwitchPrism(stuck.id);
		}
		assert.deepEqual(toClear(), [`Opt 1 ${RED} x1`]);
	});
}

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
