// #519: the Mark sleeves text search narrows the table and Audit, not SCRY's rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/scryfall-timers.mjs';

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} };
globalThis.document = { querySelector: () => null, getElementById: () => null };
globalThis.fetch = async () => { throw new TypeError('offline'); };

const { createPrism, createDeck } = await import('../js/modules/processor.js');
const { state } = await import('../js/core/state.js');
const { renderResults } = await import('../js/features/results.js');

const card = (name) => ({ name, quantity: 1, isCommander: false, isBasicLand: false });

test('SCRY rows ignore the table search; Audit rows keep it', () => {
	const prism = createPrism('Scry');
	prism.decks = [
		createDeck({ id: 'A', name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [card('Sol Ring'), card('Crop Rotation')] }),
	];
	state.currentPrism = prism;
	state.elements = { resultsFilter: { value: 'all' }, oneMarkFilter: { checked: false }, resultsSearch: { value: 'sol' } };
	renderResults();
	assert.deepEqual(state.resultsView.map((c) => c.name), ['Sol Ring']);
	assert.deepEqual(state.scryView.map((c) => c.name).sort(), ['Crop Rotation', 'Sol Ring']);
});

// #629: with a deck filter, a batch gets a screen only if a selected deck uses it.
function islands(selected, decks) {
	const prism = createPrism('Batches');
	prism.decks = decks.map(([id, qty, extra], i) => createDeck({
		id, name: id, bracket: 3, color: '#FF0000', stripePosition: i + 1,
		cards: [{ ...card('Island'), quantity: qty }], ...extra,
	}));
	const childDeckIds = decks.filter(([, , extra]) => extra?.splitGroupId).map(([id]) => id);
	if (childDeckIds.length) prism.splitGroups = [{ id: 'g', name: 'G', sideAPosition: 1, sideAColor: '#FF0000', childDeckIds, splitStyle: 'stripes' }];
	state.currentPrism = prism;
	state.selectedDeckIds = new Set(selected);
	state.elements = { resultsFilter: { value: 'all' }, oneMarkFilter: { checked: false }, resultsSearch: { value: '' } };
	renderResults();
	const copies = (rows) => rows.map((r) => r.copyCount).sort();
	assert.deepEqual(copies(state.scryView), copies(state.resultsView), 'SCRY and Audit agree');
	return state.resultsView;
}

const three = [['A', 2], ['B', 5], ['C', 9]];

test('a deck filter shows only the batches the selected decks use, with all their marks', () => {
	const rows = islands(['A'], three);
	assert.deepEqual(rows.map((r) => r.copyCount), [2]);
	assert.deepEqual(rows[0].stripes.map((s) => s.deckId).sort(), ['A', 'B', 'C']);
	assert.deepEqual(islands(['A', 'B'], three).map((r) => r.copyCount).sort(), [2, 3]);
	assert.deepEqual(islands([], three).map((r) => r.copyCount).sort(), [2, 3, 4]);
});

test('filtering to one split variant shows the batches that variant takes part in', () => {
	const decks = [['A', 2, { splitGroupId: 'g' }], ['B', 5, { splitGroupId: 'g' }], ['C', 9]];
	assert.deepEqual(islands(['A'], decks).map((r) => r.copyCount), [2]);
	assert.deepEqual(islands(['B'], decks).map((r) => r.copyCount).sort(), [2, 3]);
});
