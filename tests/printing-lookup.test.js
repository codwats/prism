// Scryfall requests for card printings (#624). Response shapes were taken from
// the live API on 2026-12-29.
import test from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
	clear: () => store.clear(),
};
globalThis.setTimeout = ((real) => (fn) => real(fn, 0))(globalThis.setTimeout); // no 500 ms spacing

const urls = [];
let answer;
globalThis.fetch = async (url) => {
	urls.push(decodeURIComponent(String(url).replace('https://api.scryfall.com', '')));
	const body = answer(urls.at(-1));
	return body ? { ok: true, status: 200, json: async () => body } : { ok: false, status: 404, json: async () => ({}) };
};
const { fetchCard, searchPrintings } = await import('../js/modules/scryfall.js');
const { rowImageName } = await import('../js/core/utils.js');

const image = (name, id) => ({ name, image_uris: { normal: `https://img/${id}.jpg` } });
const row = (name, printingKey) => ({ name, ...(printingKey ? { printingKey } : {}) });
const reset = (fn) => { urls.length = 0; answer = fn; };

test('a card with a printing is fetched by set and number, and never answers for the plain name', async () => {
	reset((url) => (url === '/cards/c21/263' ? image('Sol Ring', 'c21') : url.startsWith('/cards/named?exact=Sol Ring') ? image('Sol Ring', 'default') : null));
	assert.equal((await fetchCard(rowImageName(row('Sol Ring', 'c21/263/foil')))).image_uri, 'https://img/c21.jpg');
	assert.equal((await fetchCard(rowImageName(row('Sol Ring', 'c21/263')))).image_uri, 'https://img/c21.jpg');
	assert.equal(urls.length, 1, 'foil and plain share one image');
	assert.equal((await fetchCard(rowImageName(row('Sol Ring')))).image_uri, 'https://img/default.jpg');
});

test('a printing Scryfall does not know, or that is another card, shows the default art', async () => {
	reset((url) => (url === '/cards/xxx/1' ? null : url === '/cards/m21/1' ? image('Ugin, the Spirit Dragon', 'ugin') : url.includes('exact=Opt') ? image('Opt', 'opt') : null));
	assert.equal((await fetchCard(rowImageName(row('Opt', 'xxx/1')))).image_uri, 'https://img/opt.jpg');
	assert.equal((await fetchCard(rowImageName(row('Opt', 'm21/1')))).image_uri, 'https://img/opt.jpg');
});

test('a double-faced card matches its printing by the front face', async () => {
	const name = 'Delver of Secrets // Insectile Aberration';
	reset((url) => (url === '/cards/inr/457' ? { name, card_faces: [{ image_uris: { normal: 'https://img/front.jpg' } }] } : null));
	assert.equal((await fetchCard(rowImageName(row(name, 'inr/457')))).image_uri, 'https://img/front.jpg');
});

test('the picker lists paper printings newest first, page by page, with the finishes each comes in', async () => {
	const print = (set, number, finishes) => ({ name: 'Forest', set, collector_number: number, set_name: `Set ${set}`, released_at: '2026-01-01', finishes, image_uris: { small: `https://img/${set}.jpg` } });
	reset((url) => (url.includes('&page=1')
		? { has_more: true, data: [print('new', '1', ['nonfoil', 'foil']), print('mid', '2', ['foil'])] }
		: { has_more: false, data: [print('old', '3', ['nonfoil'])] }));
	const pages = [];
	for await (const page of searchPrintings('Forest')) pages.push(page);
	assert.deepEqual(pages.map((p) => p.map((c) => [c.set, c.finishes])), [[['new', ['nonfoil', 'foil']], ['mid', ['foil']]], [['old', ['nonfoil']]]]);
	assert.equal(pages[0][0].image, 'https://img/new.jpg');
	assert.match(urls[0], /q=!"Forest" game:paper .*&unique=prints&include_extras=true&order=released&dir=desc&page=1/);
});

test('the picker leaves out a card that only has the name on its back face', async () => {
	const print = (name, set) => ({ name, set, collector_number: '1', set_name: set, released_at: '2026-01-01', finishes: ['nonfoil'] });
	reset(() => ({ has_more: false, data: [print('Emeritus of Conflict // Lightning Bolt', 'sos'), print('Lightning Bolt', 'clu')] }));
	const pages = [];
	for await (const page of searchPrintings('Lightning Bolt')) pages.push(page.map((p) => p.set));
	assert.deepEqual(pages, [['clu']]);
});

test('the picker search survives quotes in a name, and a name with no printings', async () => {
	reset(() => null);
	const pages = [];
	for await (const page of searchPrintings('Kongming, "Sleeping Dragon"')) pages.push(page);
	assert.deepEqual(pages, []);
	assert.match(urls[0], /q=!"Kongming, Sleeping Dragon" game:paper/);
});
