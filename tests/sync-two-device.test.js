// #416: scripted two-device interleavings through the real sync paths
// (forceSyncCurrentPrism = the debounced save sync, syncWithSupabase = page
// load) against an in-memory cloud. Each scenario asks whether an edit made on
// one device is lost, or a removed thing comes back, once both have synced.
// Skipped tests reproduce open bugs; the skip names the issue.
import test from 'node:test';
import assert from 'node:assert/strict';
import { on, reset, cloudRow, failDecksOnce, beforeDeckWrite, beforeRequest, afterPrismsRead, deleteCloudAccount, account, signInAs, signOut, switchedElsewhere, useToken, historyUploads, prismReads, historyTable, failReads } from './helpers/two-devices.mjs';

const { ensureAuthReady } = await import('../js/modules/auth.js');
const S = await import('../js/modules/storage.js');
const P = await import('../js/modules/processor.js');
const { trackRemovedCard, removalMark, openRemovals, closeRemoval, applySwap, removalOpenCopies, unsplitWithRemovals } = await import('../js/modules/swap.js');
const { planSleeveReuse, completeReuse } = await import('../js/modules/sleeve-reuse.js');
const { queueSwap, removeSwap } = await import('../js/modules/swap-queue.js');
const Tk = await import('../js/modules/tokens.js');
const { exportToJSON } = await import('../js/modules/export.js');
const { buildPrismFromJson } = await import('../js/modules/prism-import.js');
const { setProxyCopies, proxyCopies } = await import('../js/modules/proxies.js');
const { trackStaleProxyMarks, clearRemoval } = await import('../js/modules/swap.js');
const { proxyMarkKey, proxyMarksPainted } = await import('../js/modules/proxy-mark.js');
const { prismHistory } = await import('../js/modules/deck-history.js');
const { clearEntitlementCache } = await import('../js/modules/billing.js');

await ensureAuthReady();

const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });
const sync = () => S.forceSyncCurrentPrism();
const load = () => S.syncWithSupabase();
const prism = () => S.getCurrentPrism();
const deck = (p, name) => p.decks.find((d) => d.name === name);
const cardNames = (d) => d.cards.map((c) => c.name).sort();
const flush = () => new Promise((resolve) => setImmediate(resolve));

// User actions, written the way build.html writes them, on the active device.
function editCards(name, cards) {
	const p = prism();
	S.savePrism(P.updateDeckInPrism(p, deck(p, name).id, { cards }));
}

function addDeck(name, cards) {
	const p = prism();
	S.savePrism(P.addDeckToPrism(p, P.createDeck({
		name, bracket: 3, color: P.getNextColor(p), stripePosition: P.getNextStripePosition(p), cards,
	})));
}

// handleDeleteConfirm: a removal row per card, then the deck goes.
function deleteDeck(name) {
	let p = prism();
	const d = deck(p, name);
	const before = d.splitGroupId ? P.processCards(p) : [];
	const now = new Date().toISOString();
	for (const c of d.cards) {
		const mark = removalMark(p, before, d, c.name, c.quantity, 0);
		if (mark) trackRemovedCard(p, { cardName: c.name, deckId: d.id, ...mark, removedAt: now, previousQuantity: c.quantity, newQuantity: 0, isCommander: false });
	}
	p = d.splitGroupId ? P.removeSplitChild(p, d.id) : P.removeDeckFromPrism(p, d.id);
	S.savePrism(p);
}

// setCardsMarked: the marks, then both timestamps.
function setMarked(keys, marked) {
	const p = prism();
	if (marked) {
		p.markedCards = [...new Set([...p.markedCards, ...keys])];
	} else {
		p.markedCards = p.markedCards.filter((k) => !keys.includes(k));
	}
	const now = new Date().toISOString();
	p.updatedAt = now;
	p.markedCardsUpdatedAt = now;
	S.savePrism(p);
}

// The PRISM menu's Dedicated commander copies checkbox.
function setDedicated(value) {
	const p = prism();
	const now = new Date().toISOString();
	p.useDedicatedCommanderCopies = value;
	p.useDedicatedCommanderCopiesUpdatedAt = now;
	p.updatedAt = now;
	S.savePrism(p);
}

// The PRISM menu's Proxies (#547) and Pool marks (#548) checkboxes.
function setToggle(field, value) {
	const p = prism();
	const now = new Date().toISOString();
	p[field] = value;
	p[`${field}UpdatedAt`] = now;
	p.updatedAt = now;
	S.savePrism(p);
}
const setUseProxies = (value) => setToggle('useProxies', value);

// The Proxy column's checkbox or stepper.
const processed = (p, name) => P.processCards(p).find((c) => c.name === name);
function setProxies(name, copies, p = prism()) {
	setProxyCopies(p, processed(p, name), copies);
	S.savePrism(p);
}
const proxiesOf = (name) => proxyCopies(prism(), processed(prism(), name));

function rename(name) {
	const p = prism();
	const now = new Date().toISOString();
	p.name = name;
	p.nameUpdatedAt = now;
	p.updatedAt = now;
	S.savePrism(p);
}

// Shared PRISM synced to both devices: Alpha (slot 1) and Beta (slot 2) both
// run Sol Ring. A uploads it at T(0), B pulls it at T(1).
async function seed({ marked = [], split = 0 } = {}) {
	reset();
	await on('A', T(0), async () => {
		let p = P.createPrism('Shared');
		p = P.addDeckToPrism(p, P.createDeck({ name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [card('Sol Ring'), card('Alpha Card')] }));
		p = P.addDeckToPrism(p, P.createDeck({ name: 'Beta', bracket: 3, color: '#00FF00', stripePosition: 2, cards: [card('Sol Ring'), card('Beta Card')] }));
		if (split) p = P.splitDeck(p, deck(p, 'Alpha').id, split);
		p.markedCards = marked;
		S.savePrism(p);
		S.setCurrentPrism(p.id);
		await sync();
	});
	await on('B', T(1), load);
	return prism().id;
}

// Slot invariants a merge must keep: one occupant per Side A slot, and no
// split group left with a single variant (removeSplitChild unsplits at 1).
function assertStructure(p) {
	const slots = [
		...p.decks.filter((d) => !P.isDotVariant(d, p)).map((d) => d.stripePosition),
		...p.splitGroups.map((g) => g.sideAPosition),
	];
	assert.equal(new Set(slots).size, slots.length, `two occupants share a slot: ${slots}`);
	for (const g of p.splitGroups) {
		assert.ok(g.childDeckIds.length >= 2, `split group "${g.name}" was left with ${g.childDeckIds.length} variant`);
	}
	for (const d of p.decks) {
		if (d.splitGroupId) assert.ok(p.splitGroups.some((g) => g.id === d.splitGroupId), `"${d.name}" points at a deleted split group`);
	}
}

// ---------------------------------------------------------------------------
// Offline edits on both devices
// ---------------------------------------------------------------------------

test('offline edits to different decks on each device both survive', async () => {
	const id = await seed();
	await on('A', T(10), () => editCards('Alpha', [card('Sol Ring'), card('Alpha New')]));
	await on('B', T(11), () => editCards('Beta', [card('Sol Ring'), card('Beta New')]));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => {
			assert.deepEqual(cardNames(deck(prism(), 'Alpha')), ['Alpha New', 'Sol Ring'], name);
			assert.deepEqual(cardNames(deck(prism(), 'Beta')), ['Beta New', 'Sol Ring'], name);
		});
	}
	assert.equal(cloudRow(id).decks.length, 2);
});

test('the same deck edited on both devices converges on the later edit', async () => {
	await seed();
	await on('A', T(10), () => editCards('Alpha', [card('From A')]));
	await on('B', T(11), () => editCards('Alpha', [card('From B')]));
	// The earlier edit syncs last, so it holds the cloud for a round.
	await on('B', T(12), sync);
	await on('A', T(13), sync);
	await on('B', T(14), load);
	await on('A', T(15), load);

	for (const name of ['A', 'B']) {
		await on(name, T(16), () => assert.deepEqual(cardNames(deck(prism(), 'Alpha')), ['From B'], name));
	}
});

test('a deck added on each device while offline keeps both decks', async () => {
	await seed();
	await on('A', T(10), () => addDeck('Gamma', [card('Gamma Card')]));
	await on('B', T(11), () => addDeck('Delta', [card('Delta Card')]));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	await on('A', T(15), () => assert.deepEqual(prism().decks.map((d) => d.name).sort(), ['Alpha', 'Beta', 'Delta', 'Gamma']));
});

test('decks added on each device while offline get different slots', async () => {
	await seed();
	await on('A', T(10), () => addDeck('Gamma', [card('Gamma Card')]));
	await on('B', T(11), () => addDeck('Delta', [card('Delta Card')]));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	// Both took slot 3, the next free one on each device. The deck added first keeps it.
	for (const name of ['A', 'B']) {
		await on(name, T(15), () => {
			assertStructure(prism());
			assert.equal(deck(prism(), 'Gamma').stripePosition, 3, name);
			assert.equal(deck(prism(), 'Delta').stripePosition, 4, name);
		});
	}
});

test('decks split on each device while offline get different variant slots', async () => {
	await seed();
	// Each device gives its first variant slot 48, the far end of Side B.
	await on('A', T(10), () => S.savePrism(P.splitDeck(prism(), deck(prism(), 'Alpha').id, 2)));
	await on('B', T(11), () => S.savePrism(P.splitDeck(prism(), deck(prism(), 'Beta').id, 2)));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => {
			assertStructure(prism());
			assert.deepEqual(prism().decks.filter((d) => d.name.startsWith('Alpha')).map((d) => d.stripePosition).sort(), [47, 48], name);
		});
	}
});

// #596: B's Delta is in the cloud on slot 3, where A's Gamma is too. B has since
// done `fn` offline when A syncs, and A's repair moves Delta to slot 4.
async function repairWhileBIsOffline(fn, at = T(13)) {
	const id = await seed();
	await on('A', T(10), () => addDeck('Gamma', [card('Gamma Card')]));
	await on('B', T(11), () => addDeck('Delta', [card('Delta Card')]));
	await on('B', T(12), sync);
	await on('B', at, fn);
	await on('A', T(14), sync);
	await on('A', T(14), () => assert.equal(deck(prism(), 'Delta').stripePosition, 4));
	return id;
}

test('a deck deleted offline stays deleted when a slot repair moved it since (#596)', async () => {
	const id = await repairWhileBIsOffline(() => deleteDeck('Delta'));
	await on('B', T(15), sync);
	await bothHold(id, ['Alpha', 'Beta', 'Gamma']);
});

test('clock skew: a deck deleted by a clock behind its last edit stays deleted when a slot repair moved it (#596)', async () => {
	const id = await repairWhileBIsOffline(() => deleteDeck('Delta'), T(-47)); // B's clock went back an hour
	await on('B', T(15), sync);
	await bothHold(id, ['Alpha', 'Beta', 'Gamma']);
});

test('a deck edited or moved after its delete elsewhere is kept, slot repair or not (#596)', async () => {
	const onA = {
		edit: () => editCards('Delta', [card('Delta New')]),
		move: () => S.savePrism(P.moveStripeToPosition(prism(), deck(prism(), 'Delta').id, 7).prism),
	};
	// The second pair: both clocks went back an hour, behind the deck's last change.
	for (const [deletedAt, changedAt] of [[T(13), T(15)], [T(-47), T(-46)]]) for (const [how, change] of Object.entries(onA)) {
		const id = await repairWhileBIsOffline(() => deleteDeck('Delta'), deletedAt);
		await on('A', changedAt, change);
		await on('A', T(16), sync);
		await on('B', T(17), sync);
		await bothHold(id, ['Alpha', 'Beta', 'Delta', 'Gamma']);
		for (const name of ['A', 'B']) {
			await on(name, T(31), () => {
				assertStructure(prism());
				const { stripePosition, cards } = deck(prism(), 'Delta');
				assert.deepEqual([stripePosition, cards.map((c) => c.name)], how === 'edit' ? [4, ['Delta New']] : [7, ['Delta Card']], `${how} on ${name}`);
			});
		}
	}
});

test('a deck edited offline on B while A repaired its slot keeps the edit, and both agree on the slot (#596)', async () => {
	const id = await repairWhileBIsOffline(() => editCards('Delta', [card('Delta New')]));
	await on('B', T(15), sync);
	await bothHold(id, ['Alpha', 'Beta', 'Delta', 'Gamma']);
	for (const name of ['A', 'B']) {
		await on(name, T(31), () => {
			assertStructure(prism());
			assert.deepEqual([deck(prism(), 'Delta').stripePosition, cardNames(deck(prism(), 'Delta'))], [4, ['Delta New']], name);
		});
	}
});

// A page open since before #596 stamps the deck its repair moves with the clock.
// Puts that stamp on A's repair and uploads it, as such a page would have.
async function restampRepairAsOldPage() {
	await on('A', T(14), async () => {
		const data = JSON.parse(localStorage.getItem('prism_data'));
		deck(data.prisms[data.currentPrismId], 'Delta').updatedAt = T(14);
		localStorage.setItem('prism_data', JSON.stringify(data));
		await sync();
	});
}

test('a deck deleted offline stays deleted when a page from before #596 repaired its slot since', async () => {
	for (const thenOnA of [() => {}, () => setMarked(['Sol Ring'], true)]) {
		const id = await repairWhileBIsOffline(() => deleteDeck('Delta'));
		await restampRepairAsOldPage();
		await on('A', T(15), thenOnA);
		await on('A', T(16), sync);
		await on('B', T(17), sync);
		await bothHold(id, ['Alpha', 'Beta', 'Gamma']);
	}
});

test('a deleted deck\'s cards do not stay in storage once synced, or if it never was (#596)', async () => {
	await seed();
	const stored = () => localStorage.getItem('prism_data').includes('Leftover');
	await on('B', T(10), () => { addDeck('Delta', [card('Leftover')]); });
	await on('B', T(11), () => deleteDeck('Delta'));
	await on('B', T(12), () => { S.savePrism({ ...prism(), removedCards: [] }); assert.equal(stored(), false, 'never synced'); });
	await on('B', T(13), () => { addDeck('Delta', [card('Leftover')]); });
	await on('B', T(14), sync);
	await on('B', T(15), () => deleteDeck('Delta'));
	await on('B', T(16), sync);
	await on('B', T(17), () => { S.savePrism({ ...prism(), removedCards: [] }); assert.equal(stored(), false, 'synced'); });
});

