// #495: each save that changes a deck's cards adds one dated entry to that
// deck's history, through the real build-page handlers and savePrism.
import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { on, reset, cloudRow, signInAs } from './helpers/two-devices.mjs';

// Permissive DOM fakes for the build-page handlers (as in restore-decklist.test.js).
function fakeElement() {
	const own = { value: '', querySelectorAll: () => [], querySelector: () => null, closest: () => null };
	const el = new Proxy(function () {}, {
		get: (_, key) => {
			if (key in own) return own[key];
			if (key === Symbol.toPrimitive) return () => '';
			if (typeof key === 'symbol') return undefined;
			return el;
		},
		set: (_, key, v) => { own[key] = v; return true; },
		apply: () => el,
	});
	return el;
}
Object.assign(globalThis.document, { getElementById: () => fakeElement(), querySelectorAll: () => [], createElement: () => fakeElement(), createTextNode: () => fakeElement(), body: fakeElement() });

// A Moxfield deck behind the import proxy; Scryfall is never asked (names cached).
let moxfield = [];
globalThis.fetch = async (url) => (url === '/api/moxfield-edge'
	? new Response(JSON.stringify({ name: 'Site deck', publicId: 'abc', boards: { mainboard: { cards: Object.fromEntries(moxfield.map(([n, q]) => [n, { quantity: q, card: { name: n, type_line: '' } }])) } } }))
	: new Response('{}', { status: 500 }));
globalThis.FileReader = class { readAsText(file) { this.onload({ target: { result: file.text } }); } };

const { ensureAuthReady } = await import('../js/modules/auth.js');
const S = await import('../js/modules/storage.js');
const { createPrism, createDeck, splitDeck, updateDeckInPrism } = await import('../js/modules/processor.js');
const { applySwap } = await import('../js/modules/swap.js');
const { queueSwap, applyDeck } = await import('../js/modules/swap-queue.js');
const { exportToJSON } = await import('../js/modules/export.js');
const { buildPrismFromJson } = await import('../js/modules/prism-import.js');
const { prismHistory, HISTORY_LIMIT } = await import('../js/modules/deck-history.js');
const { state } = await import('../js/core/state.js');
const { handleEditClick, handleEditConfirm, handleDeleteConfirm } = await import('../js/features/deck-list.js');
const { deckHistoryHtml } = await import('../js/features/deck-history-dialog.js');
const { handleDeckSubmit, openAddDeckDialog, closeDeckDialog } = await import('../js/features/deck-form.js');
const { handleDeckUrlImport, handleFileUpload } = await import('../js/features/deck-import.js');
state.elements = new Proxy({}, { get: (t, k) => (t[k] ??= fakeElement()) });
await ensureAuthReady();

const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
const card = (name, quantity = 1, extra = {}) => ({ name, quantity, isCommander: false, isBasicLand: false, ...extra });
const deck = (id, stripePosition, color, cards) => createDeck({ id, name: id, bracket: 2, color, stripePosition, cards });
const NAMES = ['Opt', 'Ponder', 'Island', 'Sol Ring', 'Shock', 'Brainstorm', 'Duress', 'Mountain'];
const HISTORY_KEY = 'prism_deck_history';

// Two Constructed decks that were here before history shipped.
function start() {
	reset();
	localStorage.setItem('scryfall_canonical_cache', JSON.stringify(Object.fromEntries(NAMES.map((n) => [n.toLowerCase(), n]))));
	const prism = createPrism('P');
	prism.decks = [
		deck('Alpha', 1, '#FF0000', [card('Opt'), card('Ponder'), card('Island', 10)]),
		deck('Beta', 2, '#0000FF', [card('Opt'), card('Sol Ring')]),
	];
	S.savePrism(prism);
	S.setCurrentPrism(prism.id);
	localStorage.removeItem(HISTORY_KEY);
	state.currentPrism = S.getCurrentPrism();
}
const history = (deckId, prismId = state.currentPrism.id) => prismHistory(prismId)[deckId] || [];
const log = (deckId, prismId) => history(deckId, prismId).map((e) => [e.kind, ...e.changes]);
async function edit(list, deckId = 'Alpha') {
	handleEditClick(deckId);
	state.elements.deckList.value = list;
	await handleEditConfirm();
}
const RIGHT = '1 Opt\n1 Ponder\n10 Island';

