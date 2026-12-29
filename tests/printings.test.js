// Card printings (#624): what each import source records.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
	clear: () => store.clear(),
};

const { parseDecklist } = await import('../js/modules/parser.js');
const { transformMoxfieldDeck, toDecklistText } = await import('../js/modules/moxfield.js');
const { transformArchidektDeck } = await import('../js/modules/archidekt.js');
const { transformDeckCheckDeck } = await import('../js/modules/deckcheck.js');
const { cubeToPacks, packsToPrismJson } = await import('../js/modules/cubecobra.js');
const { readDeckPage } = await import('../netlify/edge-functions/lib/commandertemplate-page.js');

const printings = (cards) => Object.fromEntries(cards.map((c) => [c.name, c.printing?.key]));
const parsed = (text, options) => printings(parseDecklist(text, options).cards);

test('pasted text records set code, collector number and foil', () => {
	assert.deepEqual(parsed([
		'1 Sol Ring (C21) 263', '1 Mind Stone (WOC) 146 *F*', '1 Opt (STA) 19 *E*',
		'1 Ponder (PLST) C21-263', '1 Brainstorm (SLD) 1560★', '1 Counterspell (SLD) 99Φ',
		'1 Shock (M21)', '1 Duress', '1 B.F.M. (Big Furry Monster)',
	].join('\n')), {
		'Sol Ring': 'c21/263', 'Mind Stone': 'woc/146/foil', Opt: 'sta/19/etched',
		Ponder: 'plst/C21-263', Brainstorm: 'sld/1560★', Counterspell: 'sld/99Φ',
		Shock: undefined, Duress: undefined, 'B.F.M. (Big Furry Monster)': undefined,
	});
});

test('a list with several printings of a card records the one with the most copies', () => {
	assert.deepEqual(parsed('2 Forest (ZNR) 384\n3 Forest (UNF) 239\n2 Forest (ZNR) 385\n2 Forest (ZNR) 384'), { Forest: 'znr/384' });
	// The sideboard's copies count: one printing per card per deck.
	const { cards } = parseDecklist('1 Duress (M21) 96\n\nSideboard\n2 Duress (XLN) 105', { keepSideboard: true });
	assert.deepEqual(cards.map((c) => c.printing.key), ['xln/105', 'xln/105']);
});

test('a URL import keeps the printing through the decklist box', () => {
	const throughBox = (deck) => parsed(toDecklistText(deck), { keepSideboard: true });

	const mox = (name, set, cn, finish, quantity = 1) => ({ quantity, finish, isFoil: finish === 'foil', card: { name, set, cn } });
	assert.deepEqual(throughBox(transformMoxfieldDeck({ boards: {
		commanders: { cards: { a: mox('Atraxa, Praetors\' Voice', '2x2', '190', 'etched') } },
		mainboard: { cards: { b: mox('Sol Ring', 'c21', '263', 'nonFoil'), c: mox('Opt', 'sta', '19', 'foil') } },
	} })), { 'Atraxa, Praetors\' Voice': '2x2/190/etched', 'Sol Ring': 'c21/263', Opt: 'sta/19/foil' });

	const arch = (name, editioncode, collectorNumber, modifier, quantity) =>
		({ quantity, modifier, categories: ['Land'], card: { collectorNumber, edition: { editioncode }, oracleCard: { name } } });
	assert.deepEqual(throughBox(transformArchidektDeck({ id: 1, cards: [
		arch('Forest', 'znr', '384', 'Normal', 1), arch('Forest', 'unf', '239', 'Foil', 4),
	] })), { Forest: 'unf/239/foil' });

	const dc = (name, setCode, collectorNumber, finish) => ({ quantity: 1, finish, card: { name, setCode, collectorNumber, typeLine: '' } });
	assert.deepEqual(throughBox(transformDeckCheckDeck({ boards: {
		mainboard: { cards: { a: dc('Sol Ring', 'c21', '263', 'foil') } }, sideboard: { cards: { b: dc('Duress', 'm21', '96', 'nonFoil') } },
	} })), { 'Sol Ring': 'c21/263/foil', Duress: 'm21/96' });
});

test('a cube pack records the printing most of its copies are', () => {
	const row = (collector_number, finish) => ({ tags: ['Pack'], finish, details: { name: 'Forest', set: 'znr', collector_number } });
	const { packs } = cubeToPacks({ cards: { mainboard: [row('1', 'Non-foil'), row('2', 'Foil'), row('2', 'Foil')] } }, ['Pack']);
	assert.deepEqual(printings(packsToPrismJson('Cube', packs).decks[0].cards), { Forest: 'znr/2/foil' });
});

test('a Commander Template page gives each card its printing, without a finish', () => {
	const card = (name, set, collector_number) => ({ name, set, collector_number, type_line: 'Artifact' });
	const deck = { id: '00000000-0000-4000-8000-000000000000', name: 'D', mainCount: 4,
		selectedCommanders: [card('Boss', 'c21', '1')],
		deckInstances: [card('Rock', 'c21', '2'), card('Rock', 'c21', '3'), card('Rock', 'c21', '3')].map((cardData) => ({ cardData })) };
	const html = `<script>self.__next_f.push(${JSON.stringify([1, `x"deck":${JSON.stringify(deck)}`])})</script>`;
	assert.deepEqual(parsed(toDecklistText(readDeckPage(html))), { Boss: 'c21/1', Rock: 'c21/3' });
});
