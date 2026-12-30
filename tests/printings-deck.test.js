// Card printings (#624) through the real Edit dialog save, the picker's change
// and two-device sync: which printing a card shows, and that none is lost.
import test from 'node:test';
import assert from 'node:assert/strict';
import { beforeDeckWrite, on, reset } from './helpers/two-devices.mjs';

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

const { ensureAuthReady } = await import('../js/modules/auth.js');
const S = await import('../js/modules/storage.js');
const { createPrism, createDeck, processCards } = await import('../js/modules/processor.js');
const { state } = await import('../js/core/state.js');
const { handleEditClick, handleEditConfirm } = await import('../js/features/deck-list.js');
const { setPrinting } = await import('../js/modules/printings.js');
const { openPrintingPicker, setupPrintingPicker } = await import('../js/features/printing-picker.js');
const { exportToJSON } = await import('../js/modules/export.js');
const { buildPrismFromJson } = await import('../js/modules/prism-import.js');
state.elements = new Proxy({}, { get: (t, k) => (t[k] ??= fakeElement()) });
await ensureAuthReady();

const T = (min) => new Date(Date.parse('2026-11-01T10:00:00.000Z') + min * 60000).toISOString();
const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });
const NAMES = ['Opt', 'Ponder', 'Sol Ring', 'Shock'];

function start() {
	const prism = createPrism('P');
	prism.decks = [
		createDeck({ id: 'Alpha', name: 'Alpha', bracket: 2, color: '#FF0000', stripePosition: 1, cards: [card('Sol Ring'), card('Opt')] }),
		createDeck({ id: 'Beta', name: 'Beta', bracket: 2, color: '#0000FF', stripePosition: 2, cards: [card('Sol Ring'), card('Ponder')] }),
	];
	S.savePrism(prism);
	S.setCurrentPrism(prism.id);
	show();
}
function show() {
	state.currentPrism = S.getCurrentPrism();
	state.processedCards = processCards(state.currentPrism);
}
async function paste(list, deckId = 'Alpha') {
	show();
	localStorage.setItem('scryfall_canonical_cache', JSON.stringify(Object.fromEntries(NAMES.map((n) => [n.toLowerCase(), n]))));
	handleEditClick(deckId);
	if (list !== null) state.elements.deckList.value = list;
	await handleEditConfirm();
}
function pick(name, key) {
	const prism = S.getCurrentPrism();
	setPrinting(prism, name, key);
	S.savePrism(prism);
}
const shown = (name, prism = S.getCurrentPrism()) => processCards(prism).find((c) => c.name === name)?.printingKey;
const names = (deckId) => S.getCurrentPrism().decks.find((d) => d.id === deckId).cards.map((c) => c.name).sort();
const A = (min, fn) => on('A', T(min), fn);
const B = (min, fn) => on('B', T(min), fn);

test('decks that list different printings show the newest one, and a plain list changes nothing', async () => {
	reset();
	await A(0, start);
	assert.equal(await A(0, () => shown('Sol Ring')), undefined, 'unknown: no printing');
	await A(1, () => paste('1 Sol Ring (C21) 263\n1 Opt'));
	await A(2, () => paste('1 Sol Ring (LTC) 284 *F*\n1 Ponder', 'Beta'));
	assert.equal(shown('Sol Ring'), 'ltc/284/foil');
	assert.equal(shown('Opt'), undefined);
	await A(3, () => paste('1 Sol Ring\n1 Opt\n1 Shock'));
	await A(4, () => paste('1 Sol Ring\n1 Ponder', 'Beta'));
	assert.equal(shown('Sol Ring'), 'ltc/284/foil', 'neither the plain list nor its deck erases it');
});

test('a printing never changes batches, keys or marks', async () => {
	reset();
	await A(0, start);
	const strip = () => processCards(S.getCurrentPrism()).map((c) => ({ ...c, printingKey: undefined }));
	const before = strip();
	await A(1, () => pick('Sol Ring', 'c21/263'));
	assert.equal(shown('Sol Ring'), 'c21/263');
	assert.deepEqual(strip(), before);
});

