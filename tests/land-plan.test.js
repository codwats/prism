// #625: a Land plan says which decks share each copy of a basic land, instead
// of the suggested split. Deck changes go through the real save handlers and
// applySwap, sync through the two-device harness.
import test from 'node:test';
import assert from 'node:assert/strict';
import { on, reset, cloudRow } from './helpers/two-devices.mjs';

// Permissive DOM fakes for the build-page handlers (as in restore-decklist.test.js).
const toasts = [];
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
const toaster = { create: (message) => toasts.push(message) };
globalThis.document.querySelector = (selector) => (selector === '#toast-container' ? toaster : null);

const { ensureAuthReady } = await import('../js/modules/auth.js');
const S = await import('../js/modules/storage.js');
const P = await import('../js/modules/processor.js');
const L = await import('../js/modules/land-plan.js');
const { isCardDone } = await import('../js/core/utils.js');
const { applySwap, openRemovals, listedRemovals } = await import('../js/modules/swap.js');
const { planSleeveReuse } = await import('../js/modules/sleeve-reuse.js');
const { exportToJSON } = await import('../js/modules/export.js');
const { buildPrismFromJson } = await import('../js/modules/prism-import.js');
const { state } = await import('../js/core/state.js');
const { handleEditClick, handleEditConfirm, handleDeleteConfirm, handleSplitConfirm, handleUnsplit } = await import('../js/features/deck-list.js');
state.elements = new Proxy({}, { get: (t, k) => (t[k] ??= fakeElement()) });
await ensureAuthReady();

const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });
const deck = (id, stripePosition, color, cards, extra = {}) =>
	P.createDeck({ id, name: id, bracket: 2, color, stripePosition, cards, ...extra });
const group = (copies, decks, extra = {}) => ({ copies, decks, ...extra });

// A runs 2 Island, B 5, C 9: suggested is 2 (ABC), 3 (BC), 4 (C).
function threeDecks(extra = {}) {
	const prism = P.createPrism('P');
	prism.decks = [
		deck('A', 1, '#FF0000', [card('Island', 2), card('Opt')]),
		deck('B', 2, '#0000FF', [card('Island', 5)]),
		deck('C', 3, '#00FF00', [card('Island', 9)]),
	];
	return Object.assign(prism, extra);
}
const PLAN = () => [group(2, ['A', 'B', 'C']), group(3, ['B']), group(7, ['C'])];

const land = (prism, name = 'Island') => P.processCards(prism).find((c) => c.name === name);
const shape = (prism, name) => land(prism, name).batches.map((b) => `${b.copyCount} ${b.participantIds.join('')}`).sort();
const stored = (prism, name = 'island') => (prism.landPlans?.[name] || []).map((g) => `${g.copies} ${g.decks.join('')}`).sort();
const key = (ids, copies, name = 'Island') => `${name}|#b|${ids.split('').join(',')}|${copies}`;
const doneBatches = (prism) => {
	const c = land(prism);
	const marked = new Set(prism.markedCards);
	const all = isCardDone(c, marked);
	return c.batches.filter((b) => all || marked.has(b.key)).map((b) => `${b.copyCount} ${b.participantIds.join('')}`).sort();
};

// --- The plan and its batches ---

test('a plan gives its own batches and copies', () => {
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', PLAN());
	assert.deepEqual(shape(prism), ['2 ABC', '3 B', '7 C']);
	assert.equal(land(prism).totalQuantity, 12);
	assert.deepEqual(land(prism).batches.map((b) => b.key).sort(), [key('ABC', 2), key('B', 3), key('C', 7)]);
});

test('a PRISM with no plan has the suggested batches and keys', () => {
	const prism = threeDecks();
	assert.deepEqual(shape(prism), ['2 ABC', '3 BC', '4 C']);
	for (const landPlans of [{}, undefined, { forest: [group(1, ['A'])] }]) {
		assert.deepEqual(P.processCards({ ...prism, landPlans }), P.processCards(prism));
	}
});

test('a plan covers basic lands only', () => {
	const prism = threeDecks({ landPlans: { opt: [group(5, ['A'])] } });
	assert.equal(land(prism, 'Opt').totalQuantity, 1);
	assert.throws(() => L.saveLandPlan(prism, 'Opt', [group(1, ['A'])]));
});

