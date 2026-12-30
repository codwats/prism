/**
 * Slot, color and copy values from a backup file or a cloud row reach markup and
 * loops, so both entries clean them, and the output side does not trust rows
 * that are already stored.
 */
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
globalThis.document = {
	addEventListener() {}, querySelector: () => null, querySelectorAll: () => [], getElementById: () => null,
	createElement: () => ({
		set textContent(s) { this.innerHTML = String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
		innerHTML: '',
	}),
};
globalThis.window = { addEventListener() {}, location: { hash: '' } };

const { createDeck, createPrism, formatSlotLabel } = await import('../js/modules/processor.js');
const { cleanRemovedCard } = await import('../js/core/utils.js');
const { buildPrismFromJson } = await import('../js/modules/prism-import.js');
const { importAllData } = await import('../js/modules/storage.js');
const { planSleeveReuse } = await import('../js/modules/sleeve-reuse.js');
const { clearRemoval } = await import('../js/modules/swap.js');
const { state } = await import('../js/core/state.js');
const { renderResults } = await import('../js/features/results.js');

const BAD = '1"><img src=x onerror=alert(1)>';
const CSS = 'red;position:fixed';
const badRow = () => ({
	cardName: 'Sol Ring', deckId: 'gone', deckName: 'Gone', deckColor: CSS, stripePosition: BAD,
	previousQuantity: 2e9, newQuantity: BAD,
	splitGroup: { id: 'g', name: 'G', sideAPosition: BAD, sideAColor: CSS, splitStyle: 'stripes',
		variants: [{ id: 'v', name: 'V', color: CSS, stripePosition: BAD }, null] },
});
const goodRow = () => ({
	cardName: 'Opt', deckId: 'd', deckName: 'D', deckColor: '#ff0000', stripePosition: 9, previousQuantity: 2, newQuantity: 1,
	splitGroup: { id: 'g', name: 'G', sideAPosition: 3, sideAColor: '#00ff00', splitStyle: 'dots',
		variants: [{ id: 'v', name: 'V', color: '#0000ff', stripePosition: null }] },
});
const deck = (id, position, quantity = 1) => createDeck({ id, name: id, bracket: 3, color: '#FF0000', stripePosition: position,
	cards: [{ name: 'Sol Ring', quantity, isCommander: false, isBasicLand: false }] });

test('a slot label holds a whole number or nothing from the value', () => {
	assert.equal(formatSlotLabel(3), 'Side A - Slot 3');
	assert.equal(formatSlotLabel(30, 'b'), 'Side B - Slot 30');
	for (const value of [BAD, [BAD], { toString: () => BAD }, undefined, null, 2.5]) {
		assert.match(formatSlotLabel(value), /^Side [AB] - Slot \?$/);
	}
});

test('cleaning a removal row drops bad slots, colors and counts, and keeps a good row as it is', () => {
	const row = cleanRemovedCard(badRow());
	assert.doesNotMatch(JSON.stringify(row), /img|fixed/);
	assert.equal(row.stripePosition, null);
	assert.equal(row.previousQuantity, 9999);
	assert.deepEqual(cleanRemovedCard(goodRow()), goodRow());
	assert.deepEqual(cleanRemovedCard({ cardName: 'Opt' }), { cardName: 'Opt' }, 'a legacy row gains no fields');
});

test('neither import lets a bad removal row through', () => {
	const file = { decks: [deck('a', 1)], removedCards: [badRow()] };
	assert.doesNotMatch(JSON.stringify(buildPrismFromJson(file).removedCards), /img|fixed/);

	const prism = { ...createPrism('P'), id: 'p1', decks: [{ ...deck('a', 1), stripePosition: BAD }], removedCards: [badRow()],
		splitGroups: [{ id: 'g', name: 'G', sideAPosition: BAD, sideAColor: '#00ff00', childDeckIds: ['a'] }] };
	assert.equal(importAllData(JSON.stringify({ version: 3, currentPrismId: 'p1', prisms: { p1: prism } })), true);
	assert.doesNotMatch(store.get('prism_data'), /img|fixed/);
});

test('a bad row that is already stored cannot add markup to Marks to Clear', () => {
	const prism = createPrism('P');
	prism.decks = [deck('a', 1)];
	prism.removedCards = [{ ...badRow(), splitGroup: undefined, deckColor: '#ff0000', previousQuantity: 1, newQuantity: 0 }];
	state.currentPrism = prism;
	const tbody = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
	state.elements = { resultsFilter: { value: 'removed' }, resultsTbody: tbody };
	renderResults();
	assert.match(tbody.innerHTML, /Remove from Side/);
	assert.doesNotMatch(tbody.innerHTML, /<img/);
});

test('a huge copy count does not loop once per copy', { timeout: 5000 }, () => {
	const prism = createPrism('P');
	prism.decks = [deck('a', 1, 3e6)];
	prism.removedCards = [{ cardName: 'Sol Ring', deckId: 'b', deckName: 'B', deckColor: '#00FF00', stripePosition: 2,
		previousQuantity: 3e6, newQuantity: 0 }];
	prism.markedCards = ['Sol Ring'];
	const started = Date.now();
	planSleeveReuse(prism);

	const row = { cardName: 'Sol Ring', deckId: 'proxy', proxyMark: true, previousQuantity: 1e5, newQuantity: 0 };
	clearRemoval(prism, row);
	assert.equal(Object.keys(prism.markTimes).length, 9999);
	assert.ok(Date.now() - started < 1000);
});
