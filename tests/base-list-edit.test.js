// #644: editing and refreshing a Base list and its cartridges, through the real
// deck form handlers. A Base list save rewrites every deck in the group.
import test from 'node:test';
import assert from 'node:assert/strict';
import { on, reset } from './helpers/two-devices.mjs';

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
const { baseListOf, ownCards } = await import('../js/modules/base-list.js');
const { listedRemovals } = await import('../js/modules/swap.js');
const { isCardDone } = await import('../js/core/utils.js');
const S = await import('../js/modules/storage.js');
const { state } = await import('../js/core/state.js');
const D = await import('../js/features/deck-list.js');
const { handleDeckUrlImport, handleFileUpload } = await import('../js/features/deck-import.js');
const { prismHistory } = await import('../js/modules/deck-history.js');
state.elements = new Proxy({}, { get: (t, k) => (t[k] ??= fakeElement()) });

const card = (name, quantity = 1, extra = {}) => ({ name, quantity, isCommander: false, isBasicLand: name === 'Forest', ...extra });
const commander = (name) => card(name, 1, { isCommander: true });
const list = (cards) => cards.map((c) => `${c.quantity} ${c.name}${c.isCommander ? '*' : ''}${c.isSideboard ? ' SB' : ''}`).sort();

const group = () => state.currentPrism.splitGroups[0];
const deck = (i) => state.currentPrism.decks[i];
const own = (i) => list(ownCards(deck(i).cards, baseListOf(state.currentPrism, deck(i)).cards));
const lists = () => state.currentPrism.decks.map((d) => list(d.cards));
const done = () => P.processCards(state.currentPrism)
	.filter((c) => isCardDone(c, new Set(state.currentPrism.markedCards))).map((c) => c.name).sort();
// "copies card @ slot" of every Marks to Clear row the page lists.
const toClear = () => [...listedRemovals(state.currentPrism)].map(([r, copies]) => `${copies} ${r.cardName} @${r.stripePosition}`).sort();

// Every name is already canonical, so no save waits on Scryfall.
const NAMES = ['Ruka', 'Tuktuk', 'Forest', 'Opt', 'Shock', 'Ponder', 'Duress', 'Island'];
const BASE = 'Commander\n1 Ruka\n\nDeck\n12 Forest\n1 Opt';

// A Base list and two cartridges at Side B slots, everything ticked Done.
async function start(ownA = '1 Shock\n2 Forest', ownB = '1 Ponder', cards = [commander('Ruka'), card('Forest', 12), card('Opt')]) {
	reset();
	localStorage.setItem('scryfall_canonical_cache', JSON.stringify(Object.fromEntries(NAMES.map((n) => [n.toLowerCase(), n]))));
	const prism = P.createPrism('T');
	prism.decks = [P.createDeck({ id: 'A', name: 'Ruka', bracket: 3, color: '#FF0000', stripePosition: 1, cards })];
	state.currentPrism = prism;
	S.savePrism(prism);
	state.elements.splitDeckId.value = 'A';
	state.elements.splitCount.value = '2';
	state.elements.splitStyle.value = 'base';
	D.handleSplitConfirm();
	if (ownA) await editCartridge(0, ownA);
	if (ownB) await editCartridge(1, ownB);
	tickAll();
	toasts.length = 0;
}
function tickAll() {
	const prism = state.currentPrism;
	prism.markedCards = P.processCards(prism).flatMap((c) => [c.name, ...c.batches.map((b) => b.key)]);
	S.savePrism(prism);
}
async function editCartridge(i, text) {
	D.handleEditClick(deck(i).id);
	state.elements.deckList.value = text;
	await D.handleEditConfirm();
}
async function editBase(text) {
	D.handleEditBaseClick(group().id);
	state.elements.deckList.value = text;
	await D.handleBaseEditConfirm();
}

test('a card added to the Base list reaches every deck, and only it needs marks', async () => {
	await start();
	const was = { decks: lists(), done: done(), saved: localStorage.getItem('prism_data') };
	await editBase(`${BASE}\n1 Duress`);
	assert.deepEqual(list(group().baseList.cards), ['1 Duress', '1 Opt', '1 Ruka*', '12 Forest']);
	assert.deepEqual(lists(), was.decks.map((l) => [...l, '1 Duress'].sort()));
	assert.deepEqual([own(0), own(1)], [['1 Shock', '2 Forest'], ['1 Ponder']]);
	assert.deepEqual(done(), was.done);
	assert.ok(!was.done.includes('Duress') && was.done.includes('Forest'));
	assert.deepEqual(toClear(), []);
	assert.match(toasts.at(-1), /Base list/);
	assert.deepEqual(S.getPrism(state.currentPrism.id).splitGroups[0].baseList, group().baseList);
});