test('a save refuses a deck with other than its decklist count', () => {
	const prism = threeDecks();
	assert.throws(() => L.saveLandPlan(prism, 'Island', [group(1, ['A'])]), /A/);
	assert.throws(() => L.saveLandPlan(prism, 'Island', [group(2, [])]));
	assert.throws(() => L.saveLandPlan(prism, 'Island', [group(2, ['A']), group(1, ['Z'])]));
	assert.equal(prism.landPlans, undefined);
});

test('a name with a printing suffix still uses its plan', () => {
	const prism = P.createPrism('P');
	prism.decks = ['A', 'B'].map((id, i) => deck(id, i + 1, '#FF0000', [card('Island (M21) 263', 2)]));
	prism.landPlans = { island: [group(2, ['A']), group(2, ['B'])] };
	assert.deepEqual(shape(prism, 'Island (M21) 263'), ['2 A', '2 B']);
});

test('groups with the same decks are one group, and copies outside join it', () => {
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', [group(1, ['B', 'A']), group(1, ['A', 'B']), group(3, ['B'])]);
	assert.deepEqual(stored(prism), ['2 AB', '3 B']);
	// C is outside the plan: split the suggested way among themselves.
	assert.deepEqual(shape(prism), ['2 AB', '3 B', '9 C']);
	prism.decks[0].cards[0].quantity = 3; // one more copy of A, outside
	prism.decks[1].cards[0].quantity = 6;
	// Outside: 1 of A, 1 of B and C's 9, split the suggested way among themselves.
	assert.deepEqual(shape(prism), ['1 ABC', '2 AB', '3 B', '8 C']);
});

test('printings are kept on their group, and merge with it', () => {
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', [
		group(1, ['A'], { prints: [{ key: 'unf/235', copies: 1 }] }),
		group(1, ['A'], { prints: [{ key: 'unf/235', copies: 1 }] }),
	]);
	assert.deepEqual(prism.landPlans.island, [{ copies: 2, decks: ['A'], prints: [{ key: 'unf/235', copies: 2 }] }]);
});

test('each split variant counts as its own deck', () => {
	const prism = P.splitDeck(threeDecks(), 'B', 2);
	const [b1, b2] = prism.splitGroups[0].childDeckIds;
	L.saveLandPlan(prism, 'Island', [group(5, [b1]), group(5, [b2]), group(2, ['A'])]);
	assert.equal(land(prism).batches.filter((b) => b.participantIds.includes(b2)).length, 1);
	const own = land(prism).batches.find((b) => b.participantIds.join() === b2);
	assert.deepEqual(own.stripes.filter((s) => s.markType !== 'membership').map((s) => s.deckName), ['B', 'B (2)']);
});

// --- Cut order ---

const cut = (plan, deckId, quantity) => {
	const prism = threeDecks({ landPlans: { island: plan } });
	prism.decks.find((d) => d.id === deckId).cards[0].quantity = quantity;
	const changed = L.fitLandPlans(prism);
	return { prism, changed };
};

test('cuts come from outside, then solo copies, then the fewest other decks', () => {
	const plan = () => [group(2, ['A', 'B', 'C']), group(1, ['B', 'C']), group(1, ['B'])];
	// B runs 5, the plan places 4: one copy is outside and goes first.
	let { prism, changed } = cut(plan(), 'B', 4);
	assert.deepEqual(changed, []);
	assert.deepEqual(stored(prism), ['1 B', '1 BC', '2 ABC']);
	({ prism, changed } = cut(plan(), 'B', 3));
	assert.deepEqual(changed, ['Island']);
	assert.deepEqual(stored(prism), ['1 BC', '2 ABC'], 'the solo copy is dropped');
	({ prism } = cut(plan(), 'B', 2));
	assert.deepEqual(stored(prism), ['1 C', '2 ABC'], 'then the BC copy, which C keeps');
	({ prism } = cut(plan(), 'B', 1));
	assert.deepEqual(stored(prism), ['1 ABC', '1 AC', '1 C']);
});

// --- Through the real save handlers ---

const NAMES = ['Island', 'Opt', 'Forest'];
function use(prism) {
	S.savePrism(prism);
	S.setCurrentPrism(prism.id);
	state.currentPrism = S.getCurrentPrism();
	state.selectedDeckIds = new Set();
	return state.currentPrism;
}
function planned(plan = PLAN()) {
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', plan);
	return use(prism);
}
async function paste(deckId, list) {
	localStorage.setItem('scryfall_canonical_cache', JSON.stringify(Object.fromEntries(NAMES.map((n) => [n.toLowerCase(), n]))));
	handleEditClick(deckId);
	state.elements.deckList.value = list;
	toasts.length = 0;
	await handleEditConfirm();
}
const said = () => toasts.some((t) => t.includes('Island plan changed'));

