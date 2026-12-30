// #644: a Base list on a split group. Each Cartridge's deck holds the full
// deck; its own cards are that deck less the Base list. Runs the real Decks
// tab handlers over the DOM fakes of land-plan.test.js.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { reset } from './helpers/two-devices.mjs';

const toasts = [];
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
const toaster = { create: (message) => toasts.push(message) };
globalThis.document.querySelector = (selector) => (selector === '#toast-container' ? toaster : null);

const P = await import('../js/modules/processor.js');
const { baseListOf, fullCards, ownCards } = await import('../js/modules/base-list.js');
const { exportToJSON } = await import('../js/modules/export.js');
const { buildPrismFromJson } = await import('../js/modules/prism-import.js');
const { renameCards } = await import('../js/modules/card-names.js');
const S = await import('../js/modules/storage.js');
const { state } = await import('../js/core/state.js');
const D = await import('../js/features/deck-list.js');
state.elements = new Proxy({}, { get: (t, k) => (t[k] ??= fakeElement()) });

const card = (name, quantity = 1, extra = {}) => ({ name, quantity, isCommander: false, isBasicLand: false, ...extra });
const commander = (name) => card(name, 1, { isCommander: true });
const copies = (cards) => cards.reduce((n, c) => n + c.quantity, 0);
const list = (cards) => cards.map((c) => `${c.quantity} ${c.name}${c.isCommander ? '*' : ''}${c.isSideboard ? ' SB' : ''}`).sort();

test('a card in both lists adds up, and taking the Base list away gives the own cards back', () => {
	const base = [commander('Ruka'), card('Forest', 12), card('Opt')];
	const own = [card('forest', 2), card('Shock'), card('Opt'), card('Opt', 1, { isSideboard: true })];
	const full = fullCards(base, own);
	assert.deepEqual(list(full), ['1 Opt SB', '1 Ruka*', '1 Shock', '14 Forest', '2 Opt']);
	assert.deepEqual(list(ownCards(full, base)), ['1 Opt', '1 Opt SB', '1 Shock', '2 Forest']);
});

test('a commander in both lists counts once, whichever list flags it', () => {
	const base = [commander('Ruka'), card('Tuktuk')];
	assert.deepEqual(list(fullCards(base, [card('Ruka'), commander('Tuktuk')])), ['1 Ruka*', '1 Tuktuk*']);
	// A second commander the Base list runs as an ordinary card stays the cartridge's choice.
	assert.deepEqual(list(ownCards(fullCards(base, [commander('Tuktuk')]), base)), ['1 Tuktuk*']);
	assert.deepEqual(ownCards(fullCards(base, [commander('Ruka')]), base), []);
});

test('a card on two rows, as one name and half a name saved together leave it, counts all its copies', () => {
	const twice = [card('Opt'), card('Opt', 2)];
	assert.deepEqual(list(ownCards([commander('Ruka'), ...twice], [commander('Ruka')])), ['3 Opt']);
	assert.deepEqual(list(ownCards([card('Opt', 5)], twice)), ['2 Opt']);
	assert.deepEqual(list(ownCards(twice, [card('Opt', 2)])), ['1 Opt']);
	assert.deepEqual(list(fullCards(twice, [card('Opt')])), ['4 Opt']);

	let prism = P.createPrism('T');
	prism.decks = [P.createDeck({ id: 'A', name: 'Ruka', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [commander('Ruka'), ...twice] })];
	prism = P.splitIntoCartridges(prism, 'A', 2);
	assert.deepEqual(list(prism.splitGroups[0].baseList.cards), ['1 Ruka*', '3 Opt']);
	assert.deepEqual(prism.decks.map((d) => ownCards(d.cards, prism.splitGroups[0].baseList.cards)), [[], []]);
});

test('a commander on two rows of one cartridge, two names that became one, counts both before it meets the Base list', () => {
	const own = [commander('Ruka'), commander('Ruka')];
	assert.deepEqual(fullCards([card('Opt')], own).map((c) => [c.name, c.quantity]), [['Opt', 1], ['Ruka', 2]]);
	assert.deepEqual(fullCards([commander('Ruka')], own).map((c) => [c.name, c.quantity]), [['Ruka', 2]]);
});

