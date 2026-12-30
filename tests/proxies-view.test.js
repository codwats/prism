// #547: Proxies only narrows the views with a Proxy column, never Marks to
// Clear, and the Filters button names it only where it applies.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/scryfall-timers.mjs';

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} };
globalThis.document = {
	querySelector: () => null,
	getElementById: () => null,
	createElement: () => ({ set textContent(v) { this.innerHTML = v; } }),
};
globalThis.fetch = async () => { throw new TypeError('offline'); };

const { createPrism, createDeck, processCards } = await import('../js/modules/processor.js');
const { setProxyCopies } = await import('../js/modules/proxies.js');
const { state } = await import('../js/core/state.js');
const { renderResults } = await import('../js/features/results.js');

const card = (name) => ({ name, quantity: 1, isCommander: false, isBasicLand: false });

test('Proxies only keeps proxied cards in All cards and leaves Marks to Clear alone', () => {
	const prism = createPrism('Proxies');
	prism.useProxies = true;
	prism.decks = [
		createDeck({ id: 'A', name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [card('Sol Ring'), card('Mind Stone')] }),
	];
	setProxyCopies(prism, processCards(prism).find((c) => c.name === 'Sol Ring'), 1);
	prism.removedCards = [{
		cardName: 'Arcane Signet', deckId: 'A', deckName: 'Alpha', deckColor: '#FF0000', stripePosition: 1,
		previousQuantity: 1, newQuantity: 0, removedAt: '2026-12-01T00:00:00.000Z',
	}];
	state.currentPrism = prism;
	const trigger = { innerHTML: '' };
	const view = (value) => {
		state.elements = {
			resultsFilter: { value },
			oneMarkFilter: { checked: false },
			proxiesFilter: { checked: true },
			deckFilterDropdown: { querySelector: () => trigger, querySelectorAll: () => [], insertAdjacentHTML() {} },
		};
		renderResults();
		return { rows: state.resultsView.map((c) => c.name), label: trigger.innerHTML };
	};

	const all = view('all');
	assert.deepEqual(all.rows, ['Sol Ring']);
	assert.match(all.label, /Proxies/);
	const removed = view('removed');
	assert.deepEqual(removed.rows, ['Arcane Signet']);
	assert.doesNotMatch(removed.label, /Proxies/, 'the button names no filter Marks to Clear ignores');
});
