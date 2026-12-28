// #550: MPC Stripes prints the proxy hole (default on) and the pool hole.
import test from 'node:test';
import assert from 'node:assert/strict';

globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {}, clear() {} };
globalThis.document = { querySelector: () => null, getElementById: () => null, addEventListener() {}, createElement: () => ({}) };
globalThis.fetch = async () => { throw new TypeError('offline'); };

const { holeMarks, cardHoles, computeLayout, slotTopY, MPC_GEOMETRY_DEFAULTS: G } = await import('../js/features/mpc-stripes.js');
const { cornerToConfig } = await import('../js/modules/card-preview.js');
const { PROXY_MARK_COLOR } = await import('../js/modules/proxy-mark.js');
const { POOL_MARK_COLOR } = await import('../js/modules/pool-mark.js');

const W = 1036, H = 1410; // 69.09 x 93.98 mm at ~381 dpi
const CORNERS = ['top-right', 'top-left', 'bottom-right', 'bottom-left'];

test('proxy hole and pool hole each print only when asked for', () => {
	const layout = computeLayout(W, H);
	const corner = cornerToConfig('top-right');
	assert.equal(holeMarks(layout, corner, {}).length, 0);
	const proxy = holeMarks(layout, corner, { proxy: true });
	assert.equal(proxy.length, 1);
	assert.equal(proxy[0].color, PROXY_MARK_COLOR);
	const both = holeMarks(layout, corner, { proxy: true, pool: true });
	assert.deepEqual(both.map(h => h.color), [PROXY_MARK_COLOR, POOL_MARK_COLOR]);
	assert.equal(holeMarks(layout, corner, { pool: true })[0].color, POOL_MARK_COLOR);
});

test('proxy ticked by default; pool hole needs the card to be pool and Pool marks on', () => {
	assert.deepEqual(cardHoles({ poolMark: false }, true), { proxy: true, pool: false });
	assert.deepEqual(cardHoles({ poolMark: false }, false), { proxy: false, pool: false });
	assert.deepEqual(cardHoles({ poolMark: true }, true), { proxy: true, pool: true });
	assert.deepEqual(cardHoles({}, true), { proxy: true, pool: false });
});

test('holes sit on Side B inside the cut card, proxy at the Slot 1 end', () => {
	const layout = computeLayout(W, H);
	const [proxy, pool] = holeMarks(layout, cornerToConfig('top-right'), { proxy: true, pool: true });
	assert.ok(proxy.x < (layout.cutLeft + layout.cutRight) / 2); // Side A right, so Side B is left
	assert.ok(proxy.y < pool.y);
	for (const h of [proxy, pool]) {
		assert.ok(h.x - h.r > layout.cutLeft && h.y - h.r > layout.cutTop && h.y + h.r < layout.cutBottom);
	}
});

test('no hole overlaps a printed stripe or dot for all four corners, however long the stripes are set', () => {
	const layout = computeLayout(W, H);
	// The defaults; stripes reaching 12 and 20 mm onto the face (past the hole's
	// usual inset); slot 1 close to the cut line, under the proxy hole's height.
	const geometries = [G, { ...G, stripeVisibleMm: 12 }, { ...G, stripeVisibleMm: 20, firstSlotOffsetMm: 3, dotInsetMm: 12 }];
	for (const geom of geometries) {
		const stripeLen = (3.05 + geom.stripeVisibleMm) * layout.pxPerMm;
		for (const name of CORNERS) {
			const corner = cornerToConfig(name);
			const label = `${geom.stripeVisibleMm} mm, ${name}`;
			for (const h of holeMarks(layout, corner, { proxy: true, pool: true }, geom)) {
				for (let pos = 1; pos <= 48; pos++) {
					const top = slotTopY(pos, layout, geom, corner.topDown);
					const bottom = top + geom.stripeThicknessMm * layout.pxPerMm;
					const onRight = (pos <= 24) === corner.sideARight;
					const inX = onRight ? h.x + h.r > W - stripeLen : h.x - h.r < stripeLen;
					const inY = h.y + h.r > top && h.y - h.r < bottom;
					assert.ok(!(inX && inY), `${label} slot ${pos} stripe`);
					if (pos > 24) continue;
					for (const i of [0, 1]) { // a dot variant's two dots
						const inset = (geom.dotInsetMm + i * geom.dotSpacingMm) * layout.pxPerMm;
						const cx = corner.sideARight ? layout.cutRight - inset : layout.cutLeft + inset;
						const gap = Math.hypot(cx - h.x, top + (geom.stripeThicknessMm * layout.pxPerMm) / 2 - h.y);
						assert.ok(gap > h.r + (geom.dotDiameterMm * layout.pxPerMm) / 2, `${label} slot ${pos} dot ${i}`);
					}
				}
			}
		}
	}
});

const { sourceCardsFromPrism, sourceCardsFromJson } = await import('../js/features/mpc-stripes.js');
const { createPrism, createDeck } = await import('../js/modules/processor.js');
const { exportToJSON } = await import('../js/modules/export.js');

test('a one-batch pool card prints its pool hole from the PRISM and from its JSON export; a multi-batch one never does', () => {
	const row = (name, quantity = 1) => ({ name, quantity, isCommander: false, isBasicLand: false });
	const prism = createPrism('MPC');
	prism.decks = [
		// Sol Ring: one pool batch. Forest: a pool batch of 1 and a core batch of 2.
		createDeck({ id: 'A', name: 'Alpha', bracket: 3, color: '#FF0000', stripePosition: 1, cards: [row('Sol Ring'), row('Forest', 3), row('Opt')] }),
		createDeck({ id: 'B', name: 'Beta', bracket: 3, color: '#00FF00', stripePosition: 2, cards: [row('Sol Ring'), row('Forest')] }),
	];
	const pooled = (cards) => cards.filter((c) => c.poolMark).map((c) => c.name);
	assert.deepEqual(pooled(sourceCardsFromPrism(prism)), []);
	assert.deepEqual(pooled(sourceCardsFromJson(JSON.parse(exportToJSON(prism)))), [], 'Pool marks off');
	prism.usePoolMarks = true;
	assert.deepEqual(pooled(sourceCardsFromPrism(prism)), ['Sol Ring']);
	assert.deepEqual(pooled(sourceCardsFromJson(JSON.parse(exportToJSON(prism)))), ['Sol Ring']);
});

test('a stripe too long to leave the holes room between the stripe lanes is refused; the defaults fit', async () => {
	const { holesFit } = await import('../js/features/mpc-stripes.js');
	assert.equal(holesFit(G), true);
	assert.equal(holesFit({ ...G, stripeVisibleMm: 20 }), true);
	assert.equal(holesFit({ ...G, stripeVisibleMm: 40 }), false, 'the holes would sit on Side A stripes');
	assert.equal(holesFit({ ...G, stripeVisibleMm: 64 }), false, 'the holes would sit past the card');
});
