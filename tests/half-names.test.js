// #598: a split card typed by either half ("Fire", "Ice") is the one card
// "Fire // Ice": when a deck is saved, in decks saved with a half, and in the
// Swap Planner. The surplus list's part is in owned-cards.test.js.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { on, reset, cloudRow } from './helpers/two-devices.mjs';

// Scryfall's /cards/collection, as probed on 2026-12-30: a name matches either
// face alone, never "A // B", and a card's own name before another's back face.
const CARDS = ['Fire // Ice', 'Delver of Secrets // Insectile Aberration', 'Emeritus of Conflict // Lightning Bolt', 'Lightning Bolt', 'Opt', 'Ponder', 'Shock', 'Counterspell'];
const asked = [];
globalThis.fetch = async (url, { body } = {}) => {
	if (!body) return new Response('{}', { status: 404 }); // a card image: none here
	const { identifiers } = JSON.parse(body);
	asked.push(...identifiers.map((i) => i.name));
	const find = (name) => CARDS.find((c) => c.split(' // ')[0].toLowerCase() === name.toLowerCase())
		|| CARDS.find((c) => c.split(' // ')[1]?.toLowerCase() === name.toLowerCase());
	return Response.json({
		data: identifiers.map((i) => find(i.name)).filter(Boolean)
			.map((name) => ({ name, oracle_id: `o-${name}`, type_line: 'Instant', mana_cost: '{1}', cmc: 2, color_identity: ['U'] })),
		not_found: identifiers.filter((i) => !find(i.name)),
	});
};

const { canonicalizeCards, getCardAttributes } = await import('../js/modules/scryfall.js');

// Lets Scryfall's 500 ms chain run, on the mocked clock, until `promise` settles.
async function settle(promise) {
	let going = true;
	const end = () => { going = false; };
	promise.then(end, end);
	while (going) {
		await new Promise((resolve) => setImmediate(resolve));
		mock.timers.tick(100);
	}
	return promise;
}
const canonical = async (...names) => (await settle(canonicalizeCards(names.map((name) => ({ name }))))).map((c) => c.name);

test('either half of a card, or its whole name, gets the full name', async () => {
	reset();
	assert.deepEqual(await canonical('Ice', 'fire', 'fire // ice', 'Insectile Aberration', 'Nope'),
		['Fire // Ice', 'Fire // Ice', 'Fire // Ice', 'Delver of Secrets // Insectile Aberration', 'Nope']);
});

test('a second half never takes the name of a real card', async () => {
	for (const names of [['Lightning Bolt', 'Emeritus of Conflict // Lightning Bolt'], ['Emeritus of Conflict // Lightning Bolt', 'Lightning Bolt']]) {
		reset();
		assert.deepEqual(await canonical(...names), names);
		const attributes = await settle(getCardAttributes(names));
		assert.equal(attributes.get('Lightning Bolt').oracleId, 'o-Lightning Bolt');
		assert.equal(attributes.get('Emeritus of Conflict // Lightning Bolt').oracleId, 'o-Emeritus of Conflict // Lightning Bolt');
	}
});

test('card attributes are found by either half', async () => {
	reset();
	const attributes = await settle(getCardAttributes(['Ice', 'Fire', 'Fire // Ice']));
	for (const name of ['Ice', 'Fire', 'Fire // Ice']) assert.equal(attributes.get(name)?.oracleId, 'o-Fire // Ice', name);
	assert.equal(attributes.get('Ice').fullName, 'Fire // Ice');
});

// ---------------------------------------------------------------------------
// The build page: a deck saved with a half, and a deck that joins it
// ---------------------------------------------------------------------------

// Permissive DOM fakes for the build-page handlers (as in restore-decklist.test.js).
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
const { isCardDone, passKeysForCard } = await import('../js/core/utils.js');
const { listedRemovals, openRemovals, clearRemoval } = await import('../js/modules/swap.js');
const { state } = await import('../js/core/state.js');
const { handleEditClick, handleEditConfirm, setCardMarked } = await import('../js/features/deck-list.js');
const { handleDeckSubmit, openAddDeckDialog } = await import('../js/features/deck-form.js');
const { renameCards, withFullNames } = await import('../js/modules/card-names.js');
state.elements = new Proxy({}, { get: (t, k) => (t[k] ??= fakeElement()) });
await ensureAuthReady();

// Each test runs an hour after the last: Scryfall's 500 ms chain waits past its
// last request, which would push a clock set back past the times a test names.
let hour = 0;
test.beforeEach(() => { hour += 1; });
const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + (hour * 60 + min) * 60000).toISOString();
const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });
const SLOTS = { A: [1, '#FF0000'], B: [2, '#0000FF'], C: [3, '#00FF00'], D: [4, '#FFFF00'] };
const deck = (id, cards, extra = {}) =>
	createDeck({ id, name: id, bracket: 2, color: SLOTS[id][1], stripePosition: SLOTS[id][0], cards, ...extra });