test('a re-import keeps a hand pick until the source changes its printing', async () => {
	reset();
	await A(0, start);
	await A(1, () => paste('1 Sol Ring (C21) 263\n1 Opt'));
	await A(2, () => pick('Sol Ring', 'ltc/284/foil'));
	await A(3, () => paste('1 Sol Ring (C21) 263\n1 Opt'));
	assert.equal(shown('Sol Ring'), 'ltc/284/foil');
	await A(4, () => paste('1 Sol Ring (CMM) 703\n1 Opt'));
	assert.equal(shown('Sol Ring'), 'cmm/703', 'the source changed, so it wins');
	await A(5, () => pick('Opt', 'sta/19'));
	await A(6, () => paste('1 Sol Ring (CMM) 703\n1 Opt (DOM) 60'));
	assert.equal(shown('Opt'), 'sta/19', 'the first printing a source gives is not a change');
});

test('the Edit dialog shows plain names, and saving it untouched keeps every printing', async () => {
	reset();
	await A(0, start);
	await A(1, () => paste('1 Sol Ring (C21) 263 *F*\n1 Opt'));
	await A(2, () => { show(); handleEditClick('Alpha'); });
	assert.equal(state.elements.deckList.value, '1 Sol Ring\n1 Opt');
	await A(3, () => paste(null));
	assert.equal(shown('Sol Ring'), 'c21/263/foil');
});

test('a wrong list put right keeps the printing picked in between', async () => {
	reset();
	await A(0, start);
	await A(1, () => paste('2 Sol Ring\n1 Opt'));
	await A(2, () => pick('Sol Ring', 'c21/263'));
	await A(3, () => paste('1 Sol Ring\n1 Opt'));
	assert.equal(shown('Sol Ring'), 'c21/263');
});

test('a pick and a list edit made on two devices both survive, whichever is newer', async () => {
	reset();
	await A(0, async () => { start(); await S.forceSyncCurrentPrism(); });
	await B(1, () => S.syncWithSupabase());
	await A(2, async () => { await paste('1 Sol Ring\n1 Opt\n1 Shock'); await S.forceSyncCurrentPrism(); });
	await B(3, async () => { pick('Sol Ring', 'c21/263'); await S.forceSyncCurrentPrism(); });
	assert.deepEqual(await B(4, () => names('Alpha')), ['Opt', 'Shock', 'Sol Ring'], 'the later pick keeps the list edit');
	await A(5, () => S.syncWithSupabase());
	assert.equal(await A(5, () => shown('Sol Ring')), 'c21/263');

	await A(6, async () => { pick('Opt', 'sta/19'); await S.forceSyncCurrentPrism(); });
	await B(7, async () => { await paste('1 Sol Ring\n1 Opt'); await S.forceSyncCurrentPrism(); });
	assert.equal(await B(8, () => shown('Opt')), 'sta/19', 'the later list edit keeps the pick');
	await A(9, () => S.syncWithSupabase());
	assert.deepEqual(await A(9, () => [names('Alpha'), shown('Opt')]), [['Opt', 'Sol Ring'], 'sta/19']);
});

test('a merge keeps what the last import gave, so re-importing the same list keeps a pick', async () => {
	reset();
	await A(0, async () => { start(); await paste('1 Sol Ring (C21) 263\n1 Opt'); await S.forceSyncCurrentPrism(); });
	await B(1, () => S.syncWithSupabase());
	await A(2, async () => { await paste('1 Sol Ring (CMM) 703\n1 Opt'); await S.forceSyncCurrentPrism(); });
	await B(3, async () => { await paste('1 Sol Ring\n1 Opt\n1 Shock'); await S.forceSyncCurrentPrism(); });
	await B(4, () => pick('Sol Ring', 'ltc/284'));
	await B(5, () => paste('1 Sol Ring (CMM) 703\n1 Opt\n1 Shock'));
	assert.equal(shown('Sol Ring'), 'ltc/284');
});

test('a pick wins even on a device whose clock is behind', async () => {
	reset();
	await A(0, start);
	await A(60, () => paste('1 Sol Ring (C21) 263\n1 Opt'));
	await A(1, () => pick('Sol Ring', 'ltc/284'));
	assert.equal(shown('Sol Ring'), 'ltc/284');
});

test('a stale page keeps its pick when another tab edited the list', async () => {
	reset();
	await A(0, start);
	const stale = S.getCurrentPrism();
	await A(1, () => paste('1 Sol Ring\n1 Opt\n1 Shock'));
	await A(2, () => { setPrinting(stale, 'Sol Ring', 'c21/263'); S.savePrism(stale); });
	assert.equal(shown('Sol Ring'), 'c21/263');
	assert.deepEqual(names('Alpha'), ['Opt', 'Shock', 'Sol Ring']);
});