test('Edit deck: added copies stay outside the plan, without a plan message', async () => {
	reset();
	planned();
	await paste('A', '4 Island\n1 Opt');
	assert.deepEqual(stored(state.currentPrism), ['2 ABC', '3 B', '7 C']);
	assert.deepEqual(shape(state.currentPrism), ['2 A', '2 ABC', '3 B', '7 C']);
	assert.equal(said(), false);
});

test('Edit deck: cut copies leave the plan, and the message says so', async () => {
	reset();
	planned();
	await paste('B', '4 Island');
	assert.deepEqual(stored(state.currentPrism), ['2 ABC', '2 B', '7 C']);
	assert.equal(said(), true);
	// The very next save undoing the cut is a wrong list put right (#565).
	await paste('B', '5 Island');
	assert.equal(said(), true, 'the plan coming back is a change too');
	assert.deepEqual(stored(state.currentPrism), ['2 ABC', '3 B', '7 C']);
});

test('Edit deck: a wrong list and the right one put back restore the plan', async () => {
	reset();
	const prism = planned();
	prism.markedCards = land(prism).batches.map((b) => b.key);
	use(prism);
	await paste('C', '1 Opt');
	assert.deepEqual(stored(state.currentPrism), ['2 AB', '3 B']);
	await paste('C', '9 Island');
	assert.deepEqual(stored(state.currentPrism), ['2 ABC', '3 B', '7 C']);
	assert.deepEqual(doneBatches(state.currentPrism), ['2 ABC', '3 B', '7 C']);
});

test('a re-import never changes a plan\'s printings', async () => {
	reset();
	planned([group(2, ['A'], { prints: [{ key: 'unf/235', copies: 2 }] })]);
	await paste('A', '2 Island (M21) 263\n1 Opt');
	assert.deepEqual(state.currentPrism.landPlans.island[0].prints, [{ key: 'unf/235', copies: 2 }]);
});

test('Delete deck: it leaves its groups, nothing else changes', () => {
	reset();
	planned();
	state.deckToDelete = 'C';
	toasts.length = 0;
	handleDeleteConfirm();
	assert.deepEqual(stored(state.currentPrism), ['2 AB', '3 B']);
	assert.deepEqual(shape(state.currentPrism), ['2 AB', '3 B']);
	assert.equal(said(), true);
});

test('Split: the new variants\' copies stay outside the plan', () => {
	reset();
	planned();
	state.elements.splitDeckId.value = 'B';
	state.elements.splitCount.value = '2';
	state.elements.splitStyle.value = 'stripes';
	handleSplitConfirm();
	const [first, second] = state.currentPrism.splitGroups[0].childDeckIds;
	assert.equal(first, 'B');
	assert.deepEqual(stored(state.currentPrism), ['2 ABC', '3 B', '7 C']);
	assert.equal(land(state.currentPrism).batches.filter((b) => b.participantIds.includes(second)).reduce((n, b) => n + b.copyCount, 0), 5);
});

test('Unsplit: the variants dropped leave their groups', () => {
	reset();
	const split = P.splitDeck(threeDecks(), 'B', 2);
	const [b1, b2] = split.splitGroups[0].childDeckIds;
	L.saveLandPlan(split, 'Island', [group(5, [b1, b2]), group(9, ['C'])]);
	use(split);
	toasts.length = 0;
	handleUnsplit(split.splitGroups[0].id);
	assert.deepEqual(stored(state.currentPrism), ['5 B', '9 C']);
	assert.equal(said(), true);
});

test('Delete of a split variant leaves its groups', () => {
	reset();
	const split = P.splitDeck(threeDecks(), 'B', 2);
	const [, b2] = split.splitGroups[0].childDeckIds;
	L.saveLandPlan(split, 'Island', [group(5, [b2])]);
	use(split);
	state.deckToDelete = b2;
	handleDeleteConfirm();
	assert.equal(state.currentPrism.landPlans.island, undefined);
});

// --- Swaps ---

test('an ordinary Swap cuts by the same rules', () => {
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', PLAN());
	const { prism: next, summary } = applySwap(prism, { outgoing: 'Island', incoming: 'Forest', deckIds: ['B'], copies: 4 });
	assert.deepEqual(stored(next), ['1 ABC', '1 AC', '7 C'], '3 solo, then 1 shared');
	assert.deepEqual(summary.changedPlans, ['Island']);
	assert.deepEqual(stored(prism), ['2 ABC', '3 B', '7 C'], 'the input PRISM is untouched');
});

