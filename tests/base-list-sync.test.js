// #644: a Base list and its Cartridges across two devices. Runs the real sync
// paths over the in-memory cloud, as sync-two-device.test.js does.
import test from 'node:test';
import assert from 'node:assert/strict';
import { on, reset, cloudRow, missingRpcs } from './helpers/two-devices.mjs';

const { ensureAuthReady } = await import('../js/modules/auth.js');
const S = await import('../js/modules/storage.js');
const P = await import('../js/modules/processor.js');
const { calculateRemovedCards } = P;
const { applySwap, removalMark, removalOpenCopies, trackRemovedCard, trackStaleMarks, unsplitWithRemovals } = await import('../js/modules/swap.js');
const { fullCards, makeBaseList, ownCards, stopBaseList, useBaseList } = await import('../js/modules/base-list.js');

const { renameCards } = await import('../js/modules/card-names.js');

await ensureAuthReady();

const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
const card = (name, quantity = 1, extra = {}) => ({ name, quantity, isCommander: false, isBasicLand: false, ...extra });
const ruka = card('Ruka', 1, { isCommander: true });
const forest = (n) => card('Forest', n, { isBasicLand: true });
const BASE = [ruka, card('Opt'), card('Shock'), forest(12)];
const sync = () => S.forceSyncCurrentPrism();
const load = () => S.syncWithSupabase();
const prism = () => S.getCurrentPrism();
const group = (p = prism()) => p.splitGroups[0];
const deckOf = (n, p = prism()) => p.decks.find((d) => d.name.includes(`(${n})`));
const list = (cards) => cards.map((c) => `${c.quantity} ${c.name}`).sort();
const own = (n, p = prism()) => list(ownCards(deckOf(n, p).cards, group(p).baseList.cards));

const trackCuts = (p, before, d, oldCards, now) => {
	for (const cut of calculateRemovedCards(oldCards, d.cards)) {
		const mark = removalMark(p, before, d, cut.name, cut.previousQuantity, cut.newQuantity);
		if (mark) trackRemovedCard(p, { cardName: cut.name, deckId: d.id, ...mark, removedAt: now, isCommander: false }, before);
	}
};

// A Cartridge's list save: its own cards, added to the Base list.
function editCartridge(n, cards, p = prism()) {
	const now = new Date().toISOString();
	const before = P.processCards(p);
	const d = deckOf(n, p);
	const old = d.cards;
	d.cards = group(p).baseList ? fullCards(group(p).baseList.cards, cards, old) : cards;
	d.updatedAt = p.updatedAt = now;
	trackCuts(p, before, d, old, now);
	trackStaleMarks(p, before, now);
	S.savePrism(p);
	return p;
}

// A Base list save: the group, its Base list and every deck in it, one time.
function editBase(cards, p = prism()) {
	const now = new Date().toISOString();
	const before = P.processCards(p);
	const g = group(p);
	const was = g.baseList.cards;
	g.baseList = makeBaseList(cards, g.baseList.sourceUrl, now);
	g.updatedAt = p.updatedAt = now;
	const olds = new Map(p.decks.map((d) => [d, d.cards]));
	const inGroup = p.decks.filter((d) => d.splitGroupId === g.id);
	for (const d of inGroup) {
		d.cards = fullCards(cards, ownCards(d.cards, was), d.cards);
		d.updatedAt = now;
	}
	for (const d of inGroup) trackCuts(p, before, d, olds.get(d), now);
	trackStaleMarks(p, before, now);
	S.savePrism(p);
	return p;
}

function deleteCartridge(n) {
	const p = prism();
	S.savePrism(P.removeSplitChild(p, deckOf(n, p).id));
}