test('a pick on a stale page beats a printing stored by a device whose clock is ahead', async () => {
	reset();
	await A(0, start);
	await A(60, () => { const prism = S.getCurrentPrism(); setPrinting(prism, 'Sol Ring', 'ltc/284'); S.savePrism(prism); });
	const byId = {};
	const { getElementById } = document;
	document.getElementById = (id) => (byId[id] ??= fakeElement());
	let click;
	document.getElementById('printing-list').addEventListener = (type, fn) => { if (type === 'click') click = fn; };
	setupPrintingPicker();
	await A(2, () => { openPrintingPicker('Sol Ring'); click({ target: { closest: () => ({ dataset: { key: 'c21/263' } }) } }); });
	document.getElementById = getElementById;
	assert.equal(shown('Sol Ring'), 'c21/263');
});

test('a pick on a stale page does not bring back a deck another tab deleted', async () => {
	reset();
	await A(0, start);
	const stale = S.getCurrentPrism();
	await A(1, () => { const prism = S.getCurrentPrism(); prism.decks = prism.decks.filter((d) => d.id !== 'Alpha'); S.savePrism(prism); });
	await A(2, () => { setPrinting(stale, 'Sol Ring', 'c21/263'); S.savePrism(stale); });
	assert.deepEqual(S.getCurrentPrism().decks.map((d) => d.id), ['Beta']);
	assert.equal(shown('Sol Ring'), 'c21/263', 'the deck that is left takes the pick');
});

test('of two picks uploaded at once, the cloud keeps the newer', async () => {
	reset();
	await A(0, async () => { start(); await S.forceSyncCurrentPrism(); });
	await B(1, () => S.syncWithSupabase());
	await B(2, () => pick('Sol Ring', 'c21/263'));
	beforeDeckWrite.set('Alpha', () => A(3, async () => { pick('Sol Ring', 'ltc/284'); await S.forceSyncCurrentPrism(); }));
	await B(2, () => S.forceSyncCurrentPrism());
	await B(4, () => S.syncWithSupabase());
	assert.equal(await B(4, () => shown('Sol Ring')), 'ltc/284');
});

test('a backup keeps printings, and drops any that are not well formed', async () => {
	reset();
	await A(0, start);
	await A(1, () => pick('Sol Ring', 'c21/263/foil'));
	const json = JSON.parse(exportToJSON(S.getCurrentPrism()));
	assert.equal(shown('Sol Ring', buildPrismFromJson(structuredClone(json))), 'c21/263/foil');
	for (const deck of json.prism.decks) for (const c of deck.cards) c.printing = { key: 'c21/2"><img src=x>', updatedAt: T(1) };
	assert.equal(shown('Sol Ring', buildPrismFromJson(json)), undefined);
});

test('restoring a backup brings its printing back over a later pick in the cloud', async () => {
	reset();
	await A(0, start);
	await A(1, () => pick('Sol Ring', 'c21/263'));
	const file = await A(2, () => exportToJSON(S.getCurrentPrism()));
	await A(3, async () => { pick('Sol Ring', 'ltc/284'); await S.forceSyncCurrentPrism(); });
	await A(4, async () => { S.savePrism(buildPrismFromJson(JSON.parse(file))); await S.forceSyncCurrentPrism(); });
	assert.equal(shown('Sol Ring'), 'c21/263');
});

test('a restored backup keeps each deck\'s own printing', async () => {
	reset();
	const week = 7 * 24 * 60;
	const printingIn = (deckId) => S.getCurrentPrism().decks.find((d) => d.id === deckId).cards.find((c) => c.name === 'Sol Ring').printing.key;
	await A(0, start);
	await A(1, () => paste('1 Sol Ring (C21) 263\n1 Opt'));
	await A(week, () => paste('1 Sol Ring (LTC) 284\n1 Ponder', 'Beta'));
	const file = await A(week + 1, () => exportToJSON(S.getCurrentPrism()));
	await A(week + 2, async () => { pick('Sol Ring', 'cmm/703'); await S.forceSyncCurrentPrism(); });
	await A(week + 3, async () => { S.savePrism(buildPrismFromJson(JSON.parse(file))); await S.forceSyncCurrentPrism(); });
	assert.deepEqual([printingIn('Alpha'), printingIn('Beta'), shown('Sol Ring')], ['c21/263', 'ltc/284', 'ltc/284']);
});
