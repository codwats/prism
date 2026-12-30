// #624: the Mark sleeves rows and SCRY screens carry the card's printing in
// every view, and the rows tag its set code and foil.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/scryfall-timers.mjs';

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} };
const escaped = (v) => String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
globalThis.document = {
	querySelector: () => null,
	getElementById: () => null,
	createElement: () => ({ set textContent(v) { this.innerHTML = escaped(v); } }),
};
globalThis.fetch = async () => { throw new TypeError('offline'); };
globalThis.IntersectionObserver = class { observe() {} disconnect() {} };

const { createPrism, createDeck, processCards } = await import('../js/modules/processor.js');
const { setPrinting } = await import('../js/modules/printings.js');
const { setProxyCopies } = await import('../js/modules/proxies.js');
const { rowImageName } = await import('../js/core/utils.js');
const { state } = await import('../js/core/state.js');
const { renderResults, toggleCardExpanded } = await import('../js/features/results.js');

const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });
const prism = createPrism('P');
prism.decks = [
	createDeck({ id: 'A', name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [card('Rat Colony', 5), card('Opt')] }),
	createDeck({ id: 'B', name: 'Beta', bracket: 3, color: '#00FF00', stripePosition: 2, cards: [card('Rat Colony', 2)] }),
];
Object.assign(prism, { useProxies: true, usePoolMarks: true, useProxyMarks: true });
setProxyCopies(prism, processCards(prism).find((c) => c.name === 'Rat Colony'), 1);
setPrinting(prism, 'Rat Colony', 'dom/101/foil');
state.currentPrism = prism;

function view(value) {
	const tbody = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [], insertAdjacentHTML() {} };
	state.elements = {
		resultsFilter: { value }, resultsTbody: tbody, oneMarkFilter: { checked: value === 'basics-by-deck' },
		deckFilterDropdown: { querySelector: () => ({ innerHTML: '' }), querySelectorAll: () => [], insertAdjacentHTML() {} },
	};
	renderResults();
	return { html: tbody.innerHTML, screens: state.scryView };
}

test('every view shows the printing\'s art and tag, and leaves other cards alone', () => {
	toggleCardExpanded('Rat Colony');
	for (const value of ['all', 'basics-by-deck', 'pool-marks', 'proxy-marks']) {
		const { html, screens } = view(value);
		const rats = screens.filter((c) => (c.displayName || c.name) === 'Rat Colony');
		assert.ok(rats.length, value);
		assert.deepEqual([...new Set(rats.map(rowImageName))], ['print:dom/101|Rat Colony'], value);
		assert.match(html, /DOM/, value);
		assert.match(html, /Foil/, value);
		const previews = [...html.matchAll(/<[^>]*\bcard-name-cell\b[^>]*>/g)].map(([tag]) => tag).filter((tag) => tag.includes('Rat Colony'));
		assert.ok(previews.length, value);
		for (const tag of previews) assert.match(tag, /data-card-name="print:dom\/101\|Rat Colony"/, `${value}: no preview falls back to the plain name`);
	}
	prism.removedCards = [{ cardName: 'Rat Colony', deckId: 'C', deckName: 'Gone', deckColor: '#0000FF', stripePosition: 3, previousQuantity: 1, newQuantity: 0, removedAt: '2026-12-01T00:00:00.000Z' }];
	assert.match(view('removed').html, /Rat Colony <span class="card-printing">DOM Foil/, 'Marks to Clear tags it too');
	const opt = view('all').screens.find((c) => c.name === 'Opt');
	assert.equal(rowImageName(opt), 'Opt');
});