// Decks as { A: '1 Ice\n1 Opt' }; the cards in `ticked` are marked the way the table marks them.
const rows = (list) => list.split('\n').map((line) => card(line.replace(/^\d+ /, ''), parseInt(line, 10)));
function start(decks, ticked = [], extra = {}) {
	reset();
	const prism = Object.assign(createPrism('P'), extra);
	prism.decks = Object.entries(decks).map(([id, list]) => deck(id, rows(list)));
	return use(prism, ticked);
}
function use(prism, ticked = []) {
	S.savePrism(prism);
	S.setCurrentPrism(prism.id);
	reload();
	for (const name of ticked) setCardMarked(name, true);
	return state.currentPrism;
}
function reload() {
	state.currentPrism = S.getCurrentPrism();
	state.processedCards = processCards(state.currentPrism);
}
async function edit(id, list) {
	handleEditClick(id);
	state.elements.deckList.value = list;
	await settle(handleEditConfirm());
	reload();
}
async function add(name, list) {
	openAddDeckDialog();
	state.elements.deckName.value = name;
	state.elements.deckFormat.value = 'constructed';
	state.elements.deckColor.value = '#00FFFF';
	state.elements.deckList.value = list;
	await settle(handleDeckSubmit());
	reload();
}
// Each card as "Fire // Ice: A+B x1", one part per batch, a tick on the Done ones.
const cards = (prism = state.currentPrism) => {
	const marked = new Set(prism.markedCards);
	return processCards(prism).map((c) => `${c.name}: ${c.batches
		.map((b) => `${b.participantIds.join('+')} x${b.copyCount}${isCardDone(c, marked) || (c.batches.length > 1 && marked.has(b.key)) ? ' ✓' : ''}`).join(', ')}`).sort();
};
const toClear = (prism = state.currentPrism) => [...listedRemovals(prism)].map(([r, copies]) => `${r.cardName}/${r.deckName} x${copies}`).sort();

test('a deck saved with a half keeps its Done ticks when it is edited, with nothing to clear', async () => {
	for (const half of ['Ice', 'Fire']) {
		start({ B: `1 ${half}\n1 Opt` }, [half, 'Opt']);
		await edit('B', `1 ${half}\n1 Opt\n1 Shock`);
		assert.deepEqual(cards(), ['Fire // Ice: B x1 ✓', 'Opt: B x1 ✓', 'Shock: B x1'], half);
		assert.deepEqual(toClear(), [], half);
	}
});

test('two decks that wrote one card differently share it after either is saved: Done only if both were', async () => {
	for (const [id, list] of [['B', '1 Ice'], ['A', '1 Fire // Ice']]) {
		start({ A: '1 Fire // Ice', B: '1 Ice' }, ['Fire // Ice', 'Ice']);
		await edit(id, list);
		assert.deepEqual(cards(), ['Fire // Ice: A+B x1 ✓']);
		assert.deepEqual(toClear(), []);
		for (const ticked of ['Fire // Ice', 'Ice']) {
			start({ A: '1 Fire // Ice', B: '1 Ice' }, [ticked]);
			await edit(id, list);
			assert.deepEqual(cards(), ['Fire // Ice: A+B x1'], `${ticked} ticked`);
			assert.deepEqual(toClear(), []);
		}
	}
});

test('a deck not edited gets the full name too, so the card they share stays shared and Done', async () => {
	start({ B: '1 Ice', C: '1 Ice\n1 Opt' }, ['Ice', 'Opt']);
	await edit('B', '1 Ice\n1 Shock');
	assert.deepEqual(cards(), ['Fire // Ice: B+C x1 ✓', 'Opt: C x1 ✓', 'Shock: B x1']);
	assert.deepEqual(toClear(), []);
});

test('copies past the shared one keep their own tick', async () => {
	start({ A: '3 Fire // Ice', B: '1 Ice' }, ['Fire // Ice']);
	await edit('B', '1 Ice');
	assert.deepEqual(cards(), ['Fire // Ice: A+B x1, A x2 ✓']);
	start({ A: '3 Fire // Ice', B: '1 Ice' }, ['Fire // Ice', 'Ice']);
	await edit('B', '1 Ice');
	assert.deepEqual(cards(), ['Fire // Ice: A+B x1 ✓, A x2 ✓']);
	start({ A: '3 Fire // Ice', B: '2 Ice', C: '1 Fire // Ice' });
	const [shared] = state.processedCards.find((c) => c.name === 'Fire // Ice').batches;
	setCardMarked(shared.key, true); // A+C x1, not A x2
	setCardMarked('Ice', true);
	await edit('B', '2 Ice');
	assert.deepEqual(cards(), ['Fire // Ice: A+B+C x1 ✓, A+B x1, A x1']);
	assert.deepEqual(toClear(), []);
});