test('a form edit records one dated entry with the copies gained and lost', async () => {
	start();
	await on('A', T(5), () => edit('2 Opt\n1 Sol Ring\n8 Island'));
	assert.deepEqual(history('Alpha').map(({ at, kind, changes }) => ({ at, kind, changes })), [
		{ at: T(5), kind: 'edit', changes: ['+1 Opt', '+1 Sol Ring', '-1 Ponder', '-2 Island'] },
	]);
	assert.deepEqual(log('Beta'), [], 'the other deck did not change');
});

test('a save that changes no cards records nothing', async () => {
	start();
	handleEditClick('Alpha');
	state.elements.deckName.value = 'Renamed';
	state.elements.deckList.value = '10 island\n1 Ponder\n1 opt';
	await handleEditConfirm();
	assert.equal(state.currentPrism.decks[0].name, 'Renamed');
	S.savePrism(state.currentPrism);
	assert.deepEqual(log('Alpha'), []);
});

test('a URL re-import and a file upload are labelled as imports, and the next form edit is not', async () => {
	start();
	moxfield = [['Opt', 1], ['Shock', 1]];
	handleEditClick('Alpha');
	state.elements.deckUrl.value = 'https://moxfield.com/decks/abc';
	await handleDeckUrlImport();
	await handleEditConfirm();
	handleEditClick('Alpha');
	handleFileUpload({ target: { files: [{ name: 'list.txt', text: '1 Opt\n1 Duress' }] } });
	await handleEditConfirm();
	await edit('1 Opt\n1 Brainstorm');
	assert.deepEqual(log('Alpha'), [
		['edit', '+1 Brainstorm', '-1 Duress'],
		['import', '+1 Duress', '-1 Shock'],
		['import', '+1 Shock', '-1 Ponder', '-10 Island'],
	]);
});

test('an import the player cancelled does not label the next edit', async () => {
	start();
	handleEditClick('Alpha');
	handleFileUpload({ target: { files: [{ name: 'list.txt', text: '1 Shock' }] } });
	closeDeckDialog();
	await edit('1 Opt\n1 Duress');
	assert.equal(history('Alpha')[0].kind, 'edit');
});

test('a Swap records one entry in each deck it changes', () => {
	start();
	const { prism } = applySwap(S.getCurrentPrism(), { outgoing: 'Opt', incoming: 'Brainstorm', deckIds: ['Alpha', 'Beta'] });
	S.savePrism(prism, 'swap');
	for (const id of ['Alpha', 'Beta']) assert.deepEqual(log(id), [['swap', '+1 Brainstorm', '-1 Opt']]);
});

test('Planned swaps applied together are one save, so one entry', () => {
	start();
	let prism = queueSwap(S.getCurrentPrism(), { incoming: 'Shock', deckId: 'Alpha', outgoing: 'Opt' });
	prism = queueSwap(prism, { incoming: 'Duress', deckId: 'Alpha', outgoing: 'Ponder' });
	S.savePrism(prism);
	S.savePrism(applyDeck(prism, prism.plannedSwaps.map(({ id }) => ({ id }))).prism, 'swap');
	assert.deepEqual(log('Alpha'), [['swap', '+1 Shock', '+1 Duress', '-1 Opt', '-1 Ponder']]);
});

