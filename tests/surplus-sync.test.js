// #514: the surplus list between a Member's devices, through the real page-load
// sync and debounce, against the two-device harness's in-memory cloud.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { on, reset, account, signInAs, switchedElsewhere, useToken, deleteCloudAccount, surplusTable, surplusUploads, afterSurplusRead, cloudSurplus, cloudRow } from './helpers/two-devices.mjs';

const { ensureAuthReady, deleteAccount } = await import('../js/modules/auth.js');
const S = await import('../js/modules/storage.js');
const L = await import('../js/modules/surplus.js');
const { createPrism } = await import('../js/modules/processor.js');
const { clearEntitlementCache } = await import('../js/modules/billing.js');

await ensureAuthReady();

const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
const load = () => S.syncWithSupabase();
const list = () => L.surplusCards().map(({ name, quantity }) => `${quantity} ${name}`).sort();
const others = () => L.otherSurplus().map(({ name, quantity }) => `${quantity} ${name}`).sort();
const flush = () => new Promise((resolve) => setImmediate(resolve));
// The page's edits: change the list, then queue its sync and let the debounce run.
async function edit(change, cards) {
	change(cards.map((line) => ({ name: line.replace(/^\d+ /, ''), quantity: parseInt(line, 10) })));
	S.queueSurplusSync();
	mock.timers.tick(2000);
	await flush();
}
const add = (...cards) => edit(L.addSurplus, cards);
const set = (...cards) => edit(L.setSurplus, cards);
// Takes effect at the next load, as on a new page.
function setLapsed(lapsed) {
	account.lapsed = lapsed;
	clearEntitlementCache();
}
async function start(...cards) {
	reset();
	setLapsed(false);
	await on('A', T(0), async () => { await signInAs('u1'); await flush(); await add(...cards); });
	await on('B', T(1), load);
}

test('a list made on one device arrives on the other, changes and removals after it too', async () => {
	await start('2 Sol Ring', '1 Opt');
	await on('B', T(2), () => assert.deepEqual(list(), ['1 Opt', '2 Sol Ring']));
	await on('B', T(3), () => set('0 Opt', '5 Sol Ring'));
	await on('A', T(4), load);
	await on('A', T(5), async () => {
		assert.deepEqual(list(), ['5 Sol Ring']);
		await load();
		assert.deepEqual(list(), ['5 Sol Ring'], 'the removed card stays off');
	});
	assert.deepEqual(cloudSurplus('u1'), ['0 Opt', '5 Sol Ring']);
});

test('both devices change the list without a sync between them: every card keeps its newest change', async () => {
	await start('2 Sol Ring', '1 Opt', '1 Shock');
	await on('A', T(10), () => set('0 Opt', '3 Sol Ring', '1 Ponder'));
	// B has not loaded since: its upload goes over A's rows.
	await on('B', T(9), () => set('9 Opt', '1 Duress'));
	await on('B', T(11), () => set('0 Shock'));
	await on('A', T(20), load);
	await on('B', T(21), load);
	for (const device of ['A', 'B']) {
		await on(device, T(22), () => assert.deepEqual(list(), ['1 Duress', '1 Ponder', '3 Sol Ring'], `on ${device}`));
	}
});

test('a change made while the cloud list is being read is kept and goes up', async () => {
	await start('2 Sol Ring');
	await on('B', T(10), async () => {
		afterSurplusRead.fn = () => L.setSurplus([{ name: 'Sol Ring', quantity: 7 }]);
		await load();
	});
	await on('B', T(11), () => assert.deepEqual(list(), ['7 Sol Ring']));
	assert.deepEqual(cloudSurplus('u1'), ['7 Sol Ring']);
});

test('a list longer than one API page arrives whole, and only what changed goes up', async () => {
	await start(...Array.from({ length: 2500 }, (_, i) => `1 Card ${i}`));
	assert.deepEqual(surplusUploads.map((rows) => rows.length), [1000, 1000, 500]);
	surplusUploads.length = 0;
	await on('B', T(2), async () => {
		assert.equal(list().length, 2500);
		await load();
		assert.deepEqual(surplusUploads, []);
		await set('4 Card 7');
	});
	assert.deepEqual(surplusUploads.map((rows) => rows.map((r) => `${r.quantity} ${r.card_key}`)), [['4 card 7']]);
});

for (const fault of ['missing', 'hangs', 'refuses']) {
	test(`with surplus_cards ${fault}: PRISMs sync, the list stays here, and it goes up once the table works`, async () => {
		reset();
		setLapsed(false);
		await on('A', T(0), () => signInAs('u1'));
		surplusTable.fault = fault;
		const statuses = [];
		const stop = S.onSyncStatusChange((status) => statuses.push(status));
		let id;
		await on('A', T(1), async () => {
			await load();
			await add('2 Sol Ring');
			const p = createPrism('Mine');
			S.savePrism(p);
			S.setCurrentPrism(p.id);
			await S.forceSyncCurrentPrism();
			id = p.id;
		});
		stop?.();
		assert.deepEqual(statuses, ['syncing', 'synced']);
		assert.equal(S.isCloudLoadFailed(), false);
		assert.ok(cloudRow(id));
		await on('A', T(2), () => assert.deepEqual(list(), ['2 Sol Ring']));
		surplusTable.fault = null;
		await on('A', T(3), load);
		assert.deepEqual(cloudSurplus('u1'), ['2 Sol Ring']);
	});
}