test('ticks for one mark at a time follow the card', async () => {
	start({ A: '2 Fire // Ice', B: '2 Ice' });
	for (const c of state.processedCards) if (c.name === 'Ice') for (const key of passKeysForCard(c)) setCardMarked(key, true);
	await edit('B', '2 Ice');
	assert.deepEqual(state.currentPrism.markedCards.filter((k) => !k.includes('|#b|')), ['Fire // Ice|B']);
	assert.deepEqual(cards(), ['Fire // Ice: A+B x2']);
});

test('a tick left from a card since removed does not make the renamed card Done', async () => {
	start({ A: '1 Fire // Ice', B: '1 Ice' }, ['Fire // Ice']);
	await edit('A', '1 Opt'); // the tick stays behind, and A's mark is to clear
	await edit('B', '1 Ice');
	assert.deepEqual(cards(), ['Fire // Ice: B x1', 'Opt: A x1']);
	assert.deepEqual(toClear(), ['Fire // Ice/A x1']);
});

test('a real cut of the half is listed, and lists once when the other name has a row for the same mark', async () => {
	start({ A: '1 Fire // Ice', B: '3 Ice' }, ['Ice']);
	await edit('B', '1 Ice');
	assert.deepEqual(toClear(), ['Fire // Ice/B x2']);
	assert.deepEqual(cards(), ['Fire // Ice: A+B x1']);

	const row = (cardName, copies) => ({ cardName, deckId: 'B', deckName: 'B', deckColor: '#0000FF', stripePosition: 2, removedAt: T(0), previousQuantity: copies, newQuantity: 0, isCommander: false });
	start({ A: '1 Fire // Ice', B: '1 Opt' }, [], { removedCards: [row('Ice', 2), row('Fire // Ice', 1)] });
	assert.deepEqual(toClear(), ['Fire // Ice/B x1', 'Ice/B x2']);
	await edit('A', '1 Fire // Ice\n1 Shock');
	assert.deepEqual(toClear(), ['Fire // Ice/B x3']);
});

test('a false row an edit wrote before the fix is no longer listed', async () => {
	start({ B: '1 Fire // Ice' }, [], { removedCards: [{ cardName: 'Ice', deckId: 'B', deckName: 'B', deckColor: '#0000FF', stripePosition: 2, removedAt: T(0), previousQuantity: 1, newQuantity: 0, isCommander: false }] });
	assert.deepEqual(toClear(), ['Ice/B x1']);
	await edit('B', '1 Fire // Ice\n1 Shock');
	assert.deepEqual(toClear(), []);
	assert.deepEqual(openRemovals(state.currentPrism), []);
});

test('the wrong list pasted over the half, then the right one, changes nothing (#565)', async () => {
	for (const right of ['1 Ice\n1 Opt', '1 Fire // Ice\n1 Opt']) {
		start({ B: '1 Ice\n1 Opt' }, ['Ice', 'Opt']);
		await edit('B', '1 Shock');
		await edit('B', right);
		assert.deepEqual(cards(), ['Fire // Ice: B x1 ✓', 'Opt: B x1 ✓']);
		assert.deepEqual(toClear(), []);
		await edit('B', '1 Shock');
		await edit('B', right);
		assert.deepEqual(cards(), ['Fire // Ice: B x1 ✓', 'Opt: B x1 ✓'], 'and again, under the full name');
		assert.deepEqual(toClear(), []);
	}
});

test('a new deck shares the card with a deck saved with a half, and only its own mark is new', async () => {
	for (const typed of ['Ice', 'Fire', 'Fire // Ice']) {
		start({ B: '1 Ice\n1 Opt' }, ['Ice', 'Opt']);
		await add('New', `1 ${typed}`);
		const id = state.currentPrism.decks.find((d) => d.name === 'New').id;
		const ids = ['B', id].sort().join('+');
		assert.deepEqual(cards(), [`Fire // Ice: ${ids} x1`, 'Opt: B x1 ✓'], typed);
		assert.deepEqual(toClear(), []);
	}
});

test('a real card that is also a second half keeps its name, ticks and decks', async () => {
	start({ A: '1 Opt', B: '1 Lightning Bolt' }, ['Lightning Bolt']);
	await edit('A', '1 Emeritus of Conflict // Lightning Bolt');
	assert.deepEqual(cards(), ['Emeritus of Conflict // Lightning Bolt: A x1', 'Lightning Bolt: B x1 ✓']);
});