test('a deck changed after its delete elsewhere is kept when a page from before #596 repaired its slot (#596)', async () => {
	const onA = {
		cards: () => editCards('Delta', [card('Delta Card'), card('Sol Ring')]),
		bracket: () => S.savePrism(bracketUp(prism(), 'Delta')),
		slot: () => S.savePrism(P.moveStripeToPosition(prism(), deck(prism(), 'Delta').id, 7).prism),
	};
	for (const [how, change] of Object.entries(onA)) {
		const id = await repairWhileBIsOffline(() => deleteDeck('Delta'));
		await restampRepairAsOldPage();
		await on('A', T(15), change);
		await on('A', T(16), sync);
		await on('B', T(17), sync);
		await bothHold(id, ['Alpha', 'Beta', 'Delta', 'Gamma']);
		await on('B', T(31), () => assert.equal(deck(prism(), 'Delta').stripePosition, how === 'slot' ? 7 : 4, how));
	}
});

// Leaves what a repair would: Delta on the next free slot, an older deck on its own.
test('a deck a player swaps with another after its delete elsewhere is kept (#596)', async () => {
	const id = await seed();
	await on('A', T(10), () => { addDeck('Gamma', [card('Gamma Card')]); });
	await on('A', T(11), () => { addDeck('Delta', [card('Delta Card')]); });
	await on('A', T(12), sync);
	await on('B', T(13), load);
	await on('B', T(14), () => deleteDeck('Delta'));
	await on('A', T(15), () => S.savePrism(P.moveStripeToPosition(prism(), deck(prism(), 'Delta').id, 3).prism));
	await on('A', T(16), sync);
	await on('B', T(17), sync);
	await bothHold(id, ['Alpha', 'Beta', 'Delta', 'Gamma']);
	for (const name of ['A', 'B']) await on(name, T(31), () => assert.deepEqual([deck(prism(), 'Delta').stripePosition, deck(prism(), 'Gamma').stripePosition], [3, 4], name));
});

// Overlapping saves leave Gamma and Delta both on slot 3 in the cloud. B also
// added Epsilon offline, so the devices pick different free slots for Delta,
// each from the same version of it.
test('two devices that repair the same shared slot at once end on the same slots (#596)', async () => {
	const id = await seed();
	await on('A', T(10), () => addDeck('Gamma', [card('Gamma Card')]));
	afterPrismsRead.fn = async () => {
		await on('B', T(11), () => addDeck('Delta', [card('Delta Card')]));
		await on('B', T(12), sync);
		await on('B', T(13), () => addDeck('Epsilon', [card('Epsilon Card')]));
		await on('A', T(12), () => {});
	};
	await on('A', T(12), sync);
	assert.deepEqual(cloudRow(id).decks.map((d) => d.stripe_position).sort(), [1, 2, 3, 3], 'the cloud does not hold the shared slot');

	afterPrismsRead.fn = async () => { // B has read the shared slot when A repairs it
		await on('A', T(14), load);
		await on('B', T(14), () => {});
	};
	await on('B', T(14), load);
	await bothHold(id, ['Alpha', 'Beta', 'Delta', 'Epsilon', 'Gamma'], ['A', 'B', 'A', 'B', 'A', 'B']);
	const slots = (name) => on(name, T(31), () => {
		assertStructure(prism());
		return Object.fromEntries(prism().decks.map((d) => [d.name, d.stripePosition]));
	});
	assert.deepEqual(await slots('A'), await slots('B'));
});

test('a PRISM rename on one device survives a later mark on the other', async () => {
	await seed();
	await on('A', T(10), () => rename('Renamed on A'));
	await on('B', T(11), () => setMarked(['Sol Ring'], true));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.equal(prism().name, 'Renamed on A', name));
	}
});

// ---------------------------------------------------------------------------
// Deletions vs edits
// ---------------------------------------------------------------------------

test('a deck deleted on A and edited later on B comes back with the edit', async () => {
	const id = await seed();
	await on('A', T(10), () => deleteDeck('Beta'));
	await on('A', T(11), sync);
	await on('B', T(12), () => editCards('Beta', [card('Sol Ring'), card('Beta New')]));
	await on('B', T(13), sync);
	await on('A', T(14), load);

	await on('A', T(15), () => assert.deepEqual(cardNames(deck(prism(), 'Beta')), ['Beta New', 'Sol Ring']));
	assert.ok(cloudRow(id).decks.some((d) => d.name === 'Beta'));
});

test('a deck that comes back from the other device does not keep its delete-time Marks to Clear', async () => {
	await seed();
	await on('A', T(10), () => deleteDeck('Beta'));
	await on('A', T(11), sync);
	await on('B', T(12), () => editCards('Beta', [card('Sol Ring'), card('Beta New')]));
	await on('B', T(13), sync);
	await on('A', T(14), load);

	await on('A', T(15), () => {
		const p = prism();
		const beta = deck(p, 'Beta');
		assert.ok(beta, 'Beta came back');
		// Marks to Clear would have the user strip Beta's stripe off sleeves Beta still uses.
		// Beta Card stays listed: B's edit took it out of Beta, so that stripe is stale.
		assert.deepEqual(openRemovals(p).filter((r) => r.deckId === beta.id).map((r) => r.cardName), ['Beta Card']);
	});
});

test('a deck edited on B and deleted later on A stays deleted once both have synced', async () => {
	const id = await seed();
	await on('B', T(10), () => editCards('Beta', [card('Sol Ring'), card('Beta New')]));
	await on('A', T(11), () => deleteDeck('Beta'));
	// The delete syncs first; B's older edit puts the deck back for a round.
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);
	await on('B', T(15), load);

	for (const name of ['A', 'B']) {
		await on(name, T(16), () => assert.equal(deck(prism(), 'Beta'), undefined, name));
	}
	assert.ok(!cloudRow(id).decks.some((d) => d.name === 'Beta'));
});

test('a PRISM deleted on A after an edit on B stays deleted once both have synced', async () => {
	const id = await seed();
	await on('B', T(10), () => editCards('Beta', [card('Beta New')]));
	await on('A', T(11), async () => { S.deletePrism(id); await flush(); });
	assert.equal(cloudRow(id), null, 'the delete reached the cloud');
	await on('B', T(12), sync); // the debounced sync finds no cloud copy and re-uploads
	await on('A', T(13), async () => { await load(); await flush(); });
	await on('B', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.equal(S.getPrism(id), null, name));
	}
	assert.equal(cloudRow(id), null);
});

// ---------------------------------------------------------------------------
// markedCards and un-mark tombstones
// ---------------------------------------------------------------------------

test('a mark on each device while offline keeps both marks', async () => {
	await seed();
	await on('A', T(10), () => setMarked(['Alpha Card'], true));
	await on('B', T(11), () => setMarked(['Beta Card'], true));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.deepEqual([...prism().markedCards].sort(), ['Alpha Card', 'Beta Card'], name));
	}
});

test('an un-mark on A is not undone by B, which still holds the mark', async () => {
	const id = await seed({ marked: ['Sol Ring'] });
	await on('A', T(10), () => setMarked(['Sol Ring'], false));
	await on('A', T(11), sync);
	await on('B', T(12), load); // B only opens the app

	await on('B', T(13), () => assert.deepEqual(prism().markedCards, [], 'B'));
	assert.deepEqual(cloudRow(id).marked_cards, [], 'cloud');
});

test('un-marking then re-marking before the sync keeps the mark', async () => {
	await seed({ marked: ['Sol Ring'] });
	await on('A', T(10), () => setMarked(['Sol Ring'], false));
	await on('A', T(10.5), () => setMarked(['Sol Ring'], true)); // misclick, re-checked inside the debounce
	await on('A', T(11), sync);

	await on('A', T(12), () => assert.deepEqual(prism().markedCards, ['Sol Ring']));
});

test('a re-mark on B newer than an un-mark on A wins', async () => {
	const id = await seed({ marked: ['Sol Ring'] });
	await on('A', T(10), () => setMarked(['Sol Ring'], false));
	await on('B', T(11), () => setMarked(['Sol Ring'], false));
	await on('B', T(12), () => setMarked(['Sol Ring'], true));
	await on('B', T(13), sync);
	await on('A', T(14), sync); // A's older tombstone drops B's newer re-mark

	await on('A', T(15), () => assert.deepEqual(prism().markedCards, ['Sol Ring'], 'A'));
	assert.deepEqual(cloudRow(id).marked_cards, ['Sol Ring'], 'cloud');
});

test('an automatic un-mark on A (a Swap gives a Done card a new stripe) reaches B', async () => {
	const id = await seed({ marked: ['Beta Card'] });
	await on('A', T(10), () => {
		const p = prism();
		const { prism: next, summary } = applySwap(p, { outgoing: 'Alpha Card', incoming: 'Beta Card', deckIds: [deck(p, 'Alpha').id] });
		assert.deepEqual(summary.unmarkedKeys, ['Beta Card']);
		S.savePrism(next);
	});
	await on('A', T(11), sync);
	await on('B', T(12), load);

	// B would call the sleeve Done while it lacks Alpha's new stripe.
	await on('B', T(13), () => assert.deepEqual(prism().markedCards, [], 'B'));
	assert.deepEqual(cloudRow(id).marked_cards, [], 'cloud');
});

test('restoring a backup over the PRISM keeps an unsynced un-mark the backup also lacks', async () => {
	const id = await seed({ marked: ['Sol Ring', 'Beta Card'] });
	await on('A', T(10), () => setMarked(['Sol Ring'], false));
	await on('A', T(11), () => S.savePrism(buildPrismFromJson(JSON.parse(exportToJSON(prism()))))); // build.html's JSON import
	await on('A', T(12), sync);
	await on('B', T(13), load);

	await on('B', T(14), () => assert.deepEqual(prism().markedCards, ['Beta Card'], 'B'));
	assert.deepEqual(cloudRow(id).marked_cards, ['Beta Card'], 'cloud');
});

// decks.id and planned_swaps.id are unique over every PRISM in the cloud, so a
// copy that kept them took the original's rows (#595).
for (const [how, restore] of [
	['restored as a new PRISM (Profile)', (file) => buildPrismFromJson(file, { preserveId: false })],
	['imported from a file with another PRISM id (build page)', (file) => {
		file.prism.id = '59500000-0000-4000-8000-000000000001';
		return buildPrismFromJson(file);
	}],
	['imported from a file with no PRISM id (build page)', (file) => {
		delete file.prism.id;
		return buildPrismFromJson(file);
	}],
]) {
	test(`a backup ${how} leaves the original its decks and Planned swaps`, async () => {
		const id = await seed({ marked: ['Sol Ring'], split: 2 });
		await on('A', T(10), async () => {
			S.savePrism(queueSwap(prism(), { incoming: 'Opt', deckId: deck(prism(), 'Beta').id }));
			await sync();
		});
		const original = cloudRow(id);
		const copyId = await on('A', T(11), async () => {
			const copy = restore(JSON.parse(exportToJSON(prism())));
			S.savePrism(copy);
			S.setCurrentPrism(copy.id);
			await sync();
			return copy.id;
		});
		assert.notEqual(copyId, id);
		await on('A', T(12), load);
		await on('B', T(13), load);

		const names = original.decks.map((d) => d.name).sort();
		assert.equal(names.length, 3);
		assert.deepEqual(cloudRow(id).decks.map((d) => d.id).sort(), original.decks.map((d) => d.id).sort(), 'cloud');
		for (const device of ['A', 'B']) {
			await on(device, T(14), () => {
				for (const prismId of [id, copyId]) {
					const p = S.getPrism(prismId);
					assert.deepEqual(p.decks.map((d) => d.name).sort(), names, device);
					assert.deepEqual(p.plannedSwaps.map((s) => s.incoming), ['Opt'], device);
					assert.deepEqual(p.markedCards, ['Sol Ring'], device);
					assertStructure(p);
				}
			});
		}
	});
}

test('a mark and an un-mark the old client left unsynced both reach the other device', async () => {
	const id = await seed({ marked: ['Sol Ring'] });
	// As the client before #500 stored them: no mark times, the un-mark a local tombstone.
	await on('A', T(10), () => {
		const data = JSON.parse(localStorage.getItem('prism_data'));
		const p = data.prisms[id];
		p.markedCards = ['Alpha Card'];
		delete p.markTimes;
		data.syncState.prismBaselines[id].unmarkedCards = { 'Sol Ring': T(10) };
		localStorage.setItem('prism_data', JSON.stringify(data));
	});
	await on('A', T(11), sync);
	await on('B', T(12), load);

	await on('B', T(13), () => assert.deepEqual(prism().markedCards, ['Alpha Card'], 'B'));
	assert.deepEqual(cloudRow(id).marked_cards, ['Alpha Card'], 'cloud');
});

// ---------------------------------------------------------------------------
// Clock skew: B's clock runs an hour fast
// ---------------------------------------------------------------------------

// Marks merge per key (#500), so B's fast clock on another key no longer counts.
test('clock skew: an un-mark on the device whose clock is behind sticks', async () => {
	const id = await seed({ marked: ['Sol Ring'] });
	await on('B', T(65), () => setMarked(['Beta Card'], true)); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => setMarked(['Sol Ring'], false));
	await on('A', T(11), sync);

	await on('A', T(12), () => assert.deepEqual(prism().markedCards, ['Beta Card']));
	assert.deepEqual(cloudRow(id).marked_cards, ['Beta Card']);
});

test('clock skew: a re-mark on the device whose clock is behind beats an earlier un-mark of that card', async () => {
	const id = await seed({ marked: ['Sol Ring'] });
	await on('B', T(65), () => setMarked(['Sol Ring'], false)); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => setMarked(['Sol Ring'], true));
	await on('A', T(11), sync);

	await on('A', T(12), () => assert.deepEqual(prism().markedCards, ['Sol Ring']));
	assert.deepEqual(cloudRow(id).marked_cards, ['Sol Ring']);
});

test('clock skew: a deck edit on the device whose clock is behind sticks', async () => {
	await seed();
	await on('B', T(65), () => editCards('Alpha', [card('From B')])); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => editCards('Alpha', [card('From A')]));
	await on('A', T(11), sync);

	await on('A', T(12), () => assert.deepEqual(cardNames(deck(prism(), 'Alpha')), ['From A']));
});

