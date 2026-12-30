// #644: Copy for Moxfield/Archidekt on a cartridge and on a Base list. Each
// has its own link holding only its own cards, so each is compared alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { baseListCopy, cartridgeCopy, changedCopies, deckExport, exportDeck } from '../js/modules/deck-export.js';

const card = (name, quantity = 1, extra = {}) => ({ name, quantity, isCommander: false, isBasicLand: false, ...extra });
const commander = (name) => card(name, 1, { isCommander: true });
const base = () => [commander('Ruka'), card('Forest', 12), card('Opt')];
const BASE_LINK = 'https://moxfield.com/decks/base';
const LINK = 'https://moxfield.com/decks/slivers';

// Slivers adds 2 Forest and Shock to the base; Goblins adds Duress.
function prism() {
	const deck = (id, name, cards) => ({ id, name, splitGroupId: 'g', sourceUrl: id === 'A' ? LINK : null, cards });
	return {
		splitGroups: [{ id: 'g', name: 'Ruka', childDeckIds: ['A', 'B'], baseList: { cards: base(), sourceUrl: BASE_LINK } }],
		decks: [
			deck('A', 'Slivers', [commander('Ruka'), card('Forest', 14), card('Opt'), card('Shock')]),
			deck('B', 'Goblins', [...base(), card('Duress')]),
			{ id: 'C', name: 'Alone', cards: [commander('Ayula'), card('Opt')] },
		],
	};
}
const slivers = (p = prism()) => cartridgeCopy(p, p.decks[0]);
const none = { commander: [], deck: [], sideboard: [] };

test('a cartridge is compared with its own link by its own cards, so no base card shows', () => {
	assert.deepEqual(deckExport(slivers(), [card('Forest', 2), card('Shock')], 'moxfield').changes, none);
	assert.deepEqual(deckExport(slivers(), [card('Forest', 1), card('Duress')], 'moxfield').changes,
		{ commander: [], deck: [{ name: 'Duress', delta: -1 }, { name: 'Forest', delta: 1 }, { name: 'Shock', delta: 1 }], sideboard: [] });
});

test('a base commander the cartridge link repeats is no change; a second commander of its own is', () => {
	const site = [commander('Ruka'), card('Forest', 2), card('Shock')];
	assert.deepEqual(deckExport(slivers(), site, 'moxfield').changes, none);
	const p = prism();
	p.decks[0].cards.push(commander('Tuktuk'));
	assert.deepEqual(deckExport(slivers(p), site, 'moxfield').changes, { ...none, commander: [{ name: 'Tuktuk', delta: 1 }] });
	assert.equal(deckExport(slivers(p), null, 'archidekt').fullList, '1x Tuktuk [Commander]\n2x Forest\n1x Shock');
});

test('the sideboard of a list with no commander is ignored when the full deck has one', () => {
	const site = [card('Forest', 2), card('Shock'), card('Pyroblast', 2, { isSideboard: true })];
	assert.deepEqual(deckExport(slivers(), site, 'moxfield').changes, none);
	const p = prism();
	p.splitGroups[0].baseList.cards.shift();
	for (const d of p.decks) d.cards = d.cards.filter((c) => !c.isCommander);
	assert.deepEqual(deckExport(slivers(p), site, 'moxfield').changes, { ...none, sideboard: [{ name: 'Pyroblast', delta: -2 }] });
});

test('the Base list is compared with its own link, and a base with no commander still ignores the sideboard', () => {
	const p = prism();
	const copy = baseListCopy(p, p.splitGroups[0]);
	assert.equal(copy.sourceUrl, BASE_LINK);
	assert.equal(copy.name, 'Ruka Base list');
	assert.deepEqual(deckExport(copy, [commander('Ruka'), card('Forest', 10), card('Opt'), card('Shock')], 'moxfield').changes,
		{ ...none, deck: [{ name: 'Forest', delta: 2 }, { name: 'Shock', delta: -1 }] });

	p.splitGroups[0].baseList.cards.shift(); // each cartridge brings its own commander
	assert.deepEqual(deckExport(baseListCopy(p, p.splitGroups[0]),
		[card('Forest', 12), card('Opt'), card('Pyroblast', 1, { isSideboard: true })], 'moxfield').changes, none);
});

test('with no link, each gives its full list of only its own cards', async () => {
	const p = prism();
	p.decks[0].sourceUrl = null;
	delete p.splitGroups[0].baseList.sourceUrl;
	const own = await exportDeck(slivers(p), 'moxfield');
	assert.equal(own.changes, null);
	assert.equal(own.fullList, '2 Forest\n1 Shock');
	const shared = await exportDeck(baseListCopy(p, p.splitGroups[0]), 'archidekt');
	assert.equal(shared.fullList, '1x Ruka [Commander]\n12x Forest\n1x Opt');
});

test('an ordinary deck is copied as it is', () => {
	const p = prism();
	assert.equal(cartridgeCopy(p, p.decks[2]), p.decks[2]);
});

test('after an apply, the lists offered are the ones that changed', () => {
	const offered = (change, id = 'A') => {
		const after = prism();
		change(after);
		return changedCopies(prism(), after, id).map((c) => c.name);
	};
	const swap = (cards, out, incoming) => { cards.find((c) => c.name === out).name = incoming; };
	const swapBase = (p) => {
		swap(p.splitGroups[0].baseList.cards, 'Opt', 'Ponder');
		for (const d of p.decks.slice(0, 2)) swap(d.cards, 'Opt', 'Ponder');
	};
	const swapOwn = (p) => swap(p.decks[0].cards, 'Shock', 'Duress');
	assert.deepEqual(offered(swapBase), ['Ruka Base list']);
	assert.deepEqual(offered(swapOwn), ['Slivers']);
	assert.deepEqual(offered((p) => { swapBase(p); swapOwn(p); }), ['Ruka Base list', 'Slivers']);
	assert.deepEqual(offered(() => {}), ['Slivers']); // swaps that cancel out
	assert.deepEqual(offered((p) => swap(p.decks[2].cards, 'Opt', 'Ponder'), 'C'), ['Alone']);
});