test('variants of one group that wrote the card differently share it, and list the child marks that leaves stale', async () => {
	for (const [halfTicked, splitStyle] of [[true, 'stripes'], [true, 'dots']]) {
		reset();
		const prism = createPrism('P');
		const g = createSplitGroup({ id: 'G', name: 'G', sideAPosition: 1, sideAColor: '#AAAAAA', splitStyle });
		g.childDeckIds = ['A', 'B'];
		prism.splitGroups = [g];
		const at = (n) => ({ splitGroupId: 'G', stripePosition: splitStyle === 'dots' ? null : n });
		prism.decks = [deck('A', [card('Fire // Ice')], at(48)), deck('B', [card('Ice')], at(47))];
		use(prism, halfTicked ? ['Fire // Ice', 'Ice'] : []);
		await edit('B', '1 Ice');
		assert.deepEqual(cards(), ['Fire // Ice: A+B x1 ✓'], splitStyle);
		assert.deepEqual(toClear(), ['Fire // Ice/A x1', 'Fire // Ice/B x1'], splitStyle);
	}
});

test('proxies, Pool and proxy mark ticks and Planned swaps follow the card', async () => {
	const swap = { id: 's1', deckId: 'B', incoming: 'Shock', outgoing: 'Ice', copies: 1, createdAt: T(0), updatedAt: T(0) };
	start({ A: '1 Fire // Ice', B: '1 Ice', C: '1 Ice' }, [], {
		usePoolMarks: true, useProxies: true, useProxyMarks: true, proxies: { ice: 1 }, plannedSwaps: [swap],
		markedCards: ['pool:Ice', 'proxy:Ice|1'],
	});
	await edit('B', '1 Ice');
	const { proxies, plannedSwaps, markedCards } = state.currentPrism;
	assert.deepEqual(proxies, { fire: 1 });
	assert.deepEqual(plannedSwaps.map((s) => [s.incoming, s.outgoing]), [['Shock', 'Fire // Ice']]);
	assert.deepEqual([...markedCards].sort(), ['pool:Fire // Ice', 'proxy:Fire // Ice|1']);
	assert.deepEqual(toClear(), []);
});

test('Scryfall down: the save goes through and the half stays as it was', async (t) => {
	t.mock.method(console, 'warn', () => {});
	start({ B: '1 Ice\n1 Opt' }, ['Ice', 'Opt']);
	t.mock.method(globalThis, 'fetch', async () => new Response('{}', { status: 500 }));
	await edit('B', '1 Ice\n1 Opt\n1 Shock');
	assert.deepEqual(cards(), ['Ice: B x1 ✓', 'Opt: B x1 ✓', 'Shock: B x1']);
	assert.deepEqual(toClear(), []);
});

// ---------------------------------------------------------------------------
// Between two devices
// ---------------------------------------------------------------------------

const load = () => settle(S.syncWithSupabase());
const sync = () => settle(S.forceSyncCurrentPrism());
const setList = (id, list, time = new Date().toISOString()) => {
	const d = state.currentPrism.decks.find((x) => x.id === id);
	d.cards = rows(list);
	state.currentPrism.updatedAt = d.updatedAt = time;
	S.savePrism(state.currentPrism);
};
// A PRISM with a row to clear for the half, on both devices.
async function onBoth(decks, ticked) {
	await on('A', T(0), async () => {
		start(decks, ticked);
		await sync();
	});
	await on('B', T(1), async () => {
		await load();
		S.setCurrentPrism(S.getAllPrisms()[0].id);
	});
}
const shows = async (time, expected, clear, ...devices) => {
	for (const device of devices.length ? devices : ['A', 'B']) {
		await on(device, T(time), async () => {
			await load();
			reload();
			assert.deepEqual([cards(), toClear()], [expected, clear], `on ${device}`);
		});
	}
};

test('the full name, its ticks and its rows reach the other device, and the half does not come back', async () => {
	await onBoth({ A: '1 Fire // Ice\n1 Opt', B: '2 Ice', C: '1 Ice' }, ['Fire // Ice', 'Opt']);
	await on('A', T(2), async () => {
		reload();
		for (const b of state.processedCards.find((c) => c.name === 'Ice').batches) setCardMarked(b.key, true);
		setList('B', '1 Ice'); // no row: written as an older client's save would leave it
		state.currentPrism.removedCards = [{ cardName: 'Ice', deckId: 'B', deckName: 'B', deckColor: '#0000FF', stripePosition: 2, removedAt: T(2), previousQuantity: 2, newQuantity: 1, isCommander: false }];
		S.savePrism(state.currentPrism);
		reload();
		setCardMarked('Ice', true);
		await sync();
	});
	await on('B', T(3), async () => {
		await load();
		reload();
		assert.deepEqual(toClear(), ['Ice/B x1']);
		await edit('A', '1 Fire // Ice\n1 Opt');
		await sync();
	});
	await shows(4, ['Fire // Ice: A+B+C x1 ✓', 'Opt: A x1 ✓'], ['Fire // Ice/B x1']);
	await shows(5, ['Fire // Ice: A+B+C x1 ✓', 'Opt: A x1 ✓'], ['Fire // Ice/B x1']);
});