test('the Swap Planner page labels every save of an applied Swap', async () => {
	const { readFileSync } = await import('node:fs');
	const page = readFileSync(new URL('../js/swap-planner.js', import.meta.url), 'utf8');
	const saves = [...page.matchAll(/savePrism\(\s*\w+\.prism\b\s*([^)]*)\)/g)]; // applySwap and applyDeck return { prism, ... }
	assert.ok(saves.length > 0);
	for (const [call, source] of saves) assert.match(source, /^,\s*['"]swap['"]/, call);
});

test('a new deck gets one "added" entry, with no line per card', async () => {
	start();
	openAddDeckDialog();
	state.elements.deckName.value = 'Gamma';
	state.elements.deckFormat.value = 'constructed';
	state.elements.deckColor.value = '#00FF00';
	state.elements.deckList.value = '4 Shock\n20 Mountain';
	await handleDeckSubmit();
	const gamma = state.currentPrism.decks.find((d) => d.name === 'Gamma');
	assert.deepEqual(log(gamma.id), [['added']]);
	assert.deepEqual(log('Alpha'), []);
});

test('a split keeps the deck\'s history and starts one for the new variant', async () => {
	start();
	await edit('1 Opt');
	S.savePrism(splitDeck(S.getCurrentPrism(), 'Alpha', 2));
	const variant = S.getCurrentPrism().decks.find((d) => d.splitGroupId && d.id !== 'Alpha');
	assert.deepEqual(log('Alpha'), [['edit', '-1 Ponder', '-10 Island']]);
	assert.deepEqual(log(variant.id), [['added']]);
});

test('a card moved to the Sideboard is two lines', () => {
	start();
	S.savePrism(updateDeckInPrism(state.currentPrism, 'Beta', { cards: [card('Opt'), card('Sol Ring', 1, { isSideboard: true })] }));
	assert.deepEqual(log('Beta'), [['edit', '+1 SB: Sol Ring', '-1 Sol Ring']]);
});

test('the wrong list pasted, then the right one put back, is two opposite entries (#565)', async () => {
	start();
	await edit('1 Shock\n12 Island');
	await edit(RIGHT);
	assert.deepEqual(log('Alpha'), [
		['edit', '+1 Opt', '+1 Ponder', '-1 Shock', '-2 Island'],
		['edit', '+2 Island', '+1 Shock', '-1 Opt', '-1 Ponder'],
	]);
});

test('deleting a deck or a PRISM deletes its history', async () => {
	start();
	await edit('1 Opt');
	await edit('1 Opt', 'Beta');
	state.deckToDelete = 'Alpha';
	handleDeleteConfirm();
	assert.deepEqual(log('Alpha'), []);
	assert.equal(log('Beta').length, 1);
	S.deletePrism(state.currentPrism.id);
	assert.doesNotMatch(localStorage.getItem(HISTORY_KEY), /changes/);
});

const swapFirstCard = (deckId, name) => S.savePrism(updateDeckInPrism(S.getCurrentPrism(), deckId, { cards: [card(name)] }));

test('the 101st entry drops the oldest', () => {
	start();
	for (let i = 0; i <= HISTORY_LIMIT; i++) swapFirstCard('Alpha', `Card ${i}`);
	assert.equal(HISTORY_LIMIT, 100);
	assert.equal(history('Alpha').length, 100);
	assert.deepEqual(history('Alpha')[0].changes, ['+1 Card 100', '-1 Card 99'], 'newest first, saves in one millisecond included');
	assert.deepEqual(history('Alpha')[99].changes, ['+1 Card 1', '-1 Card 0']);
});

test('a mark reads and writes no history', () => {
	start();
	swapFirstCard('Alpha', 'Shock');
	const { getItem, setItem } = localStorage;
	const touched = [];
	localStorage.getItem = (k) => { touched.push(k); return getItem(k); };
	localStorage.setItem = (k, v) => { touched.push(k); return setItem(k, v); };
	try {
		const prism = S.getCurrentPrism();
		prism.markedCards = ['Shock'];
		S.savePrism(prism);
	} finally {
		Object.assign(localStorage, { getItem, setItem });
	}
	assert.ok(touched.includes('prism_data'));
	assert.ok(!touched.includes(HISTORY_KEY));
});

// Browsers count UTF-16 code units over every key; most allow about 5 million.
function limitStorage(limit) {
	const { setItem, removeItem } = localStorage;
	const held = new Map([HISTORY_KEY, 'prism_data', 'filler'].map((k) => [k, (localStorage.getItem(k) || '').length]));
	localStorage.setItem = (k, v) => {
		const others = [...held].reduce((sum, [key, size]) => sum + (key === k ? 0 : size), 0);
		if (others + v.length > limit) throw new Error('QuotaExceededError');
		held.set(k, v.length);
		setItem(k, v);
	};
	localStorage.removeItem = (k) => { held.delete(k); removeItem(k); };
	return () => Object.assign(localStorage, { setItem, removeItem });
}

test('a full localStorage costs history, never deck data', async () => {
	start();
	for (let i = 0; i < 40; i++) swapFirstCard('Alpha', `Card ${i}`);
	const release = limitStorage(localStorage.getItem('prism_data').length + localStorage.getItem(HISTORY_KEY).length + 50);
	try {
		const big = Array.from({ length: 30 }, (_, i) => card(`Big card ${i}`));
		await on('A', T(60), () => S.savePrism(updateDeckInPrism(S.getCurrentPrism(), 'Beta', { cards: big })));
		assert.equal(S.getCurrentPrism().decks.find((d) => d.id === 'Beta').cards.length, 30, 'the deck was saved');
		assert.equal(history('Beta')[0].changes.length, 32, 'and its entry, the newest');
		const kept = history('Alpha');
		assert.ok(kept.length > 0 && kept.length < 40, `the older entries gave way (${kept.length} left)`);
		assert.deepEqual(kept[0].changes, ['+1 Card 39', '-1 Card 38'], 'oldest first');
	} finally {
		release();
	}
});

test('with no history left to give up, a full localStorage still fails the save out loud', () => {
	start();
	const release = limitStorage(localStorage.getItem('prism_data').length + 10);
	try {
		assert.throws(() => S.savePrism(updateDeckInPrism(S.getCurrentPrism(), 'Beta', { cards: Array.from({ length: 30 }, (_, i) => card(`Big card ${i}`)) })), /LocalStorage may be full/);
	} finally {
		release();
	}
});

test('history that cannot be read stops no save, sync, page load, delete or save with storage full', async (t) => {
	t.mock.method(console, 'error', () => {});
	start();
	const { id } = state.currentPrism;
	const beta = () => S.getPrism(id).decks.find((d) => d.id === 'Beta').cards[0].name;
	const corrupt = () => localStorage.setItem(HISTORY_KEY, JSON.stringify({ [id]: { Alpha: [null, null], Beta: [null, null] } }));
	await on('A', T(5), async () => {
		await signInAs('u1');
		corrupt();
		swapFirstCard('Beta', 'Shock');
		mock.timers.tick(2000); // the debounce
	});
	assert.equal(cloudRow(id).decks.find((d) => d.id === 'Beta').deck_cards[0].card_name, 'Shock', 'the save was queued and went up');
	await on('A', T(6), async () => {
		corrupt();
		await S.syncWithSupabase();
		await S.forceSyncCurrentPrism();
		assert.equal(S.isCloudLoadFailed(), false);
	});
	corrupt();
	const release = limitStorage(localStorage.getItem('prism_data').length + localStorage.getItem(HISTORY_KEY).length + 50);
	try {
		S.savePrism(updateDeckInPrism(S.getPrism(id), 'Beta', { cards: [card('B'.repeat(120))] }));
		assert.equal(beta(), 'B'.repeat(120), 'it gives way to the deck');
	} finally {
		release();
	}
	corrupt();
	S.deletePrism(id);
	assert.equal(S.getPrism(id), null);
});

test('a localStorage that refuses every write fails the save instead of hanging', async () => {
	start();
	await edit('1 Opt');
	const { setItem } = localStorage;
	let writes = 0;
	localStorage.setItem = () => { if (++writes > 200) process.exit(9); throw new Error('blocked'); };
	try {
		assert.throws(() => swapFirstCard('Beta', 'Shock'), /LocalStorage may be full/);
	} finally {
		localStorage.setItem = setItem;
	}
	assert.equal(history('Alpha').length, 1, 'and the history is as it was');
});

test('a room with space for the deck but not its entry saves the deck', () => {
	start();
	const release = limitStorage(localStorage.getItem('prism_data').length + 60);
	try {
		swapFirstCard('Beta', 'Shock');
		assert.deepEqual(S.getCurrentPrism().decks.find((d) => d.id === 'Beta').cards.map((c) => c.name), ['Shock']);
	} finally {
		release();
	}
});

test('all history together stays under a fifth of localStorage, newest kept', () => {
	start();
	const line = (i, n) => `+1 A card with a long name, number ${i} ${n}`;
	const big = Object.fromEntries(['Alpha', 'Beta'].map((id, d) => [id, Array.from({ length: 100 }, (_, i) => (
		{ id: `${id}-${i}`, at: T(-(i * 2 + d)), kind: 'edit', changes: Array.from({ length: 200 }, (_, n) => line(i, n)) }))]));
	localStorage.setItem(HISTORY_KEY, JSON.stringify({ [state.currentPrism.id]: big }));
	swapFirstCard('Alpha', 'Shock');
	const raw = localStorage.getItem(HISTORY_KEY);
	assert.ok(raw.length <= 1_000_000, `${raw.length} characters`);
	assert.ok(raw.length > 900_000, `${raw.length} characters`);
	assert.equal(history('Alpha')[0].changes[0], '+1 Shock');
	assert.ok(Math.abs(history('Alpha').length - history('Beta').length) <= 2, 'the oldest go, whichever deck they are on');
});

const backup = () => JSON.parse(exportToJSON(S.getCurrentPrism()));

test('a backup restored as a new PRISM brings its history', async () => {
	start();
	await edit('1 Opt');
	const copy = buildPrismFromJson(backup(), { preserveId: false });
	S.savePrism(copy);
	assert.deepEqual(log(copy.decks[0].id, copy.id), [['edit', '-1 Ponder', '-10 Island']]);
	assert.deepEqual(history(copy.decks[0].id, copy.id), history('Alpha'), 'dates and all');
	// Nothing left on the PRISM itself, so the next saves don't carry it.
	assert.doesNotMatch(localStorage.getItem('prism_data'), /-10 Island/);
});

test('a backup restored over its PRISM merges histories and records what it changed as an import', async () => {
	start();
	await on('A', T(5), () => edit('1 Opt'));
	const file = backup();
	await on('A', T(6), () => edit('1 Shock'));
	await on('A', T(7), () => S.savePrism(buildPrismFromJson(file), 'import'));
	assert.deepEqual(log('Alpha'), [
		['import', '+1 Opt', '-1 Shock'],
		['edit', '+1 Shock', '-1 Opt'],
		['edit', '-1 Ponder', '-10 Island'],
	]);
	assert.deepEqual(log('Beta'), [], 'the file holds the same Beta');
});

test('a backup from before history still imports, and its decks start here', () => {
	start();
	const file = backup();
	for (const d of file.prism.decks) delete d.history;
	const copy = buildPrismFromJson(file, { preserveId: false });
	S.savePrism(copy);
	assert.deepEqual(log(copy.decks[0].id, copy.id), [['added']]);
});

test('malformed history in a backup is dropped, the rest imports', async () => {
	start();
	await edit('1 Opt');
	const file = backup();
	const [good] = file.prism.decks[0].history;
	file.prism.decks[0].history.push(
		null, 'x', { ...good, id: '"><img src=x>' }, { ...good, id: '49500000-0000-4000-8000-000000000001', kind: 'undo' },
		{ ...good, id: '49500000-0000-4000-8000-000000000002', at: 'yesterday' },
		{ ...good, id: '49500000-0000-4000-8000-000000000003', at: 8.64e15 },
		{ ...good, id: '49500000-0000-4000-8000-000000000004', changes: 'lots' },
		{ ...good, id: '49500000-0000-4000-8000-000000000005', at: '2026-10-01T00:00:00+02:00', changes: ['+1 Shock', 5, '<b>'] },
	);
	file.prism.decks[1].history = 'none';
	const copy = buildPrismFromJson(file, { preserveId: false });
	S.savePrism(copy);
	assert.deepEqual(history(copy.decks[0].id, copy.id), [good,
		{ id: '49500000-0000-4000-8000-000000000005', at: '2026-09-30T22:00:00.000Z', kind: 'edit', changes: ['+1 Shock'] }]);
	assert.deepEqual(log(copy.decks[1].id, copy.id), [['added']]);
});

test('the dialog lists dated, labelled entries, or says there are none', (t) => {
	t.mock.method(document, 'createElement', () => ({ // what escapeHtml asks of a real div
		set textContent(text) { this.innerHTML = String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); },
	}));
	const html = deckHistoryHtml([
		{ id: '1', at: T(5), kind: 'swap', changes: ['+1 Farseek', '-2 SB: <b>Duress'] },
		{ id: '2', at: T(0), kind: 'added', changes: [] },
	]);
	assert.match(html, /<strong>Swap<\/strong>[^]*<li>\+1 Farseek<\/li><li>−2 &lt;b&gt;Duress \(Sideboard\)<\/li>[^]*<strong>Deck added<\/strong>/);
	assert.match(html, /<time[^>]*>Nov 1, 2026/);
	assert.doesNotMatch(html, /Only the latest/);
	assert.match(deckHistoryHtml([]), /No changes yet/);
});