test('a Lapse pauses only the uploads: the list still arrives, still changes here, and goes up on rejoining', async () => {
	await start('2 Sol Ring');
	await on('A', T(5), () => add('1 Opt'));
	setLapsed(true);
	await on('B', T(10), load);
	await on('B', T(11), async () => {
		assert.deepEqual(list(), ['1 Opt', '2 Sol Ring']);
		await set('0 Opt', '1 Shock');
		assert.deepEqual(list(), ['1 Shock', '2 Sol Ring']);
	});
	assert.deepEqual(cloudSurplus('u1'), ['1 Opt', '2 Sol Ring']);
	setLapsed(false);
	await on('B', T(20), load);
	assert.deepEqual(cloudSurplus('u1'), ['0 Opt', '1 Shock', '2 Sol Ring']);
});

test('another account signing in on this browser neither shows, uploads nor loses the first one\'s list', async () => {
	await start('2 Sol Ring');
	await on('A', T(10), async () => {
		L.setSurplus([{ name: 'Opt', quantity: 1 }]); // not synced yet
		await signInAs('u2');
		assert.deepEqual([list(), others()], [[], ['1 Opt', '2 Sol Ring']]);
		await add('1 Shock');
		assert.deepEqual(cloudSurplus('u2'), ['1 Shock']);
		await signInAs('u1');
		assert.deepEqual([list(), others()], [['1 Opt', '2 Sol Ring'], ['1 Shock']]);
	});
	assert.deepEqual(cloudSurplus('u1'), ['1 Opt', '2 Sol Ring'], 'the waiting change went up as u1');
});

test("taking another account's cards leaves that account's changes waiting, and they go up when it is back", async () => {
	await start('2 Sol Ring', '1 Opt');
	await on('A', T(10), async () => {
		L.setSurplus([{ name: 'Opt', quantity: 0 }, { name: 'Shock', quantity: 3 }]); // not synced yet
		await signInAs('u2');
		await edit(L.takeOtherSurplus, []);
		assert.deepEqual([list(), others()], [['2 Sol Ring', '3 Shock'], []]);
		assert.deepEqual(cloudSurplus('u2'), ['2 Sol Ring', '3 Shock']);
		assert.deepEqual(cloudSurplus('u1'), ['1 Opt', '2 Sol Ring']);
		await signInAs('u1');
		assert.deepEqual([list(), others()], [['2 Sol Ring', '3 Shock'], []]);
	});
	assert.deepEqual(cloudSurplus('u1'), ['0 Opt', '2 Sol Ring', '3 Shock']);
});

test('an account switch while the list is being read or written puts nothing in the wrong account', async () => {
	for (const switchAccount of [() => switchedElsewhere('u2'), () => useToken('u2')]) {
		await start('2 Sol Ring');
		await on('A', T(10), async () => {
			L.setSurplus([{ name: 'Opt', quantity: 1 }]);
			afterSurplusRead.fn = switchAccount;
			await load();
		});
		assert.deepEqual(cloudSurplus('u2'), []);
		await on('A', T(11), async () => {
			await signInAs('u1');
			assert.deepEqual(list(), ['1 Opt', '2 Sol Ring']);
		});
	}
});

test('a list made signed out goes up with the first account; after that account is deleted, with the next', async (t) => {
	t.mock.method(globalThis, 'fetch', async () => Response.json({ deleted: true }));
	reset();
	setLapsed(false);
	await on('A', T(0), async () => {
		L.addSurplus([{ name: 'Sol Ring', quantity: 2 }]);
		await signInAs('u1');
		await flush();
		assert.deepEqual(cloudSurplus('u1'), ['2 Sol Ring']);
		deleteCloudAccount();
		await deleteAccount();
		await signInAs('u2');
		assert.deepEqual(list(), ['2 Sol Ring']);
	});
	assert.deepEqual(cloudSurplus('u2'), ['2 Sol Ring']);
});

// #598: the page shows both rows as one card, and changes only the rows it must.
test('a list saved and synced with both halves of a card is one card on every device, and no copy is lost', async () => {
	const { ownedCards, surplusFor } = await import('../js/modules/owned-cards.js');
	const detailsOf = (name) => (/^(ice|fire)/i.test(name) ? { name: 'Fire // Ice' } : undefined);
	const shown = () => ownedCards(L.surplusCards(), [], detailsOf);
	const total = () => shown().map((c) => `${c.surplus} ${c.name}`);
	await start('1 Ice', '3 Fire // Ice');
	for (const device of ['A', 'B']) await on(device, T(2), () => assert.deepEqual(total(), ['4 Fire // Ice']));

	// One more here, two more typed as "Ice" there, before either syncs.
	await on('A', T(3), () => edit(() => L.setSurplus(surplusFor(shown()[0], 5)), []));
	await on('B', T(3), () => add('2 Ice'));
	for (const device of ['A', 'B', 'A']) await on(device, T(4), load);
	for (const device of ['A', 'B']) await on(device, T(5), () => assert.deepEqual(total(), ['7 Fire // Ice'], `on ${device}`));

	await on('B', T(6), () => edit(() => L.setSurplus(surplusFor(shown()[0], 0)), []));
	await on('A', T(7), load);
	await on('A', T(8), () => assert.deepEqual(total(), []));
});