test('own cards keep the printing and Separate sleeve of the deck, and adding up keeps them', () => {
	const printing = { key: 'c21/263' };
	const deck = [card('Forest', 14, { sleeve: 's1', printing }), card('Shock')];
	const own = ownCards(deck, [card('Forest', 12)]);
	assert.deepEqual(own[0], card('Forest', 2, { sleeve: 's1', printing }));
	assert.deepEqual(fullCards([card('Forest', 12)], own), deck);
});

const LINK = 'https://moxfield.com/decks/base';

function open(prism) {
	reset();
	toasts.length = 0;
	state.currentPrism = prism;
	S.savePrism(prism);
}

// One deck, split into `count` cartridges through the Split dialog.
function cartridges(count = 2, cards = [commander('Ruka'), card('Forest', 12), card('Opt')]) {
	const prism = P.createPrism('T');
	prism.decks = [P.createDeck({ id: 'A', name: 'Ruka', bracket: 3, color: '#FF0000', stripePosition: 1, cards, sourceUrl: LINK })];
	open(prism);
	state.elements.splitDeckId.value = 'A';
	state.elements.splitCount.value = String(count);
	state.elements.splitStyle.value = 'base';
	D.handleSplitConfirm();
	return state.currentPrism.splitGroups[0].id;
}
const group = () => state.currentPrism.splitGroups[0];
const decks = () => state.currentPrism.decks;
const own = (deck) => ownCards(deck.cards, baseListOf(state.currentPrism, deck).cards);
const addOwn = (deck, ...cards) => { deck.cards = fullCards(group().baseList.cards, [...own(deck), ...cards], deck.cards); };

test('converting the Rukarumel PRISM gives a 77-card Base list and 23 cards per cartridge, and changes nothing else', () => {
	const file = JSON.parse(readFileSync(new URL('../assets/ruka/prism_rukarumel64.json', import.meta.url), 'utf8'));
	const prism = buildPrismFromJson(file);
	prism.markedCards = P.processCards(prism).slice(0, 40).map((c) => c.name);
	open(prism);
	const before = structuredClone(state.currentPrism);
	D.handleUseBaseList(group().id);

	assert.equal(copies(group().baseList.cards), 77);
	assert.deepEqual(group().baseList.cards.filter((c) => c.isCommander).map((c) => c.name), ['Rukarumel, Biologist']);
	assert.equal(group().baseList.cards.find((c) => c.name === 'Forest').quantity, 12);
	assert.deepEqual(decks().map((d) => copies(own(d))), [23, 23, 23, 23, 23]);
	const facts = ({ id, name, color, stripePosition, bracket, cards }) => ({ id, name, color, stripePosition, bracket, cards });
	assert.deepEqual(decks().map(facts), before.decks.map(facts));
	assert.deepEqual(P.processCards(state.currentPrism), P.processCards(before));
	assert.deepEqual(state.currentPrism.markedCards, before.markedCards);
	assert.deepEqual(state.currentPrism.removedCards, before.removedCards);
	assert.ok(before.decks.some((d) => d.sourceUrl) && decks().every((d) => !d.sourceUrl));
	assert.match(toasts.at(-1), /Base list of 77 cards.*source links/);
});

test('the Base list takes the lowest count, and flags a commander only when every variant does', () => {
	const prism = P.createPrism('T');
	const variant = (id, color, cards) => P.createDeck({ id, name: id, bracket: 3, color, stripePosition: 40 + prism.decks.length, splitGroupId: 'G', cards });
	prism.decks.push(variant('A', '#FF0000', [commander('Ruka'), card('Tuktuk'), card('Forest', 9), card('Shock')]));
	prism.decks.push(variant('B', '#00FF00', [commander('Ruka'), commander('Tuktuk'), card('Forest', 12), card('Shock', 1, { isSideboard: true })]));
	prism.splitGroups = [{ ...P.createSplitGroup({ id: 'G', name: 'G', sideAPosition: 1, sideAColor: '#0000FF' }), childDeckIds: ['A', 'B'] }];
	open(prism);
	D.handleUseBaseList('G');
	assert.deepEqual(list(group().baseList.cards), ['1 Ruka*', '1 Tuktuk', '9 Forest']);
	assert.deepEqual(decks().map((d) => list(own(d))), [['1 Shock'], ['1 Shock SB', '1 Tuktuk*', '3 Forest']]);
	for (const d of decks()) assert.deepEqual(list(fullCards(group().baseList.cards, own(d))), list(d.cards));
	assert.doesNotMatch(toasts.at(-1), /source links/);
});