// Three Cartridges on both devices, each with one card of its own.
async function seed({ base = true } = {}) {
	reset();
	await on('A', T(0), () => {
		let p = P.createPrism('Shared');
		p = P.addDeckToPrism(p, P.createDeck({ name: 'Ruka', bracket: 3, color: '#FF0000', stripePosition: 1, cards: BASE }));
		p = P.splitIntoCartridges(p, p.decks[0].id, 3);
		S.savePrism(p);
		S.setCurrentPrism(p.id);
	});
	await on('A', T(1), () => { for (const n of [1, 2, 3]) editCartridge(n, [card(`Own ${n}`)]); });
	if (!base) await on('A', T(2), () => S.savePrism(stopBaseList(prism(), group().id)));
	await on('A', T(3), sync);
	await on('B', T(4), load);
}

// Both devices hold the same decks and Base list, and another round changes nothing.
async function assertSettled() {
	const copy = () => { const p = prism(); return { groups: p.splitGroups, decks: p.decks.map((d) => [d.id, d.updatedAt && Date.parse(d.updatedAt), d.splitGroupId || null, d.sourceUrl || null, list(d.cards)]) }; };
	const a = await on('A', T(90), copy);
	const b = await on('B', T(90), copy);
	assert.deepEqual(a, b, 'the devices differ');
	await on('A', T(91), load);
	await on('B', T(92), load);
	await on('A', T(93), load);
	assert.deepEqual(await on('A', T(94), copy), a, 'another round changed it');
	assert.deepEqual(await on('B', T(94), copy), a, 'another round changed it');
}

const NEW_BASE = [ruka, card('Opt'), card('Ponder'), forest(10)]; // Shock cut, Ponder added, 2 Forest fewer

for (const [first, second] of [['A', 'B'], ['B', 'A']]) {
	for (const [baseAt, cartridgeAt] of [[10, 11], [11, 10]]) {
		test(`a Base list edit on A and a cartridge edit on B both survive (${baseAt < cartridgeAt ? 'Base list' : 'cartridge'} edited first, ${first} syncs first)`, async () => {
			await seed();
			const edits = [[baseAt, 'A', () => editBase(NEW_BASE)], [cartridgeAt, 'B', () => editCartridge(1, [card('New 1'), forest(2)])]];
			for (const [at, device, edit] of edits.sort((a, b) => a[0] - b[0])) await on(device, T(at), edit);
			await on(first, T(12), sync);
			await on(second, T(13), sync);
			await on(first, T(14), load);
			await on(second, T(15), load);

			for (const device of ['A', 'B']) await on(device, T(16), () => {
				assert.deepEqual(list(group().baseList.cards), list(NEW_BASE), device);
				assert.deepEqual(list(deckOf(1).cards), ['1 New 1', '1 Opt', '1 Ponder', '1 Ruka', '12 Forest'], device);
				assert.deepEqual(own(1), ['1 New 1', '2 Forest'], device);
				assert.deepEqual([own(2), own(3)], [['1 Own 2'], ['1 Own 3']], device);
			});
			await assertSettled();
		});
	}
}

// Runs the edits in time order, then two rounds of syncs, `first` device first.
async function bothSync(edits, first = 'A') {
	for (const [at, device, edit] of edits.sort((a, b) => a[0] - b[0])) await on(device, T(at), edit);
	const second = first === 'A' ? 'B' : 'A';
	await on(first, T(50), sync);
	await on(second, T(51), sync);
	await on(first, T(52), load);
	await on(second, T(53), load);
	await assertSettled();
	return on('A', T(95), prism);
}
const eachOrder = (name, fn) => { for (const first of ['A', 'B']) test(`${name} (${first} syncs first)`, () => fn(first)); };
const withoutCard = (cards, name) => cards.filter((c) => c.name !== name);
const convert = (link) => { const p = prism(); S.savePrism(useBaseList(p, group(p).id, link)); };
const stop = () => { const p = prism(); S.savePrism(stopBaseList(p, group(p).id)); };

eachOrder('two edits of one cartridge end on the later, though a Base list save followed it', async (first) => {
	await seed();
	const p = await bothSync([
		[10, 'B', () => editCartridge(1, [card('Older')])],
		[11, 'A', () => editCartridge(1, [card('Later')])],
		[12, 'A', () => editBase(NEW_BASE)],
	], first);
	assert.deepEqual(own(1, p), ['1 Later']);
	assert.deepEqual(own(2, p), ['1 Own 2']);
});