test('clock skew: a deck delete on the device whose clock is behind sticks', async () => {
	await seed();
	await on('B', T(65), () => editCards('Alpha', [card('From B')])); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => deleteDeck('Alpha'));
	await on('A', T(11), sync);
	await on('A', T(12), load);

	await on('A', T(13), () => assert.equal(deck(prism(), 'Alpha'), undefined));
});

test('clock skew: a Dedicated commander copies toggle on the device whose clock is behind sticks', async () => {
	await seed();
	await on('B', T(65), () => setDedicated(true)); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => setDedicated(false));
	await on('A', T(11), sync);

	await on('A', T(12), () => assert.equal(prism().useDedicatedCommanderCopies, false));
});

test('clock skew: a PRISM rename on the device whose clock is behind sticks', async () => {
	await seed();
	await on('B', T(65), () => rename('From B')); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => rename('From A'));
	await on('A', T(11), sync);

	await on('A', T(12), () => assert.equal(prism().name, 'From A'));
});

test('clock skew: a rename saved from a page opened before a sync sticks on the device whose clock is behind (#506 review)', async () => {
	await seed();
	await on('B', T(65), () => rename('From B')); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	const held = await on('A', T(8), () => prism()); // the page's copy
	await on('B', T(68), () => editCards('Alpha', [card('From B')])); // real T(8)
	await on('B', T(69), sync);
	await on('A', T(9), load); // storage moves on; the name did not
	await on('A', T(10), () => {
		const now = new Date().toISOString();
		Object.assign(held, { name: 'From A', nameUpdatedAt: now, updatedAt: now });
		S.savePrism(held);
	});

	await on('A', T(11), () => assert.equal(prism().name, 'From A'));
	await on('A', T(11), sync);
	await on('B', T(72), load);
	await on('B', T(73), () => assert.equal(prism().name, 'From A'));
});

test('clock skew: a Planned swap edit on the device whose clock is behind sticks', async () => {
	await seed();
	const queue = (note) => S.savePrism(queueSwap(prism(), { incoming: 'Arcane Signet', deckId: deck(prism(), 'Alpha').id, note }));
	await on('B', T(65), () => queue('From B')); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => queue('From A'));
	await on('A', T(11), sync);

	await on('A', T(12), () => assert.deepEqual(prism().plannedSwaps.map((s) => s.note), ['From A']));
});

test('clock skew: a Token choice on the device whose clock is behind sticks', async () => {
	await seed();
	await on('B', T(65), () => choose((p) => Tk.setTokenHidden(p, 'o-treasure', true))); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => choose((p) => Tk.setTokenHidden(p, 'o-treasure', false)));
	await on('A', T(11), sync);

	await on('A', T(12), () => assert.deepEqual(tokenNames(), ['Dinosaur', 'Treasure']));
});

test('clock skew: a Marks to Clear row on the device whose clock is behind sticks', async () => {
	await seed();
	// A deck edit that leaves Beta with `quantity` Beta Cards, with its row.
	const keep = (quantity) => {
		const p = prism();
		const d = deck(p, 'Beta');
		trackRemovedCard(p, { cardName: 'Beta Card', deckId: d.id, stripePosition: 2, color: d.color, removedAt: new Date().toISOString(), previousQuantity: 3, newQuantity: quantity, isCommander: false });
		S.savePrism(P.updateDeckInPrism(p, d.id, { cards: [card('Sol Ring'), ...(quantity ? [card('Beta Card', quantity)] : [])] }));
	};
	await on('A', T(2), () => editCards('Beta', [card('Sol Ring'), card('Beta Card', 3)]));
	await on('A', T(3), sync);
	await on('B', T(4), load);
	await on('B', T(65), () => keep(1)); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => keep(0));
	await on('A', T(11), sync);

	await on('A', T(12), () => assert.equal(removalOpenCopies(openRemovals(prism()).find((r) => r.cardName === 'Beta Card')), 3));
});

test('a malformed Marks to Clear row (from a restored backup) does not break the next save', async () => {
	await seed();
	await on('A', T(2), () => {
		const p = prism();
		p.removedCards.push({ cardName: 42, deckId: 'd', removedAt: T(2) });
		S.savePrism(p);
	});
	await on('A', T(3), () => rename('Still saves'));

	await on('A', T(4), () => assert.equal(prism().name, 'Still saves'));
});

// ---------------------------------------------------------------------------
// Proxies (#547): counts merge per card on proxyTimes, the toggle on its own time
// ---------------------------------------------------------------------------

test('proxy counts set for different cards on each device both survive', async () => {
	await seed();
	await on('A', T(10), () => setProxies('Sol Ring', 1));
	await on('B', T(11), () => setProxies('Beta Card', 1));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => {
			assert.equal(proxiesOf('Sol Ring'), 1, name);
			assert.equal(proxiesOf('Beta Card'), 1, name);
		});
	}
});

test('the newer proxy count for one card wins, whichever device syncs last', async () => {
	await seed();
	await on('B', T(9), () => setProxies('Sol Ring', 1));
	await on('A', T(10), () => setProxies('Sol Ring', 1));
	await on('B', T(11), () => setProxies('Sol Ring', 0)); // the newest change
	await on('B', T(12), sync);
	await on('A', T(13), sync); // A's older count syncs last
	await on('B', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.equal(proxiesOf('Sol Ring'), 0, name));
	}
});

test('a proxy count on A survives an older count and a later mark on B', async () => {
	await seed();
	await on('B', T(8), () => setProxies('Sol Ring', 1));
	await on('B', T(9), () => setProxies('Sol Ring', 0));
	await on('A', T(10), () => setProxies('Sol Ring', 1)); // the newest change to Sol Ring
	await on('B', T(11), () => setMarked(['Beta Card'], true)); // B's PRISM is the newer one
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.equal(proxiesOf('Sol Ring'), 1, name));
	}
});

test('a proxy count from A\'s open build page keeps the count B set for another card', async () => {
	await seed();
	const held = await on('A', T(2), prism); // the page's copy
	await on('B', T(10), () => setProxies('Beta Card', 1));
	await on('B', T(11), sync);
	await on('A', T(12), load);
	await on('A', T(13), () => setProxies('Alpha Card', 1, held));

	await on('A', T(14), () => {
		assert.equal(proxiesOf('Alpha Card'), 1);
		assert.equal(proxiesOf('Beta Card'), 1);
	});
});

test('clock skew: a proxy count on the device whose clock is behind sticks', async () => {
	await seed();
	await on('B', T(65), () => setProxies('Sol Ring', 1)); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => setProxies('Sol Ring', 0));
	await on('A', T(11), sync);
	await on('B', T(72), load);

	await on('B', T(73), () => assert.equal(proxiesOf('Sol Ring'), 0));
});

test('Proxies turned on at A survives a later mark on B', async () => {
	await seed();
	await on('A', T(10), () => setUseProxies(true));
	await on('B', T(11), () => setMarked(['Sol Ring'], true));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.equal(prism().useProxies, true, name));
	}
});

test('clock skew: a Proxies toggle on the device whose clock is behind sticks', async () => {
	await seed();
	await on('B', T(65), () => setUseProxies(true)); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => setUseProxies(false));
	await on('A', T(11), sync);
	await on('B', T(72), load);

	await on('B', T(73), () => assert.equal(prism().useProxies, false));
});

test('two tabs on A: a toggle stamped before the other tab\'s Proxies toggle never rolls it back', async () => {
	await seed();
	let tab = await on('A', T(2), prism);
	await on('A', T(3), () => setUseProxies(true));
	await on('A', T(5), () => setUseProxies(false));
	await on('A', T(6), () => {
		tab = { ...tab, useProxies: true, useProxiesUpdatedAt: T(4), updatedAt: T(4) };
		S.savePrism(tab);
	});

	await on('A', T(7), () => assert.equal(prism().useProxies, false));
});

test('Pool marks turned on at A survives a later mark on B', async () => {
	await seed();
	await on('A', T(10), () => setToggle('usePoolMarks', true));
	await on('B', T(11), () => setMarked(['Sol Ring'], true));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.equal(prism().usePoolMarks, true, name));
	}
});

test('"Also paint the proxy mark" turned on at A survives a later mark on B, and a later off on B wins', async () => {
	await seed();
	await on('A', T(10), () => setToggle('useProxyMarks', true));
	await on('B', T(11), () => setMarked(['Sol Ring'], true));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);
	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.equal(prism().useProxyMarks, true, name));
	}

	await on('B', T(16), () => setToggle('useProxyMarks', false));
	await on('B', T(17), sync);
	await on('A', T(18), sync);
	await on('A', T(19), () => assert.equal(prism().useProxyMarks, false));
});

test('a proxy mark row cleared on B wins over a higher proxy mark tick A made before it and synced after', async () => {
	await seed();
	await on('A', T(2), async () => {
		editCards('Alpha', [card('Sol Ring', 3), card('Alpha Card')]);
		setUseProxies(true);
		setToggle('useProxyMarks', true);
		setProxies('Sol Ring', 2);
		setMarked([proxyMarkKey('Sol Ring', 2)], true);
		await sync();
	});
	await on('B', T(3), load);
	await on('A', T(4), () => {
		setProxies('Sol Ring', 3);
		setMarked([proxyMarkKey('Sol Ring', 3)], true); // not synced before B clears
	});
	await on('B', T(5), () => {
		setProxies('Sol Ring', 1);
		const p = prism();
		trackStaleProxyMarks(p);
		clearRemoval(p, openRemovals(p).find((r) => r.proxyMark)); // B clears the extra mark: 1 left
		p.updatedAt = new Date().toISOString();
		S.savePrism(p);
	});
	await on('B', T(6), sync);
	await on('A', T(7), sync);
	await on('B', T(8), load);

	for (const name of ['A', 'B']) {
		await on(name, T(9), () => {
			const p = prism();
			assert.equal(proxyMarksPainted(p.markedCards, 'Sol Ring'), 1, name);
			trackStaleProxyMarks(p);
			assert.deepEqual(openRemovals(p).filter((r) => r.proxyMark), [], `${name}: the cleared row stays cleared`);
		});
	}
});

test('clock skew: a Pool marks toggle on the device whose clock is behind sticks', async () => {
	await seed();
	await on('B', T(65), () => setToggle('usePoolMarks', true)); // real T(5)
	await on('B', T(66), sync);
	await on('A', T(7), load);
	await on('A', T(10), () => setToggle('usePoolMarks', false));
	await on('A', T(11), sync);
	await on('B', T(72), load);

	await on('B', T(73), () => assert.equal(prism().usePoolMarks, false));
});

test('two tabs on A: a toggle stamped before the other tab\'s Pool marks toggle never rolls it back', async () => {
	await seed();
	let tab = await on('A', T(2), prism);
	await on('A', T(3), () => setToggle('usePoolMarks', true));
	await on('A', T(5), () => setToggle('usePoolMarks', false));
	await on('A', T(6), () => {
		tab = { ...tab, usePoolMarks: true, usePoolMarksUpdatedAt: T(4), updatedAt: T(4) };
		S.savePrism(tab);
	});

	await on('A', T(7), () => assert.equal(prism().usePoolMarks, false));
});

// ---------------------------------------------------------------------------
// useDedicatedCommanderCopies: own timestamp, not prism.updatedAt
// ---------------------------------------------------------------------------

test('Dedicated commander copies turned on at A survives a later mark on B', async () => {
	await seed();
	await on('A', T(10), () => setDedicated(true));
	await on('B', T(11), () => setMarked(['Sol Ring'], true));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.equal(prism().useDedicatedCommanderCopies, true, name));
	}
});

test('Dedicated commander copies toggled on both devices takes the later toggle', async () => {
	await seed();
	await on('A', T(10), () => setDedicated(true));
	await on('B', T(11), () => setDedicated(true));
	await on('B', T(12), () => setDedicated(false));
	await on('B', T(13), sync);
	await on('A', T(14), sync);
	await on('B', T(15), load);

	for (const name of ['A', 'B']) {
		await on(name, T(16), () => assert.equal(prism().useDedicatedCommanderCopies, false, name));
	}
});

// ---------------------------------------------------------------------------
// removedCards
// ---------------------------------------------------------------------------

test('copies a Sleeve reuse cleared on A stay cleared when B re-tracks the row', async () => {
	await seed();
	await on('A', T(10), () => deleteDeck('Beta'));
	await on('A', T(11), sync);
	await on('B', T(12), load);
	await on('A', T(13), () => {
		const p = prism();
		p.removedCards.find((r) => r.cardName === 'Beta Card').clearedQuantity = 1;
		p.updatedAt = new Date().toISOString();
		S.savePrism(p);
	});
	await on('B', T(14), () => {
		const p = prism();
		const row = p.removedCards.find((r) => r.cardName === 'Beta Card');
		trackRemovedCard(p, { ...row, removedAt: new Date().toISOString(), previousQuantity: 1, newQuantity: 0 });
		p.updatedAt = new Date().toISOString();
		S.savePrism(p);
	});
	await on('B', T(15), sync);
	await on('A', T(16), sync);

	await on('A', T(17), () => assert.equal(openRemovals(prism()).some((r) => r.cardName === 'Beta Card'), false));
});

test('Marks to Clear rows cleared on A stay cleared after sync', async () => {
	const id = await seed();
	await on('A', T(10), () => deleteDeck('Beta'));
	await on('A', T(11), sync);
	await on('B', T(12), load);
	// handleClearAllRemoved: rows close, never go (#501)
	await on('A', T(13), () => {
		const p = prism();
		openRemovals(p).forEach(closeRemoval);
		p.updatedAt = new Date().toISOString();
		S.savePrism(p);
	});
	await on('A', T(14), sync);
	await on('B', T(15), load);
	await on('A', T(16), load);

	for (const name of ['A', 'B']) {
		await on(name, T(17), () => assert.deepEqual(openRemovals(prism()), [], name));
	}
	assert.deepEqual(openRemovals({ removedCards: cloudRow(id).removed_cards }), []);
});