test('a Sleeve swap takes copies from the group picked', () => {
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', PLAN());
	const { prism: next } = applySwap(prism, { outgoing: 'Island', incoming: 'Forest', deckIds: ['A', 'B', 'C'], copies: 2, sleeve: true });
	assert.deepEqual(stored(next), ['3 B', '7 C']);
	assert.deepEqual(shape(next), ['3 B', '7 C']);
});

test('a Sleeve swap keeps the other groups shown when the decks have outgrown the plan', () => {
	const prism = P.createPrism('P');
	prism.decks = [['A', 1], ['B', 2], ['C', 1]].map(([id, n], i) => deck(id, i + 1, '#FF0000', [card('Island', n)]));
	prism.landPlans = { island: [group(2, ['A', 'B'])] };
	assert.deepEqual(shape(prism), ['1 AB', '1 B', '1 C']);
	const { prism: next } = applySwap(prism, { outgoing: 'Island', incoming: 'Forest', deckIds: ['A', 'B'], copies: 1, sleeve: true });
	assert.deepEqual(shape(next), ['1 B', '1 C']);
});

test('a Sleeve swap of the last group leaves no plan', () => {
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', [group(2, ['A'])]);
	const { prism: next, summary } = applySwap(prism, { outgoing: 'Island', incoming: 'Forest', deckIds: ['A'], copies: 2, sleeve: true });
	assert.deepEqual(next.landPlans, {});
	assert.deepEqual(summary.changedPlans, ['Island']);
});

// --- Done ticks ---

test('a group needing no new paint stays Done, one with more copies does not', () => {
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', PLAN());
	prism.markedCards = land(prism).batches.map((b) => b.key);
	L.saveLandPlan(prism, 'Island', [group(2, ['A', 'B', 'C']), group(2, ['B']), group(1, ['B', 'C']), group(6, ['C'])]);
	assert.deepEqual(doneBatches(prism), ['2 ABC', '2 B', '6 C'], 'fewer copies need no paint, a new group does');
	L.saveLandPlan(prism, 'Island', PLAN());
	assert.deepEqual(doneBatches(prism), ['2 ABC'], 'B and C gained copies');
});

test('an old tick never makes a new group read Done', () => {
	const prism = threeDecks();
	// Left from an older layout: none of these is a batch now.
	prism.markedCards = [key('B', 3), 'Island', 'pool:Island', `pool:${key('BC', 1)}`];
	L.saveLandPlan(prism, 'Island', PLAN());
	assert.deepEqual(doneBatches(prism), []);
	L.saveLandPlan(prism, 'Island', [group(2, ['A']), group(5, ['B']), group(9, ['C'])]);
	L.useSuggestedSplit(prism, 'Island');
	assert.deepEqual(doneBatches(prism), []);
});

test('an unchanged single group keeps its name tick', () => {
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', [group(2, ['A'])]);
	prism.decks = [prism.decks[0]];
	prism.markedCards = ['Island'];
	L.saveLandPlan(prism, 'Island', [group(1, ['A']), group(1, ['A'])]);
	assert.deepEqual(doneBatches(prism), ['2 A']);
});

test('"already painted" makes a changed group Done', () => {
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', [group(2, ['A', 'B', 'C'], { painted: true }), group(3, ['B']), group(7, ['C'], { painted: true })]);
	assert.deepEqual(doneBatches(prism), ['2 ABC', '7 C']);
	assert.equal(prism.landPlans.island.some((g) => 'painted' in g), false);
});

test('a plan decides batches with no Membership, and the suggested split comes back', () => {
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', PLAN());
	prism.markedCards = land(prism).batches.map((b) => b.key);
	L.useSuggestedSplit(prism, 'Island');
	assert.equal(prism.landPlans.island, undefined);
	assert.deepEqual(shape(prism), ['2 ABC', '3 BC', '4 C']);
	assert.deepEqual(doneBatches(prism), ['2 ABC', '4 C'], '4 of the 7 C sleeves stay as they are');
});

// --- Sync, backup, export and import ---