test('a card cut from the Base list leaves every deck, and the group\'s stripe is to clear', async () => {
	await start();
	await editBase('Commander\n1 Ruka\n\nDeck\n12 Forest');
	assert.deepEqual(lists(), [['1 Ruka*', '1 Shock', '14 Forest'], ['1 Ponder', '1 Ruka*', '12 Forest']]);
	assert.deepEqual(toClear(), ['1 Opt @1']);
	assert.deepEqual(done(), ['Forest', 'Ponder', 'Ruka', 'Shock']);
	assert.match(toasts.at(-1), /13 cards, in 2 decks\. 1 card has marks to clear/);
});

test('fewer copies in the Base list: the cartridge keeps its own copies and their mark', async () => {
	await start();
	await editBase(BASE.replace('12 Forest', '10 Forest'));
	assert.deepEqual(own(0), ['1 Shock', '2 Forest']);
	assert.equal(deck(0).cards.find((c) => c.name === 'Forest').quantity, 12);
	assert.equal(deck(1).cards.find((c) => c.name === 'Forest').quantity, 10);
	// 14 sleeves hold the group's stripe and 12 still need it; both of the first cartridge's own stay marked.
	assert.deepEqual(toClear(), ['2 Forest @1']);
	// A batch tick holds its copy count, so Forest reads undone, as after any deck's edit.
	assert.deepEqual(done(), ['Opt', 'Ponder', 'Ruka', 'Shock']);
});

test('fewer copies in the Base list, one cartridge\'s in a Separate sleeve: every copy that left has its own mark to clear too', async () => {
	await start('2 Forest', '1 Ponder');
	deck(0).cards.find((c) => c.name === 'Forest').sleeve = 's1';
	S.savePrism(state.currentPrism);
	tickAll();
	await editBase(BASE.replace('12 Forest', '10 Forest'));
	// 14 sleeves in one deck and 12 in the other, each with the group's stripe and the deck's own.
	assert.deepEqual(toClear(), ['2 Forest @47', '2 Forest @48', '4 Forest @1']);
	await editBase(BASE);
	assert.deepEqual(toClear(), []);
	await editBase(BASE.replace('12 Forest\n', ''));
	assert.deepEqual(toClear(), ['12 Forest @47', '12 Forest @48', '24 Forest @1']);
});

test('more copies in the Base list: the card needs marks again', async () => {
	await start();
	await editBase(BASE.replace('12 Forest', '13 Forest'));
	assert.deepEqual(own(0), ['1 Shock', '2 Forest']);
	assert.deepEqual(done(), ['Opt', 'Ponder', 'Ruka', 'Shock']);
	assert.deepEqual(toClear(), []);
	assert.match(toasts.at(-1), /1 card unchecked/);
});

test('a card moved from a cartridge into the Base list, and back', async () => {
	await start();
	const slot = deck(0).stripePosition;
	const before = lists();
	await editCartridge(0, '2 Forest');
	assert.deepEqual(toClear(), ['1 Shock @1', `1 Shock @${slot}`]);
	await editBase(`${BASE}\n1 Shock`);
	assert.deepEqual([own(0), own(1)], [['2 Forest'], ['1 Ponder']]);
	assert.ok(lists().every((l) => l.includes('1 Shock')));
	// Shared by every cartridge now, so only the cartridge's own stripe has to go.
	assert.deepEqual(toClear(), [`1 Shock @${slot}`]);
	assert.ok(done().includes('Shock'));

	await editBase(BASE);
	await editCartridge(0, '1 Shock\n2 Forest');
	assert.deepEqual(lists(), before);
	assert.deepEqual(toClear(), []);
	assert.deepEqual(done(), ['Forest', 'Opt', 'Ponder', 'Ruka', 'Shock']);
});