eachOrder('the later of two Base list edits wins whole, and keeps both devices\' cartridge edits', async (first) => {
	await seed();
	const p = await bothSync([
		[10, 'A', () => editCartridge(1, [card('From A')])],
		[11, 'A', () => editBase([...BASE, card('Lost')])],
		[12, 'B', () => editCartridge(2, [card('From B')])],
		[13, 'B', () => editBase(NEW_BASE)],
	], first);
	assert.deepEqual(list(group(p).baseList.cards), list(NEW_BASE));
	assert.deepEqual([1, 2, 3].map((n) => own(n, p)), [['1 From A'], ['1 From B'], ['1 Own 3']]);
});

eachOrder('a cartridge added, and the group recolored, on B keep the Base list edit A made before', async (first) => {
	await seed();
	const p = await bothSync([
		[10, 'A', () => editBase(NEW_BASE)],
		[11, 'B', () => {
			const next = P.addSplitToGroup(prism(), group().id);
			next.splitGroups[0].sideAColor = '#123456';
			S.savePrism(next);
		}],
	], first);
	assert.equal(group(p).sideAColor, '#123456');
	assert.deepEqual([1, 2, 3, 4].map((n) => own(n, p)), [['1 Own 1'], ['1 Own 2'], ['1 Own 3'], []]);
	assert.deepEqual(list(deckOf(4, p).cards), list(NEW_BASE));
});

eachOrder('a cartridge deleted on B stays deleted when A edits the Base list later', async (first) => {
	await seed();
	const p = await bothSync([[10, 'B', () => deleteCartridge(3)], [11, 'A', () => editBase(NEW_BASE)]], first);
	assert.deepEqual(p.decks.map((d) => own(d.name.match(/\((\d)\)/)[1], p)).sort(), [['1 Own 1'], ['1 Own 2']]);
	assert.equal(cloudRow(p.id).decks.length, 2);
});

eachOrder('a Base list edit later than an Unsplit elsewhere brings the group back whole', async (first) => {
	await seed();
	const p = await bothSync([
		[10, 'B', () => { const q = prism(); S.savePrism(unsplitWithRemovals(q, group(q).id)); }],
		[11, 'A', () => editBase(NEW_BASE)],
	], first);
	assert.deepEqual([1, 2, 3].map((n) => own(n, p)), [['1 Own 1'], ['1 Own 2'], ['1 Own 3']]);
});

eachOrder('a conversion on A keeps a variant edit on B, and clears the link B\'s copy still had', async (first) => {
	await seed({ base: false });
	await on('A', T(5), () => { const p = prism(); deckOf(1, p).sourceUrl = 'https://moxfield.com/decks/full'; deckOf(1, p).updatedAt = T(5); S.savePrism(p); });
	await on('A', T(6), sync);
	await on('B', T(7), load);
	const p = await bothSync([
		[10, 'B', () => editCartridge(1, [...BASE, card('Own 1'), card('New')])],
		[11, 'A', () => convert()],
	], first);
	assert.deepEqual(own(1, p), ['1 New', '1 Own 1']);
	assert.ok(!deckOf(1, p).sourceUrl);
});

eachOrder('a conversion and a Base list edit on A keep a variant edit on B', async (first) => {
	await seed({ base: false });
	const p = await bothSync([
		[9, 'A', () => convert()],
		[10, 'A', () => editBase(NEW_BASE)],
		[11, 'B', () => editCartridge(1, [...BASE, card('Own 1'), card('New')])],
	], first);
	assert.deepEqual(list(group(p).baseList.cards), list(NEW_BASE));
	assert.deepEqual(own(1, p), ['1 New', '1 Own 1']);
	assert.deepEqual(own(2, p), ['1 Own 2']);
});

