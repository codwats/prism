// JSON backup round-trip (#390): a restored PRISM keeps each deck's sourceUrl
// and cardsUpdatedAt and the PRISM's Planned swaps; old backups still import.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
	clear: () => store.clear(),
};

const { exportToJSON } = await import('../js/modules/export.js');
const { buildPrismFromJson } = await import('../js/modules/prism-import.js');

const swap = {
	id: 's1',
	incoming: 'Sol Ring',
	deckId: 'd1',
	copies: 2,
	outgoing: 'Mind Stone',
	note: 'faster',
	createdAt: '2026-10-01T00:00:00Z',
	updatedAt: '2026-10-02T00:00:00Z',
};

function prism() {
	return {
		id: 'p1',
		name: 'P',
		createdAt: '2026-01-01T00:00:00Z',
		updatedAt: '2026-01-01T00:00:00Z',
		splitGroups: [],
		markedCards: [],
		removedCards: [],
		plannedSwaps: [swap],
		decks: [
			{
				id: 'd1', name: 'Linked', bracket: 3, color: '#FF0000', stripePosition: 1, splitGroupId: null,
				cards: [{ name: 'Mind Stone', quantity: 1, isCommander: false, isBasicLand: false }],
				createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-02-01T00:00:00Z',
				cardsUpdatedAt: '2026-03-01T00:00:00Z', sourceUrl: 'https://moxfield.com/decks/abc',
			},
			{
				id: 'd2', name: 'Pasted', bracket: 2, color: '#00FF00', stripePosition: 2, splitGroupId: null,
				cards: [{ name: 'Mind Stone', quantity: 1, isCommander: false, isBasicLand: false }],
				createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-02-01T00:00:00Z',
				cardsUpdatedAt: '2026-03-05T00:00:00Z',
			},
		],
	};
}

for (const preserveId of [true, false]) {
	test(`backup restores sourceUrl, cardsUpdatedAt and Planned swaps (preserveId ${preserveId})`, () => {
		const restored = buildPrismFromJson(JSON.parse(exportToJSON(prism())), { preserveId });
		const [linked, pasted] = restored.decks;
		assert.equal(linked.sourceUrl, 'https://moxfield.com/decks/abc');
		assert.equal(linked.cardsUpdatedAt, '2026-03-01T00:00:00Z');
		assert.equal(pasted.sourceUrl ?? null, null);
		assert.equal(pasted.cardsUpdatedAt, '2026-03-05T00:00:00Z');
		// Restored as new, the swap and its deck have new ids (#595).
		const ids = preserveId ? {} : { id: restored.plannedSwaps[0].id, deckId: linked.id };
		assert.deepEqual(restored.plannedSwaps, [{ ...swap, ...ids }]);
	});
}