test('a card in both lists adds up, and the message names it unless it is basic or the commander', async () => {
	await start();
	await editCartridge(0, 'Commander\n1 Ruka\n\nDeck\n1 Shock\n2 Forest\n1 Opt');
	assert.deepEqual(own(0), ['1 Opt', '1 Shock', '2 Forest']);
	assert.deepEqual(lists()[0], ['1 Ruka*', '1 Shock', '14 Forest', '2 Opt']);
	assert.match(toasts.at(-1), /copies add up: Opt\./);
	await editBase(`${BASE}\n1 Ponder`);
	assert.ok(lists()[1].includes('2 Ponder') && lists()[0].includes('1 Ponder'));
	assert.match(toasts.at(-1), /copies add up: Opt and Ponder\./);
	await editCartridge(0, '2 Forest');
	assert.doesNotMatch(toasts.at(-1), /add up/);
});

test('a Base list that names a card in full and by one half keeps both copies, and an unchanged save keeps them too', async () => {
	await start();
	const canonical = JSON.parse(localStorage.getItem('scryfall_canonical_cache'));
	localStorage.setItem('scryfall_canonical_cache', JSON.stringify({ ...canonical, fire: 'Fire // Ice', 'fire // ice': 'Fire // Ice' }));
	await editBase(`${BASE}\n1 Fire\n2 Fire // Ice`);
	assert.deepEqual(list(group().baseList.cards), ['1 Opt', '1 Ruka*', '12 Forest', '3 Fire // Ice']);
	assert.ok(lists().every((l) => l.includes('3 Fire // Ice')));
	const saved = lists();
	D.handleEditBaseClick(group().id);
	await D.handleBaseEditConfirm();
	assert.deepEqual(lists(), saved);
	assert.deepEqual(toClear(), []);
});

test('a cartridge needs no commander, can add one, and can be empty', async () => {
	await start(null, null);
	await editCartridge(0, '1 Shock');
	assert.match(toasts.at(-1), /^Updated ".*" with 1 card in its cartridge/);
	assert.deepEqual(P.commanderNames(deck(0)), ['Ruka']);
	await editCartridge(0, 'Commander\n1 Tuktuk\n\nDeck\n1 Shock');
	assert.deepEqual(P.commanderNames(deck(0)), ['Ruka', 'Tuktuk']);
	assert.deepEqual(P.commanderNames(deck(1)), ['Ruka']);
	await editCartridge(0, '');
	assert.deepEqual(own(0), []);
	assert.deepEqual(lists()[0], list(group().baseList.cards));
	await editCartridge(0, 'not a card line');
	assert.match(toasts.at(-1), /No valid cards/);
});

test('the form shows only the part it edits', async () => {
	await start('Commander\n1 Tuktuk\n\nDeck\n1 Shock');
	D.renderDecksList();
	for (const button of ['btn-edit-base-list', 'btn-export-base']) assert.ok(state.elements.decksList.innerHTML.includes(button));
	const els = state.elements;
	const hidden = () => ['deckName', 'deckFormat', 'deckCommander', 'deckBracket', 'deckSectionMark'].filter((k) => els[k].hidden);
	D.handleEditClick(deck(0).id);
	assert.equal(els.deckList.value, 'Commander\n1 Tuktuk\n\nDeck\n1 Shock');
	assert.deepEqual(hidden(), ['deckFormat', 'deckCommander']);
	assert.deepEqual([els.deckCommander.required, els.deckList.required], [false, false]);
	D.handleEditBaseClick(group().id);
	assert.equal(els.deckList.value, BASE);
	assert.equal(els.deckCommander.value, 'Ruka');
	assert.deepEqual(hidden(), ['deckName', 'deckFormat', 'deckBracket', 'deckSectionMark']);
	assert.deepEqual([els.deckName.required, els.deckCommander.required, els.deckList.required], [false, false, true]);
	D.handleStopBaseList(group().id);
	D.handleEditClick(deck(0).id);
	assert.deepEqual(hidden(), []);
	assert.deepEqual([els.deckName.required, els.deckCommander.required, els.deckList.required], [true, true, true]);
});

test('Add another variant stops at 8 cartridges; a group with no Base list goes on', async () => {
	await start(null, null);
	const addItem = () => { D.renderDecksList(); return state.elements.decksList.innerHTML.includes('btn-add-split'); };
	for (let i = 2; i < 8; i++) {
		assert.ok(addItem());
		D.handleAddSplit(group().id);
	}
	assert.ok(!addItem());
	D.handleAddSplit(group().id);
	assert.equal(state.currentPrism.decks.length, 8);
	assert.match(toasts.at(-1), /maximum of 8 cartridges/);
	D.handleStopBaseList(group().id);
	assert.ok(addItem());
	D.handleAddSplit(group().id);
	assert.equal(state.currentPrism.decks.length, 9);
});