eachOrder('a shared card B cut from one variant stays cut: the group A converted goes back to ordinary variants', async (first) => {
	await seed({ base: false });
	const p = await bothSync([
		[10, 'A', () => convert()],
		[11, 'B', () => editCartridge(1, [...withoutCard(BASE, 'Opt'), card('Own 1')])],
	], first);
	assert.equal(group(p).baseList, undefined);
	assert.deepEqual(list(deckOf(1, p).cards), list([...withoutCard(BASE, 'Opt'), card('Own 1')]));
	assert.deepEqual(list(deckOf(2, p).cards), list([...BASE, card('Own 2')]));
});

eachOrder('stopping on A keeps a cartridge edit on B, as a full deck', async (first) => {
	await seed();
	const p = await bothSync([[10, 'A', stop], [11, 'B', () => editCartridge(1, [card('New 1')])]], first);
	assert.equal(group(p).baseList, undefined);
	assert.deepEqual(list(deckOf(1, p).cards), list([...BASE, card('New 1')]));
});

eachOrder('stopping on A after a Base list edit on B keeps the edit in every deck, with the ones A edited since', async (first) => {
	await seed();
	const p = await bothSync([
		[10, 'B', () => editBase(NEW_BASE)],
		[11, 'A', stop],
		[12, 'A', () => editCartridge(1, [...withoutCard(BASE, 'Opt'), card('New 1')])],
	], first);
	assert.equal(group(p).baseList, undefined);
	assert.deepEqual(list(deckOf(1, p).cards), list([...withoutCard(NEW_BASE, 'Opt'), card('New 1')]));
	assert.deepEqual(list(deckOf(2, p).cards), list([...NEW_BASE, card('Own 2')]));
});

eachOrder('a Base list edit on B later than the stop on A keeps the Base list in use', async (first) => {
	await seed();
	const p = await bothSync([[10, 'A', stop], [11, 'B', () => editBase(NEW_BASE)]], first);
	assert.deepEqual([1, 2, 3].map((n) => own(n, p)), [['1 Own 1'], ['1 Own 2'], ['1 Own 3']]);
	assert.deepEqual(list(group(p).baseList.cards), list(NEW_BASE));
});

eachOrder('a group stopped and converted again on A does not double what the cartridges shared', async (first) => {
	await seed();
	await on('A', T(5), () => { for (const n of [1, 2, 3]) editCartridge(n, [card('Shared'), card(`Own ${n}`)]); });
	await on('A', T(6), sync);
	await on('B', T(7), load);
	const p = await bothSync([
		[10, 'A', stop],
		[11, 'A', () => convert()],
		[12, 'B', () => editCartridge(1, [card('Shared'), card('New 1')])],
	], first);
	assert.deepEqual(list(group(p).baseList.cards), list([...BASE, card('Shared')]));
	assert.deepEqual(list(deckOf(1, p).cards), list([...BASE, card('Shared'), card('New 1')]));
	assert.deepEqual(own(2, p), ['1 Own 2']);
});

test('a Base list save on a page opened before B\'s cartridge edit and delete arrived keeps both', async () => {
	await seed();
	const page = await on('A', T(5), prism);
	await on('B', T(10), () => { editCartridge(1, [card('New 1')]); });
	await on('B', T(11), () => deleteCartridge(3));
	await on('B', T(12), sync);
	await on('A', T(13), load);
	await on('A', T(14), () => editBase(NEW_BASE, page));
	await on('A', T(15), sync);
	await on('B', T(16), load);
	const p = await on('B', T(17), prism);
	assert.deepEqual([own(1, p), own(2, p), p.decks.length], [['1 New 1'], ['1 Own 2'], 2]);
	assert.deepEqual(list(group(p).baseList.cards), list(NEW_BASE));
	await assertSettled();
});