test('a cleared row the card is removed again from opens again on both devices', async () => {
	await seed();
	await on('A', T(10), () => deleteDeck('Beta'));
	await on('A', T(11), sync);
	await on('B', T(12), load);
	await on('A', T(13), () => {
		const p = prism();
		openRemovals(p).forEach(closeRemoval);
		p.updatedAt = new Date().toISOString();
		S.savePrism(p);
	});
	await on('A', T(14), sync);
	await on('B', T(15), load);
	// The card went back on a sleeve with the mark and left again: a new removal.
	await on('B', T(16), () => {
		const p = prism();
		const row = p.removedCards.find((r) => r.cardName === 'Beta Card');
		trackRemovedCard(p, { ...row, clearedQuantity: undefined, removedAt: new Date().toISOString(), previousQuantity: 1, newQuantity: 0 });
		p.updatedAt = new Date().toISOString();
		S.savePrism(p);
	});
	await on('B', T(17), sync);
	await on('A', T(18), load);

	for (const name of ['A', 'B']) {
		await on(name, T(19), () => assert.deepEqual(openRemovals(prism()).map((r) => r.cardName), ['Beta Card'], name));
	}
});

// ---------------------------------------------------------------------------
// Planned swaps
// ---------------------------------------------------------------------------

test('a Planned swap removed on A stays gone while one queued on B arrives', async () => {
	await seed();
	await on('A', T(5), () => S.savePrism(queueSwap(prism(), { incoming: 'Arcane Signet', deckId: deck(prism(), 'Alpha').id })));
	await on('A', T(6), sync);
	await on('B', T(7), load);
	await on('A', T(10), () => S.savePrism(removeSwap(prism(), prism().plannedSwaps[0].id)));
	await on('B', T(11), () => S.savePrism(queueSwap(prism(), { incoming: 'Mind Stone', deckId: deck(prism(), 'Beta').id })));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.deepEqual(prism().plannedSwaps.map((s) => s.incoming), ['Mind Stone'], name));
	}
});

// ---------------------------------------------------------------------------
// Token pack (#412): choices merge per entry, newest wins, nothing deleted
// ---------------------------------------------------------------------------

const TREASURE = { oracleId: 'o-treasure', name: 'Treasure' };
const DINOSAUR = { oracleId: 'o-dino', name: 'Dinosaur' };
const tokensOf = (name) => ({ 'Alpha Card': [TREASURE], 'Beta Card': [DINOSAUR] })[name];
const tokenNames = () => Tk.tokenRows(prism(), tokensOf).map((r) => r.name).sort();
const choose = (fn) => S.savePrism(fn(prism()));

// A deck edit as the build page saves one (a new deck object, new updatedAt).
function bracketUp(p, name) {
	const now = new Date().toISOString();
	return { ...p, updatedAt: now, decks: p.decks.map((d) => (d.name === name ? { ...d, bracket: d.bracket + 1, updatedAt: now } : d)) };
}

test('a token hidden on A survives a later deck edit and mark on B', async () => {
	const id = await seed();
	await on('A', T(10), () => choose((p) => Tk.setTokenHidden(p, 'o-treasure', true)));
	await on('B', T(11), () => S.savePrism(bracketUp(prism(), 'Beta')));
	await on('B', T(11.5), () => setMarked(['Sol Ring'], true));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => {
			assert.deepEqual(tokenNames(), ['Dinosaur'], name);
			assert.equal(deck(prism(), 'Beta').bracket, 4, name);
		});
	}
	assert.deepEqual(cloudRow(id).token_choices.map((c) => [c.kind, c.oracle_id, c.hidden]), [['hidden', 'o-treasure', true]]);
});

test('a token hand-added on A and a pairing made on B both arrive on both devices', async () => {
	await seed();
	const alphaId = await on('A', T(2), () => deck(prism(), 'Alpha').id);
	await on('A', T(10), () => choose((p) => Tk.setAddedToken(p, { oracleId: 'o-copy', name: 'Copy' }, [alphaId])));
	await on('B', T(11), () => choose((p) => Tk.pairTokens(p, 'o-treasure', 'o-dino')));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.deepEqual(tokenNames(), ['Copy', 'Dinosaur // Treasure'], name));
	}
});

test('a token hand-added for one deck on A and another deck on B keeps both decks', async () => {
	const id = await seed();
	const copy = { oracleId: 'o-copy', name: 'Copy' };
	const [alphaId, betaId] = await on('A', T(2), () => [deck(prism(), 'Alpha').id, deck(prism(), 'Beta').id]);
	await on('A', T(10), () => choose((p) => Tk.setAddedToken(p, copy, [alphaId])));
	await on('B', T(11), () => choose((p) => Tk.setAddedToken(p, copy, [betaId])));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.deepEqual(Tk.addedTokenDecks(prism(), 'o-copy').sort(), [alphaId, betaId].sort(), name));
	}
	assert.equal(cloudRow(id).token_choices.filter((c) => c.included).length, 2);
});

test('a later unhide on B beats an earlier hide on A that syncs last', async () => {
	const id = await seed();
	await on('A', T(10), () => choose((p) => Tk.setTokenHidden(p, 'o-treasure', true)));
	await on('B', T(11), () => choose((p) => Tk.setTokenHidden(p, 'o-treasure', true)));
	await on('B', T(12), () => choose((p) => Tk.setTokenHidden(p, 'o-treasure', false)));
	await on('B', T(13), sync);
	await on('A', T(14), sync);
	await on('B', T(15), load);

	for (const name of ['A', 'B']) {
		await on(name, T(16), () => assert.deepEqual(tokenNames(), ['Dinosaur', 'Treasure'], name));
	}
	assert.equal(cloudRow(id).token_choices[0].hidden, false);
});

test('a pairing B made survives the next saves from A\'s open build page', async () => {
	const id = await seed();
	// A has build.html open: state.currentPrism is read once at load (#499).
	let page = await on('A', T(2), prism);
	await on('B', T(3), () => choose((p) => Tk.pairTokens(p, 'o-treasure', 'o-dino')));
	await on('B', T(4), sync);
	await on('A', T(5), () => { page = bracketUp(page, 'Alpha'); S.savePrism(page); });
	await on('A', T(6), sync); // merges the pairing into storage, not into the page
	await on('A', T(7), () => { page = bracketUp(page, 'Beta'); S.savePrism(page); });
	await on('A', T(8), sync);
	await on('B', T(9), load);
	await on('A', T(10), load);

	for (const name of ['A', 'B']) {
		await on(name, T(11), () => assert.deepEqual(tokenNames(), ['Dinosaur // Treasure'], name));
	}
	assert.equal(cloudRow(id).token_choices.length, 2);
});

// ---------------------------------------------------------------------------
// Split groups vs variant edits
// ---------------------------------------------------------------------------

test('a split on A and a card edit to that deck on B leave a whole split group', async () => {
	await seed();
	await on('A', T(10), () => S.savePrism(P.splitDeck(prism(), deck(prism(), 'Alpha').id, 2)));
	await on('B', T(11), () => editCards('Alpha', [card('Sol Ring'), card('Alpha New')]));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	await on('A', T(15), () => assertStructure(prism()));
});

test('different variants removed on each device leave no one-variant group', async () => {
	await seed({ split: 3 });
	const variants = await on('A', T(2), () => prism().splitGroups[0].childDeckIds.map((cid) => prism().decks.find((d) => d.id === cid).name));
	await on('A', T(10), () => deleteDeck(variants[1]));
	await on('B', T(11), () => deleteDeck(variants[2]));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	await on('A', T(15), () => assertStructure(prism()));
});

test('an Unsplit on A and a variant edit on B leave no deck pointing at the deleted group (#504 review)', async () => {
	await seed({ split: 2 });
	const [, dropped] = await on('A', T(2), () => prism().splitGroups[0].childDeckIds.map((cid) => prism().decks.find((d) => d.id === cid).name));
	await on('A', T(10), () => S.savePrism(unsplitWithRemovals(prism(), prism().splitGroups[0].id)));
	await on('B', T(11), () => editCards(dropped, [card('Sol Ring'), card('Alpha Card'), card('From B')]));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) await on(name, T(15), () => assertStructure(prism()));
});

test('a variant deleted on a page opened before a sync leaves no one-variant group (#504 review, rebase)', async () => {
	await seed({ split: 3 });
	const variants = await on('A', T(2), () => prism().splitGroups[0].childDeckIds);
	const held = await on('A', T(3), () => prism()); // the page's copy
	await on('B', T(10), () => deleteDeck(deck(prism(), prism().decks.find((d) => d.id === variants[1]).name).name));
	await on('B', T(11), sync);
	await on('A', T(12), load); // storage drops variant 2; the page still shows it
	await on('A', T(13), () => S.savePrism(P.removeSplitChild(held, variants[2])));

	await on('A', T(14), () => assertStructure(prism()));
});

test('the Unsplit a merge leaves lists the marks it made stale on both devices', async () => {
	await seed({ split: 3 });
	const variants = await on('A', T(2), () => prism().splitGroups[0].childDeckIds.map((cid) => prism().decks.find((d) => d.id === cid).name));
	// Only One gets the kept variant's Side B stripe; Two Three gets a child
	// stripe on variants 2 and 3, and the group's slot 1 stripe.
	await on('A', T(3), () => {
		editCards(variants[0], [card('Sol Ring'), card('Alpha Card'), card('Only One')]);
		editCards(variants[1], [card('Sol Ring'), card('Alpha Card'), card('Two Three')]);
		editCards(variants[2], [card('Sol Ring'), card('Alpha Card'), card('Two Three')]);
	});
	await on('A', T(4), sync);
	await on('B', T(5), load);
	const groupId = await on('A', T(6), () => prism().splitGroups[0].id);
	await on('A', T(10), () => deleteDeck(variants[1]));
	await on('B', T(11), () => deleteDeck(variants[2]));
	await on('A', T(12), sync);
	await on('B', T(13), sync);
	await on('A', T(14), load);

	for (const name of ['A', 'B']) {
		await on(name, T(15), () => {
			const rows = openRemovals(prism()).map((r) => `${r.cardName} @ ${r.stripePosition}${r.parentStripe ? ` parent ${r.deckId === groupId}` : ''}`);
			assert.ok(rows.includes('Only One @ 48'), `${name}: the kept variant's old Side B stripe is not listed: ${rows}`);
			assert.ok(rows.includes('Two Three @ 1 parent true'), `${name}: the group stripe on Two Three is not listed: ${rows}`);
		});
	}
});

// #502 rule for the repair: B's clock runs an hour fast, so A's Unsplit must
// stamp the kept deck after B's edit of it, or B keeps its variant version.
test('clock skew: the Unsplit a merge makes on the device whose clock is behind reaches the other device', async () => {
	await seed({ split: 3 });
	const variants = await on('A', T(2), () => prism().splitGroups[0].childDeckIds.map((cid) => prism().decks.find((d) => d.id === cid).name));
	await on('B', T(65), () => { // real T(5)
		editCards(variants[0], [card('Sol Ring'), card('Alpha Card'), card('From B')]);
		deleteDeck(variants[1]);
	});
	await on('B', T(66), sync);
	await on('A', T(10), () => deleteDeck(variants[2]));
	await on('A', T(11), sync);
	await on('B', T(72), load); // real T(12)

	const kept = (name) => on(name, T(13), () => {
		const p = prism();
		assertStructure(p);
		assert.equal(p.splitGroups.length, 0, `${name}: the group is still there`);
		const d = p.decks.find((x) => cardNames(x).includes('From B'));
		return { name: d.name, slot: d.stripePosition, cards: cardNames(d), removed: openRemovals(p).length };
	});
	const a = await kept('A');
	assert.deepEqual(await kept('B'), a);
	assert.equal(a.slot, 1);
});

test('a variant edited on B after A removed it comes back into the group', async () => {
	await seed({ split: 3 });
	const variants = await on('A', T(2), () => prism().splitGroups[0].childDeckIds.map((cid) => prism().decks.find((d) => d.id === cid).name));
	await on('A', T(10), () => deleteDeck(variants[2]));
	await on('A', T(11), sync);
	await on('B', T(12), () => editCards(variants[2], [card('Sol Ring'), card('Variant New')]));
	await on('B', T(13), sync);
	await on('A', T(14), load);

	await on('A', T(15), () => {
		const p = prism();
		assert.deepEqual(cardNames(deck(p, variants[2])), ['Sol Ring', 'Variant New']);
		assert.equal(p.splitGroups[0].childDeckIds.length, 3);
		assertStructure(p);
	});
});

// ---------------------------------------------------------------------------
// Deck cards ride the deck's updatedAt
// ---------------------------------------------------------------------------

test('a card upload that failed once still converges both devices on the edit', async () => {
	await seed();
	const alphaId = await on('A', T(2), () => deck(prism(), 'Alpha').id);
	await on('A', T(10), () => editCards('Alpha', [card('Sol Ring'), card('Alpha New')]));
	failDecksOnce.add(alphaId);
	await on('A', T(11), sync);
	await on('B', T(12), load);
	await on('A', T(13), sync); // retry succeeds
	await on('B', T(14), load);
	await on('A', T(15), load);

	for (const name of ['A', 'B']) {
		await on(name, T(16), () => assert.deepEqual(cardNames(deck(prism(), 'Alpha')), ['Alpha New', 'Sol Ring'], name));
	}
});

test('a deck B saved just after A read the cloud keeps its cards (#513 review)', async () => {
	const id = await seed();
	const alphaId = await on('A', T(2), () => deck(prism(), 'Alpha').id);
	await on('A', T(10), () => editCards('Beta', [card('Sol Ring'), card('Beta New')]));
	// A has read the cloud decks; before its decks go up, B saves Alpha.
	afterPrismsRead.fn = async () => {
		await on('B', T(11), () => editCards('Alpha', [card('Sol Ring'), card('Alpha New')]));
		await on('B', T(11), sync);
		await on('A', T(11), () => {});
	};
	await on('A', T(11), sync);

	const cloudAlpha = cloudRow(id).decks.find((d) => d.id === alphaId);
	assert.deepEqual(cloudAlpha.deck_cards.map((c) => c.card_name).sort(), ['Alpha New', 'Sol Ring'], 'A wrote over B\'s Alpha cards');
	assert.equal(cloudAlpha.updated_at, await on('B', T(12), () => deck(prism(), 'Alpha').updatedAt), 'A wrote over B\'s Alpha timestamp');

	await on('A', T(13), load);
	await on('B', T(14), load);
	for (const name of ['A', 'B']) {
		await on(name, T(15), () => assert.deepEqual(cardNames(deck(prism(), 'Alpha')), ['Alpha New', 'Sol Ring'], `Alpha on ${name}`));
	}
});

