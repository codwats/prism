// #549: the Proxy mark, a navy dot on proxy sleeves behind "Also paint the
// proxy mark" (nested under Proxies). Its Done tick counts the marks painted,
// apart from the stripe Done; lowering the count below it lists the extra
// marks under Marks to Clear.
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers/scryfall-timers.mjs';

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} };
globalThis.document = {
	querySelector: () => null,
	getElementById: () => null,
	createElement: () => ({ set textContent(v) { this.innerHTML = v; } }),
};
globalThis.fetch = async () => { throw new TypeError('offline'); };

const { createPrism, createDeck, processCards } = await import('../js/modules/processor.js');
const { setProxyCopies } = await import('../js/modules/proxies.js');
const { state } = await import('../js/core/state.js');
const { renderResults } = await import('../js/features/results.js');

const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });

// Forest: 3 copies (Alpha 3, Beta 1), 2 of them proxies. Every stripe ticked.
function proxied({ marks = true } = {}) {
	const prism = createPrism('Proxy');
	prism.decks = [
		createDeck({ id: 'A', name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [card('Forest', 3), card('Opt')] }),
		createDeck({ id: 'B', name: 'Beta', bracket: 3, color: '#00FF00', stripePosition: 2, cards: [card('Forest')] }),
	];
	prism.useProxies = true;
	prism.useProxyMarks = marks;
	const forest = processCards(prism).find((c) => c.name === 'Forest');
	setProxyCopies(prism, forest, 2);
	prism.markedCards = ['Opt', ...forest.batches.map((b) => b.key)];
	return prism;
}

function view(prism, { proxyMarks = true } = {}) {
	state.currentPrism = prism;
	const statMarked = {};
	state.elements = {
		resultsFilter: { value: 'all' },
		oneMarkFilter: { checked: false },
		proxyMarksFilter: { checked: proxyMarks },
		statMarked,
		deckFilterDropdown: { querySelector: () => ({}), querySelectorAll: () => [], insertAdjacentHTML() {} },
	};
	renderResults();
	return { rows: state.resultsView, marked: statMarked.textContent };
}

const hasProxyMark = (row) => row.stripes.some((s) => s.markType === 'proxy');

test('with the nested option off, Proxies still counts, and no proxy mark or list to add shows', () => {
	const { rows } = view(proxied({ marks: false }));
	assert.deepEqual(rows.map((r) => r.name).sort(), ['Forest', 'Forest', 'Opt'], 'All cards: the filter does nothing');
	assert.ok(!rows.some(hasProxyMark));
	assert.ok(!state.scryView.some(hasProxyMark));
});

test('2 of 3 proxies lists 2 proxy marks to add; ticking them leaves stripe progress alone', () => {
	const prism = proxied();
	const { rows, marked } = view(prism);
	assert.equal(marked, '4/4');
	assert.deepEqual(rows.map((r) => [r.name, r.totalQuantity]), [['Forest', 2]]);
	assert.ok(hasProxyMark(rows[0]));

	prism.markedCards.push(rows[0].doneKey);
	const after = view(prism);
	assert.equal(after.marked, '4/4');
	assert.deepEqual(after.rows, [], 'both proxy marks are painted');
});

const { trackStaleProxyMarks, openRemovals, removalOpenCopies, clearRemoval } = await import('../js/modules/swap.js');
const { proxyMarkKey } = await import('../js/modules/proxy-mark.js');
const proxyRows = (prism) => openRemovals(prism).filter((r) => r.proxyMark);
const forestOf = (prism) => processCards(prism).find((c) => c.name === 'Forest');
// The Proxy column's stepper: set the count, then track the stale marks.
const stepTo = (prism, copies) => {
	setProxyCopies(prism, forestOf(prism), copies);
	trackStaleProxyMarks(prism);
};

test('dropping the count from 2 to 1 after both are ticked opens a row for 1 sleeve; raising it closes the row', () => {
	const prism = proxied();
	prism.markedCards.push(proxyMarkKey('Forest', 2));
	stepTo(prism, 1);
	assert.deepEqual(proxyRows(prism).map((r) => [r.cardName, removalOpenCopies(r)]), [['Forest', 1]]);
	assert.deepEqual(view(prism).rows, [], 'the one proxy left has its mark');

	stepTo(prism, 2);
	assert.deepEqual(proxyRows(prism), []);
	assert.deepEqual(view(prism).rows, [], 'both marks still painted');
});