test('both devices rename the card before either syncs: one card, still Done', async () => {
	await onBoth({ A: '1 Fire // Ice', B: '1 Ice' }, ['Fire // Ice', 'Ice']);
	await on('A', T(2), async () => { reload(); await edit('B', '1 Ice'); });
	await on('B', T(3), async () => { reload(); await edit('A', '1 Fire // Ice\n1 Opt'); await sync(); });
	await on('A', T(4), sync);
	await shows(5, ['Fire // Ice: A+B x1 ✓', 'Opt: A x1'], []);
});

test("renaming a card in a deck not edited never undoes that deck's edit from another device", async () => {
	await onBoth({ B: '1 Ice', C: '1 Ice\n1 Opt' }, ['Ice']);
	await on('B', T(2), async () => { reload(); await edit('C', '1 Ice\n1 Opt\n1 Shock'); await sync(); });
	// A has not loaded since, and saves deck B only.
	await on('A', T(3), async () => { reload(); await edit('B', '1 Ice\n1 Ponder'); await sync(); });
	await shows(4, ['Fire // Ice: B+C x1 ✓', 'Opt: C x1', 'Ponder: B x1', 'Shock: C x1'], []);
	// The rename itself still reaches a device with no edit of its own.
	await onBoth({ B: '1 Ice', C: '1 Ice' }, ['Ice']);
	await on('A', T(3), async () => { reload(); await edit('B', '1 Ice\n1 Ponder'); await sync(); });
	await shows(4, ['Fire // Ice: B+C x1 ✓', 'Ponder: B x1'], []);
	assert.deepEqual(cloudRow(state.currentPrism.id).decks.map((d) => d.deck_cards.map((c) => c.card_name)[0]), ['Fire // Ice', 'Fire // Ice']);
});

test('a rename never undoes a deck or Planned swap edit that cut the half on a clock that is behind', async () => {
	const swap = { id: 's1', deckId: 'C', incoming: 'Shock', outgoing: 'Ice', copies: 1, createdAt: T(0), updatedAt: T(0) };
	await on('A', T(0), async () => { start({ B: '1 Ice', C: '1 Ice\n1 Opt' }, ['Ice'], { plannedSwaps: [swap] }); await sync(); });
	await on('B', T(1), async () => { await load(); S.setCurrentPrism(S.getAllPrisms()[0].id); });
	await on('B', T(-30), async () => {
		reload();
		state.currentPrism.plannedSwaps = [{ ...swap, outgoing: 'Opt', updatedAt: new Date().toISOString() }];
		setList('C', '1 Opt');
		await sync();
	});
	// A has not loaded since, and its rename is in deck C and the swap too.
	await on('A', T(3), async () => { reload(); await edit('B', '1 Ice\n1 Ponder'); await sync(); });
	await shows(4, ['Fire // Ice: B x1 ✓', 'Opt: C x1', 'Ponder: B x1'], []);
	assert.deepEqual(state.currentPrism.plannedSwaps.map((s) => s.outgoing), ['Opt']);
});

test('a rename does not bring back a deck deleted on another device, nor lose an edit of its own waiting to sync', async () => {
	await onBoth({ B: '1 Ice', C: '1 Ice' }, ['Ice']);
	await on('B', T(2), async () => { reload(); S.savePrism({ ...state.currentPrism, decks: [state.currentPrism.decks[0]], updatedAt: T(2) }); await sync(); });
	await on('A', T(3), async () => { reload(); await edit('B', '1 Ice\n1 Ponder'); await sync(); });
	await shows(4, ['Fire // Ice: B x1 ✓', 'Ponder: B x1'], []);

	await onBoth({ B: '1 Ice', C: '1 Ice' }, ['Ice']);
	await on('A', T(3), async () => { reload(); setList('C', '1 Ice\n1 Shock'); reload(); await edit('B', '1 Ice\n1 Ponder'); });
	await on('B', T(2), async () => { reload(); S.savePrism({ ...state.currentPrism, decks: [state.currentPrism.decks[0]], updatedAt: T(2) }); await sync(); });
	await on('A', T(4), sync);
	await shows(5, ['Fire // Ice: B+C x1 ✓', 'Ponder: B x1', 'Shock: C x1'], []);
});