test('Use a Base list is refused for 9 variants, and changes nothing', async () => {
	await start(null, null);
	D.handleStopBaseList(group().id);
	for (let i = 2; i < 9; i++) D.handleAddSplit(group().id);
	deck(0).sourceUrl = 'https://moxfield.com/decks/full';
	S.savePrism(state.currentPrism);
	const was = localStorage.getItem('prism_data');
	D.handleUseBaseList(group().id);
	assert.match(toasts.at(-1), /maximum of 8 cartridges/);
	assert.equal(localStorage.getItem('prism_data'), was);
	assert.equal(deck(0).sourceUrl, 'https://moxfield.com/decks/full');
	state.currentPrism = P.removeSplitChild(state.currentPrism, deck(8).id);
	D.handleUseBaseList(group().id);
	assert.ok(group().baseList);
});

test('Add another variant says how many cards it un-ticked, for cartridges and ordinary variants', async () => {
	await start('1 Shock', null);
	D.handleAddSplit(group().id);
	assert.match(toasts.at(-1), /^Added variant 3 to "Ruka"\.$/, 'an empty cartridge changes no mark');
	// Now two of three run Ponder; with a fourth added after every other one runs it, it needs their marks.
	for (const i of [0, 1, 2]) await editCartridge(i, '1 Ponder\n1 Duress');
	tickAll();
	D.handleAddSplit(group().id);
	assert.match(toasts.at(-1), /to "Ruka"\. 2 cards unchecked \(new marks needed\)\.$/);
	assert.ok(!done().includes('Ponder'));

	await start('1 Shock\n2 Forest', null);
	D.handleStopBaseList(group().id);
	tickAll();
	const was = done();
	D.handleAddSplit(group().id);
	const lost = was.filter((name) => !done().includes(name));
	assert.deepEqual(lost, ['Forest', 'Shock']);
	assert.match(toasts.at(-1), /2 cards unchecked/);
});

// A Moxfield answer: boards of [name, quantity].
function moxfield(publicId, boards) {
	const board = (rows = []) => ({ cards: Object.fromEntries(rows.map(([name, quantity], i) => [i, { quantity, card: { name } }])) });
	globalThis.fetch = async () => ({ ok: true, json: async () => ({ name: publicId, publicId, boards: { commanders: board(boards.commanders), mainboard: board(boards.mainboard), sideboard: board(boards.sideboard) } }) });
}
const link = (id) => `https://moxfield.com/decks/${id}`;

test('a cartridge and the Base list each import from their own link, without a sideboard', async () => {
	await start();
	const { fetch } = globalThis;
	try {
		moxfield('cart', { mainboard: [['Duress', 1]], sideboard: [['Island', 3]] });
		D.handleEditClick(deck(0).id);
		await handleDeckUrlImport(link('cart'));
		assert.equal(state.elements.deckList.value, '1 Duress');
		assert.equal(own(0)[0], '1 Shock', 'nothing is saved before Save changes');
		await D.handleEditConfirm();
		assert.deepEqual(own(0), ['1 Duress']);
		assert.equal(deck(0).sourceUrl, link('cart'));

		moxfield('base', { commanders: [['Ruka', 1]], mainboard: [['Forest', 12], ['Island', 1]], sideboard: [['Opt', 1]] });
		D.handleEditBaseClick(group().id);
		await handleDeckUrlImport(link('base'));
		await D.handleBaseEditConfirm();
		assert.deepEqual(list(group().baseList.cards), ['1 Island', '1 Ruka*', '12 Forest']);
		assert.equal(group().baseList.sourceUrl, link('base'));
		assert.deepEqual([deck(0).sourceUrl, !!deck(1).sourceUrl], [link('cart'), false]);
		assert.deepEqual([own(0), own(1)], [['1 Duress'], ['1 Ponder']]);
		const history = prismHistory(state.currentPrism.id);
		for (const i of [0, 1]) assert.deepEqual([history[deck(i).id][0].kind, history[deck(i).id][0].changes.toSorted()], ['import', ['+1 Island', '-1 Opt']]);
	} finally {
		globalThis.fetch = fetch;
	}
});