test('a card name with odd spacing or a line break does not stop the dialog', () => {
	const html = deckHistoryHtml([{ id: 'x', at: '2026-01-01T00:00:00Z', kind: 'edit', changes: ['+1 Op\nt', '-1  Opt', '+1 Opt\u2028x', '-2 SB: Shock'] }]);
	assert.equal(html.match(/<li>[+−]/g).length, 4);
});

test('a file for a stored PRISM that is not the open one asks before replacing it', async () => {
	reset();
	const { handleJsonImport, answerImportReplace } = await import('../js/features/deck-import.js');
	const { state } = await import('../js/core/state.js');
	const { elements, currentPrism } = state;
	const attrs = new Set();
	const nameEl = {};
	state.elements = { importReplaceName: nameEl, importReplaceDialog: { setAttribute: (a) => attrs.add(a), removeAttribute: (a) => attrs.delete(a) } };
	try {
		const make = (name) => {
			const prism = createPrism(name);
			prism.decks = [createDeck({ name: `${name} deck`, bracket: 2, color: '#FF0000', stripePosition: 1, cards: [{ name: 'Opt', quantity: 1 }] })];
			S.savePrism(prism);
			return prism;
		};
		const [other, open] = [make('Other'), make('Open')];
		state.currentPrism = S.getPrism(open.id);
		const file = JSON.parse(exportToJSON(S.getPrism(other.id)));
		(file.prism || file).name = 'Trick';
		(file.prism || file).decks[0].name = 'From file';
		const send = () => handleJsonImport({ target: { files: [{ text: JSON.stringify(file) }] } });
		const deckNames = (id) => S.getPrism(id).decks.map((d) => d.name);

		send();
		assert.ok(attrs.has('open'));
		assert.equal(nameEl.textContent, 'Other', 'the stored name, not the file\'s');
		assert.deepEqual(deckNames(other.id), ['Other deck'], 'nothing changes before the answer');

		answerImportReplace(false);
		assert.ok(!attrs.has('open'));
		assert.deepEqual([S.getAllPrisms().length, deckNames(other.id)], [3, ['Other deck']]);

		state.currentPrism = S.getPrism(open.id);
		send();
		answerImportReplace(true);
		assert.deepEqual([S.getAllPrisms().length, deckNames(other.id)], [3, ['From file']]);

		send();
		assert.ok(!attrs.has('open'), 'the open PRISM\'s own backup asks nothing');
	} finally {
		Object.assign(state, { elements, currentPrism });
	}
});

