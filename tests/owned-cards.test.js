// The surplus search (#514): what the player owns, on the surplus list and in
// the decks of every PRISM, and the four filters over it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { ownedCards, searchOwned, surplusFor } from '../js/modules/owned-cards.js';

const card = (name, quantity = 1, extra = {}) => ({ name, quantity, isCommander: false, isBasicLand: false, ...extra });
const PRISMS = [
	{ name: 'Commander decks', decks: [
		{ name: 'Krenko', cards: [card('Krenko, Mob Boss', 1, { isCommander: true }), card('Sol Ring'), card('Mountain', 30)] },
		{ name: 'Talrand', cards: [card('Sol Ring (C21) 263'), card('Opt', 1), card('Opt', 2, { isSideboard: true })] },
	] },
	{ name: 'Cube', decks: [{ name: 'Izzet', cards: [card('Fire // Ice'), card('Opt')] }] },
];
const SURPLUS = [card('Sol Ring', 3), card('Lim-Dûl\'s Vault'), card('Fire'), card('Mystery Card')];
const D = (text, colorIdentity, cmc, name) => ({ name, text, colorIdentity, typeLine: '', manaCost: '', cmc });
const DETAILS = {
	'sol ring': D('{T}: Add {C}{C}.', [], 1, 'Sol Ring'),
	'krenko, mob boss': D('{T}: Create X 1/1 red Goblin creature tokens.', ['R'], 4, 'Krenko, Mob Boss'),
	mountain: D('({T}: Add {R}.)', ['R'], 0, 'Mountain'),
	opt: D('Scry 1.\nDraw a card.', ['U'], 1, 'Opt'),
	fire: D('Fire deals 2 damage.\nTap target permanent.\nDraw a card.', ['R', 'U'], 4, 'Fire // Ice'),
	"lim-dûl's vault": D("Look at the top five cards of your library.", ['B', 'U'], 2, "Lim-Dûl's Vault"),
};
const owned = ownedCards(SURPLUS, PRISMS);
const find = (filters, details = DETAILS) => searchOwned(owned, filters, (key) => details[key]).map((c) => c.name);

test('every card is listed once, with its surplus copies and each PRISM and deck it is in', () => {
	const [ring] = searchOwned(owned, { name: 'sol ring' }, () => undefined);
	assert.deepEqual(ring, { key: 'sol ring', name: 'Sol Ring', surplus: 3, surplusRows: [{ name: 'Sol Ring', quantity: 3 }], decks: [
		{ prism: 'Commander decks', deck: 'Krenko', quantity: 1 }, { prism: 'Commander decks', deck: 'Talrand', quantity: 1 }] });
	const [opt] = searchOwned(owned, { name: 'opt' }, () => undefined);
	assert.deepEqual([opt.surplus, opt.decks], [0, [
		{ prism: 'Commander decks', deck: 'Talrand', quantity: 3 }, { prism: 'Cube', deck: 'Izzet', quantity: 1 }]]);
	assert.deepEqual(find({}), ['Fire', 'Krenko, Mob Boss', "Lim-Dûl's Vault", 'Mountain', 'Mystery Card', 'Opt', 'Sol Ring']);
});

test('a name search needs no card data, and ignores case, accents and curly quotes', () => {
	const noData = (name) => find({ name }, {});
	assert.deepEqual(noData('RING'), ['Sol Ring']);
	assert.deepEqual(noData(' lim-dul’s '), ["Lim-Dûl's Vault"]);
	assert.deepEqual(noData('nothing'), []);
	assert.deepEqual(find({ name: 'ice' }), ['Fire'], 'the other face, once card data is here');
});

test('each filter works alone', () => {
	assert.deepEqual(find({ text: 'draw a card' }), ['Fire', 'Opt']);
	assert.deepEqual(find({ colors: ['U', 'R'] }), ['Fire', 'Krenko, Mob Boss', 'Mountain', 'Opt', 'Sol Ring'], 'what fits a blue-red deck');
	assert.deepEqual(find({ colors: ['U'] }), ['Opt', 'Sol Ring']);
	assert.deepEqual(find({ colors: ['C'] }), ['Sol Ring']);
	assert.deepEqual(find({ from: 2 }), ['Fire', 'Krenko, Mob Boss', "Lim-Dûl's Vault"]);
	assert.deepEqual(find({ to: 0 }), ['Mountain']);
	assert.deepEqual(find({ from: 1, to: 2 }), ["Lim-Dûl's Vault", 'Opt', 'Sol Ring']);
});