test('a Base list imported from a link with no commander has none, and keeps its Sideboard like any deck without one', async () => {
	await start();
	const { fetch } = globalThis;
	try {
		moxfield('base', { mainboard: [['Forest', 12]], sideboard: [['Opt', 1]] });
		D.handleEditBaseClick(group().id);
		assert.equal(state.elements.deckCommander.value, 'Ruka');
		await handleDeckUrlImport(link('base'));
		assert.equal(state.elements.deckCommander.value, '');
		await D.handleBaseEditConfirm();
		assert.deepEqual(list(group().baseList.cards), ['1 Opt SB', '12 Forest']);
		assert.deepEqual([own(0), own(1)], [['1 Shock', '2 Forest'], ['1 Ponder']]);
	} finally {
		globalThis.fetch = fetch;
	}
});

test('a file with no commander uploaded into the Base list form leaves none; into a whole deck it keeps the typed one', async () => {
	globalThis.FileReader = class { readAsText(file) { this.onload({ target: { result: file.text } }); } };
	const upload = (text) => handleFileUpload({ target: { files: [{ name: 'list.txt', text }], value: '' } });
	await start();
	D.handleEditBaseClick(group().id);
	assert.equal(state.elements.deckCommander.value, 'Ruka');
	upload('12 Forest\n1 Opt');
	assert.equal(state.elements.deckCommander.value, '');
	await D.handleBaseEditConfirm();
	assert.deepEqual(list(group().baseList.cards), ['1 Opt', '12 Forest']);

	D.handleStopBaseList(group().id);
	D.handleEditClick(deck(0).id);
	state.elements.deckCommander.value = 'Tuktuk';
	upload('12 Forest\n1 Opt');
	assert.equal(state.elements.deckCommander.value, 'Tuktuk');
});

test('with no commander in the full deck, a Sideboard stays', async () => {
	await start('1 Shock\n\nSideboard\n2 Duress', null, [card('Forest', 12), card('Opt')]);
	assert.deepEqual(own(0), ['1 Shock', '2 Duress SB']);
	await editBase('12 Forest\n1 Opt\n\nSideboard\n1 Island');
	assert.deepEqual(list(group().baseList.cards), ['1 Island SB', '1 Opt', '12 Forest']);
	assert.deepEqual(own(0), ['1 Shock', '2 Duress SB']);
});

test('a Base list save keeps each deck\'s printings, Separate sleeves and Land plan', async () => {
	const printing = { key: 'c21/263', updatedAt: '2026-01-01T00:00:00.000Z', imported: 'm10/1', importedAt: '2026-01-01T00:00:00.000Z' };
	await start();
	const picked = deck(0).cards.find((c) => c.name === 'Shock');
	Object.assign(picked, { printing, sleeve: 's1' });
	deck(0).cards.find((c) => c.name === 'Opt').printing = printing;
	state.currentPrism.landPlans = { forest: [{ copies: 12, decks: [deck(0).id, deck(1).id] }, { copies: 2, decks: [deck(0).id] }] };
	S.savePrism(state.currentPrism);
	await editBase(BASE.replace('12 Forest', '10 Forest'));
	const row = (name) => deck(0).cards.find((c) => c.name === name);
	assert.deepEqual([row('Shock').printing, row('Shock').sleeve, row('Opt').printing], [printing, 's1', printing]);
	assert.equal(state.currentPrism.landPlans.forest.reduce((n, g) => n + (g.decks.includes(deck(1).id) ? g.copies : 0), 0), 10);
	assert.match(toasts.at(-1), /Forest plan changed to match/);
	assert.ok(!group().baseList.cards.some((c) => c.printing || c.sleeve));
});

test('every Base list save dates the group, its Base list and every deck alike, in one save (#644)', async () => {
	await start();
	const dates = () => [group().updatedAt, group().baseList.updatedAt, ...state.currentPrism.decks.map((d) => d.updatedAt)];
	const old = '2026-01-01T00:00:00.000Z';
	for (const act of [() => editBase(`${BASE}\n1 Duress`), () => {
		D.handleEditBaseClick(group().id);
		state.editSourceUrl = link('base'); // a new link and the same cards
		return D.handleBaseEditConfirm();
	}]) {
		group().updatedAt = group().baseList.updatedAt = old;
		for (const d of state.currentPrism.decks) d.updatedAt = d.cardsUpdatedAt = old;
		S.savePrism(state.currentPrism);
		await act();
		assert.equal(new Set(dates()).size, 1);
		assert.notEqual(dates()[0], old);
	}
	assert.equal(group().baseList.sourceUrl, link('base'));
	assert.deepEqual(state.currentPrism.decks.map((d) => d.cardsUpdatedAt), [old, old], 'no list changed with the link');
	await editBase(BASE);
	assert.equal(group().baseList.sourceUrl, link('base'), 'a hand edit keeps the link');
});

