// #513, #597: with save_prism_decks missing (schema not run), a save falls back
// to separate writes of decks, cards and split groups. Its own file: the
// fallback, once taken, holds for the rest of the process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { on, account, missingRpcs, cloudRow } from './helpers/two-devices.mjs';

const { ensureAuthReady } = await import('../js/modules/auth.js');
const S = await import('../js/modules/storage.js');
const P = await import('../js/modules/processor.js');

await ensureAuthReady();

const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
const card = (name) => ({ name, quantity: 1, isCommander: false, isBasicLand: false });
const alpha = () => S.getCurrentPrism().decks.find((d) => d.name === 'Alpha');

test('without the RPC, a card edit still reaches the other device', async () => {
	missingRpcs.add('save_prism_decks');
	await on('A', T(0), async () => {
		const p = P.addDeckToPrism(P.createPrism('Shared'), P.createDeck({
			name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [card('Sol Ring')],
		}));
		S.savePrism(p);
		S.setCurrentPrism(p.id);
		await S.forceSyncCurrentPrism();
	});
	await on('B', T(1), S.syncWithSupabase);
	await on('A', T(10), () => S.savePrism(P.updateDeckInPrism(S.getCurrentPrism(), alpha().id, { cards: [card('Sol Ring'), card('Alpha New')] })));
	await on('A', T(11), S.forceSyncCurrentPrism);
	await on('B', T(12), S.syncWithSupabase);

	await on('B', T(13), () => assert.deepEqual(alpha().cards.map((c) => c.name).sort(), ['Alpha New', 'Sol Ring']));
});

test('without the RPC, a split, a new deck and a deleted deck still reach the other device', async () => {
	await on('A', T(20), () => {
		let p = P.splitDeck(S.getCurrentPrism(), alpha().id, 2);
		for (const name of ['Beta', 'Gamma']) {
			p = P.addDeckToPrism(p, P.createDeck({ name, bracket: 3, color: '#00FF00', stripePosition: P.getNextStripePosition(p), cards: [card(`${name} Card`)] }));
		}
		S.savePrism(p);
	});
	await on('A', T(21), S.forceSyncCurrentPrism);
	await on('A', T(22), () => S.savePrism(P.removeDeckFromPrism(S.getCurrentPrism(), S.getCurrentPrism().decks.find((d) => d.name === 'Gamma').id)));
	await on('A', T(23), S.forceSyncCurrentPrism);
	await on('B', T(24), S.syncWithSupabase);

	await on('B', T(25), () => {
		const p = S.getCurrentPrism();
		assert.deepEqual(p.decks.map((d) => `${d.name}: ${d.cards.map((c) => c.name).sort()}`).sort(),
			['Alpha (1): Alpha New,Sol Ring', 'Alpha (2): Alpha New,Sol Ring', 'Beta: Beta Card']);
		assert.deepEqual(p.splitGroups.map((g) => g.childDeckIds.length), [2]);
		assert.equal(cloudRow(p.id).decks.length, 3);
	});
});

test('without the RPC, a page that has not heard of a Lapse changes nothing in the cloud', async (t) => {
	t.mock.method(console, 'error', () => {});
	const cloud = () => cloudRow(S.getCurrentPrism().id);
	const before = await on('A', T(30), async () => { await S.syncWithSupabase(); return cloud(); });
	account.lapsed = true;
	const beta = (p) => p.decks.find((d) => d.name === 'Beta').id;
	await on('A', T(31), async () => {
		S.savePrism(P.updateDeckInPrism(S.getCurrentPrism(), beta(S.getCurrentPrism()), { cards: [card('Lapsed')] }));
		await S.forceSyncCurrentPrism();
		assert.deepEqual(cloud(), before, 'an edit went up');
		const noDecks = { ...S.getCurrentPrism(), decks: [], splitGroups: [], updatedAt: T(32) };
		S.savePrism(noDecks);
		await S.forceSyncCurrentPrism();
		assert.deepEqual(cloud(), before, 'a delete went up');
	});
	account.lapsed = false;
	await on('A', T(33), async () => { await S.forceSyncCurrentPrism(); assert.deepEqual(cloud().decks, [], 'a Member again, and it goes up'); });
});
