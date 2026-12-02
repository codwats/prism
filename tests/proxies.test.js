// Proxies (#547): a count per card across the PRISM, never on deck rows.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
	clear: () => store.clear(),
};

const { createPrism, createDeck, processCards, updateDeckInPrism } = await import('../js/modules/processor.js');
const { applySwap } = await import('../js/modules/swap.js');
const { proxyCopies, setProxyCopies } = await import('../js/modules/proxies.js');
const { exportToJSON, exportToCSV } = await import('../js/modules/export.js');
const { buildPrismFromJson } = await import('../js/modules/prism-import.js');

const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });

function twoDecks() {
	let p = createPrism('P');
	p.decks = [
		createDeck({ name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [card('Sol Ring', 2), card('Mind Stone')] }),
		createDeck({ name: 'Beta', bracket: 3, color: '#00FF00', stripePosition: 2, cards: [card('Sol Ring'), card('Mind Stone')] }),
	];
	return p;
}
const processed = (p, name) => processCards(p).find((c) => c.name === name);
const proxiesOf = (p, name) => proxyCopies(p, processed(p, name));
const editCards = (p, i, cards) => updateDeckInPrism(p, p.decks[i].id, { cards });

test('the count is read capped at the copies needed, and the raw count is kept', () => {
	let p = twoDecks();
	setProxyCopies(p, processed(p, 'Sol Ring'), 2);
	p = editCards(p, 0, [card('Sol Ring'), card('Mind Stone')]);
	assert.equal(proxiesOf(p, 'Sol Ring'), 1, 'one copy needed now');
	p = editCards(p, 0, [card('Sol Ring', 2), card('Mind Stone')]);
	assert.equal(proxiesOf(p, 'Sol Ring'), 2);
});

test('a card that leaves every deck and comes back keeps its count', () => {
	let p = twoDecks();
	setProxyCopies(p, processed(p, 'Mind Stone'), 1);
	p = editCards(p, 0, [card('Sol Ring', 2)]);
	p = editCards(p, 1, [card('Sol Ring')]);
	assert.equal(processed(p, 'Mind Stone'), undefined);
	p = editCards(p, 1, [card('Sol Ring'), card('Mind Stone')]);
	assert.equal(proxiesOf(p, 'Mind Stone'), 1);
});

test('deck edits and Swaps never change the counts', () => {
	let p = twoDecks();
	setProxyCopies(p, processed(p, 'Sol Ring'), 1);
	setProxyCopies(p, processed(p, 'Mind Stone'), 2);
	const before = structuredClone(p.proxies);
	p = editCards(p, 0, [card('Arcane Signet')]);
	assert.deepEqual(p.proxies, before);
	p = applySwap(p, { outgoing: 'Mind Stone', incoming: 'Fellwar Stone', deckIds: [p.decks[1].id] }).prism;
	assert.deepEqual(p.proxies, before);
});

test('the stepper never sets more than the copies needed, nor fewer than none', () => {
	const p = twoDecks();
	setProxyCopies(p, processed(p, 'Sol Ring'), 5);
	assert.equal(p.proxies['sol ring'], 2);
	setProxyCopies(p, processed(p, 'Sol Ring'), -1);
	assert.equal(p.proxies['sol ring'], undefined);
});

test('the CSV has a Proxies column, capped, only while Proxies is on', () => {
	const p = twoDecks();
	p.proxies = { 'sol ring': 5 };
	const table = () => exportToCSV(p).split('\n').map((line) => line.split(','));
	assert.ok(!table()[0].includes('Proxies'), 'toggle off: the CSV is unchanged');
	p.useProxies = true;
	const [head, ...rows] = table();
	const column = head.indexOf('Proxies');
	assert.equal(rows.find((r) => r[0] === 'Sol Ring')[column], '2');
	assert.equal(rows.find((r) => r[0] === 'Mind Stone')[column], '0');
});

test('a step that changes no shown count keeps the raw count and saves nothing', () => {
	let p = twoDecks();
	setProxyCopies(p, processed(p, 'Sol Ring'), 2);
	p = editCards(p, 0, [card('Sol Ring'), card('Mind Stone')]); // "1 of 1" now, raw 2
	const updatedAt = p.updatedAt = '2026-01-01T00:00:00.000Z';
	assert.equal(setProxyCopies(p, processed(p, 'Sol Ring'), 2), false, '+ at the limit');
	assert.equal(p.proxies['sol ring'], 2);
	assert.equal(p.updatedAt, updatedAt);
	assert.equal(setProxyCopies(p, processed(p, 'Mind Stone'), -1), false, '− at none');
	assert.equal(setProxyCopies(p, processed(p, 'Sol Ring'), 0), true);
	assert.equal(p.proxies['sol ring'], undefined);
});

test('a backup keeps the counts and the Proxies toggle', () => {
	const p = twoDecks();
	p.useProxies = true;
	setProxyCopies(p, processed(p, 'Sol Ring'), 1);
	const restored = buildPrismFromJson(JSON.parse(exportToJSON(p)));
	assert.equal(restored.useProxies, true);
	assert.equal(proxiesOf(restored, 'Sol Ring'), 1);
});

test('a backup\'s counts are untrusted: only whole positive numbers come back', () => {
	const json = JSON.parse(exportToJSON(twoDecks()));
	json.prism.proxies = { 'sol ring': 1, 'mind stone': '<img>', x: -2, y: 1.5 };
	assert.deepEqual(buildPrismFromJson(json).proxies, { 'sol ring': 1 });
	json.prism.proxies = ['sol ring'];
	assert.deepEqual(buildPrismFromJson(json).proxies, {});
});