test('a cartridge save on a page opened before B\'s Base list edit arrived moves to the new Base list', async () => {
	await seed();
	const page = await on('A', T(5), prism);
	await on('B', T(10), () => editBase(NEW_BASE));
	await on('B', T(12), sync);
	await on('A', T(13), load);
	await on('A', T(14), () => editCartridge(1, [card('New 1')], page));
	await on('A', T(15), sync);
	await on('B', T(16), load);
	const p = await on('B', T(17), prism);
	assert.deepEqual([own(1, p), own(2, p)], [['1 New 1'], ['1 Own 2']]);
	assert.deepEqual(list(deckOf(1, p).cards), list([...NEW_BASE, card('New 1')]));
	await assertSettled();
});

test('clock skew: a Base list edit on the device whose clock is behind sticks, as does the cartridge edit elsewhere', async () => {
	await seed();
	await on('B', T(10), () => editBase([...BASE, card('First')]));
	await on('B', T(11), sync);
	await on('A', T(12), load);
	await on('B', T(13), () => editCartridge(1, [card('New 1')]));
	await on('A', T(-60), () => editBase(NEW_BASE));
	await on('A', T(-59), sync);
	await on('B', T(14), sync);
	await on('A', T(15), load);
	const p = await on('A', T(16), prism);
	assert.deepEqual(list(group(p).baseList.cards), list(NEW_BASE));
	assert.deepEqual([1, 2, 3].map((n) => own(n, p)), [['1 New 1'], ['1 Own 2'], ['1 Own 3']]);
	await assertSettled();
});

eachOrder('a Swap of a base card on A and a cartridge edit on B both survive', async (first) => {
	await seed();
	const p = await bothSync([
		[10, 'A', () => { const q = prism(); S.savePrism(applySwap(q, { outgoing: 'Opt', incoming: 'Ponder', deckIds: [deckOf(1, q).id] }).prism); }],
		[11, 'B', () => editCartridge(1, [card('New 1')])],
	], first);
	const swapped = list([...withoutCard(BASE, 'Opt'), card('Ponder')]);
	assert.deepEqual(list(group(p).baseList.cards), swapped);
	assert.deepEqual([1, 2, 3].map((n) => own(n, p)), [['1 New 1'], ['1 Own 2'], ['1 Own 3']]);
});

eachOrder('a Sleeve swap of a base card on A keeps its Separate sleeve in the cartridge B edited', async (first) => {
	await seed();
	await on('A', T(5), () => { const q = prism(); S.savePrism(P.addDeckToPrism(q, P.createDeck({ name: 'Other', bracket: 3, color: '#0000FF', stripePosition: 9, cards: [card('Ponder')] }))); });
	await on('A', T(6), sync);
	await on('B', T(7), load);
	const p = await bothSync([
		[10, 'A', () => { const q = prism(); S.savePrism(applySwap(q, { outgoing: 'Opt', incoming: 'Ponder', deckIds: [1, 2, 3].map((n) => deckOf(n, q).id), sleeve: true }).prism); }],
		[11, 'B', () => editCartridge(1, [card('New 1')])],
	], first);
	assert.deepEqual(own(1, p), ['1 New 1']);
	const sleeves = [1, 2, 3].map((n) => deckOf(n, p).cards.find((c) => c.name === 'Ponder').sleeve);
	assert.ok(sleeves[0]);
	assert.deepEqual(new Set(sleeves).size, 1);
});

eachOrder('copies of one card cut from the Base list on A and from the cartridge on B are all in Marks to Clear', async (first) => {
	await seed();
	await on('A', T(5), () => editCartridge(1, [card('Own 1'), forest(3)]));
	await on('A', T(6), sync);
	await on('B', T(7), load);
	const p = await bothSync([
		[10, 'A', () => editBase([...withoutCard(BASE, 'Forest'), forest(10)])],
		[11, 'B', () => editCartridge(1, [card('Own 1')])],
	], first);
	const d = deckOf(1, p);
	assert.equal(d.cards.find((c) => c.name === 'Forest').quantity, 10);
	// 15 copies to 10: the group's stripe was on them all, the cartridge's own on its 3 extra (#647).
	const open = (id) => removalOpenCopies(p.removedCards.find((r) => r.cardName === 'Forest' && r.deckId === id));
	assert.deepEqual([open(group(p).id), open(d.id)], [5, 3]);
});