test('a file with an unreadable deck comes in as a new PRISM and deletes nothing', async () => {
	reset();
	const { handleJsonImport } = await import('../js/features/deck-import.js');
	const prism = createPrism('P');
	prism.decks = ['One', 'Two'].map((name, i) => createDeck({ name, bracket: 2, color: '#FF0000', stripePosition: i + 1, cards: [{ name: 'Opt', quantity: 1 }] }));
	S.savePrism(prism);
	const file = JSON.parse(exportToJSON(S.getPrism(prism.id)));
	const decks = (file.prism || file).decks;
	for (const damaged of [null, { ...decks[1], cards: null }]) {
		decks[1] = damaged;
		handleJsonImport({ target: { files: [{ text: JSON.stringify(file) }] } });
		assert.deepEqual(S.getPrism(prism.id).decks.map((d) => [d.name, d.cards.length]), [['One', 1], ['Two', 1]]);
	}
	assert.equal(S.getAllPrisms().length, 3);
	const { unreadableDecks } = await import('../js/modules/prism-import.js');
	for (const wrong of [{ foo: 1 }, { prism: {} }, { decks: 'x' }]) {
		assert.throws(() => buildPrismFromJson(wrong, { preserveId: !unreadableDecks(wrong) }), /Invalid PRISM JSON format/);
	}
});