test('a deck B saved while A was saving is not written over, and both devices converge', async () => {
	const id = await seed();
	const alphaId = await on('A', T(2), () => deck(prism(), 'Alpha').id);
	await on('A', T(10), () => editCards('Beta', [card('Sol Ring'), card('Beta New')]));
	// A's decks are on their way: B edits Alpha and saves.
	beforeDeckWrite.set(alphaId, async () => {
		await on('B', T(11), () => editCards('Alpha', [card('Sol Ring'), card('Alpha New')]));
		await on('B', T(11), sync);
		await on('A', T(11), () => {});
	});
	const statuses = [];
	const stop = S.onSyncStatusChange((status) => statuses.push(status));
	await on('A', T(11), sync);
	stop();

	assert.equal(statuses.at(-1), 'failed', 'A reported its save as done');
	const cloudAlpha = cloudRow(id).decks.find((d) => d.id === alphaId);
	assert.deepEqual(cloudAlpha.deck_cards.map((c) => c.card_name).sort(), ['Alpha New', 'Sol Ring'], 'A wrote over B\'s Alpha cards');
	assert.equal(cloudAlpha.updated_at, await on('B', T(12), () => deck(prism(), 'Alpha').updatedAt), 'A wrote over B\'s Alpha timestamp');

	await on('A', T(13), load);
	await on('B', T(14), load);
	for (const name of ['A', 'B']) {
		await on(name, T(15), () => {
			assert.deepEqual(cardNames(deck(prism(), 'Alpha')), ['Alpha New', 'Sol Ring'], `Alpha on ${name}`);
			assert.deepEqual(cardNames(deck(prism(), 'Beta')), ['Beta New', 'Sol Ring'], `Beta on ${name}`);
		});
	}
});

// ---------------------------------------------------------------------------
// A save deletes only the decks this device deleted (#594)
// ---------------------------------------------------------------------------

// A edits Alpha and starts a sync; `fn` runs on B, and syncs, once A has read
// the PRISM from the cloud and before A writes anything.
async function whileASaves(fn, start = sync) {
	await on('A', T(10), () => { S.savePrism(bracketUp(prism(), 'Alpha')); });
	afterPrismsRead.fn = async () => {
		await on('B', T(11), fn);
		await on('B', T(11), sync);
		await on('A', T(11), () => {});
	};
	await on('A', T(11), start);
}

// Both devices load, in this order, and end with these decks, as the cloud does.
async function bothHold(id, deckNames, order = ['A', 'B', 'A']) {
	let min = 20;
	for (const name of order) await on(name, T(min++), load);
	for (const name of ['A', 'B']) {
		await on(name, T(30), () => assert.deepEqual(prism().decks.map((d) => d.name).sort(), deckNames, name));
	}
	assert.deepEqual(cloudRow(id).decks.map((d) => d.name).sort(), deckNames, 'cloud');
}

test('a deck B uploads while A is saving is not deleted', async () => {
	for (const start of [sync, load]) for (const order of [['A', 'B'], ['B', 'A']]) {
		const id = await seed();
		await whileASaves(() => addDeck('Gamma', [card('Gamma Card')]), start);
		await bothHold(id, ['Alpha', 'Beta', 'Gamma'], order);
	}
});

test('a deck B edits while A uploads its older delete comes back with the edit', async () => {
	const id = await seed();
	const alphaId = await on('A', T(2), () => deck(prism(), 'Alpha').id);
	await on('A', T(10), () => deleteDeck('Beta'));
	// A has read Beta unedited, and is still sending its decks.
	beforeDeckWrite.set(alphaId, async () => {
		await on('B', T(11), () => editCards('Beta', [card('Beta New')]));
		await on('B', T(11), sync);
		await on('A', T(12), () => {});
	});
	await on('A', T(11), sync);
	await bothHold(id, ['Alpha', 'Beta']);
	await on('A', T(31), () => assert.deepEqual(cardNames(deck(prism(), 'Beta')), ['Beta New']));
});

test('a deck B splits while A is saving stays split', async () => {
	for (const start of [sync, load]) for (const order of [['A', 'B', 'A'], ['B', 'A']]) {
		const id = await seed();
		await whileASaves(() => S.savePrism(P.splitDeck(prism(), deck(prism(), 'Beta').id, 2)), start);
		await bothHold(id, ['Alpha', 'Beta (1)', 'Beta (2)'], order);
		for (const name of ['A', 'B']) {
			await on(name, T(31), () => {
				assertStructure(prism());
				assert.deepEqual(prism().splitGroups.map((g) => g.childDeckIds.length), [2], name);
			});
		}
	}
});

// ---------------------------------------------------------------------------
// A save that overlaps another device's split (#597)
// ---------------------------------------------------------------------------

const splitAlpha = () => S.savePrism(P.splitDeck(prism(), deck(prism(), 'Alpha').id, 2));

// Runs scenario(n) with `n` = 1, 2, ... until the n-th request it interrupts no longer exists.
async function atEveryRequest(scenario) {
	for (let n = 1; ; n++) {
		beforeRequest.fn = null;
		await scenario(n);
		if (beforeRequest.fn) { beforeRequest.fn = null; return assert.ok(n > 3, 'no save was interrupted'); }
	}
}

// Alpha is one whole split group on both devices and in the cloud, and Beta has A's edit.
async function assertAlphaSplit(id, order, label) {
	await bothHold(id, ['Alpha (1)', 'Alpha (2)', 'Beta'], order);
	for (const name of ['A', 'B']) {
		await on(name, T(31), () => {
			assertStructure(prism());
			assert.deepEqual(prism().splitGroups.map((g) => g.childDeckIds.length), [2], `${name}, ${label}`);
			assert.deepEqual(cardNames(deck(prism(), 'Beta')), ['Beta New', 'Sol Ring'], `${name}, ${label}`);
		});
	}
	const row = cloudRow(id);
	assert.deepEqual(row.split_groups.map((g) => g.id), row.decks.map((d) => d.split_group_id).filter(Boolean).slice(1), `cloud, ${label}`);
}

for (const editsAlpha of [true, false]) {
	test(`a deck B splits while A saves another deck stays split${editsAlpha ? ', with the edit A makes to it before loading the split' : ' when A syncs again first'}`, async () => {
		for (const start of [sync, load]) for (const order of [['A', 'B', 'A'], ['B', 'A', 'B']]) await atEveryRequest(async (n) => {
			const label = `request ${n}, ${start === load ? 'load' : 'sync'}, ${order}`;
			const id = await seed();
			const alphaId = await on('A', T(9), () => deck(prism(), 'Alpha').id);
			await on('A', T(10), () => editCards('Beta', [card('Sol Ring'), card('Beta New')]));
			await on('A', T(11), async () => {
				Object.assign(beforeRequest, { n, fn: async () => {
					await on('B', T(11), splitAlpha);
					await on('B', T(11), sync);
					await on('A', T(11), () => {});
				} });
				await start();
			});
			if (beforeRequest.fn) return;
			if (editsAlpha) await on('A', T(12), () => S.savePrism(P.updateDeckInPrism(prism(), alphaId, { cards: [card('Sol Ring'), card('Alpha New')] })));
			await on('A', T(13), sync);
			await assertAlphaSplit(id, order, label);
			if (!editsAlpha) return;
			for (const name of ['A', 'B']) {
				await on(name, T(32), () => {
					const variants = prism().decks.filter((d) => d.splitGroupId).map(cardNames);
					assert.ok(variants.some((names) => names.includes('Alpha New')), `A's edit to Alpha is gone on ${name}, ${label}`);
				});
			}
		});
	});
}

test('a deck B splits stays split when A saves another deck while the split uploads', async () => {
	for (const start of [sync, load]) for (const order of [['A', 'B', 'A'], ['B', 'A', 'B']]) await atEveryRequest(async (n) => {
		const id = await seed();
		await on('A', T(10), () => editCards('Beta', [card('Sol Ring'), card('Beta New')]));
		await on('B', T(11), splitAlpha);
		await on('B', T(11), async () => {
			Object.assign(beforeRequest, { n, fn: async () => {
				await on('A', T(11), start);
				await on('B', T(11), () => {});
			} });
			await sync();
		});
		if (!beforeRequest.fn) await assertAlphaSplit(id, order, `request ${n}, ${start === load ? 'load' : 'sync'}, ${order}`);
	});
});

test('an older list of split groups is not written over a newer one, even when both PRISM copies have one date', async () => {
	const id = await seed();
	await on('B', T(9), splitAlpha);
	await on('A', T(10), () => editCards('Beta', [card('Sol Ring'), card('Beta New')]));
	await on('A', T(11), sync);
	const dated = cloudRow(id).updated_at;
	const lastSync = await on('A', T(12), () => S.getLastCloudSyncDate(id));
	await on('A', T(12), () => setMarked(['Beta New'], true));
	// B's split is older than A's edit, so the merged PRISM keeps A's date.
	afterPrismsRead.fn = async () => {
		await on('B', T(12), sync);
		await on('A', T(12), () => {});
	};
	const statuses = [];
	const stop = S.onSyncStatusChange((status) => statuses.push(status));
	await on('A', T(12), sync);
	stop();

	const row = cloudRow(id);
	assert.equal(row.updated_at, dated, 'the scenario needs both copies on one date');
	assert.equal(row.split_groups.length, 1, "A wrote its older list over B's group");
	assert.deepEqual(row.decks.map((d) => d.name).sort(), ['Alpha (1)', 'Alpha (2)', 'Beta']);
	assert.equal(statuses.at(-1), 'failed', 'A reported its save as done');
	assert.equal(await on('A', T(12), () => S.getLastCloudSyncDate(id)), lastSync, 'A recorded a baseline');

	await on('A', T(13), sync);
	await assertAlphaSplit(id, ['B', 'A'], 'one date');
	for (const name of ['A', 'B']) await on(name, T(32), () => assert.deepEqual(prism().markedCards, ['Beta New'], name));
});

test('a split group B unsplits while A saves another deck stays unsplit', async () => {
	for (const order of [['A', 'B', 'A'], ['B', 'A', 'B']]) for (const whose of ['A', 'B']) await atEveryRequest(async (n) => {
		const id = await seed({ split: 2 });
		await on('A', T(10), () => editCards('Beta', [card('Sol Ring'), card('Beta New')]));
		await on('B', T(11), () => S.savePrism(unsplitWithRemovals(prism(), prism().splitGroups[0].id, P.processCards(prism()))));
		// The other device's whole save, before the n-th request of this one's.
		const other = whose === 'A' ? 'B' : 'A';
		await on(whose, T(11), async () => {
			Object.assign(beforeRequest, { n, fn: async () => {
				await on(other, T(11), sync);
				await on(whose, T(11), () => {});
			} });
			await sync();
		});
		if (beforeRequest.fn) return;
		await bothHold(id, ['Alpha', 'Beta'], order);
		for (const name of ['A', 'B']) {
			await on(name, T(31), () => {
				assertStructure(prism());
				assert.deepEqual([prism().splitGroups.length, cardNames(deck(prism(), 'Beta'))], [0, ['Beta New', 'Sol Ring']], `${name}, request ${n} of ${whose}, ${order}`);
			});
		}
	});
});

// Each leaves Beta deleted on A, one way or another.
const deletes = {
	'made offline, then a page load': async () => {
		await on('A', T(10), () => deleteDeck('Beta'));
		await on('A', T(11), load);
	},
	'whose upload failed': async () => {
		await on('A', T(10), () => deleteDeck('Beta'));
		failReads.on = true;
		await on('A', T(11), sync);
		failReads.on = false;
		failDecksOnce.add(await on('A', T(11), () => deck(prism(), 'Alpha').id));
		await on('A', T(12), sync);
	},
	'synced before an account switch and back': async () => {
		await on('A', T(10), () => deleteDeck('Beta'));
		await on('A', T(11), sync);
		await on('A', T(12), () => signInAs('u2'));
		await on('A', T(13), () => signInAs('u1'));
	},
	'while a second tab holds the deck and saves': async () => {
		let tab = await on('A', T(9), prism);
		await on('A', T(10), () => deleteDeck('Beta'));
		await on('A', T(11), () => { tab = bracketUp(tab, 'Alpha'); S.savePrism(tab); });
		await on('A', T(12), sync);
		await on('A', T(13), () => S.savePrism(bracketUp(tab, 'Alpha')));
	},
	'in a second tab while the first uploads it': async () => {
		const tab = await on('A', T(9), prism);
		await on('A', T(9), () => S.savePrism(bracketUp(prism(), 'Alpha')));
		beforeDeckWrite.set(deck(tab, 'Alpha').id, () => S.savePrism(P.removeDeckFromPrism(tab, deck(tab, 'Beta').id)));
		await on('A', T(10), sync);
	},
	'during a Lapse, then rejoined': async () => {
		account.lapsed = true;
		clearEntitlementCache();
		await on('A', T(10), load);
		await on('A', T(11), () => deleteDeck('Beta'));
		await on('A', T(12), load);
		account.lapsed = false;
		clearEntitlementCache();
	},
};
for (const [how, remove] of Object.entries(deletes)) {
	test(`a deck deleted on A ${how} is gone from every device`, async () => {
		for (const order of [['A', 'B', 'A'], ['B', 'A', 'B']]) {
			const id = await seed();
			await remove();
			await bothHold(id, ['Alpha'], order);
		}
	});
}

test('a deck B deletes while A is saving stays deleted', async () => {
	for (const at of ['read', 'write']) for (const order of [['A', 'B', 'A'], ['B', 'A']]) {
		const id = await seed();
		const alphaId = await on('A', T(9), () => deck(prism(), 'Alpha').id);
		const hook = async () => {
			await on('B', T(11), () => deleteDeck('Beta'));
			await on('B', T(11), sync);
			await on('A', T(12), () => {}); // time passes: a row A's save inserts is newer than the delete
		};
		if (at === 'read') afterPrismsRead.fn = hook;
		else beforeDeckWrite.set(alphaId, hook);
		await on('A', T(11), sync);
		await bothHold(id, ['Alpha'], order);
	}
});

