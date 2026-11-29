import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
	clear: () => store.clear(),
};

const { getDeckCardCount } = await import('../js/features/deck-list.js');
const { parseDecklist } = await import('../js/modules/parser.js');

test('Commander deck counts against 100, warns off target (#537)', () => {
	const cmd = { cards: [{ name: 'Atraxa', quantity: 1, isCommander: true }, { name: 'Sol Ring', quantity: 98 }] };
	assert.deepEqual(getDeckCardCount(cmd), { count: 99, target: 100, warn: true });
	cmd.cards.push({ name: 'Island', quantity: 1 });
	assert.deepEqual(getDeckCardCount(cmd), { count: 100, target: 100, warn: false });
});

test('Constructed deck sums repeated lines, skips sideboard, no target', () => {
	const con = { cards: [{ name: 'Island', quantity: 4 }, { name: 'Island', quantity: 4 }, { name: 'Bolt', quantity: 52 }, { name: 'Wrath', quantity: 15, isSideboard: true }] };
	assert.deepEqual(getDeckCardCount(con), { count: 60, target: null, warn: false });
});

test('a commander listed in both the Commander and Deck sections counts once', () => {
	const { cards } = parseDecklist('Commander\n1 Atraxa, Praetors\' Voice\n\nDeck\n1 Atraxa, Praetors\' Voice\n98 Island\n1 Sol Ring');
	assert.deepEqual(getDeckCardCount({ cards }), { count: 100, target: 100, warn: false });
});
