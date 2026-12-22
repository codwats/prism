// Card data for the surplus search (#514): several thousand cards, 75 per
// request on Scryfall's shared 2-per-second chain, kept between visits.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1 });

// Scryfall, as probed on 2026-12-21: name identifiers match any case and
// without accents, on a face name; the answer carries the printed name.
const CARDS = {
	'sol ring': { name: 'Sol Ring', type_line: 'Artifact', mana_cost: '{1}', cmc: 1, color_identity: [], oracle_text: '{T}: Add {C}{C}.' },
	ice: { name: 'Fire // Ice', type_line: 'Instant // Instant', mana_cost: '{1}{R} // {1}{U}', cmc: 4, color_identity: ['R', 'U'], card_faces: [{ mana_cost: '{1}{R}', oracle_text: 'Fire deals 2 damage.' }, { mana_cost: '{1}{U}', oracle_text: 'Tap target permanent.\nDraw a card.' }] },
	fire: { name: 'Fire // Ice', type_line: 'Instant // Instant', mana_cost: '{1}{R} // {1}{U}', cmc: 4, color_identity: ['R', 'U'], card_faces: [{ mana_cost: '{1}{R}', oracle_text: 'Fire deals 2 damage.' }, { mana_cost: '{1}{U}', oracle_text: 'Tap target permanent.\nDraw a card.' }] },
	'jotun grunt': { name: 'Jötun Grunt', type_line: 'Creature — Giant Soldier', mana_cost: '{1}{W}', cmc: 2, color_identity: ['W'], oracle_text: 'Cumulative upkeep' },
};
const requests = [];
let failing = false;
globalThis.fetch = async (url, { body }) => {
	const { identifiers } = JSON.parse(body);
	requests.push({ at: Date.now(), names: identifiers.map((i) => i.name) });
	if (failing) return new Response('{}', { status: 500 });
	const find = (name) => CARDS[name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase()]
		|| (/^card \d+$/.test(name) && { name: name.replace('card', 'Card'), type_line: 'Land', cmc: 0, color_identity: [], oracle_text: '' });
	return Response.json({ data: identifiers.map((i) => find(i.name)).filter(Boolean), not_found: identifiers.filter((i) => !find(i.name)) });
};

// IndexedDB's stand-in: what one visit writes, the next reads.
function memoryStore() {
	const saved = new Map();
	return { read: async () => [...saved], write: async (entries) => { for (const [k, v] of entries) saved.set(k, v); } };
}
// A fresh page: its own module, and no memory of the last one.
let visit = 0;
const page = () => import(`../js/modules/card-details.js?visit=${visit++}`);
// Lets the 500 ms chain run until `promise` settles.
async function settle(promise) {
	let done = false;
	promise.then(() => { done = true; }, () => { done = true; });
	while (!done) {
		await new Promise((resolve) => setImmediate(resolve));
		mock.timers.tick(100);
	}
	return promise;
}

test('details come back under the name a deck or list has, however it is written', async () => {
	const { loadCardDetails, cardDetails } = await page();
	await settle(loadCardDetails(() => ['Sol Ring (C21) 263', 'fire // ice', 'Jotun Grunt', 'Ice', 'No Such Card'], () => {}, memoryStore()));
	assert.deepEqual(cardDetails('sol ring'), { name: 'Sol Ring', text: '{T}: Add {C}{C}.', colorIdentity: [], typeLine: 'Artifact', manaCost: '{1}', cmc: 1 });
	assert.equal(cardDetails('Fire // Ice').text, 'Fire deals 2 damage.\nTap target permanent.\nDraw a card.');
	assert.equal(cardDetails('Ice')?.name, 'Fire // Ice', 'a back face alone');
	assert.equal(cardDetails('Jotun Grunt').name, 'Jötun Grunt');
	assert.equal(cardDetails('No Such Card'), null, 'asked and unknown');
	assert.equal(cardDetails('Opt'), undefined, 'never asked');
});

