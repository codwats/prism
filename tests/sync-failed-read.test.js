// #563: a cloud read that fails is not "no cloud copy". The device says so,
// writes nothing over the cloud, and syncs its edits once reads work again.
// Own file: the failed-load state lives in storage.js, shared by both devices.
import test from 'node:test';
import assert from 'node:assert/strict';
import { on, reset, cloudRow, failReads, deleteCloudAccount, account } from './helpers/two-devices.mjs';

const { ensureAuthReady } = await import('../js/modules/auth.js');
const S = await import('../js/modules/storage.js');
const P = await import('../js/modules/processor.js');

await ensureAuthReady();

const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
const card = (name) => ({ name, quantity: 1, isCommander: false, isBasicLand: false });
const sync = () => S.forceSyncCurrentPrism();
const load = () => S.syncWithSupabase();
const prism = () => S.getCurrentPrism();
const deck = (p, name) => p.decks.find((d) => d.name === name);
const cardNames = (d) => d.cards.map((c) => c.name).sort();
const flush = () => new Promise((resolve) => setImmediate(resolve));
const cloudCards = (id, name) => cloudRow(id).decks.find((d) => d.name === name).deck_cards.map((c) => c.card_name).sort();

function editCards(name, cards) {
	const p = prism();
	S.savePrism(P.updateDeckInPrism(p, deck(p, name).id, { cards }));
}

// A and B both hold the synced PRISM; then B edits Alpha and syncs it.
async function seed() {
	reset();
	await on('A', T(0), async () => {
		let p = P.createPrism('Shared');
		p = P.addDeckToPrism(p, P.createDeck({ name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [card('Sol Ring'), card('Alpha Card')] }));
		p = P.addDeckToPrism(p, P.createDeck({ name: 'Beta', bracket: 3, color: '#00FF00', stripePosition: 2, cards: [card('Sol Ring'), card('Beta Card')] }));
		S.savePrism(p);
		S.setCurrentPrism(p.id);
		await sync();
	});
	await on('B', T(1), load);
	await on('B', T(2), () => editCards('Alpha', [card('Sol Ring'), card('Alpha B')]));
	await on('B', T(3), sync);
	return prism().id;
}

function statusesOf(fn) {
	const statuses = [];
	const stop = S.onSyncStatusChange((status) => statuses.push(status));
	return Promise.resolve(fn()).then(() => { stop(); return statuses; });
}

test('a failed read during a save uploads nothing, says so, and the edit syncs once reads work', async () => {
	const id = await seed();
	await on('A', T(5), () => editCards('Beta', [card('Sol Ring'), card('Beta A')]));
	const before = await on('A', T(5), () => S.getLastCloudSyncDate(id));

	failReads.on = true;
	const statuses = await on('A', T(6), () => statusesOf(sync));
	assert.equal(statuses.at(-1), 'failed', 'A did not say its sync failed');
	assert.deepEqual(cloudCards(id, 'Alpha'), ['Alpha B', 'Sol Ring'], 'A wrote its stale Alpha over B\'s');
	assert.deepEqual(cloudCards(id, 'Beta'), ['Beta Card', 'Sol Ring'], 'A uploaded without reading the cloud');
	assert.equal(await on('A', T(6), () => S.getLastCloudSyncDate(id)), before, 'A recorded a baseline for a sync that failed');

	failReads.on = false;
	await on('A', T(8), sync);
	assert.deepEqual(cloudCards(id, 'Alpha'), ['Alpha B', 'Sol Ring'], 'Alpha in the cloud');
	assert.deepEqual(cloudCards(id, 'Beta'), ['Beta A', 'Sol Ring'], 'A\'s Beta edit never reached the cloud');
	await on('A', T(9), () => assert.deepEqual(cardNames(deck(prism(), 'Alpha')), ['Alpha B', 'Sol Ring'], 'A did not take B\'s Alpha'));
});

test('a failed read on load uploads, deletes and records nothing, says so, and syncs once reads work', async () => {
	const id = await seed();
	const otherId = await on('A', T(4), async () => {
		const p = P.addDeckToPrism(P.createPrism('Other'), P.createDeck({ name: 'Gamma', bracket: 3, color: '#0000FF', stripePosition: 1, cards: [card('Gamma Card')] }));
		S.savePrism(p);
		S.setCurrentPrism(p.id);
		await sync();
		S.setCurrentPrism(id);
		return p.id;
	});
	assert.ok(cloudRow(otherId), 'a PRISM with no cloud copy did not upload');
	const before = await on('A', T(4), () => S.getLastCloudSyncDate(id));

	failReads.on = true;
	const statuses = await on('A', T(5), () => statusesOf(load));
	assert.equal(statuses.at(-1), 'failed', 'A did not say its load failed');
	assert.equal(S.isCloudLoadFailed(), true, 'the failed load left no state for a page that listens later');
	await on('A', T(6), async () => {
		editCards('Beta', [card('Sol Ring'), card('Beta A')]);
		S.deletePrism(otherId);
		await sync();
	});
	await flush();
	assert.deepEqual(cloudCards(id, 'Beta'), ['Beta Card', 'Sol Ring'], 'A uploaded after a failed load');
	assert.ok(cloudRow(otherId), 'A deleted a cloud PRISM after a failed load');
	assert.equal(await on('A', T(6), () => S.getLastCloudSyncDate(id)), before, 'A recorded a baseline after a failed load');

	failReads.on = false;
	await on('A', T(8), load);
	assert.equal(S.isCloudLoadFailed(), false, 'a load that worked still reads as failed');
	assert.deepEqual(cloudCards(id, 'Alpha'), ['Alpha B', 'Sol Ring'], 'Alpha in the cloud');
	assert.deepEqual(cloudCards(id, 'Beta'), ['Beta A', 'Sol Ring'], 'A\'s Beta edit never reached the cloud');
	assert.equal(cloudRow(otherId), null, 'A\'s delete never reached the cloud');
	await on('A', T(9), () => assert.deepEqual(cardNames(deck(prism(), 'Alpha')), ['Alpha B', 'Sol Ring'], 'A did not take B\'s Alpha'));
});

test('a load that cannot confirm an empty cloud is a failed load, so nothing goes up', async () => {
	const id = await seed();
	deleteCloudAccount(); // the cloud reads empty and getUser fails
	const statuses = await on('A', T(5), () => statusesOf(load));
	assert.equal(statuses.at(-1), 'failed', 'A did not say its load failed');
	await on('A', T(6), async () => {
		editCards('Beta', [card('Sol Ring'), card('Beta A')]);
		await sync();
	});
	assert.equal(cloudRow(id), null, 'A uploaded after a load that merged nothing');

	account.deleted = false;
	await on('A', T(8), load);
	assert.equal(S.isCloudLoadFailed(), false, 'a load that worked still reads as failed');
});