test('a wrong list pasted over a cartridge, then the right one: marks as they were (#565)', async () => {
	await start();
	const before = lists();
	await editCartridge(0, '1 Duress\n1 Island');
	await editCartridge(0, '1 Shock\n2 Forest');
	assert.deepEqual(lists(), before);
	assert.deepEqual(toClear(), []);
	assert.deepEqual(done(), ['Forest', 'Opt', 'Ponder', 'Ruka', 'Shock']);
});

test('a Base list save between a wrong cartridge list and the right one is not undone', async () => {
	await start('1 Shock');
	await editCartridge(0, '1 Duress');
	// The wrong list took Shock out and brought Duress in; now the Base list has a Shock and no Opt.
	await editBase('Commander\n1 Ruka\n\nDeck\n10 Forest\n1 Shock');
	await editCartridge(0, '1 Shock');
	assert.deepEqual(list(group().baseList.cards), ['1 Ruka*', '1 Shock', '10 Forest']);
	assert.deepEqual(lists(), [['1 Ruka*', '10 Forest', '2 Shock'], ['1 Ponder', '1 Ruka*', '1 Shock', '10 Forest']]);
	assert.deepEqual([own(0), own(1)], [['1 Shock'], ['1 Ponder']]);
	assert.ok(!done().includes('Shock'), 'a second Shock has no marks yet');
	assert.deepEqual(toClear(), ['1 Opt @1', '2 Forest @1']);
});

test('a card a wrong cartridge list cut, then cut from the Base list, stays out of the deck', async () => {
	await start('1 Opt\n1 Shock');
	await editCartridge(0, '1 Shock');
	await editBase('Commander\n1 Ruka\n\nDeck\n12 Forest');
	await editCartridge(0, '1 Shock\n1 Duress');
	assert.deepEqual([own(0), own(1)], [['1 Duress', '1 Shock'], ['1 Ponder']]);
	assert.deepEqual(lists(), [['1 Duress', '1 Ruka*', '1 Shock', '12 Forest'], ['1 Ponder', '1 Ruka*', '12 Forest']]);
	assert.ok(toClear().includes('2 Opt @1'));
});

test('a save is refused when the group stopped using a Base list meanwhile', async () => {
	await start();
	const before = lists();
	D.handleEditClick(deck(0).id);
	const saving = D.handleEditConfirm();
	D.handleStopBaseList(group().id);
	await saving;
	assert.deepEqual(lists(), before);
	assert.match(toasts.at(-1), /changed while saving/);
});

test('two devices: a Base list save and a cartridge save through the form both survive, and Marks to Clear counts both cuts (#644)', async () => {
	const { ensureAuthReady } = await import('../js/modules/auth.js');
	await ensureAuthReady();
	const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
	const open = () => { state.currentPrism = S.getCurrentPrism(); };
	const canonical = JSON.stringify(Object.fromEntries(NAMES.map((n) => [n.toLowerCase(), n])));
	await on('A', T(0), async () => {
		await start('1 Shock\n3 Forest');
		S.setCurrentPrism(state.currentPrism.id);
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(1), S.syncWithSupabase);
	await on('A', T(10), async () => { open(); await editBase(BASE.replace('12 Forest', '10 Forest')); });
	await on('B', T(9), async () => {
		open();
		localStorage.setItem('scryfall_canonical_cache', canonical);
		await editCartridge(state.currentPrism.decks.findIndex((d) => d.id === 'A'), '1 Duress');
	});
	await on('B', T(12), S.forceSyncCurrentPrism);
	await on('A', T(13), S.forceSyncCurrentPrism);
	await on('B', T(14), S.syncWithSupabase);
	for (const device of ['A', 'B']) await on(device, T(15), () => {
		open();
		const a = state.currentPrism.decks.findIndex((d) => d.id === 'A');
		assert.deepEqual([own(a), own(1 - a)], [['1 Duress'], ['1 Ponder']], device);
		assert.deepEqual(list(group().baseList.cards), ['1 Opt', '1 Ruka*', '10 Forest'], device);
		// 15 sleeves had the group's stripe, and 10 still need it.
		assert.ok(toClear().includes('5 Forest @1'), `${device}: ${toClear()}`);
	});
});