test('filters combine: a card has to match every one', () => {
	assert.deepEqual(find({ text: 'draw a card', colors: ['U'] }), ['Opt']);
	assert.deepEqual(find({ text: '{t}', colors: ['R'], from: 1 }), ['Krenko, Mob Boss', 'Sol Ring']);
	assert.deepEqual(find({ name: 'o', text: 'goblin', colors: ['R', 'G'], from: 4, to: 4 }), ['Krenko, Mob Boss']);
	assert.deepEqual(find({ name: 'opt', to: 0 }), []);
});

test('a card without card data matches no filter that needs it', () => {
	for (const filters of [{ text: 'a' }, { colors: ['W', 'U', 'B', 'R', 'G'] }, { from: 0 }, { to: 20 }]) {
		assert.ok(!find(filters).includes('Mystery Card'), JSON.stringify(filters));
		assert.deepEqual(find(filters, {}), []);
	}
});

// #598: "Ice" and "Fire // Ice" are one card, which card data tells.
const ICE = { ...DETAILS, ice: DETAILS.fire };
const halves = (surplus, prisms = []) => ownedCards(surplus, prisms, (name) => ICE[name.split(' // ')[0].toLowerCase()]);

test('two rows of one card, by either half, are one card with their copies added up', () => {
	for (const surplus of [[card('Ice', 1), card('Fire // Ice', 3)], [card('Fire // Ice', 3), card('Ice', 1)], [card('Ice', 1), card('Fire', 3)]]) {
		const [one, ...others] = halves(surplus, [{ name: 'P', decks: [{ name: 'A', cards: [card('Ice'), card('Opt')] }, { name: 'B', cards: [card('Fire // Ice')] }] }]);
		assert.deepEqual([one.name, one.surplus, one.decks.map((d) => `${d.deck} ${d.quantity}`)], ['Fire // Ice', 4, ['A 1', 'B 1']]);
		assert.deepEqual(others.map((c) => c.name), ['Opt']);
		assert.ok(ICE[one.key], 'its key finds its card data');
	}
	assert.equal(ownedCards([card('Ice'), card('Fire // Ice', 3)], []).length, 2, 'before card data is here');
});

test('a real card that is also a second half stays a card of its own', () => {
	const details = { 'lightning bolt': D('', ['R'], 1, 'Lightning Bolt'), 'emeritus of conflict': D('', ['R'], 3, 'Emeritus of Conflict // Lightning Bolt') };
	const cards = ownedCards([card('Lightning Bolt', 2), card('Emeritus of Conflict // Lightning Bolt')], [], (name) => details[name.split(' // ')[0].toLowerCase()]);
	assert.deepEqual(cards.map((c) => [c.name, c.surplus]), [['Emeritus of Conflict // Lightning Bolt', 1], ['Lightning Bolt', 2]]);
});

test('a new count for such a card changes the row under its own name first, and no more rows than it must', () => {
	const change = (copies, ...surplus) => surplusFor(halves(surplus)[0], copies).map((c) => `${c.quantity} ${c.name}`);
	const both = [card('Ice', 2), card('Fire // Ice', 3)];
	assert.deepEqual(change(6, ...both), ['4 Fire // Ice', '2 Ice']);
	assert.deepEqual(change(2, ...both), ['0 Fire // Ice', '2 Ice']);
	assert.deepEqual(change(1, ...both), ['0 Fire // Ice', '1 Ice']);
	assert.deepEqual(change(0, ...both), ['0 Fire // Ice', '0 Ice']);
	assert.deepEqual(change(3, card('Ice', 1)), ['3 Ice']);
	assert.deepEqual(surplusFor(owned.find((c) => c.name === 'Sol Ring'), 0), [{ name: 'Sol Ring', quantity: 0 }]);
});