const sync = () => S.forceSyncCurrentPrism();
const load = () => S.syncWithSupabase();
const current = () => S.getCurrentPrism();
const save = (name, groups) => {
	const p = current();
	if (groups) L.saveLandPlan(p, name, groups);
	else L.useSuggestedSplit(p, name);
	S.savePrism(p);
};
// Both devices hold one synced PRISM: A runs 2 Island and 2 Forest.
async function paired() {
	reset();
	await on('A', T(0), async () => {
		const prism = P.createPrism('P');
		prism.decks = [deck('A', 1, '#FF0000', [card('Island', 2), card('Forest', 2)])];
		S.savePrism(prism);
		S.setCurrentPrism(prism.id);
		await sync();
	});
	const id = await on('A', T(1), () => current().id);
	await on('B', T(2), async () => { await load(); S.setCurrentPrism(id); });
	return id;
}

test('two devices editing different lands keep both plans', async () => {
	const id = await paired();
	await on('A', T(10), () => save('Island', [group(2, ['A'])]));
	await on('B', T(11), () => save('Forest', [group(2, ['A'])]));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), sync);
	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.deepEqual(Object.keys(current().landPlans).sort(), ['forest', 'island'], name));
	}
	assert.deepEqual(Object.keys(cloudRow(id).land_plans).sort(), ['forest', 'island']);
});

test('the newest plan for one land wins, the suggested split included', async () => {
	const id = await paired();
	await on('A', T(10), () => save('Island', [group(2, ['A'])]));
	await on('A', T(11), sync);
	await on('B', T(12), sync);
	await on('B', T(20), () => save('Island', null));
	await on('B', T(21), sync);
	await on('A', T(22), sync);
	await on('B', T(23), sync);
	for (const name of ['A', 'B']) await on(name, T(24), () => assert.equal(current().landPlans.island, undefined, name));
	assert.deepEqual(cloudRow(id).land_plans, {});
});

test('a stale page keeps a plan another tab saved', async () => {
	await paired();
	await on('A', T(10), () => {
		const held = current();
		save('Island', [group(2, ['A'])]);
		L.saveLandPlan(held, 'Forest', [group(2, ['A'])]);
		S.savePrism(held);
		assert.deepEqual(Object.keys(current().landPlans).sort(), ['forest', 'island']);
	});
});

test('a cloud row is cleaned of bad numbers, and a deck not there yet stays in its group', async () => {
	const id = await paired();
	await on('A', T(10), () => save('Island', [group(2, ['A'])]));
	await on('A', T(11), sync);
	await on('B', T(12), async () => {
		const { getSupabase } = await import('../js/modules/supabase-client.js');
		await getSupabase().from('prisms').upsert({ id, user_id: 'u1', updated_at: T(30), land_plan_times: { island: T(30) }, land_plans: {
			island: [{ copies: 2, decks: ['A', 'gone'] }, { copies: -1, decks: ['A'] }, { copies: 1.5, decks: ['A'] }, 'junk'],
			opt: [{ copies: 1, decks: ['A'] }],
			forest: 'junk',
		} });
		await load();
		// 'gone' may be a deck still uploading: this device must not send the plan back without it.
		assert.deepEqual(S.getPrism(id).landPlans, { island: [{ copies: 2, decks: ['A', 'gone'] }] });
		assert.equal(land(S.getPrism(id)).batches.some((b) => b.participantIds.includes('gone')), false);
	});
});

test('a plan survives export and import, following new deck ids', () => {
	reset();
	const prism = threeDecks();
	L.saveLandPlan(prism, 'Island', [group(2, ['A', 'B', 'C'], { prints: [{ key: 'unf/235/foil', copies: 1 }] }), group(3, ['B']), group(7, ['C'])]);
	prism.markedCards = [key('ABC', 2)];
	const json = JSON.parse(exportToJSON(prism));

	const same = buildPrismFromJson(json);
	assert.deepEqual(same.landPlans, prism.landPlans);

	const copy = buildPrismFromJson(json, { preserveId: false });
	const ids = Object.fromEntries(copy.decks.map((d) => [d.name, d.id]));
	assert.ok(copy.decks.every((d) => !['A', 'B', 'C'].includes(d.id)));
	const names = (p) => land(p).batches.map((b) => `${b.copyCount} ${b.participantIds.map((id) => p.decks.find((d) => d.id === id).name).sort().join('')}`).sort();
	assert.deepEqual(names(copy), ['2 ABC', '3 B', '7 C']);
	assert.deepEqual(copy.landPlans.island.find((g) => g.decks.length === 3).prints, [{ key: 'unf/235/foil', copies: 1 }]);
	assert.ok(copy.markedCards.includes(`Island|#b|${[ids.A, ids.B, ids.C].sort().join(',')}|2`));
});