for (const renamer of ['A', 'B']) {
	eachOrder(`a base card ${renamer} gives its full name stays a base card on both devices`, async (first) => {
		await seed();
		await on('A', T(5), () => editBase([...BASE, card('Fire')]));
		await on('A', T(6), sync);
		await on('B', T(7), load);
		const full = card('Fire // Ice');
		const p = await bothSync([
			[10, renamer, () => { const q = prism(); renameCards(q, new Map([['fire', full.name]])); S.savePrism(q); }],
			[11, renamer === 'A' ? 'B' : 'A', () => editBase([...NEW_BASE, card('Fire')])],
			[12, 'B', () => editCartridge(1, [card('New 1')])],
		], first);
		assert.deepEqual(list(group(p).baseList.cards), list([...NEW_BASE, full]));
		assert.deepEqual([1, 2, 3].map((n) => own(n, p)), [['1 New 1'], ['1 Own 2'], ['1 Own 3']]);
	});
}

test('a Base list that kept a second half beside renamed decks is renamed by the merge', async () => {
	await seed();
	await on('A', T(5), () => editBase([...BASE, card('Ice')]));
	await on('A', T(6), sync);
	await on('B', T(7), load);
	await on('A', T(10), () => {
		const q = prism();
		renameCards(q, new Map([['ice', 'Fire // Ice']]));
		group(q).baseList.cards.at(-1).name = 'Ice'; // as a page from before #644 leaves it
		S.savePrism(q);
	});
	await on('A', T(11), sync);
	await on('B', T(12), load);
	const p = await on('B', T(13), prism);
	assert.deepEqual([own(1, p), own(2, p)], [['1 Own 1'], ['1 Own 2']]);
});

eachOrder('a cartridge edit on B survives a Base list edit, a stop and a new conversion on A', async (first) => {
	await seed();
	const p = await bothSync([
		[10, 'B', () => editCartridge(1, [card('New 1')])],
		[11, 'A', () => editBase(NEW_BASE)],
		[12, 'A', stop],
		[13, 'A', () => convert()],
	], first);
	// Known limit: that deck keeps the Base list it was edited on, so the group goes back to ordinary variants.
	assert.equal(group(p).baseList, undefined);
	assert.deepEqual(list(deckOf(1, p).cards), list([...BASE, card('New 1')]));
	assert.deepEqual(list(deckOf(2, p).cards), list([...NEW_BASE, card('Own 2')]));
});

test('a cartridge a merge on A left alone and unsplit does not get base cards twice when B\'s group brings it back', async () => {
	await seed();
	await on('B', T(10), () => deleteCartridge(1));
	await on('B', T(11), () => editBase([ruka, card('First')]));
	await on('B', T(12), sync);
	await on('B', T(13), () => S.savePrism(P.addSplitToGroup(prism(), group().id)));
	await on('B', T(14), () => editBase([ruka, card('First'), card('Second')]));
	await on('A', T(15), () => deleteCartridge(3));
	await on('A', T(16), load);
	assert.equal(await on('A', T(17), () => prism().splitGroups.length), 0);
	await on('A', T(18), sync);
	await on('B', T(19), sync);
	await on('A', T(20), load);
	await on('B', T(21), load);
	const p = await on('A', T(22), prism);
	assert.ok(p.decks.some((d) => d.cards.some((c) => c.name === 'Own 2')));
	for (const d of p.decks) assert.deepEqual(d.cards.filter((c) => c.quantity !== 1), [], d.name);
	await assertSettled();
});

test('restoring a full backup drops the copy of a stopped Base list, which nothing cleaned', async () => {
	await seed();
	await on('A', T(10), stop);
	await on('A', T(11), () => {
		const file = localStorage.getItem('prism_data');
		assert.ok(file.includes('stoppedBaseList'));
		S.importAllData(file);
		assert.ok(!('stoppedBaseList' in group()));
	});
});