// A PRISM with an id everywhere a file can hold one (#595): standalone deck a,
// split group g with variants b and c, and deck x, deleted while painted.
function everyReference() {
	const card = (name, quantity) => ({ name, quantity, isCommander: false, isBasicLand: false });
	const deck = (id, stripePosition, cards, splitGroupId = null) => ({
		id, name: `Deck ${id}`, bracket: 3, color: '#FF0000', stripePosition, splitGroupId, cards,
		createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', cardsUpdatedAt: '2026-01-01T00:00:00Z',
	});
	const row = (cardName, deckId, extra) => ({ cardName, deckId, deckName: deckId, deckColor: '#FF0000', stripePosition: 9,
		removedAt: '2026-02-01T00:00:00Z', previousQuantity: 1, newQuantity: 0, isCommander: false, ...extra });
	const variant = (id, stripePosition) => ({ id, name: `Deck ${id}`, color: '#FF0000', stripePosition });
	return {
		...prism(),
		usePoolMarks: true,
		decks: [
			deck('a', 1, [card('Mind Stone', 1), card('Opt', 1)]),
			deck('b', 25, [card('Mind Stone', 2), card('Shock', 1)], 'g'),
			deck('c', 26, [card('Mind Stone', 2), card('Shock', 2)], 'g'),
		],
		splitGroups: [{ id: 'g', name: 'G', sideAPosition: 2, sideAColor: '#0000FF', splitStyle: 'stripes', childDeckIds: ['c', 'b'] }],
		markedCards: [
			'Mind Stone|#b|a,b,c|1', 'Mind Stone|#b|b,c|1', // every batch: Done
			'Shock|#b|c|1', // one batch of two
			'Opt', 'Opt|#b|a|1',
			'pool:Mind Stone|#b|a,b,c|1', 'proxy:opt|1', 'token:o-clue|#b|a,c|1',
			'Ponder|#b|a,x|1', // dead key: x is gone
		],
		removedCards: [
			row('Ponder', 'a'),
			row('Brainstorm', 'x', { splitGroup: { id: 'g', name: 'G', sideAPosition: 2, sideAColor: '#0000FF', splitStyle: 'stripes',
				variants: [variant('b', 25), variant('x', 27)] } }),
			row('Duress', 'g', { parentStripe: true }),
			row('Farseek', 'pool', { poolMark: true, stripePosition: null }),
			row('Cultivate', 'proxy', { proxyMark: true, stripePosition: null }),
		],
		plannedSwaps: [{ ...swap, deckId: 'c' }],
		tokenChoices: [{ kind: 'added', oracleId: 'o-copy', deckId: 'b', name: 'Copy', included: true, updatedAt: '2026-10-03T00:00:00Z' }],
	};
}