test('several thousand cards load 75 at a time, no faster than Scryfall allows, reporting as they land', async () => {
	const { loadCardDetails, cardDetails } = await page();
	requests.length = 0;
	const names = Array.from({ length: 3000 }, (_, i) => `Card ${i}`);
	const loaded = [];
	await settle(loadCardDetails(() => names, () => loaded.push(names.filter((n) => cardDetails(n)).length), memoryStore()));
	assert.equal(requests.length, 40);
	for (let i = 1; i < requests.length; i++) assert.ok(requests[i].at - requests[i - 1].at >= 500);
	assert.deepEqual(loaded.slice(0, 4), [0, 75, 150, 225], 'first what was kept, then each batch');
	assert.equal(loaded.at(-1), 3000);
});

test('the next visit asks only for what is new, and a load cut short goes on where it stopped', async () => {
	const store = memoryStore();
	const names = Array.from({ length: 150 }, (_, i) => `Card ${i}`);
	const first = await page();
	await assert.rejects(settle(first.loadCardDetails(() => names, () => { failing = requests.length > 0; }, (requests.length = 0, store))), /Scryfall/);
	failing = false;
	requests.length = 0;
	const second = await page();
	await settle(second.loadCardDetails(() => [...names, 'Sol Ring'], () => {}, store));
	assert.deepEqual(requests.map((r) => r.names.length), [75, 1]);
	assert.ok(names.every((n) => second.cardDetails(n)));
	requests.length = 0;
	const third = await page();
	await settle(third.loadCardDetails(() => names, () => {}, store));
	assert.equal(requests.length, 0);
});

test('details older than 30 days are asked for again, after the new cards; what is here stays when that fails', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const DAY = 24 * 60 * 60 * 1000;
	const store = memoryStore();
	const visitWith = async (names) => {
		const { loadCardDetails, cardDetails } = await page();
		requests.length = 0;
		await settle(loadCardDetails(() => names, () => {}, store));
		return { asked: requests.map((r) => r.names), text: cardDetails('Sol Ring').text };
	};
	const printed = CARDS['sol ring'];
	await visitWith(['Sol Ring', 'Card 1']);
	CARDS['sol ring'] = { ...printed, oracle_text: 'New wording.' };
	try {
		mock.timers.tick(29 * DAY);
		assert.deepEqual(await visitWith(['Sol Ring', 'Card 1']), { asked: [], text: printed.oracle_text });
		mock.timers.tick(DAY);
		failing = true;
		assert.deepEqual(await visitWith(['Sol Ring', 'Card 1']), { asked: [['sol ring', 'card 1']], text: printed.oracle_text });
		failing = false;
		assert.deepEqual(await visitWith(['Sol Ring', 'Card 1', 'Card 2']), { asked: [['card 2'], ['sol ring', 'card 1']], text: 'New wording.' });
		assert.deepEqual(await visitWith(['Sol Ring', 'Card 1']), { asked: [], text: 'New wording.' });
		mock.timers.tick(31 * DAY);
		delete CARDS['sol ring'];
		assert.deepEqual(await visitWith(['Sol Ring']), { asked: [['sol ring']], text: 'New wording.' }, 'no longer found');
		assert.deepEqual(await visitWith(['Sol Ring']), { asked: [], text: 'New wording.' });
	} finally {
		failing = false;
		CARDS['sol ring'] = printed;
	}
});

test('cards added while a load runs join it', async () => {
	const { loadCardDetails, cardDetails } = await page();
	const names = ['Card 1'];
	await settle(loadCardDetails(() => names, () => { if (cardDetails('Card 1') && names.length === 1) names.push('Sol Ring'); }, memoryStore()));
	assert.ok(cardDetails('Sol Ring'));
});

test('a browser without IndexedDB still loads card data, for this visit', async (t) => {
	t.mock.method(console, 'warn', () => {});
	const { loadCardDetails, cardDetails } = await page();
	await settle(loadCardDetails(() => ['Sol Ring'], () => {})); // Node has no indexedDB
	assert.ok(cardDetails('Sol Ring'));
});