test('an edit that also renames counts as an edit on a device whose clock is behind', async () => {
	await onBoth({ B: '1 Ice' }, ['Ice']);
	await on('B', T(2), async () => { reload(); setList('B', '1 Ice', T(60)); await sync(); });
	await on('A', T(3), async () => { await load(); reload(); });
	await on('B', T(4), async () => { reload(); setList('B', '1 Ice\n1 Shock', T(61)); await sync(); });
	await on('A', T(5), async () => {
		reload();
		await edit('B', '1 Ice\n1 Ponder');
		await sync();
		reload();
		assert.deepEqual(cards(), ['Fire // Ice: B x1 ✓', 'Ponder: B x1']);
	});
});

// #598 x sync: a deck changed on another device still holds the half, and wins the merge.
for (const [what, half, fields] of [
	['color', 'Ice', { color: '#123456' }], ['name', 'Ice', { name: 'Renamed' }], ['bracket', 'Fire', { bracket: 4 }], ['Move', 'Fire', { stripePosition: 9 }],
]) {
	const change = () => {
		const d = state.currentPrism.decks.find((x) => x.id === 'B');
		Object.assign(d, fields);
		state.currentPrism.updatedAt = d.updatedAt = new Date().toISOString();
		S.savePrism(state.currentPrism);
	};
	const renameOnA = async () => { reload(); await edit('C', '1 Fire // Ice\n1 Opt'); await sync(); };
	const oneCard = async () => {
		await shows(5, ['Fire // Ice: B+C x1 ✓', 'Opt: C x1'], []);
		await shows(6, ['Fire // Ice: B+C x1 ✓', 'Opt: C x1'], []);
		const kept = state.currentPrism.decks.find((d) => d.id === 'B');
		for (const [field, value] of Object.entries(fields)) assert.equal(kept[field], value);
		assert.deepEqual(cloudRow(state.currentPrism.id).decks.flatMap((d) => d.deck_cards.map((c) => c.card_name)).sort(), ['Fire // Ice', 'Fire // Ice', 'Opt']);
	};

	test(`a ${what} change waiting to sync keeps the card shared and Done when another device renamed it`, async () => {
		await onBoth({ B: `1 ${half}`, C: `1 ${half}` }, [half]);
		await on('B', T(2), async () => { reload(); change(); });
		await on('A', T(3), renameOnA);
		await on('B', T(4), sync);
		await oneCard();
	});

	test(`a ${what} change synced before the rename keeps the card shared and Done`, async () => {
		await onBoth({ B: `1 ${half}`, C: `1 ${half}` }, [half]);
		await on('B', T(2), async () => { reload(); change(); await sync(); });
		await on('A', T(3), renameOnA);
		await oneCard();
	});

	test(`a ${what} change on a page open since before the rename keeps the card shared and Done`, async () => {
		await onBoth({ B: `1 ${half}`, C: `1 ${half}` }, [half]);
		let page;
		await on('B', T(1), () => { reload(); page = state.currentPrism; });
		await on('A', T(2), renameOnA);
		await on('B', T(3), async () => { await load(); state.currentPrism = page; change(); });
		await on('B', T(4), async () => { state.currentPrism = page; await sync(); });
		await oneCard();
	});
}

test('the one deck that runs the card, edited on both devices: the card stays Done', async () => {
	await onBoth({ B: '1 Ice\n1 Opt' }, ['Ice', 'Opt']);
	await on('A', T(2), async () => { reload(); await edit('B', '1 Ice\n1 Opt\n1 Shock'); await sync(); });
	await on('B', T(3), async () => { reload(); setList('B', '1 Ice\n1 Ponder'); await sync(); });
	await shows(4, ['Fire // Ice: B x1 ✓', 'Ponder: B x1'], []);
});

test('a tick or un-tick and a proxy count made under the half hold, before or after another device renamed it', async () => {
	for (const ticked of [true, false]) for (const changedAt of [1.5, 3]) {
		await on('A', T(0), async () => { start({ B: '1 Ice', C: '1 Ice' }, ticked ? ['Ice'] : [], { useProxies: true, proxies: { ice: 1 } }); await sync(); });
		await on('B', T(1), async () => { await load(); S.setCurrentPrism(S.getAllPrisms()[0].id); });
		const change = () => on('B', T(changedAt), () => {
			reload();
			setCardMarked('Ice', !ticked);
			state.currentPrism.proxies = { ice: 2 };
			S.savePrism(state.currentPrism);
		});
		if (changedAt < 2) await change();
		await on('A', T(2), async () => { reload(); await edit('C', '1 Ice\n1 Opt'); await sync(); });
		if (changedAt > 2) await change();
		await on('B', T(3), sync);
		await shows(4, [`Fire // Ice: B+C x1${ticked ? '' : ' ✓'}`, 'Opt: C x1'], []);
		assert.deepEqual(state.currentPrism.proxies, { fire: 2 });
		hour += 1;
	}
});

