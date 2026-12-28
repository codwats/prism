// #513: with replace_deck_cards missing (schema not run), card sync falls back
// to DELETE + INSERT and stamps the deck in a separate upsert. Its own file:
// the fallback, once taken, holds for the rest of the process.
import test from 'node:test';
import assert from 'node:assert/strict';
import { on, missingRpcs } from './helpers/two-devices.mjs';

const { ensureAuthReady } = await import('../js/modules/auth.js');
const S = await import('../js/modules/storage.js');
const P = await import('../js/modules/processor.js');

await ensureAuthReady();

const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
const card = (name) => ({ name, quantity: 1, isCommander: false, isBasicLand: false });
const alpha = () => S.getCurrentPrism().decks.find((d) => d.name === 'Alpha');

test('without the RPC, a card edit still reaches the other device', async () => {
	missingRpcs.add('replace_deck_cards');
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
