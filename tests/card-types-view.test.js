// A failed Scryfall lookup must not leave every card type unknown: the types
// that arrived show at once, and the rest are asked for again after the lockout.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => store.get(k) ?? null,
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
	clear: () => store.clear(),
};
globalThis.document = {
	querySelector: () => null,
	getElementById: () => null,
	createElement: () => ({ set textContent(v) { this.innerHTML = v; } }),
};

let posts = 0;
let fails = () => false;
globalThis.fetch = async (url, options) => {
	if (fails(++posts)) throw new TypeError('Failed to fetch');
	const data = JSON.parse(options.body).identifiers.map(({ name }) => ({ name, type_line: 'Artifact', prices: { usd: '1' } }));
	return { ok: true, status: 200, json: async () => ({ data }) };
};

const { createPrism, createDeck } = await import('../js/modules/processor.js');
const { state } = await import('../js/core/state.js');
const { renderResults } = await import('../js/features/results.js');

// 80 cards in two decks: two /cards/collection requests, and a saved amount.
function show(prefix) {
	const cards = Array.from({ length: 80 }, (_, i) => ({ name: `${prefix} ${i}`, quantity: 1, isCommander: false, isBasicLand: false }));
	const prism = createPrism(prefix);
	prism.decks = [1, 2].map((n) => createDeck({ id: `d${n}`, name: `Deck ${n}`, bracket: 3, color: '#FF0000', stripePosition: n, cards }));
	state.currentPrism = prism;
	state.selectedTypes = new Set(['Artifact']); // the view lists only typed cards
	state.elements = {
		resultsFilter: { value: 'all' },
		statSaved: {},
		statSavedWrap: { hidden: true },
		deckFilterDropdown: { querySelector: () => null, querySelectorAll: () => [], insertAdjacentHTML() {} },
	};
	renderResults();
}

async function pass(t, ms) {
	for (let elapsed = 0; elapsed <= ms; elapsed += 500) {
		for (let i = 0; i < 5; i++) await new Promise(setImmediate);
		t.mock.timers.tick(500);
	}
}

test('types that arrived show at once, the rest after the lockout, and no partial saved amount', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
	posts = 0;
	fails = (n) => n === 2;
	show('Once');

	await pass(t, 5_000);
	assert.equal(state.resultsView.length, 75);
	assert.equal(state.elements.statSavedWrap.hidden, true);
	assert.equal(posts, 2, 'nothing asked during the lockout');

	await pass(t, 35_000);
	assert.equal(state.resultsView.length, 80);
	assert.equal(state.elements.statSaved.textContent, '$80');
	assert.equal(posts, 3);
});

test('a retry that gets nothing new is the last one', async (t) => {
	t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 });
	posts = 0;
	fails = () => true;
	show('Offline');

	await pass(t, 120_000);
	assert.equal(posts, 2);
});