test('proxy counts set under both names of a card two decks run add up, on both devices', async () => {
	for (const iceOnB of [2, 1]) {
		await on('A', T(0), async () => { start({ A: '3 Fire // Ice', B: '2 Ice' }, [], { useProxies: true, proxies: { fire: 1, ice: 2 } }); await sync(); });
		await on('B', T(1), async () => { await load(); S.setCurrentPrism(S.getAllPrisms()[0].id); });
		await on('B', T(2), () => { reload(); state.currentPrism.proxies = { fire: 1, ice: iceOnB }; S.savePrism(state.currentPrism); });
		await on('A', T(3), async () => { reload(); await edit('B', '2 Ice'); assert.deepEqual(state.currentPrism.proxies, { fire: 3 }); await sync(); });
		await on('B', T(4), sync);
		for (const device of ['A', 'B', 'A']) await on(device, T(5), async () => { await load(); assert.deepEqual(S.getCurrentPrism().proxies, { fire: 1 + iceOnB }, device); });
		hour += 1;
	}
});

test('a proxy count left under a half no deck runs never replaces a newer count of the card', async () => {
	await on('A', T(0), async () => { start({ A: '2 Fire // Ice', B: '2 Ice' }, [], { useProxies: true, proxies: { ice: 2 }, removedCards: [row('Ice', 1)] }); await sync(); });
	await on('B', T(1), async () => { await load(); S.setCurrentPrism(S.getAllPrisms()[0].id); });
	await on('B', T(2), () => { reload(); setList('B', '1 Opt'); });
	await on('A', T(3), async () => { reload(); await edit('A', '2 Fire // Ice'); });
	await on('A', T(4), async () => { state.currentPrism.proxies = { fire: 1 }; S.savePrism(state.currentPrism); await sync(); });
	await on('B', T(5), async () => { reload(); await sync(); reload(); await edit('A', '2 Fire // Ice\n1 Shock'); await sync(); });
	await shows(6, ['Fire // Ice: A x2', 'Opt: B x1', 'Shock: A x1'], ['Fire // Ice/B x1']);
	assert.deepEqual(state.currentPrism.proxies, { fire: 1 });

	// On one device: the deck that ran the half is gone, and its count is older, or newer.
	for (const [proxyTimes, kept] of [[{ ice: T(0), fire: T(1) }, 1], [{ ice: T(1), fire: T(0) }, 2]]) {
		start({ A: '2 Fire // Ice' }, [], { useProxies: true, proxies: { fire: 1, ice: 2 }, removedCards: [row('Ice', 1)] });
		state.currentPrism.proxyTimes = proxyTimes;
		await edit('A', '2 Fire // Ice\n1 Shock');
		assert.deepEqual(state.currentPrism.proxies, { fire: kept });
	}
});

// Copies of `name`'s Marks to Clear row, cleared as the Clear button does.
function clear(name, copies) {
	const row = state.currentPrism.removedCards.find((r) => r.cardName === name);
	clearRemoval(state.currentPrism, row, copies);
	state.currentPrism.updatedAt = new Date().toISOString();
	S.savePrism(state.currentPrism);
}
const row = (cardName, copies) => ({ cardName, deckId: 'B', deckName: 'B', deckColor: '#0000FF', stripePosition: 2, removedAt: T(0), previousQuantity: copies, newQuantity: 0, isCommander: false });

for (const [where, deckB, rowsAtStart, uncleared] of [
	['no deck runs', '1 Opt', [row('Ice', 2)], 0],
	['a deck runs', '1 Opt\n1 Ice', [{ ...row('Ice', 3), newQuantity: 1 }], 0],
	['with a row for the full name too', '1 Opt', [row('Ice', 2), row('Fire // Ice', 1)], 1],
]) for (const cleared of [1, 2]) {
	const renameOnA = async () => { reload(); await edit('A', '1 Fire // Ice\n1 Shock'); await sync(); };
	const clearOnB = async () => { reload(); clear('Ice', cleared); await sync(); };
	const left = 2 - cleared + uncleared;
	const expected = [[`Fire // Ice: ${deckB.includes('Ice') ? 'A+B' : 'A'} x1`, 'Opt: B x1', 'Shock: A x1'], left ? [`Fire // Ice/B x${left}`] : []];

	test(`${cleared} of 2 copies cleared under a half ${where} stay cleared when another device renames the card`, async () => {
		for (const [first, then, onFirst, onThen] of [['A', 'B', renameOnA, clearOnB], ['B', 'A', clearOnB, renameOnA]]) {
			await on('A', T(0), async () => { start({ A: '1 Fire // Ice', B: deckB }, [], { removedCards: rowsAtStart }); await sync(); });
			await on('B', T(1), async () => { await load(); S.setCurrentPrism(S.getAllPrisms()[0].id); });
			await on(first, T(2), onFirst);
			await on(then, T(3), onThen);
			await shows(4, ...expected);
			await shows(5, ...expected);
			hour += 1;
		}
	});
}