test('a file\'s bad plan is cleaned', () => {
	const json = JSON.parse(exportToJSON(threeDecks()));
	json.prism.landPlans = {
		island: [{ copies: 2, decks: ['A', 'gone', 'A'], prints: [{ key: '<x>', copies: 1 }, { key: 'unf/235', copies: 99 }] }, { copies: 0, decks: ['B'] }, null],
		'sol ring': [{ copies: 1, decks: ['A'] }],
		__proto__x: 5,
	};
	assert.deepEqual(buildPrismFromJson(json).landPlans, { island: [{ copies: 2, decks: ['A'], prints: [{ key: 'unf/235', copies: 2 }] }] });
	for (const landPlans of [null, 'x', [1]]) {
		json.prism.landPlans = landPlans;
		assert.deepEqual(buildPrismFromJson(json).landPlans, {});
	}
});

test('Marks to Clear gains no row when a plan is saved', () => {
	const prism = threeDecks();
	prism.markedCards = land(prism).batches.map((b) => b.key);
	L.saveLandPlan(prism, 'Island', PLAN());
	assert.deepEqual(openRemovals(prism), []);
});

// --- Sleeve reuse (#636) ---

// A and B run 2 Island each: one painted for both decks, one for each alone.
function paintedPair() {
	reset();
	const prism = P.createPrism('P');
	prism.decks = [
		deck('A', 1, '#FF0000', [card('Island', 2)]),
		deck('B', 2, '#0000FF', [card('Island', 2), card('Forest')]),
	];
	L.saveLandPlan(prism, 'Island', [group(1, ['A', 'B']), group(1, ['A']), group(1, ['B'])].map((g) => ({ ...g, painted: true })));
	prism.markedCards.push('Forest');
	return use(prism);
}
const listed = () => [...listedRemovals(state.currentPrism)].map(([row, copies]) => `${copies} ${row.cardName} ${row.deckId}`);
function assertNoIslandSleeve() {
	const { freedSleeves, spareSleeves, matches, prep } = planSleeveReuse(state.currentPrism);
	assert.deepEqual([...freedSleeves, ...spareSleeves].filter((s) => s.cardName === 'Island'), []);
	assert.deepEqual(matches, []);
	assert.deepEqual(prep.pullList, []);
	assert.equal(prep.marksToClear, 0);
}

test('Sleeve reuse suggests no old sleeve of a planned land, and Marks to Clear still lists it', async () => {
	paintedPair();
	await paste('B', '1 Forest\n1 Opt'); // Opt needs a sleeve
	assert.deepEqual(listed(), ['2 Island B']);
	assertNoIslandSleeve();
	assert.deepEqual(planSleeveReuse(state.currentPrism).needsFreshSleeve.map((n) => n.cardName), ['Opt']);
});

test('Sleeve reuse suggests none once the land is back to the suggested split', async () => {
	paintedPair();
	L.useSuggestedSplit(state.currentPrism, 'Island');
	use(state.currentPrism);
	assert.equal(state.currentPrism.landPlans.island, undefined);
	await paste('B', '1 Forest\n1 Opt');
	await paste('A', '1 Island');
	assert.deepEqual(listed().sort(), ['1 Island A', '2 Island B']);
	assertNoIslandSleeve();
});

test('Sleeve reuse suggests none once a deck change empties the plan', async () => {
	paintedPair();
	await paste('B', '1 Forest\n1 Opt');
	await paste('A', '1 Opt');
	assert.equal(state.currentPrism.landPlans.island, undefined);
	assert.deepEqual(listed().sort(), ['2 Island A', '2 Island B']);
	assertNoIslandSleeve();
});

test('a planned land still asks for a fresh sleeve when it needs one', async () => {
	paintedPair();
	await paste('B', '1 Forest');
	await paste('A', '6 Island');
	assertNoIslandSleeve();
	assert.deepEqual(planSleeveReuse(state.currentPrism).needsFreshSleeve.map((n) => `${n.copyCount} ${n.cardName}`), ['3 Island']);
});

test('a planned land leaves another basic land\'s Freed sleeve alone', async () => {
	paintedPair();
	await paste('B', '2 Island\n1 Opt'); // Opt takes the Forest sleeve
	const { matches } = planSleeveReuse(state.currentPrism);
	assert.deepEqual(matches.map((m) => `${m.freedSleeves[0].cardName} > ${m.incomingBatch.cardName}`), ['Forest > Opt']);
});