test('variants that share no card cannot use a Base list', () => {
	cartridges();
	D.handleStopBaseList(group().id);
	decks()[1].cards = [card('Shock')];
	D.handleUseBaseList(group().id);
	assert.equal(group().baseList, undefined);
	assert.match(toasts.at(-1), /share no cards/);
});

test('Split into a Base list and cartridges: the deck and its link become the Base list, cartridges start empty', () => {
	cartridges(3);
	assert.equal(group().splitStyle, 'stripes');
	assert.deepEqual(list(group().baseList.cards), ['1 Opt', '1 Ruka*', '12 Forest']);
	assert.equal(group().baseList.sourceUrl, LINK);
	assert.ok(Date.parse(group().baseList.updatedAt));
	assert.equal(decks().length, 3);
	for (const d of decks()) {
		assert.deepEqual(own(d), []);
		assert.equal(copies(d.cards), 14);
		assert.ok(!d.sourceUrl);
	}
});

test('Add another variant gives an empty cartridge, in the same Separate sleeve and printing', () => {
	const printing = { key: 'c21/263' };
	const id = cartridges(2, [commander('Ruka'), card('Opt', 1, { sleeve: 's1', printing })]);
	assert.deepEqual(group().baseList.cards[1], card('Opt'));
	addOwn(decks()[0], card('Shock'));
	addOwn(decks()[1], card('Shock'));
	state.currentPrism.markedCards = ['Shock', 'Ruka'];
	S.savePrism(state.currentPrism);
	D.handleAddSplit(id);
	assert.equal(decks().length, 3);
	assert.deepEqual(decks()[2].cards, [commander('Ruka'), card('Opt', 1, { sleeve: 's1', printing })]);
	// Shock was in every cartridge, so it had only the Side A stripe; now it needs two more.
	assert.deepEqual(state.currentPrism.markedCards, ['Ruka']);
});

test('Stop using a Base list leaves ordinary full variants, without their links', () => {
	const id = cartridges();
	addOwn(decks()[0], card('Shock'));
	decks()[0].sourceUrl = 'https://moxfield.com/decks/partial';
	S.savePrism(state.currentPrism);
	const cards = decks().map((d) => d.cards);
	D.handleStopBaseList(id);
	assert.ok(!('baseList' in group()));
	assert.deepEqual(decks().map((d) => d.cards), cards);
	assert.ok(decks().every((d) => !d.sourceUrl));
	assert.match(toasts.at(-1), /source links/);
});

for (const [name, act] of [
	['Merge back into one deck', () => D.handleUnsplit(group().id)],
	['deleting down to one cartridge', () => { state.deckToDelete = decks()[1].id; D.handleDeleteConfirm(); }],
]) {
	test(`${name} keeps the full deck without its cartridge link`, () => {
		cartridges();
		addOwn(decks()[0], card('Shock'));
		decks()[0].sourceUrl = 'https://moxfield.com/decks/partial';
		S.savePrism(state.currentPrism);
		act();
		assert.equal(state.currentPrism.splitGroups.length, 0);
		assert.deepEqual(decks().map((d) => list(d.cards)), [['1 Opt', '1 Ruka*', '1 Shock', '12 Forest']]);
		assert.ok(!decks()[0].sourceUrl);
	});
}

test('merging an ordinary split keeps the first variant\'s link', () => {
	cartridges();
	D.handleStopBaseList(group().id);
	decks()[0].sourceUrl = LINK;
	D.handleUnsplit(group().id);
	assert.equal(decks()[0].sourceUrl, LINK);
});