test('lowering the count opens no row for marks never ticked', () => {
	const prism = proxied();
	stepTo(prism, 1);
	assert.deepEqual(proxyRows(prism), []);
	prism.markedCards.push(proxyMarkKey('Forest', 1));
	stepTo(prism, 0);
	assert.deepEqual(proxyRows(prism).map(removalOpenCopies), [1], 'only the one painted');
});

test('a cleared row leaves the marks still on sleeves ticked; raising the count again lists the one to add', () => {
	const prism = proxied();
	prism.markedCards.push(proxyMarkKey('Forest', 2));
	stepTo(prism, 1);
	clearRemoval(prism, proxyRows(prism)[0]);
	assert.deepEqual(proxyRows(prism), []);
	assert.deepEqual(view(prism).rows, [], 'one mark left, on the one proxy');

	stepTo(prism, 2);
	assert.deepEqual(proxyRows(prism), []);
	assert.deepEqual(view(prism).rows.map((r) => [r.name, r.totalQuantity]), [['Forest', 1]]);
});

test('the Marks to Clear row says how many sleeves lose the proxy mark', () => {
	const prism = proxied();
	prism.markedCards.push(proxyMarkKey('Forest', 2));
	stepTo(prism, 0);
	const tbody = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
	state.currentPrism = prism;
	state.elements = { resultsFilter: { value: 'removed' }, resultsTbody: tbody };
	renderResults();
	assert.match(tbody.innerHTML, /Clear the navy proxy mark on 2 sleeves/);
});

const { applySwap } = await import('../js/modules/swap.js');

test('a Swap that takes proxy copies out of the PRISM lists their ticked proxy marks', () => {
	const prism = proxied();
	prism.markedCards.push(proxyMarkKey('Forest', 2));
	const next = applySwap(prism, { outgoing: 'Forest', incoming: 'Island', deckIds: ['A'], copies: 3 }).prism;
	assert.deepEqual(proxyRows(next).map((r) => [r.cardName, r.previousQuantity, r.newQuantity]), [['Forest', 2, 1]],
		'Beta\'s one Forest keeps one proxy');
});

const { scryLegend } = await import('../js/features/scry-mode.js');
const { generatePrintableGuide } = await import('../js/modules/export.js');
const { cornerToConfig, markHolePoint, MARK_HOLES } = await import('../js/modules/card-preview.js');
const { toggleCardExpanded } = await import('../js/features/results.js');

test('SCRY screens of a proxied card list the proxy mark first, on N sleeves, only with the option on', () => {
	const screensWithProxy = (prism) => view(prism, { proxyMarks: false }) && state.scryView.filter(hasProxyMark).map((r) => r.batchKey);
	assert.deepEqual(screensWithProxy(proxied({ marks: false })), []);
	const prism = proxied();
	prism.useProxies = false;
	assert.deepEqual(screensWithProxy(prism), [], 'the option does nothing while Proxies is off');

	assert.equal(screensWithProxy(proxied()).length, 2, 'both of Forest\'s screens: nothing says which sleeve');
	const legend = scryLegend(state.scryView.find(hasProxyMark).stripes);
	assert.deepEqual(legend[0], { color: '#3C5890', isDot: true, text: 'Navy proxy mark on 2 sleeves, Side B, at the Slot 1 end' });
});