test('a deck, split group or Planned swap deleted while its upload runs stays deleted', async () => {
	// Alone, or with the delete's own sync finishing before the first upload does.
	for (const overlap of [false, true]) {
		const id = await seed({ split: 2 });
		await on('A', T(5), () => S.savePrism(queueSwap(prism(), { incoming: 'Arcane Signet', deckId: deck(prism(), 'Alpha (1)').id })));
		const remove = async () => {
			S.savePrism(removeSwap(prism(), prism().plannedSwaps[0].id));
			S.savePrism(unsplitWithRemovals(prism(), prism().splitGroups[0].id, P.processCards(prism())));
			deleteDeck('Beta');
			if (overlap) await sync();
			await on('A', T(11), () => {});
		};
		beforeDeckWrite.set(await on('A', T(9), () => deck(prism(), 'Beta').id), remove);
		await on('A', T(10), sync);
		await on('A', T(12), sync);
		await bothHold(id, ['Alpha'], ['B', 'A']);
		for (const name of ['A', 'B']) {
			await on(name, T(31), () => assert.deepEqual([prism().splitGroups, prism().plannedSwaps], [[], []], `${name}, ${overlap}`));
		}
	}
});

test('a new deck whose cards failed to upload reaches the other device whole, or not at all once deleted', async () => {
	for (const deleted of [false, true]) {
		const id = await seed();
		await on('A', T(9), () => addDeck('Delta', [card('Delta Card')])); // takes the slot Gamma takes on B
		await on('B', T(10), () => addDeck('Gamma', [card('Gamma Card')]));
		failDecksOnce.add(await on('B', T(10), () => deck(prism(), 'Gamma').id));
		await on('B', T(11), sync);
		await on('A', T(12), load);
		await on('A', T(13), () => assert.equal(deck(prism(), 'Gamma'), undefined, 'A took a deck with no cards'));
		if (deleted) await on('B', T(14), () => deleteDeck('Gamma'));
		await bothHold(id, deleted ? ['Alpha', 'Beta', 'Delta'] : ['Alpha', 'Beta', 'Delta', 'Gamma']);
		if (!deleted) await on('A', T(31), () => assert.deepEqual(cardNames(deck(prism(), 'Gamma')), ['Gamma Card']));
	}
});

// ---------------------------------------------------------------------------
// The open build page holds state.currentPrism across background syncs
// ---------------------------------------------------------------------------

test('a deck B added survives the next edit on A\'s open build page', async () => {
	const id = await seed();
	// A has build.html open: state.currentPrism is read once at load.
	let page = await on('A', T(2), prism);
	await on('B', T(3), () => addDeck('Gamma', [card('Gamma Card')]));
	await on('B', T(4), sync);
	await on('A', T(5), () => {
		page = P.updateDeckInPrism(page, deck(page, 'Alpha').id, { bracket: 4 });
		S.savePrism(page);
	});
	await on('A', T(6), sync); // the debounced sync merges Gamma into storage, not into the page
	await on('A', T(7), () => {
		page = P.updateDeckInPrism(page, deck(page, 'Beta').id, { bracket: 4 });
		S.savePrism(page);
	});
	await on('A', T(8), sync);
	await on('B', T(9), load);

	await on('B', T(10), () => assert.ok(deck(prism(), 'Gamma'), 'Gamma is gone from B'));
	assert.ok(cloudRow(id).decks.some((d) => d.name === 'Gamma'), 'Gamma is gone from the cloud');
});

test('a deck B deleted stays deleted after the next edits on A\'s open build page', async () => {
	const id = await seed();
	let page = await on('A', T(2), prism);
	await on('B', T(3), () => deleteDeck('Beta'));
	await on('B', T(4), sync);
	await on('A', T(5), () => { page = bracketUp(page, 'Alpha'); S.savePrism(page); });
	await on('A', T(6), sync); // drops Beta from storage, not from the page
	await on('A', T(7), () => { page = bracketUp(page, 'Alpha'); S.savePrism(page); });
	await on('A', T(8), sync);
	await on('B', T(9), load);

	for (const name of ['A', 'B']) {
		await on(name, T(10), () => assert.equal(deck(prism(), 'Beta'), undefined, `Beta is back on ${name}`));
	}
	assert.ok(!cloudRow(id).decks.some((d) => d.name === 'Beta'), 'Beta is back in the cloud');
});

test('a split group and a Planned swap B added survive the next edits on A\'s open build page', async () => {
	const id = await seed();
	let page = await on('A', T(2), prism);
	await on('B', T(3), () => S.savePrism(P.splitDeck(prism(), deck(prism(), 'Beta').id, 2)));
	await on('B', T(3.5), () => S.savePrism(queueSwap(prism(), { incoming: 'Arcane Signet', deckId: deck(prism(), 'Alpha').id })));
	await on('B', T(4), sync);
	await on('A', T(5), () => { page = bracketUp(page, 'Alpha'); S.savePrism(page); });
	await on('A', T(6), sync);
	await on('A', T(7), () => { page = bracketUp(page, 'Alpha'); S.savePrism(page); });
	await on('A', T(8), sync);
	await on('B', T(9), load);

	for (const name of ['A', 'B']) {
		await on(name, T(10), () => {
			const p = prism();
			assert.equal(p.splitGroups.length, 1, `the split group is gone from ${name}`);
			assert.deepEqual(p.plannedSwaps.map((s) => s.incoming), ['Arcane Signet'], name);
			assert.equal(deck(p, 'Alpha').bracket, 5, name);
			assertStructure(p);
		});
	}
	assert.equal(cloudRow(id).planned_swaps.length, 1);
});

test('a deck A\'s open build page deletes stays deleted, and the deck B added stays', async () => {
	const id = await seed();
	let page = await on('A', T(2), prism);
	await on('B', T(3), () => addDeck('Gamma', [card('Gamma Card')]));
	await on('B', T(4), sync);
	await on('A', T(5), () => { page = bracketUp(page, 'Alpha'); S.savePrism(page); });
	await on('A', T(6), sync);
	await on('A', T(7), () => { page = P.removeDeckFromPrism(page, deck(page, 'Beta').id); S.savePrism(page); });
	await on('A', T(8), sync);
	await on('B', T(9), load);

	for (const name of ['A', 'B']) {
		await on(name, T(10), () => assert.deepEqual(prism().decks.map((d) => d.name).sort(), ['Alpha', 'Gamma'], name));
	}
	assert.deepEqual(cloudRow(id).decks.map((d) => d.name).sort(), ['Alpha', 'Gamma']);
});

test('two tabs on A: a rename, a deck and a mark from one tab survive the next edit in the other', async () => {
	const id = await seed();
	let tab = await on('A', T(2), prism);
	await on('A', T(3), () => rename('Renamed in the other tab'));
	await on('A', T(4), () => addDeck('Gamma', [card('Gamma Card')]));
	await on('A', T(4.5), () => setMarked(['Gamma Card'], true));
	await on('A', T(5), () => { tab = bracketUp(tab, 'Alpha'); S.savePrism(tab); });
	await on('A', T(6), sync);
	await on('B', T(7), load);

	for (const name of ['A', 'B']) {
		await on(name, T(8), () => {
			const p = prism();
			assert.equal(p.name, 'Renamed in the other tab', name);
			assert.ok(deck(p, 'Gamma'), `Gamma is gone from ${name}`);
			assert.deepEqual(p.markedCards, ['Gamma Card'], name);
			assert.equal(deck(p, 'Alpha').bracket, 4, name);
		});
	}
	assert.equal(cloudRow(id).name, 'Renamed in the other tab');
});

// A save can land after a later one from another tab: an edit stamps `now`,
// awaits (Scryfall), then saves. The newer timestamps and toggle stand.
test('two tabs on A: an edit stamped before the other tab\'s toggle never rolls it back', async () => {
	await seed();
	let tab = await on('A', T(2), prism);
	await on('A', T(3), () => setDedicated(true));
	await on('A', T(5), () => setDedicated(false));
	await on('A', T(6), () => {
		tab = { ...tab, useDedicatedCommanderCopies: true, useDedicatedCommanderCopiesUpdatedAt: T(4), updatedAt: T(4) };
		S.savePrism(tab);
	});

	await on('A', T(7), () => {
		const p = prism();
		assert.equal(p.useDedicatedCommanderCopies, false);
		assert.equal(p.useDedicatedCommanderCopiesUpdatedAt, T(5));
		assert.equal(p.updatedAt, T(5), 'updatedAt went backwards');
	});
});

test('two tabs on A: the dedicated-copies flag and its timestamp move together', async () => {
	await seed();
	let tab = await on('A', T(2), prism);
	await on('A', T(3), () => setDedicated(true));
	await on('A', T(6), () => {
		// Only the timestamp differs from what this tab read; the flag must still follow it.
		tab = { ...tab, useDedicatedCommanderCopiesUpdatedAt: T(5), updatedAt: T(5) };
		S.savePrism(tab);
	});
	await on('A', T(7), () => {
		const p = prism();
		assert.equal(p.useDedicatedCommanderCopiesUpdatedAt, T(5));
		assert.equal(p.useDedicatedCommanderCopies, !!tab.useDedicatedCommanderCopies);
	});
});

test('two tabs on A: a deck edited in both takes the later edit, as a sync merge does', async () => {
	await seed();
	let tab = await on('A', T(2), prism);
	await on('A', T(5), () => S.savePrism(bracketUp(bracketUp(prism(), 'Alpha'), 'Beta')));
	await on('A', T(6), () => {
		const edit = (name, at) => (d) => (d.name === name ? { ...d, bracket: 1, updatedAt: at } : d);
		tab = { ...tab, updatedAt: T(6), decks: tab.decks.map(edit('Alpha', T(4))).map(edit('Beta', T(6))) };
		S.savePrism(tab);
	});

	await on('A', T(7), () => {
		assert.equal(deck(prism(), 'Alpha').bracket, 4, 'the other tab\'s later Alpha edit is lost');
		assert.equal(deck(prism(), 'Beta').bracket, 1, 'this tab\'s later Beta edit is lost');
	});
});

// applySwap and completeReuse return a structuredClone of the PRISM they get.
test('two tabs on A: a Swap and a Sleeve reuse from one tab keep the decks the other tab added', async () => {
	await seed({ marked: ['Beta Card'] });
	let tab = await on('A', T(2), prism);
	await on('A', T(3), () => addDeck('Gamma', [card('Gamma Card')]));
	await on('A', T(4), () => {
		tab = applySwap(tab, { outgoing: 'Beta Card', incoming: 'Cultivate', deckIds: [deck(tab, 'Beta').id] }).prism;
		S.savePrism(tab);
	});
	await on('A', T(5), () => assert.ok(deck(prism(), 'Gamma'), 'the Swap dropped Gamma'));

	await on('A', T(6), () => addDeck('Delta', [card('Delta Card')]));
	await on('A', T(7), () => {
		const [match] = planSleeveReuse(tab).matches;
		S.savePrism(completeReuse(tab, match.id).prism);
	});
	await on('A', T(8), () => {
		assert.ok(deck(prism(), 'Gamma') && deck(prism(), 'Delta'), 'the Sleeve reuse dropped a deck');
		assert.deepEqual(openRemovals(prism()), [], 'the reuse cleared the Beta Card row');
	});
});

test('a proxy count lowered on B below proxy marks A ticked without syncing opens the row once the two merge', async () => {
	await seed();
	await on('A', T(2), async () => {
		editCards('Alpha', [card('Sol Ring', 3), card('Alpha Card')]);
		setUseProxies(true);
		setToggle('useProxyMarks', true);
		setProxies('Sol Ring', 2);
		await sync();
	});
	await on('B', T(3), load);
	await on('A', T(4), () => setMarked([proxyMarkKey('Sol Ring', 2)], true)); // not synced before B lowers the count
	await on('B', T(5), () => {
		setProxies('Sol Ring', 1);
		const p = prism();
		trackStaleProxyMarks(p);
		assert.deepEqual(openRemovals(p).filter((r) => r.proxyMark), [], 'B saw no mark ticked');
	});
	await on('B', T(6), sync);
	await on('A', T(7), sync);
	await on('B', T(8), sync);

	for (const name of ['A', 'B']) {
		await on(name, T(9), () => {
			const rows = openRemovals(prism()).filter((r) => r.proxyMark);
			assert.deepEqual(rows.map((r) => [r.cardName, r.previousQuantity, r.newQuantity]), [['Sol Ring', 2, 1]], name);
			// B's merge found the row already there and left it: re-stamping it would re-sort Marks to Clear on every sync.
			assert.deepEqual(rows.map((r) => r.removedAt), [T(7)], `${name}: the row keeps the time A opened it`);
		});
	}
});

test('a deleted account never takes the PRISMs off a device', async () => {
  reset();
  await on('A', T(0), async () => {
    const p = P.createPrism('Keep me');
    S.savePrism(p);
    S.setCurrentPrism(p.id);
    addDeck('D', [card('Sol Ring')]);
    await sync();
  });
  deleteCloudAccount();
  // Another device still holding the old token: the empty cloud is not a delete.
  await on('A', T(1), load);
  await on('A', T(1), async () => assert.equal(Object.keys(S.getAllPrisms()).length, 1));
  // The deleting device forgets its baselines, so a new account uploads them.
  await on('A', T(2), async () => {
    S.forgetSyncHistory();
    account.deleted = false;
    await load();
    assert.equal(Object.keys(S.getAllPrisms()).length, 1);
    assert.equal(deck(prism(), 'D').cards.length, 1);
  });
});

test('a deletion whose response was lost still counts as deleted', async (t) => {
  reset();
  const { deleteAccount } = await import('../js/modules/auth.js');
  t.mock.method(globalThis, 'fetch', async () => { throw new Error('timeout'); });
  await assert.rejects(on('A', T(0), deleteAccount), /may still be running/);
  deleteCloudAccount();
  await on('A', T(1), deleteAccount);
});

test("a refused deletion shows the server's reason and keeps the sync history", async (t) => {
  reset();
  const { deleteAccount } = await import('../js/modules/auth.js');
  t.mock.method(globalThis, 'fetch', async () => Response.json({ error: 'Team accounts are deleted by hand.' }, { status: 409 }));
  await on('A', T(0), async () => {
    const p = P.createPrism('Synced');
    S.savePrism(p);
    S.setCurrentPrism(p.id);
    addDeck('D', [card('Sol Ring')]);
    await sync();
    const baselines = () => Object.keys(JSON.parse(localStorage.getItem('prism_data')).syncState.prismBaselines).length;
    assert.equal(baselines(), 1);
    await assert.rejects(deleteAccount(), /Team accounts are deleted by hand/);
    assert.equal(baselines(), 1);
  });
});