// A page from before #597 writes the groups, then each deck: the cloud halfway through such a save.
async function groupsUpOnly() {
	const p = prism();
	await window.supabase.createClient().from('prisms').update({ split_groups: p.splitGroups }).eq('id', p.id);
	const row = cloudRow(p.id);
	assert.ok(!row.split_groups[0].baseList.cards.some((c) => c.name === 'Shock'));
	assert.ok(row.decks.every((d) => d.deck_cards.some((c) => c.card_name === 'Shock')));
}

test('a Base list save cut off between its groups and its decks reaches B whole, beside B\'s cartridge edit', async () => {
	await seed();
	await on('B', T(9), () => editCartridge(1, [card('New 1')]));
	await on('A', T(10), () => editBase(NEW_BASE));
	await on('A', T(10), groupsUpOnly);
	await on('B', T(12), load);
	for (const device of ['B', 'A']) {
		await on(device, T(13), load);
		const p = await on(device, T(14), prism);
		assert.deepEqual(list(group(p).baseList.cards), list(NEW_BASE), device);
		assert.deepEqual([1, 2, 3].map((n) => own(n, p)), [['1 New 1'], ['1 Own 2'], ['1 Own 3']], device);
	}
	await assertSettled();
});

test('B loading between the groups and the decks of a Base list save reads every deck right, then and after', async () => {
	await seed();
	await on('A', T(10), () => editBase(NEW_BASE));
	await on('A', T(10), groupsUpOnly);
	const pulled = await on('B', T(11), async () => { await load(); return [1, 2, 3].map((n) => own(n)); });
	assert.deepEqual(pulled, [['1 Own 1'], ['1 Own 2'], ['1 Own 3']]);
	await on('A', T(11), sync);
	await on('B', T(12), load);
	const p = await on('B', T(14), prism);
	assert.deepEqual([1, 2, 3].map((n) => own(n, p)), pulled);
	await assertSettled();
});

eachOrder('a cartridge edit dated just after a Base list save is the player\'s, not part of it', async (first) => {
	await seed();
	const p = await bothSync([
		[10, 'A', () => editBase([...BASE, card('First')])],
		[10 + 100 / 60000, 'A', () => editCartridge(1, [card('New 1')])],
		[11, 'B', () => editBase(NEW_BASE)],
	], first);
	assert.deepEqual(list(group(p).baseList.cards), list(NEW_BASE));
	assert.deepEqual([1, 2, 3].map((n) => own(n, p)), [['1 New 1'], ['1 Own 2'], ['1 Own 3']]);
});

eachOrder('two devices\' edits of a cartridge, both just after the same Base list save, end on the later', async (first) => {
	await seed();
	await on('A', T(9), () => editBase([...BASE, card('First')]));
	await on('A', T(9), sync);
	await on('B', T(9), load);
	const p = await bothSync([
		[9 + 60 / 60000, 'A', () => editCartridge(1, [card('Older')])],
		[9 + 90 / 60000, 'B', () => editCartridge(1, [card('Later')])],
	], first);
	assert.deepEqual(own(1, p), ['1 Later']);
});

eachOrder('a rename after a Base list save is no edit of the cartridge: B\'s earlier edit stays', async (first) => {
	await seed();
	await on('A', T(5), () => editBase([...BASE, card('Fire')]));
	await on('A', T(6), sync);
	await on('B', T(7), load);
	const p = await bothSync([
		[10, 'B', () => editCartridge(1, [card('New 1')])],
		[11, 'A', () => editBase([...NEW_BASE, card('Fire')])],
		[12, 'A', () => { const q = prism(); renameCards(q, new Map([['fire', 'Fire // Ice']])); S.savePrism(q); }],
	], first);
	assert.deepEqual(list(group(p).baseList.cards), list([...NEW_BASE, card('Fire // Ice')]));
	assert.deepEqual([1, 2, 3].map((n) => own(n, p)), [['1 New 1'], ['1 Own 2'], ['1 Own 3']]);
});