test('a rename and a slot repair of one version of a deck never give it the same date (#596)', () => {
	const at = Date.parse(T(0));
	const past = (d) => Date.parse(d.updatedAt) - at;
	const onSlot = (id, stripePosition, min) => createDeck({ id, name: id, bracket: 2, color: '#FF0000', stripePosition, createdAt: T(min), updatedAt: T(0), cards: [card('Ice')] });
	// The last deck shares slot 1 (or 25) with the first; every slot but `free` on that side is taken.
	const repaired = Array.from({ length: 48 }, (_, i) => i + 1).filter((slot) => slot !== 1 && slot !== 25).map((free) => {
		const first = free > 24 ? 25 : 1;
		const taken = Array.from({ length: 24 }, (_, i) => first + i).filter((slot) => slot !== free);
		const prism = { ...createPrism('P'), updatedAt: T(0), decks: [...taken.map((slot) => onSlot(`S${slot}`, slot, -9)), onSlot('moved', first, -1)] };
		const moved = S.mergePrismVersions(prism, structuredClone(prism)).decks.find((d) => d.id === 'moved');
		assert.equal(moved.stripePosition, free);
		return past(moved);
	});
	const deckToRename = { ...onSlot('moved', 1, -1), cards: ['Ice', 'Tear', 'Insectile'].map((name) => card(name)) };
	const prism = { ...createPrism('P'), updatedAt: T(0), decks: [deckToRename] };
	const renamed = ['Ice', 'Tear', 'Insectile'].map((half) => {
		renameCards(prism, new Map([[half.toLowerCase(), `Front of ${half} // ${half}`]]));
		return past(prism.decks[0]);
	});
	assert.equal(new Set([...repaired, ...renamed, 0]).size, 46 + 3 + 1, `repairs ${repaired}, renames ${renamed}`);
});

// ---------------------------------------------------------------------------
// Swap Planner
// ---------------------------------------------------------------------------

const { rankComparables } = await import('../js/modules/comparables.js');
const { applySwap } = await import('../js/modules/swap.js');

test('Swap Planner: a deck saved with a half already runs the card, and a Swap into another deck shares its copy', async () => {
	start({ A: '1 Counterspell', B: '1 Ice\n1 Opt', C: '1 Lightning Bolt' }, ['Ice', 'Opt']);
	await settle(getCardAttributes(['Ice', 'Lightning Bolt'])); // as a search does; the page then reads the PRISM again
	const prism = withFullNames(S.getCurrentPrism());
	const names = [...new Set(prism.decks.flatMap((d) => d.cards.map((c) => c.name)))];
	const attributes = await settle(getCardAttributes(['Fire // Ice', ...names]));
	const ranked = rankComparables(prism, { name: 'Fire // Ice', ...attributes.get('Fire // Ice') }, attributes, null);
	assert.deepEqual(ranked.eligibleDecks.map((d) => d.deckId), ['A', 'C']);
	assert.equal(ranked.unmatched, 0);

	const swap = applySwap(prism, { outgoing: 'Counterspell', incoming: 'Fire // Ice', deckIds: ['A'] });
	assert.equal(swap.summary.copiesToBuy, 0);
	S.savePrism(swap.prism, 'swap');
	reload();
	assert.deepEqual(cards(), ['Fire // Ice: A+B x1', 'Lightning Bolt: C x1', 'Opt: B x1 ✓']);
});

test('Swap Planner: reading the PRISM changes nothing in storage until a Swap is saved', async () => {
	start({ B: '1 Ice' }, ['Ice']);
	await settle(getCardAttributes(['Ice']));
	const stored = localStorage.getItem('prism_data');
	assert.deepEqual(cards(withFullNames(S.getCurrentPrism())), ['Fire // Ice: B x1 ✓']);
	assert.equal(localStorage.getItem('prism_data'), stored);
	assert.equal(withFullNames(null), null);
});