test('a sync still running when the account is deleted does not bring its baseline back', async () => {
  for (const start of [sync, load]) {
    reset();
    await on('A', T(0), async () => {
      const p = P.createPrism('Keep me');
      S.savePrism(p);
      S.setCurrentPrism(p.id);
      addDeck('D', [card('Sol Ring')]);
      // The deletion lands while this sync waits on its last write.
      beforeDeckWrite.set(deck(prism(), 'D').id, async () => S.forgetSyncHistory());
      await start();
    });
    deleteCloudAccount();
    account.deleted = false; // signed in to a new account, whose cloud is empty
    await on('A', T(1), load);
    await on('A', T(1), async () => assert.equal(Object.keys(S.getAllPrisms()).length, 1));
  }
});

test('an empty PRISM survives an account deletion; a later placeholder is still dropped', async () => {
  reset();
  // Made while the clock ran fast, so it is dated after the deletion.
  await on('A', T(9), async () => {
    const p = P.createPrism('Commander night');
    S.savePrism(p);
    S.setCurrentPrism(p.id);
    await sync();
  });
  deleteCloudAccount();
  await on('A', T(1), async () => S.forgetSyncHistory());
  account.deleted = false;
  await on('A', T(2), async () => S.savePrism(P.createPrism('Placeholder')));
  await on('A', T(3), load);
  await on('A', T(3), async () => assert.deepEqual(Object.values(S.getAllPrisms()).map(p => p.name), ['Commander night']));
});

// #579: a different account signs in on a browser that already holds PRISMs.
const names = () => S.getAllPrisms().map((p) => p.name).sort();
const owner = (id) => cloudRow(id)?.user_id;

// The active device holds `name` (a deck, a card), synced to the signed-in account.
async function syncedPrism(name) {
	const p = P.createPrism(name);
	S.savePrism(p);
	S.setCurrentPrism(p.id);
	addDeck('D', [card('Sol Ring')]);
	await sync();
	return p.id;
}

test('an account deleted on A: a new account on B keeps B\'s PRISMs and uploads them', async () => {
	reset();
	const id = await on('A', T(0), async () => {
		await signInAs('u1');
		return syncedPrism('Keep me');
	});
	await on('B', T(1), load);
	await on('A', T(2), async () => {
		deleteCloudAccount();
		S.forgetSyncHistory();
	});
	await on('B', T(3), async () => {
		await signInAs('u2');
		assert.deepEqual(names(), ['Keep me']);
		assert.deepEqual(cardNames(deck(prism(), 'D')), ['Sol Ring']);
	});
	assert.equal(owner(id), 'u2');
	assert.equal(cloudRow(id).decks[0].deck_cards.length, 1);
});

test('switching accounts: every PRISM stays, one of a live account on this device only, and switching back merges', async () => {
	reset();
	const [mine, edited, empty] = await on('A', T(0), async () => {
		await signInAs('u1');
		const ids = [await syncedPrism('Unchanged'), await syncedPrism('Edited')];
		const p = P.createPrism('Empty');
		S.savePrism(p);
		return [...ids, p.id];
	});
	// Another device keeps using the first account.
	await on('B', T(1), load);

	const theirs = await on('A', T(2), async () => {
		await signInAs('u2');
		assert.deepEqual(names(), ['Edited', 'Empty', 'Unchanged']);
		for (const id of [mine, edited]) {
			assert.equal(S.isOtherAccountPrism(id), true, 'the notice names the other account');
			assert.equal(S.getLastCloudSyncDate(id), null, 'no baseline for a refused upload');
		}
		assert.equal(S.isOtherAccountPrism(empty), true, 'made under u1, though never uploaded');
		assert.equal(owner(empty), undefined);
		S.setCurrentPrism(edited);
		addDeck('Added under u2', [card('Forest')]);
		await sync();
		return syncedPrism('Theirs');
	});
	assert.equal(owner(theirs), 'u2');
	assert.deepEqual([mine, edited].map(owner), ['u1', 'u1']);
	assert.equal(cloudRow(edited).decks.length, 1, "u2 cannot write to u1's PRISM");

	await on('A', T(3), async () => {
		await signInAs('u1');
		assert.deepEqual(names(), ['Edited', 'Empty', 'Theirs', 'Unchanged']);
		assert.deepEqual(S.getPrism(edited).decks.map((d) => d.name).sort(), ['Added under u2', 'D']);
		assert.equal(S.getPrism(mine).decks.length, 1);
		assert.equal(S.isOtherAccountPrism(theirs), true);
		assert.equal(S.isOtherAccountPrism(edited), false, 'back in its own account, it syncs');
	});
	assert.equal(cloudRow(edited).decks.length, 2, 'the edit made under u2 syncs once u1 is back');
	assert.equal(owner(empty), 'u1', 'and so does the PRISM that had never uploaded');
	await on('B', T(4), async () => {
		await load();
		assert.deepEqual(names(), ['Edited', 'Empty', 'Unchanged']);
	});
});

test("a PRISM a free account never uploaded stays on the device under other accounts, and syncs once its own is a Member", async () => {
	reset();
	setLapsed(true);
	const id = await on('A', T(0), async () => {
		await signInAs('u1');
		return syncedPrism('Private');
	});
	setLapsed(false);
	for (const [min, user] of [[1, 'u2'], [2, 'u3']]) {
		await on('A', T(min), async () => {
			await signInAs(user);
			assert.equal(S.isOtherAccountPrism(id), true, `the notice under ${user}`);
			S.setCurrentPrism(id);
			addDeck(`Added under ${user}`, [card('Forest')]);
			await sync();
			await load();
			assert.equal(S.isOtherAccountPrism(id), true);
			assert.equal(S.getLastCloudSyncDate(id), null);
		});
		assert.equal(cloudRow(id), null, `nothing went up as ${user}`);
	}
	await on('A', T(3), async () => {
		await signInAs('u1');
		assert.equal(S.isOtherAccountPrism(id), false);
	});
	assert.equal(owner(id), 'u1');
	assert.equal(cloudRow(id).decks.length, 3);
});

test('a PRISM made signed out goes to the next account to sign in, whoever used the browser before', async () => {
	reset();
	await on('A', T(0), async () => {
		signOut();
		const first = await syncedPrism('Before any account');
		await signInAs('u1');
		assert.equal(owner(first), 'u1');
		signOut();
		const next = await syncedPrism('After u1 left');
		await signInAs('u2');
		assert.equal(owner(next), 'u2');
		assert.equal(owner(first), 'u1');
	});
});

test("deleting an account frees its PRISMs for the next one, uploaded or not, and no other account's", async () => {
	reset();
	const { deleteAccount } = await import('../js/modules/auth.js');
	setLapsed(true);
	const [u1s, u2s] = await on('A', T(0), async () => {
		await signInAs('u1');
		const held = await syncedPrism('Of u1');
		await signInAs('u2');
		return [held, await syncedPrism('Of u2')];
	});
	setLapsed(false);
	account.deleted = true;
	const realFetch = globalThis.fetch;
	globalThis.fetch = async () => Response.json({ deleted: true });
	await on('A', T(1), deleteAccount);
	globalThis.fetch = realFetch;
	await on('A', T(2), async () => {
		await signInAs('u3');
		assert.deepEqual(names(), ['Of u1', 'Of u2']);
		assert.equal(S.isOtherAccountPrism(u1s), true);
	});
	assert.deepEqual([u1s, u2s].map(owner), [undefined, 'u3']);
});

test('signing out and back in to the same account keeps its history, so a delete made on B is not undone', async () => {
	for (const recorded of [true, false]) {
		reset();
		await on('A', T(0), async () => {
			await signInAs('u1');
			await syncedPrism('Gone');
			await syncedPrism('Stays');
			if (recorded) return;
			// A browser from before the account was recorded: its history is this account's.
			const data = JSON.parse(localStorage.getItem('prism_data'));
			delete data.syncState.accountId;
			for (const baseline of Object.values(data.syncState.prismBaselines)) delete baseline.accountId;
			localStorage.setItem('prism_data', JSON.stringify(data));
		});
		await on('B', T(1), async () => {
			await load();
			S.deletePrism(S.getAllPrisms().find((p) => p.name === 'Gone').id);
			await flush();
		});
		await on('A', T(2), async () => {
			await signInAs('u1');
			assert.deepEqual(names(), ['Stays']);
			await signInAs('u2');
			assert.deepEqual(names(), ['Stays'], 'the account was recorded, so a different one starts over');
			assert.equal(S.isOtherAccountPrism(S.getAllPrisms()[0].id), true);
		});
	}
});

for (const [when, removedBy] of [['before the switch, not yet synced', 'u1'], ['while the other account is signed in', 'u2']]) {
	test(`a deck, a split group and a Planned swap removed ${when} stay removed, and only from their own account`, async () => {
		reset();
		const [id, theirs] = await on('A', T(0), async () => {
			await signInAs('u2');
			const theirId = await syncedPrism('Theirs');
			await signInAs('u1');
			const mineId = await syncedPrism('Mine');
			addDeck('Cut', [card('Opt')]);
			addDeck('Split', [card('Shock')]);
			S.savePrism(P.splitDeck(prism(), deck(prism(), 'Split').id, 2));
			S.savePrism(queueSwap(prism(), { incoming: 'Ponder', outgoing: 'Sol Ring', deckId: deck(prism(), 'D').id }));
			await sync();
			return [mineId, theirId];
		});
		const before = cloudRow(id);
		assert.deepEqual([before.decks.length, before.split_groups.length, before.planned_swaps.length], [4, 1, 1]);
		const theirsBefore = cloudRow(theirs);

		const removeAll = () => {
			S.setCurrentPrism(id);
			deleteDeck('Cut');
			S.savePrism(P.unsplitGroup(prism(), prism().splitGroups[0].id));
			S.savePrism(removeSwap(prism(), prism().plannedSwaps[0].id));
		};
		await on('A', T(5), async () => {
			if (removedBy === 'u1') removeAll();
			await signInAs('u2');
			if (removedBy === 'u2') removeAll();
			await sync();
			await load();
		});
		assert.deepEqual(cloudRow(id), before, "u2's syncs touch nothing of u1's");
		assert.deepEqual(cloudRow(theirs).decks, theirsBefore.decks);

		await on('A', T(9), async () => {
			await signInAs('u1');
			S.setCurrentPrism(id);
			assert.equal(deck(prism(), 'Cut'), undefined);
			assert.deepEqual([prism().decks.length, prism().splitGroups.length, prism().plannedSwaps.length], [2, 0, 0]);
		});
		assert.deepEqual([cloudRow(id).decks.length, cloudRow(id).split_groups.length, cloudRow(id).planned_swaps.length], [2, 0, 0]);
		assert.equal(cloudRow(theirs).decks.length, 1);
	});
}

test("a deck removed under another account comes back when its own account edited it later", async () => {
	reset();
	const id = await on('A', T(0), async () => {
		await signInAs('u1');
		const mine = await syncedPrism('Mine');
		addDeck('Kept', [card('Opt')]);
		await sync();
		return mine;
	});
	await on('A', T(2), async () => {
		await signInAs('u2');
		S.setCurrentPrism(id);
		deleteDeck('Kept');
	});
	useToken('u1');
	await on('B', T(5), async () => {
		await signInAs('u1');
		S.setCurrentPrism(id);
		editCards('Kept', [card('Ponder')]);
		await sync();
	});
	await on('A', T(9), async () => {
		await signInAs('u2');
		await signInAs('u1');
		assert.deepEqual(cardNames(S.getPrism(id).decks.find((d) => d.name === 'Kept')), ['Ponder']);
	});
});

// The first account's PRISM and the second's, both on A, the first signed in.
async function twoAccountsOnA() {
	reset();
	return on('A', T(0), async () => {
		await signInAs('u2');
		const theirs = await syncedPrism('Theirs');
		await signInAs('u1');
		return { theirs, mine: await syncedPrism('Mine') };
	});
}

// The other tab signs in as u2 and syncs; this one has not heard yet.
async function otherTabSignsInAsU2() {
	await signInAs('u2');
	const stored = localStorage.getItem('prism_data');
	await signInAs('u1');
	localStorage.setItem('prism_data', stored);
	useToken('u2');
}

for (const [where, switchAccount] of [['this tab', () => signInAs('u2')], ['another tab', otherTabSignsInAsU2]]) {
	test(`a sync still reading when ${where} switches accounts drops nothing and records nothing`, async () => {
		for (const start of [load, sync]) {
			const { mine, theirs } = await twoAccountsOnA();
			await on('A', T(1), async () => {
				afterPrismsRead.fn = switchAccount;
				await start();
				assert.deepEqual(names(), ['Mine', 'Theirs']);
				assert.equal(S.getLastCloudSyncDate(mine), null, "u1's PRISM has a baseline in u2's history");
				assert.ok(S.getLastCloudSyncDate(theirs));
			});
			await on('A', T(2), async () => {
				await signInAs('u2');
				assert.deepEqual(names(), ['Mine', 'Theirs']);
			});
			assert.deepEqual([mine, theirs].map(owner), ['u1', 'u2']);
		}
	});

	test(`a sync still uploading when ${where} switches accounts drops nothing and records nothing`, async () => {
		for (const start of [load, sync]) {
			const { mine } = await twoAccountsOnA();
			await on('A', T(1), async () => {
				editCards('D', [card('Forest')]);
				beforeDeckWrite.set(deck(prism(), 'D').id, switchAccount);
				await start();
				assert.equal(S.getLastCloudSyncDate(mine), null, "u1's PRISM has a baseline in u2's history");
			});
			await on('A', T(2), async () => {
				await signInAs('u2');
				assert.deepEqual(names(), ['Mine', 'Theirs']);
			});
		}
	});
}