eachOrder('a base card made the commander, which cartridge 1 had as its own, is no edit of that cartridge', async (first) => {
	await seed();
	const plain = [card('Ruka'), ...BASE.slice(1)];
	await on('A', T(5), () => { editBase(plain); editCartridge(1, [ruka, card('Own 1')]); });
	await on('A', T(6), sync);
	await on('B', T(7), load);
	const p = await bothSync([
		[10, 'B', () => editCartridge(1, [ruka, card('New 1')])],
		[11, 'A', () => editBase(BASE)],
	], first);
	assert.deepEqual([1, 2, 3].map((n) => own(n, p)), [['1 New 1'], ['1 Own 2'], ['1 Own 3']]);
	assert.deepEqual(list(deckOf(1, p).cards), list([...BASE, card('New 1')]));
});

eachOrder('a Swap that changes the Base list and a cartridge\'s own cards is an edit of that cartridge', async (first) => {
	await seed();
	const opts = [...withoutCard(BASE, 'Opt'), card('Opt', 4)];
	await on('A', T(5), () => editBase(opts));
	await on('A', T(6), () => editCartridge(1, [card('Opt')]));
	await on('A', T(7), sync);
	await on('B', T(8), load);
	const p = await bothSync([
		[10, 'B', () => editCartridge(1, [card('Older')])],
		[11, 'A', () => { const q = prism(); S.savePrism(applySwap(q, { outgoing: 'Opt', incoming: 'Ponder', copies: 3, deckIds: [deckOf(1, q).id] }).prism); }],
	], first);
	assert.deepEqual([1, 2, 3].map((n) => own(n, p)), [['1 Ponder'], ['1 Own 2'], ['1 Own 3']]);
});

// The cloud's PRISM, bar deck history, which is only a log and goes up apart from the save.
const listsUp = (id) => {
	const row = structuredClone(cloudRow(id));
	for (const d of row.decks) delete d.deck_history;
	return row;
};

for (const [name, change] of [['in use', () => editBase(NEW_BASE)], ['stopped', stop]]) {
	test(`without save_prism_decks, a PRISM with a Base list ${name} sends nothing and stays pending until it is back`, async (t) => {
		const errors = t.mock.method(console, 'error', () => {}).mock;
		await seed();
		const id = await on('A', T(9), () => prism().id);
		const before = listsUp(id);
		const baseline = () => structuredClone(S.loadStorage().syncState.prismBaselines[id]);
		const synced = await on('A', T(9), baseline);
		const statuses = [];
		const off = S.onSyncStatusChange((status) => statuses.push(status));
		missingRpcs.add('save_prism_decks');
		await on('A', T(10), change);
		await on('A', T(11), sync);
		off();
		assert.deepEqual(statuses, ['syncing', 'failed']);
		assert.equal(errors.callCount(), 1);
		assert.match(errors.calls[0].arguments[0], /Base list/);
		await on('A', T(12), load);
		assert.deepEqual(listsUp(id), before);
		assert.deepEqual(await on('A', T(13), baseline), synced);

		missingRpcs.delete('save_prism_decks');
		await on('A', T(14), sync);
		await on('B', T(15), load);
		await assertSettled();
		assert.deepEqual(list(deckOf(2, await on('B', T(95), prism)).cards), list([...(name === 'stopped' ? BASE : NEW_BASE), card('Own 2')]));
	});
}

test('without save_prism_decks, an Unsplit of a group the cloud still has a Base list for sends nothing', async (t) => {
	t.mock.method(console, 'error', () => {});
	await seed();
	const id = await on('A', T(9), () => prism().id);
	const before = listsUp(id);
	missingRpcs.add('save_prism_decks');
	await on('A', T(10), () => { const p = prism(); S.savePrism(unsplitWithRemovals(p, group(p).id)); });
	await on('A', T(11), sync);
	assert.deepEqual(listsUp(id), before);
});