test('the Marks column and the printable guide show the proxy mark on proxied cards only', () => {
	const prism = proxied();
	prism.decks[1].cards.push(card('Opt'));
	setProxyCopies(prism, processCards(prism).find((c) => c.name === 'Opt'), 1);
	toggleCardExpanded('Forest');
	const tbody = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
	state.currentPrism = prism;
	state.elements = { resultsFilter: { value: 'all' }, resultsTbody: tbody };
	renderResults();
	toggleCardExpanded('Forest');
	const rowsWithProxy = tbody.innerHTML.split(/<tr class="(?!stripe-detail-row)/).slice(1)
		.filter((tr) => tr.includes('stripe-proxy-indicator') && /Navy proxy mark on 1 sleeve,/.test(tr))
		.map((tr) => tr.match(/data-card-key="([^"]+)"/)[1]);
	assert.deepEqual(rowsWithProxy, ['Opt']);

	const guideRows = generatePrintableGuide(prism).split('<tr').slice(2)
		.filter((tr) => tr.includes('class="proxy-hole"'))
		.map((tr) => tr.match(/<td[^>]*>([^<]+)/)[1].trim());
	assert.deepEqual(guideRows.sort(), ['Forest — 1 copy', 'Forest — 2 copies', 'Opt']);
	assert.match(generatePrintableGuide(prism), /proxy-hole[^]*Proxy mark/, 'the key explains it');
	prism.useProxyMarks = false;
	assert.doesNotMatch(generatePrintableGuide(prism), /class="proxy-hole"/);
});

test('the proxy mark and the Pool mark never overlap each other or a stripe, for all four corners', () => {
	// The hover preview: 244×340, stripes 24px long in from each edge, slots 28px to 309px down.
	const [W, H, LANE, TOP, BOTTOM] = [244, 340, 24, 28, 28 + 23 * 12 + 5];
	const radius = (MARK_HOLES.diameter * W) / 2;
	for (const corner of ['top-right', 'top-left', 'bottom-right', 'bottom-left']) {
		const config = cornerToConfig(corner);
		const proxy = markHolePoint('proxy', config, W, H);
		const pool = markHolePoint('pool', config, W, H);
		assert.ok(Math.hypot(proxy.x - pool.x, proxy.y - pool.y) > 2 * radius, `${corner}: apart`);
		for (const { x, y } of [proxy, pool]) {
			const clearOfLane = Math.min(x, W - x) - radius > LANE;
			const clearOfSlots = y + radius < TOP || y - radius > BOTTOM;
			assert.ok(clearOfLane || clearOfSlots, `${corner}: clear of every stripe`);
		}
		assert.equal(proxy.y < H / 2, config.topDown, `${corner}: the proxy mark at the Slot 1 end`);
	}
});

test('a Sleeve swap that lowers the capped proxy count lists the extra proxy marks, on the sleeves Island now holds', () => {
	const prism = proxied();
	prism.markedCards.push(proxyMarkKey('Forest', 2));
	// Alpha's 2 core Forests go, sleeves and all, to Island: Forest needs 1 copy now.
	// The marks went with the sleeves, so the stale one is on an Island sleeve.
	const next = applySwap(prism, { outgoing: 'Forest', incoming: 'Island', deckIds: ['A'], copies: 2, sleeve: true }).prism;
	assert.deepEqual(proxyRows(next).map((r) => [r.cardName, r.previousQuantity, r.newQuantity, r.sleeveNowHolds]), [['Forest', 2, 1, { Island: 1 }]]);
	// A later edit re-tracking the open row keeps where the mark is.
	trackStaleProxyMarks(next);
	assert.deepEqual(proxyRows(next).map((r) => r.sleeveNowHolds), [{ Island: 1 }]);
	const tbody = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
	state.currentPrism = next;
	state.elements = { resultsFilter: { value: 'removed' }, resultsTbody: tbody };
	renderResults();
	assert.match(tbody.innerHTML, /Clear the navy proxy mark on 1 sleeve: fewer proxies\. Look on the sleeves now holding Island/);
});

test('turning Dedicated commander copies off lowers the capped proxy count: the extra proxy mark is listed', async () => {
	const { setPrismToggle } = await import('../js/features/events.js');
	const prism = createPrism('Dedicated');
	prism.decks = [
		createDeck({ id: 'A', name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [{ ...card('Atraxa'), isCommander: true }] }),
		createDeck({ id: 'B', name: 'Beta', bracket: 3, color: '#00FF00', stripePosition: 2, cards: [card('Atraxa')] }),
	];
	Object.assign(prism, { useProxies: true, useProxyMarks: true });
	setPrismToggle(prism, 'useDedicatedCommanderCopies', true);
	const atraxa = () => processCards(prism).find((c) => c.name === 'Atraxa');
	assert.equal(atraxa().totalQuantity, 2, 'one dedicated copy, one for Beta');
	setProxyCopies(prism, atraxa(), 2);
	prism.markedCards = [proxyMarkKey('Atraxa', 2)];
	setPrismToggle(prism, 'useDedicatedCommanderCopies', false);
	assert.deepEqual(proxyRows(prism).map((r) => [r.cardName, r.previousQuantity, r.newQuantity]), [['Atraxa', 2, 1]]);
});

test('the hover preview says "proxy mark on N sleeves" in its caption, not only in a title', async () => {
	const { createCardCaption } = await import('../js/modules/card-preview.js');
	const { proxyMark } = await import('../js/modules/proxy-mark.js');
	const realCreate = document.createElement;
	document.createElement = () => ({ children: [], appendChild(c) { this.children.push(c); } });
	try {
		const lines = (stripes) => createCardCaption({ type_line: 'Basic Land — Forest' }, stripes).children.map((c) => c.textContent);
		assert.deepEqual(lines([proxyMark(2)]), ['Basic Land — Forest', 'Navy proxy mark on 2 sleeves, Side B, at the Slot 1 end']);
		assert.deepEqual(lines([]), ['Basic Land — Forest']);
	} finally {
		document.createElement = realCreate;
	}
});

test('a proxy mark tick counts under another spelling of the card name, as the proxy count does', async () => {
	const { proxyMarksPainted, isProxyTickOf } = await import('../js/modules/proxy-mark.js');
	assert.equal(proxyMarksPainted(['proxy:forest|2', 'Forest'], 'Forest'), 2);
	assert.equal(isProxyTickOf('proxy:Forest|1', 'forest'), true);
	assert.equal(isProxyTickOf('proxy:Forest Dryad|1', 'Forest'), false);
});

test('the printed guide says how many of the card\'s sleeves get the proxy mark, as text', async () => {
	const { generatePrintableGuide } = await import('../js/modules/export.js');
	const html = generatePrintableGuide(proxied());
	// Forest has two batches: the count is the card's, not each batch's.
	const notes = html.match(/<div class="proxy-note">[^<]*<\/div>/g) || [];
	assert.equal(notes.length, 2, 'one per Forest batch row');
	assert.match(notes[0], /Proxy mark on 2 sleeves of Forest in total, across its batches/);
	const single = proxied();
	single.decks[1].cards = [];
	assert.match(generatePrintableGuide(single), /<div class="proxy-note">Proxy mark on 2 sleeves<\/div>/);
});

test('a Sleeve swap onto a row saved before holders were counted starts a fresh count, not one keyed by letters', () => {
	const prism = proxied();
	prism.markedCards.push(proxyMarkKey('Forest', 2));
	let next = applySwap(prism, { outgoing: 'Forest', incoming: 'Island', deckIds: ['A'], copies: 2, sleeve: true }).prism;
	proxyRows(next)[0].sleeveNowHolds = 'Island'; // the older shape: one card's name
	next = applySwap(next, { outgoing: 'Forest', incoming: 'Plains', deckIds: ['A', 'B'], copies: 1, sleeve: true }).prism;
	assert.deepEqual(proxyRows(next).map((r) => r.sleeveNowHolds), [{ Plains: 1 }]);
});

test('two Sleeve swaps name both sleeves the stale proxy marks went to; a later lowered count adds the card\'s own', () => {
	const prism = proxied();
	prism.markedCards.push(proxyMarkKey('Forest', 2));
	// Alpha's 2 core Forests go to Island, then the last pool Forest (Alpha + Beta) to Plains.
	let next = applySwap(prism, { outgoing: 'Forest', incoming: 'Island', deckIds: ['A'], copies: 2, sleeve: true }).prism;
	next = applySwap(next, { outgoing: 'Forest', incoming: 'Plains', deckIds: ['A', 'B'], copies: 1, sleeve: true }).prism;
	assert.deepEqual(proxyRows(next).map((r) => [removalOpenCopies(r), r.sleeveNowHolds]), [[2, { Island: 1, Plains: 1 }]]);
	const text = (p) => {
		const tbody = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
		state.currentPrism = p;
		state.elements = { resultsFilter: { value: 'removed' }, resultsTbody: tbody };
		renderResults();
		return tbody.innerHTML.match(/Clear the navy proxy mark[^<]*/)[0];
	};
	assert.match(text(next), /on 2 sleeves: fewer proxies\. Look on the sleeves now holding Island and Plains$/);

	// One Sleeve swap, then the one Forest left stops being a proxy: its own sleeve's mark is stale too.
	const start = proxied();
	start.markedCards.push(proxyMarkKey('Forest', 2));
	const own = applySwap(start, { outgoing: 'Forest', incoming: 'Island', deckIds: ['A'], copies: 2, sleeve: true }).prism;
	assert.equal(removalOpenCopies(proxyRows(own)[0]), 1);
	setProxyCopies(own, processCards(own).find((c) => c.name === 'Forest'), 0);
	trackStaleProxyMarks(own);
	assert.match(text(own), /on 2 sleeves: fewer proxies\. Look on the sleeves now holding Island, and on Forest's own$/);
});

test('a card with no proxies is never counted for painted proxy marks (#555)', async () => {
	const { proxyMarksToAdd, proxyMarkKey } = await import('../js/modules/proxy-mark.js');
	const prism = { useProxies: true, useProxyMarks: true, proxies: { forest: 2 }, markedCards: ['proxy:Forest|1', 'proxy:Island|3'] };
	assert.equal(proxyMarksToAdd(prism, { normalizedName: 'island', name: 'Island', totalQuantity: 4 }), 0, 'no proxies: never counted');
	assert.equal(proxyMarksToAdd(prism, { normalizedName: 'forest', name: 'Forest', totalQuantity: 4 }), 1);
	assert.equal(proxyMarkKey('Forest', 2), 'proxy:Forest|2');
});
