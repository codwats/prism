// #548: "Pool marks to add" lists every pool batch whose Pool mark isn't
// ticked, and never moves the stripe progress.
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
const { poolMarkKey, marksWithPool } = await import('../js/modules/pool-mark.js');
const { getScryCardKey, scryLegend } = await import('../js/features/scry-mode.js');
const { cornerToConfig, markHolePoint, MARK_HOLES } = await import('../js/modules/card-preview.js');
const { generatePrintableGuide } = await import('../js/modules/export.js');
const { state } = await import('../js/core/state.js');
const { renderResults, toggleCardExpanded } = await import('../js/features/results.js');

const card = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });

// Sol Ring: one pool batch. Forest: a pool batch (Alpha and Beta) and a core one (Alpha's 2nd). Opt: core.
function fullyMarked() {
	const prism = createPrism('Pool');
	prism.decks = [
		createDeck({ id: 'A', name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [card('Sol Ring'), card('Opt'), card('Forest', 2)] }),
		createDeck({ id: 'B', name: 'Beta', bracket: 3, color: '#00FF00', stripePosition: 2, cards: [card('Sol Ring'), card('Forest')] }),
	];
	const forest = processCards(prism).find((c) => c.name === 'Forest');
	prism.markedCards = ['Sol Ring', 'Opt', ...forest.batches.map((b) => b.key)];
	return prism;
}

function view(prism, { poolMarks = true } = {}) {
	state.currentPrism = prism;
	const statMarked = {};
	state.elements = {
		resultsFilter: { value: 'all' },
		oneMarkFilter: { checked: false },
		poolMarksFilter: { checked: poolMarks },
		statMarked,
		deckFilterDropdown: { querySelector: () => ({}), querySelectorAll: () => [], insertAdjacentHTML() {} },
	};
	renderResults();
	return { rows: state.resultsView, marked: statMarked.textContent };
}

test('turning Pool marks on in a fully marked PRISM keeps stripes at 100% and lists every pool batch to add', () => {
	const prism = fullyMarked();
	prism.usePoolMarks = true;
	const { rows, marked } = view(prism);
	assert.equal(marked, '4/4');
	assert.deepEqual(rows.map(getScryCardKey).sort(), ['pool:Forest|#b|A,B|1', 'pool:Sol Ring'],
		'the pool batches only: never Opt, never the core Forest');
	assert.deepEqual(rows.map((r) => [r.name, r.totalQuantity]).sort(), [['Forest', 1], ['Sol Ring', 1]]);
});

test('a ticked Pool mark leaves the list; with Pool marks off the filter does nothing', () => {
	const prism = fullyMarked();
	prism.usePoolMarks = true;
	const sol = processCards(prism).find((c) => c.name === 'Sol Ring');
	prism.markedCards.push(poolMarkKey(sol, sol.batches[0]));
	assert.deepEqual(view(prism).rows.map((r) => r.name), ['Forest']);

	prism.usePoolMarks = false;
	assert.deepEqual(view(prism).rows.map((r) => r.name).sort(), ['Forest', 'Forest', 'Opt', 'Sol Ring'],
		'All cards, with Forest\'s two batches');
});

test('SCRY screens show the Pool mark on pool batches only, and only with Pool marks on', () => {
	const prism = fullyMarked();
	const withPool = () => view(prism, { poolMarks: false }) && state.scryView
		.filter((r) => r.stripes.some((s) => s.markType === 'pool'))
		.map((r) => [r.name, r.batchKey || r.name]);
	assert.deepEqual(withPool(), []);
	prism.usePoolMarks = true;
	assert.deepEqual(withPool().sort(), [['Forest', 'Forest|#b|A,B|1'], ['Sol Ring', 'Sol Ring']]);
});

