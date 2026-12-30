// fetchCard shares one request between concurrent lookups of a card name
// (#571: every variant row of one commander used to queue its own).
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/scryfall-timers.mjs';

const store = new Map();
globalThis.localStorage = {
	getItem: (k) => (store.has(k) ? store.get(k) : null),
	setItem: (k, v) => store.set(k, String(v)),
	removeItem: (k) => store.delete(k),
	clear: () => store.clear(),
};

const requests = [];
const known = new Set(['Sol Ring']);
globalThis.fetch = async (url) => {
	requests.push(String(url));
	const name = decodeURIComponent(String(url).split('=')[1]).trim();
	const hit = [...known].find((k) => k.toLowerCase() === name.toLowerCase());
	if (!hit) return { ok: false, status: 404, json: async () => ({}) };
	return { ok: true, status: 200, json: async () => ({ name: hit, image_uris: { normal: `https://img/${hit}.jpg` } }) };
};

const { fetchCard } = await import('../js/modules/scryfall.js');

test('lookups of one uncached card, in any casing, share a single request and result', async () => {
	store.clear();
	requests.length = 0;
	const [a, b] = await Promise.all([fetchCard('Sol Ring'), fetchCard(' sol ring')]);
	assert.equal(a, b, 'the same result object');
	assert.equal(a.image_uri, 'https://img/Sol Ring.jpg');
	assert.equal(requests.length, 1);
});

test('a failed lookup is not kept, so the next call tries again', async () => {
	store.clear();
	requests.length = 0;
	await assert.rejects(fetchCard('Black Lotus'), /Card not found/);
	const failed = requests.length; // exact, then fuzzy
	known.add('Black Lotus');
	assert.equal((await fetchCard('Black Lotus')).name, 'Black Lotus');
	assert.ok(requests.length > failed, 'a new request, not the settled failure');
});