test('a PRISM restored as new has new ids, and every reference follows (#595)', async () => {
	const { processCards } = await import('../js/modules/processor.js');
	const { isCardDone } = await import('../js/core/utils.js');
	const { listedRemovals } = await import('../js/modules/swap.js');
	const { HISTORY } = await import('../js/modules/deck-history.js');
	const p = everyReference();
	const file = JSON.parse(exportToJSON(p));
	const entry = { id: '49500000-0000-4000-8000-000000000001', at: '2026-02-01T00:00:00.000Z', kind: 'edit', changes: ['+1 Opt'] };
	file.prism.decks[0].history = [entry];
	const copy = buildPrismFromJson(file, { preserveId: false });

	const [a, b, c] = copy.decks.map((d) => d.id);
	const g = copy.splitGroups[0].id;
	const x = copy.removedCards[1].deckId;
	const fresh = [copy.id, a, b, c, g, x, copy.plannedSwaps[0].id];
	for (const id of fresh) assert.match(id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
	assert.equal(new Set(fresh).size, fresh.length);

	assert.deepEqual(copy.decks.map((d) => d.splitGroupId), [null, g, g]);
	assert.deepEqual(copy.splitGroups[0].childDeckIds, [c, b], 'variants in their order');
	assert.deepEqual(copy.removedCards.map((r) => r.deckId), [a, x, g, 'pool', 'proxy']);
	assert.equal(copy.removedCards[1].splitGroup.id, g);
	assert.deepEqual(copy.removedCards[1].splitGroup.variants.map((v) => v.id), [b, x]);
	assert.equal(copy.plannedSwaps[0].deckId, c);
	assert.equal(copy.tokenChoices[0].deckId, b);
	assert.deepEqual(copy[HISTORY], { [a]: [entry] });

	const key = (name, ids) => `${name}|#b|${ids.sort().join(',')}|1`;
	assert.deepEqual(copy.markedCards, [
		key('Mind Stone', [a, b, c]), key('Mind Stone', [b, c]), key('Shock', [c]), 'Opt', key('Opt', [a]),
		key('pool:Mind Stone', [a, b, c]), 'proxy:opt|1', key('token:o-clue', [a, c]), key('Ponder', [a, x]),
	]);

	// What Mark sleeves and Marks to Clear show.
	const ticks = (of) => processCards(of).map((row) => [row.name, isCardDone(row, new Set(of.markedCards)),
		row.batches.map((batch) => of.markedCards.includes(batch.key))]);
	assert.deepEqual(ticks(copy), ticks(p));
	assert.deepEqual(ticks(copy).find(([name]) => name === 'Mind Stone'), ['Mind Stone', true, [true, true]]);
	const toClear = (of) => [...listedRemovals(of)].map(([row, copies]) => [row.cardName, copies]);
	assert.deepEqual(toClear(copy), toClear(p));
	assert.equal(toClear(copy).length, 5);
});

test('a PRISM restored over itself keeps every id (#595)', () => {
	const p = everyReference();
	const { decks, splitGroups, markedCards, removedCards, plannedSwaps, tokenChoices, id } = buildPrismFromJson(JSON.parse(exportToJSON(p)));
	assert.deepEqual({ id, decks: decks.map((d) => [d.id, d.splitGroupId]), groups: splitGroups.map((g) => [g.id, g.childDeckIds]),
		markedCards, removedCards, plannedSwaps, tokenChoices },
	{ id: 'p1', decks: [['a', null], ['b', 'g'], ['c', 'g']], groups: [['g', ['c', 'b']]],
		markedCards: p.markedCards, removedCards: p.removedCards, plannedSwaps: p.plannedSwaps, tokenChoices: p.tokenChoices });
});

test('a damaged file whose Done ticks are not a list still restores (#595)', () => {
	const file = JSON.parse(exportToJSON(prism()));
	file.prism.markedCards = { 'Mind Stone': true };
	assert.deepEqual(buildPrismFromJson(file, { preserveId: false }).markedCards, []);
});

test('a backup keeps a card\'s main and Sideboard rows apart (#29)', () => {
	const p = prism();
	p.decks[1].cards.push({ name: 'Mind Stone', quantity: 2, isCommander: false, isBasicLand: false, isSideboard: true });
	const restored = buildPrismFromJson(JSON.parse(exportToJSON(p)));
	assert.deepEqual(restored.decks[1].cards.map((c) => [c.name, c.quantity, !!c.isSideboard]),
		[['Mind Stone', 1, false], ['Mind Stone', 2, true]]);
});

test('malformed Planned swaps are dropped on import', () => {
	const json = JSON.parse(exportToJSON(prism()));
	json.prism.plannedSwaps.push(
		null,
		'Sol Ring',
		{ id: 's2', deckId: 'd1' }, // no incoming
		{ id: 's3', incoming: 'Arcane Signet', deckId: 'gone' }, // deck not in backup
		{ id: 's4', incoming: 'Arcane Signet', deckId: 'd1', copies: 'lots', outgoing: 5, note: {},
			createdAt: 'not-a-date', updatedAt: 'yesterday' },
	);
	const restored = buildPrismFromJson(json);
	assert.deepEqual(restored.plannedSwaps.map((s) => s.id), ['s1', 's4']);
	const s4 = restored.plannedSwaps[1];
	assert.equal(s4.copies, 1);
	assert.equal(s4.createdAt, restored.updatedAt);
	assert.equal(s4.updatedAt, restored.updatedAt);
	assert.equal('outgoing' in s4, false);
	assert.equal('note' in s4, false);
});

test('a backup keeps the Token pack choices; malformed ones and gone decks are dropped (#412)', () => {
	const p = prism();
	const at = '2026-10-03T00:00:00Z';
	p.tokenChoices = [
		{ kind: 'added', oracleId: 'o-copy', deckId: 'd2', name: 'Copy', included: true, updatedAt: at },
		{ kind: 'added', oracleId: 'o-copy', deckId: 'd1', name: 'Copy', included: false, updatedAt: at },
		{ kind: 'added', oracleId: 'o-copy', deckId: 'gone', name: 'Copy', included: true, updatedAt: at },
		{ kind: 'paired', oracleId: 'o-treasure', pairedWith: 'o-dino', updatedAt: at },
		{ kind: 'hidden', oracleId: 'o-clue', hidden: true, updatedAt: at },
	];
	const json = JSON.parse(exportToJSON(p));
	json.prism.tokenChoices.push(null, { kind: 'banned', oracleId: 'o-x' }, { kind: 'hidden', oracleId: '<img>', hidden: true },
		{ kind: 'added', oracleId: 'o-old', name: 'Old shape', deckIds: ['d1'] }); // no deckId
	const restored = buildPrismFromJson(json);
	assert.deepEqual(restored.tokenChoices, [
		{ kind: 'added', oracleId: 'o-copy', deckId: 'd2', name: 'Copy', included: true, updatedAt: at },
		{ kind: 'added', oracleId: 'o-copy', deckId: 'd1', name: 'Copy', included: false, updatedAt: at },
		{ kind: 'paired', oracleId: 'o-treasure', pairedWith: 'o-dino', updatedAt: at },
		{ kind: 'hidden', oracleId: 'o-clue', hidden: true, updatedAt: at },
	]);
});

test('a backup holding one Token pack choice twice keeps the newer, wherever it sits (#412)', () => {
	const p = prism();
	p.tokenChoices = [
		{ kind: 'hidden', oracleId: 'o-clue', hidden: false, updatedAt: '2026-10-02T00:00:00Z' },
		{ kind: 'added', oracleId: 'o-copy', deckId: 'd1', name: 'Copy', included: true, updatedAt: '2026-10-01T00:00:00Z' },
		{ kind: 'hidden', oracleId: 'o-clue', hidden: true, updatedAt: '2026-10-01T00:00:00Z' },
		{ kind: 'added', oracleId: 'o-copy', deckId: 'd2', name: 'Copy', included: true, updatedAt: '2026-10-01T00:00:00Z' },
	];
	const restored = buildPrismFromJson(JSON.parse(exportToJSON(p)));
	assert.deepEqual(restored.tokenChoices.filter((c) => c.kind === 'hidden'),
		[{ kind: 'hidden', oracleId: 'o-clue', hidden: false, updatedAt: '2026-10-02T00:00:00Z' }]);
	assert.equal(restored.tokenChoices.filter((c) => c.kind === 'added').length, 2, 'one choice per deck');
});

test('the backup statistics count card marks only, not token: Done ticks (#412)', () => {
	const p = prism();
	p.markedCards = ['Mind Stone', 'token:o-treasure|#b|d1,d2|1'];
	assert.equal(JSON.parse(exportToJSON(p)).prism.statistics.markedCards, 1);
});

test('a backup in the old format, without these fields, still imports', () => {
	const restored = buildPrismFromJson({
		prism: {
			id: 'old', name: 'Old',
			decks: [{ id: 'd1', name: 'A', commander: 'Atraxa', bracket: 3, color: '#FF0000', stripePosition: 1,
				cards: [{ name: 'Atraxa', quantity: 1 }], createdAt: '2025-01-01T00:00:00Z' }],
		},
	});
	assert.equal(restored.decks[0].sourceUrl ?? null, null);
	assert.equal(restored.decks[0].cardsUpdatedAt, '2025-01-01T00:00:00Z');
	assert.deepEqual(restored.plannedSwaps, []);
	assert.deepEqual(restored.tokenChoices, []);
});

test('the backup keeps its derived fields', () => {
	const json = JSON.parse(exportToJSON(prism()));
	const deck = json.prism.decks[0];
	assert.equal(typeof deck.commander, 'string');
	assert.equal(typeof deck.colorName, 'string');
	assert.equal(json.prism.cards[0].name, 'Mind Stone');
	assert.equal(json.prism.cards[0].copiesNeeded, 1);
});

// Untrusted ids and slots (#435): ids land in data-* attributes unescaped.
const SAFE_ID = /^[\w-]+$/;

test('ids with markup are regenerated and references follow them', () => {
	const bad = 'd"><img src=x onerror=alert(1)>';
	const badGroup = 'g <b>';
	const json = {
		id: 'p "x"', name: 'P',
		decks: [
			{ id: bad, name: 'V1', bracket: 3, color: '#FF0000', stripePosition: 25, splitGroupId: badGroup,
				cards: [{ name: 'Sol Ring', quantity: 1 }] },
			{ id: 'v2', name: 'V2', bracket: 3, color: '#00FF00', stripePosition: 26, splitGroupId: badGroup,
				cards: [{ name: 'Sol Ring', quantity: 1 }] },
		],
		splitGroups: [{ id: badGroup, name: 'G', sideAPosition: 1, sideAColor: '#0000FF', childDeckIds: [bad, 'v2'] }],
		plannedSwaps: [{ id: 's1', incoming: 'Mind Stone', deckId: bad, copies: 1 }],
		removedCards: [{ cardName: 'Arcane Signet', deckId: bad, deckColor: '#FF0000', previousQuantity: 1, newQuantity: 0,
			splitGroup: { id: badGroup, variants: [{ id: bad }, { id: 'v2' }] } }],
	};
	const restored = buildPrismFromJson(json);
	const [v1, v2] = restored.decks;
	const [group] = restored.splitGroups;
	assert.match(restored.id, SAFE_ID);
	assert.match(v1.id, SAFE_ID);
	assert.match(group.id, SAFE_ID);
	assert.equal(v2.id, 'v2');
	assert.equal(v1.splitGroupId, group.id);
	assert.equal(v2.splitGroupId, group.id);
	assert.deepEqual(group.childDeckIds, [v1.id, 'v2']);
	assert.equal(restored.plannedSwaps[0].deckId, v1.id);
	const [row] = restored.removedCards;
	assert.equal(row.deckId, v1.id);
	assert.equal(row.splitGroup.id, group.id);
	assert.deepEqual(row.splitGroup.variants.map((v) => v.id), [v1.id, 'v2']);
});

test('a normal backup keeps every id and every mark Done', async () => {
	const { processCards } = await import('../js/modules/processor.js');
	const { isCardDone } = await import('../js/core/utils.js');
	const p = prism();
	p.decks[1].cards[0].quantity = 2; // two batches: keys embed deck ids
	const before = processCards(p).find((c) => c.name === 'Mind Stone');
	p.markedCards = before.batches.map((b) => b.key);
	const restored = buildPrismFromJson(JSON.parse(exportToJSON(p)));
	assert.equal(restored.id, 'p1');
	assert.deepEqual(restored.decks.map((d) => d.id), ['d1', 'd2']);
	assert.equal(restored.plannedSwaps[0].deckId, 'd1');
	const after = processCards(restored).find((c) => c.name === 'Mind Stone');
	assert.equal(after.batches.length, 2);
	assert.equal(isCardDone(after, new Set(restored.markedCards)), true);
});

test('non-integer or out-of-range slots never reach the PRISM', () => {
	const deck = (id, stripePosition) => ({ id, name: id, bracket: 3, color: '#FF0000', stripePosition,
		cards: [{ name: 'Sol Ring', quantity: 1 }] });
	const restored = buildPrismFromJson({
		decks: [deck('a', '1" onmouseover="alert(1)'), deck('b', 49), deck('c', 2.5), deck('d', 0), deck('e', 48),
			{ ...deck('g', 30), splitGroupId: 'grp' }],
		splitGroups: [{ id: 'grp', name: 'G', sideAPosition: '3"><x', childDeckIds: ['g'] }],
	});
	assert.deepEqual(restored.decks.map((d) => d.stripePosition), [undefined, undefined, undefined, undefined, 48, 30]);
	assert.equal(restored.splitGroups[0].sideAPosition, undefined);
});

test('batch marks follow a deck whose unsafe id was replaced', async () => {
	const { processCards } = await import('../js/modules/processor.js');
	const { isCardDone } = await import('../js/core/utils.js');
	const p = prism();
	p.decks[1].cards[0].quantity = 2;
	p.decks[0].id = 'd"><x';
	const before = processCards(p).find((c) => c.name === 'Mind Stone');
	p.markedCards = before.batches.map((b) => b.key);
	const restored = buildPrismFromJson(JSON.parse(exportToJSON(p)));
	assert.notEqual(restored.decks[0].id, 'd"><x');
	const after = processCards(restored).find((c) => c.name === 'Mind Stone');
	assert.equal(isCardDone(after, new Set(restored.markedCards)), true);
});