test("a sync cut off by a switch leaves the rest for its own account, with no baseline for them", async () => {
	for (const start of [load, sync]) for (const during of ['read', 'upload']) {
		reset();
		await on('A', T(0), async () => {
			await signInAs('u1');
			for (const name of ['New 1', 'New 2']) {
				const p = P.createPrism(name);
				S.savePrism(p);
				S.setCurrentPrism(p.id);
				addDeck('D', [card('Sol Ring')]);
			}
			const toU2 = () => switchedElsewhere('u2');
			if (during === 'read') afterPrismsRead.fn = toU2;
			else for (const p of S.getAllPrisms()) beforeDeckWrite.set(deck(p, 'D').id, toU2);
			await start();
			beforeDeckWrite.clear();
			for (const p of S.getAllPrisms()) assert.notEqual(owner(p.id), 'u2', `${p.name} went up as u2`);
			await signInAs('u1');
			assert.deepEqual(names(), ['New 1', 'New 2']);
			for (const p of S.getAllPrisms()) assert.equal(owner(p.id), 'u1');
		});
	}
});

test("an empty cloud read with another account's token drops nothing", async () => {
	await twoAccountsOnA();
	await on('A', T(1), async () => {
		useToken('u3');
		await load();
		assert.deepEqual(names(), ['Mine', 'Theirs']);
		useToken('u1');
		await load();
		assert.deepEqual(names(), ['Mine', 'Theirs']);
	});
});

test('a PRISM and a deck another tab syncs while this one is still reading are not taken for deleted', async () => {
	for (const start of [load, sync]) {
		reset();
		await on('A', T(0), async () => {
			await signInAs('u1');
			const shared = await syncedPrism('Shared');
			afterPrismsRead.fn = async () => {
				addDeck('E', [card('Forest')]);
				await sync();
				await syncedPrism('New');
				S.setCurrentPrism(shared);
			};
			await start();
			assert.deepEqual(names(), ['New', 'Shared']);
			assert.deepEqual(S.getPrism(shared).decks.map((d) => d.name).sort(), ['D', 'E']);
			assert.deepEqual(cloudRow(shared).decks.map((d) => d.name).sort(), ['D', 'E']);
		});
	}
});

test('two tabs signing in to a new account together both keep every PRISM', async () => {
	reset();
	await on('A', T(0), async () => {
		await signInAs('u1');
		await syncedPrism('One');
		await syncedPrism('Two');
		deleteCloudAccount();
		// The first tab reads u2's empty cloud, then the second tab's whole sync runs.
		afterPrismsRead.fn = load;
		await signInAs('u2');
		assert.deepEqual(names(), ['One', 'Two']);
		for (const p of S.getAllPrisms()) assert.equal(owner(p.id), 'u2');
	});
});

test('a page that has not heard of a Lapse changes nothing in the cloud, and its edits go up after rejoining (#597)', async (t) => {
	t.mock.method(console, 'error', () => {});
	const id = await seed();
	const before = cloudRow(id);
	const statuses = [];
	const stop = S.onSyncStatusChange((status) => statuses.push(status));
	account.lapsed = true;
	await on('A', T(10), () => { editCards('Alpha', [card('Lapsed')]); deleteDeck('Beta'); });
	await on('A', T(11), sync);
	assert.deepEqual(cloudRow(id), before);
	assert.equal(statuses.at(-1), 'failed');
	account.lapsed = false;
	await on('A', T(12), sync);
	stop();
	await bothHold(id, ['Alpha']);
	await on('B', T(31), () => assert.deepEqual(cardNames(deck(prism(), 'Alpha')), ['Lapsed']));
});

// ============================================================================
// Deck history (#495)
// ============================================================================

const historyLog = (name) => (prismHistory(prism().id)[deck(prism(), name).id] || []).map((e) => [e.kind, ...e.changes].join(' '));
// Takes effect at the next load, as on a new page.
function setLapsed(lapsed) {
	account.lapsed = lapsed;
	clearEntitlementCache();
}
const cloudHistory = (id, name) => cloudRow(id).decks.find((d) => d.name === name).deck_history;

test('edits made offline on two devices both appear in the deck history after a sync', async () => {
	const id = await seed();
	await on('A', T(10), () => editCards('Alpha', [card('Sol Ring'), card('A Card')]));
	await on('B', T(11), () => editCards('Alpha', [card('Sol Ring'), card('B Card')]));
	await on('A', T(20), sync);
	await on('B', T(21), sync);
	await on('A', T(30), load);
	await on('B', T(31), load); // history arrives with a page load, not a save
	for (const device of ['A', 'B']) {
		await on(device, T(40), () => assert.deepEqual(historyLog('Alpha'), [
			'edit +1 B Card -1 Alpha Card', 'edit +1 A Card -1 Alpha Card', 'added',
		], `on ${device}`));
	}
	assert.equal(cloudHistory(id, 'Alpha').length, 3);
});

test('the 101st entry drops the oldest everywhere, and no sync brings it back', async () => {
	const id = await seed();
	// 60 offline edits on each device: 121 entries with the "added" one.
	await on('A', T(10), () => { for (let i = 0; i < 60; i++) editCards('Alpha', [card(`A${i}`)]); });
	await on('B', T(20), () => { for (let i = 0; i < 60; i++) editCards('Alpha', [card(`B${i}`)]); });
	for (const [min, device, go] of [[30, 'A', sync], [31, 'B', sync], [32, 'A', load], [33, 'B', load], [34, 'A', sync]]) await on(device, T(min), go);
	const logs = {};
	for (const device of ['A', 'B']) await on(device, T(40), () => { logs[device] = historyLog('Alpha'); });
	assert.equal(logs.A.length, 100);
	assert.deepEqual(logs.A, logs.B);
	assert.equal(logs.A[0], 'edit +1 B59 -1 B58');
	assert.equal(logs.A.at(-1), 'edit +1 A20 -1 A19');
	assert.equal(cloudHistory(id, 'Alpha').length, 100);
});

test('a sync sends only the history entries the cloud lacks', async () => {
	await seed();
	await on('A', T(10), async () => { editCards('Alpha', [card('Shock')]); await sync(); });
	historyUploads.length = 0;
	await on('A', T(11), async () => { setMarked(['Shock'], true); await sync(); });
	assert.deepEqual(historyUploads, [], 'a mark sends no history');
	await on('A', T(12), async () => { editCards('Alpha', [card('Opt')]); await sync(); });
	assert.deepEqual(historyUploads.map((rows) => rows.map((r) => r.changes)), [[['+1 Opt', '-1 Shock']]]);
});

test('history is read once per page load, never by a save', async () => {
	await seed();
	const historyReads = () => prismReads.filter((columns) => columns.includes('deck_history')).length;
	prismReads.length = 0;
	await on('A', T(10), load);
	assert.deepEqual([prismReads.length, historyReads()], [2, 1], 'in a query of its own');
	await on('A', T(11), async () => { editCards('Alpha', [card('Shock')]); await sync(); });
	await on('A', T(12), async () => { editCards('Alpha', [card('Opt')]); await sync(); });
	assert.deepEqual([prismReads.length, historyReads()], [4, 1]);
	assert.equal(historyUploads.at(-1).length, 1);
});

for (const fault of ['missing', 'hangs']) {
	test(`with deck_history ${fault === 'missing' ? 'missing' : 'not answering'}, decks sync, history stays here, and it goes up once the table works`, async () => {
		const id = await seed();
		historyTable.fault = fault;
		const statuses = [];
		const stop = S.onSyncStatusChange((status) => statuses.push(status));
		await on('A', T(10), load);
		await on('A', T(11), async () => { editCards('Alpha', [card('Shock')]); await sync(); });
		await on('B', T(12), load);
		stop?.();
		assert.deepEqual(statuses, ['syncing', 'synced']);
		assert.equal(S.isCloudLoadFailed(), false);
		await on('B', T(13), () => assert.deepEqual(cardNames(deck(prism(), 'Alpha')), ['Shock'], 'the deck change arrived'));
		await on('A', T(13), () => assert.deepEqual(historyLog('Alpha'), ['edit +1 Shock -1 Sol Ring -1 Alpha Card', 'added']));
		historyTable.fault = null;
		await on('A', T(20), load);
		await on('B', T(21), load);
		await on('B', T(22), () => assert.equal(historyLog('Alpha')[0], 'edit +1 Shock -1 Sol Ring -1 Alpha Card'));
		assert.equal(cloudHistory(id, 'Alpha').length, 2);
	});
}

test('an entry whose upload failed goes up with the next save', async () => {
	const id = await seed();
	await on('A', T(10), load);
	historyTable.fault = 'missing';
	await on('A', T(11), async () => { editCards('Alpha', [card('Shock')]); await sync(); });
	historyTable.fault = null;
	await on('A', T(12), async () => { setMarked(['Shock'], true); await sync(); });
	assert.equal(cloudHistory(id, 'Alpha').length, 2);
});

test('a page open since before a sync neither loses nor repeats history entries', async () => {
	await seed();
	let page;
	await on('A', T(5), () => { page = prism(); });
	await on('B', T(10), async () => { editCards('Alpha', [card('Sol Ring'), card('B Card')]); await sync(); });
	await on('A', T(11), load);
	// The page never saw B's card: its list replaces B's, and its entry says so.
	const save = (cards) => S.savePrism(Object.assign(page, P.updateDeckInPrism(page, deck(page, 'Alpha').id, { cards })));
	await on('A', T(12), () => save([card('Sol Ring'), card('Alpha Card'), card('Shock')]));
	await on('A', T(13), () => save([card('Sol Ring'), card('Alpha Card'), card('Opt')]));
	await on('A', T(14), () => { page.markedCards = ['Opt']; S.savePrism(page); });
	await on('A', T(15), sync);
	await on('B', T(16), load);
	for (const device of ['A', 'B']) {
		await on(device, T(20), () => assert.deepEqual(historyLog('Alpha'), [
			'edit +1 Opt -1 Shock',
			'edit +1 Alpha Card +1 Shock -1 B Card',
			'edit +1 B Card -1 Alpha Card',
			'added',
		], `on ${device}`));
	}
});

test('a deck edited on a page after B deleted it is back with the edit, not as a new deck', async () => {
	await seed();
	let page;
	await on('A', T(5), () => { page = prism(); });
	await on('B', T(10), async () => { deleteDeck('Alpha'); await sync(); });
	await on('A', T(11), load);
	await on('A', T(12), () => S.savePrism(P.updateDeckInPrism(page, deck(page, 'Alpha').id, { cards: [card('Sol Ring')] })));
	await on('A', T(13), () => assert.deepEqual(historyLog('Alpha'), ['edit -1 Alpha Card']));
});

test('an edit on a page whose PRISM B deleted is recorded as that edit, and its other decks as nothing', async () => {
	const id = await seed();
	let page;
	await on('A', T(5), () => { page = prism(); });
	await on('B', T(10), () => { S.deletePrism(id); });
	await on('B', T(11), flush);
	await on('A', T(12), load);
	await on('A', T(13), () => S.savePrism(P.updateDeckInPrism(page, deck(page, 'Alpha').id, { cards: [card('Sol Ring')] })));
	await on('A', T(14), () => {
		S.setCurrentPrism(id);
		assert.deepEqual([historyLog('Alpha'), historyLog('Beta')], [['edit -1 Alpha Card'], []]);
	});
});

test('clock skew: an entry from the device whose clock is behind is still the newest', async () => {
	await seed();
	await on('B', T(60), async () => { editCards('Alpha', [card('Shock')]); await sync(); });
	await on('A', T(10), load);
	await on('A', T(11), async () => { editCards('Alpha', [card('Opt')]); await sync(); });
	await on('B', T(61), load);
	await on('B', T(62), () => assert.equal(historyLog('Alpha')[0], 'edit +1 Opt -1 Shock'));
});

test('a deck deleted on B takes its history along on both devices and in the cloud', async () => {
	const id = await seed();
	await on('B', T(10), async () => { deleteDeck('Alpha'); await sync(); });
	await on('A', T(11), load);
	const [beta] = cloudRow(id).decks;
	for (const device of ['A', 'B']) await on(device, T(20), () => assert.deepEqual(Object.keys(prismHistory(id)), [beta.id]));
});

test('a deck deleted on A and edited later on B comes back with the history B holds', async () => {
	const id = await seed();
	await on('A', T(10), async () => { deleteDeck('Alpha'); await sync(); });
	await on('B', T(11), async () => { editCards('Alpha', [card('Shock')]); await sync(); });
	await on('A', T(12), load);
	await on('A', T(13), () => assert.deepEqual(historyLog('Alpha'), ['edit +1 Shock -1 Sol Ring -1 Alpha Card', 'added']));
	assert.equal(cloudHistory(id, 'Alpha').length, 2);
});

test('a PRISM deleted on B and saved again by a page open on A goes back up with its history', async () => {
	const id = await seed();
	await on('A', T(5), load);
	await on('B', T(10), () => { S.deletePrism(id); });
	assert.equal(cloudRow(id), null);
	await on('A', T(11), async () => { editCards('Alpha', [card('Shock')]); await sync(); });
	assert.deepEqual([cloudHistory(id, 'Alpha').length, cloudHistory(id, 'Beta').length], [2, 1]);
});

test('a Lapse keeps history readable and recording here, and uploads it on rejoining', async () => {
	const id = await seed();
	await on('A', T(10), async () => { editCards('Alpha', [card('Shock')]); await sync(); });
	setLapsed(true);
	await on('B', T(20), load);
	await on('B', T(21), async () => {
		assert.equal(historyLog('Alpha')[0], 'edit +1 Shock -1 Sol Ring -1 Alpha Card', 'A\'s entry still arrives');
		editCards('Alpha', [card('Opt')]);
		await sync();
		assert.equal(historyLog('Alpha')[0], 'edit +1 Opt -1 Shock');
	});
	assert.equal(cloudHistory(id, 'Alpha').length, 2, 'nothing goes up');
	setLapsed(false);
	await on('B', T(30), load);
	assert.equal(cloudHistory(id, 'Alpha').length, 3);
});

test('history kept before signing in goes up with the PRISM, and arrives on a new device', async () => {
	reset();
	setLapsed(true);
	await on('A', T(0), async () => {
		await load();
		S.savePrism(P.createPrism('Mine'));
		S.setCurrentPrism(S.getAllPrisms()[0].id);
		addDeck('Alpha', [card('Sol Ring')]);
		editCards('Alpha', [card('Opt')]);
	});
	setLapsed(false);
	await on('A', T(10), load);
	await on('B', T(11), load);
	await on('B', T(12), () => assert.deepEqual(historyLog('Alpha'), ['edit +1 Opt -1 Sol Ring', 'added']));
});