for (const preserveId of [true, false]) {
	test(`a JSON export and import keeps the Base list and its link (preserveId ${preserveId})`, () => {
		cartridges();
		addOwn(decks()[0], card('Shock'));
		const restored = buildPrismFromJson(JSON.parse(exportToJSON(state.currentPrism)), { preserveId });
		assert.deepEqual(restored.splitGroups[0].baseList, group().baseList);
		assert.deepEqual(restored.decks.map((d) => list(ownCards(d.cards, baseListOf(restored, d).cards))), [['1 Shock'], []]);
	});
}

test('a Base list from a file is cleaned like deck cards', () => {
	cartridges();
	const file = JSON.parse(exportToJSON(state.currentPrism));
	const withBase = (baseList) => {
		file.prism.splitGroups[0].baseList = baseList;
		return buildPrismFromJson(structuredClone(file)).splitGroups[0].baseList;
	};
	const cleaned = withBase({
		cards: [null, { name: 7 }, { name: ' ' }, { name: 'Opt', quantity: '2', evil: 1 }, { name: 'opt', quantity: -4 }, { name: 'Ruka', isCommander: 1, sleeve: 's', printing: { key: '<b>' } }],
		sourceUrl: { a: 1 },
		updatedAt: 'soon',
	});
	assert.deepEqual(cleaned.cards, [card('Opt', 3), commander('Ruka')]);
	assert.equal(cleaned.sourceUrl, undefined);
	assert.ok(Date.parse(cleaned.updatedAt));
	for (const bad of [null, 'x', [], {}, { cards: 'x' }, { cards: [null] }]) assert.equal(withBase(bad), undefined);
});

test('a full backup keeps the Base list, cleaned', () => {
	cartridges();
	const id = state.currentPrism.id;
	const backup = JSON.parse(localStorage.getItem('prism_data'));
	reset();
	assert.equal(S.importAllData(JSON.stringify(backup)), true);
	assert.deepEqual(S.getPrism(id).splitGroups[0].baseList, backup.prisms[id].splitGroups[0].baseList);
	const base = backup.prisms[id].splitGroups[0].baseList;
	base.cards = [null, { name: 'Opt', quantity: 'x' }];
	base.sourceUrl = 5;
	S.importAllData(JSON.stringify(backup));
	assert.deepEqual(S.getPrism(id).splitGroups[0].baseList, { cards: [card('Opt')], updatedAt: base.updatedAt });
	backup.prisms[id].splitGroups[0].baseList = 'x';
	S.importAllData(JSON.stringify(backup));
	assert.equal(S.getPrism(id).splitGroups[0].baseList, undefined);
});

test('a card renamed to its full name is renamed in the Base list too', () => {
	cartridges(2, [commander('Ruka'), card('Ice')]);
	renameCards(state.currentPrism, new Map([['ice', 'Fire // Ice']]));
	assert.deepEqual(list(group().baseList.cards), ['1 Fire // Ice', '1 Ruka*']);
	assert.deepEqual(decks().map(own), [[], []]);
});

test('the Decks tab shows the Base list first, then both counts on each cartridge', () => {
	const id = cartridges(2, [commander('Ruka'), card('Forest', 76, { isBasicLand: true })]);
	addOwn(decks()[0], card('Island', 23, { isBasicLand: true }));
	D.renderDecksList();
	const html = state.elements.decksList.innerHTML;
	const at = (text) => { const i = html.indexOf(text); assert.ok(i >= 0, text); return i; };
	assert.ok(at('Base list</h4>') < at('77 cards</wa-tag>'));
	assert.ok(at('77 cards</wa-tag>') < at('100 cards, 23 in cartridge'));
	at('77 cards, 0 in cartridge');
	at('Stop using a Base list');
	assert.ok(!html.includes('Use a Base list'));
	D.handleStopBaseList(id);
	D.renderDecksList();
	assert.match(state.elements.decksList.innerHTML, /Use a Base list/);
	assert.doesNotMatch(state.elements.decksList.innerHTML, /Base list<\/h4>|in cartridge/);
	group().splitStyle = 'dots';
	D.renderDecksList();
	assert.doesNotMatch(state.elements.decksList.innerHTML, /base list/i);
});