test('the Marks column shows the Pool mark, with its legend line, on pool batches only', () => {
	const prism = fullyMarked();
	toggleCardExpanded('Forest'); // show Forest's batch rows
	const rowsWithPool = () => {
		const tbody = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
		state.currentPrism = prism;
		state.elements = { resultsFilter: { value: 'all' }, resultsTbody: tbody };
		renderResults();
		// One <tr> per row, its legend in the stripe-detail row after it.
		return tbody.innerHTML.split(/<tr class="(?!stripe-detail-row)/).slice(1)
			.filter((tr) => tr.includes('stripe-pool-indicator') && /White Pool mark/.test(tr))
			.map((tr) => tr.match(/data-card-key="([^"]+)"/)[1]);
	};
	assert.deepEqual(rowsWithPool(), []);
	prism.usePoolMarks = true;
	assert.deepEqual(rowsWithPool().sort(), ['Forest|#b|A,B|1', 'Sol Ring']);
});

test('the SCRY legend lists the Pool mark last, as a dot', () => {
	const prism = fullyMarked();
	prism.usePoolMarks = true;
	view(prism, { poolMarks: false });
	const legend = scryLegend(state.scryView.find((r) => r.name === 'Sol Ring').stripes);
	assert.deepEqual(legend.at(-1), { color: '#EEEEEE', isDot: true, text: 'White Pool mark, Side B, at the end away from Slot 1' });
	assert.equal(legend.length, 3, 'Alpha, Beta, then the Pool mark');
});

test('both holes sit on the Side B edge clear of the stripe lane, the Pool mark at the end away from Slot 1', () => {
	// The hover preview: 244×340, stripes 24px long in from each edge.
	const [W, H, LANE] = [244, 340, 24];
	const corners = {
		'top-right': { sideB: 'left', slot1: 'top' },
		'top-left': { sideB: 'right', slot1: 'top' },
		'bottom-right': { sideB: 'left', slot1: 'bottom' },
		'bottom-left': { sideB: 'right', slot1: 'bottom' },
	};
	const radius = (MARK_HOLES.diameter * W) / 2;
	for (const [corner, { sideB, slot1 }] of Object.entries(corners)) {
		const config = cornerToConfig(corner);
		for (const [hole, end] of [['pool', slot1 === 'top' ? 'bottom' : 'top'], ['proxy', slot1]]) {
			const { x, y } = markHolePoint(hole, config, W, H);
			assert.equal(x < W / 2 ? 'left' : 'right', sideB, `${corner} ${hole}: Side B edge`);
			assert.equal(y < H / 2 ? 'top' : 'bottom', end, `${corner} ${hole}: end`);
			assert.ok(Math.min(x, W - x) - radius > LANE, `${corner} ${hole}: clear of the Side B stripes`);
		}
		const [pool, proxy] = ['pool', 'proxy'].map((hole) => markHolePoint(hole, config, W, H));
		assert.ok(Math.hypot(proxy.x - pool.x, proxy.y - pool.y) > 2 * radius, `${corner}: the holes do not overlap`);
	}
});

test('the printable guide prints the Pool mark on pool-batch rows only, with a key entry', () => {
	const prism = fullyMarked();
	const poolRowsOf = () => generatePrintableGuide(prism).split('<tr').slice(2) // past the header row
		.filter((tr) => tr.includes('class="pool-hole"'))
		.map((tr) => tr.match(/<td[^>]*>([^<]+)/)[1].trim());
	assert.deepEqual(poolRowsOf(), []);
	assert.doesNotMatch(generatePrintableGuide(prism), /Pool mark/);
	prism.usePoolMarks = true;
	assert.deepEqual(poolRowsOf().sort(), ['Forest — 1 copy', 'Sol Ring']);
	assert.match(generatePrintableGuide(prism), /pool-hole[^]*Pool mark/, 'the key explains it');
});

test('a token shared by two decks shows no Pool mark: tokens are not sleeves of a pool batch', () => {
	const prism = fullyMarked();
	prism.usePoolMarks = true;
	const shared = processCards(prism).find((c) => c.name === 'Sol Ring'); // a token row is processCards' shape
	const token = { ...shared, isToken: true, doneKey: shared.batches[0].key };
	assert.equal(marksWithPool(prism, token), token.stripes);
});

test('a filter that hides every Pool mark to add says so, not that every Pool sleeve is done', () => {
	const prism = fullyMarked();
	prism.usePoolMarks = true;
	const tbody = { innerHTML: '', addEventListener() {}, querySelectorAll: () => [] };
	state.currentPrism = prism;
	state.elements = { resultsFilter: { value: 'all' }, poolMarksFilter: { checked: true }, resultsTbody: tbody };
	state.selectedTypes = new Set(['Planeswalker']); // no card here is one
	try {
		renderResults();
		assert.match(tbody.innerHTML, /No cards match your filters/);
		state.selectedTypes = new Set();
		prism.markedCards.push('pool:Sol Ring', 'pool:Forest|#b|A,B|1');
		renderResults();
		assert.match(tbody.innerHTML, /No Pool marks to add/);
	} finally {
		state.selectedTypes = new Set();
	}
});
