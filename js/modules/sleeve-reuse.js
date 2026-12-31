/**
 * Sleeve reuse (#376, ADR 0004): match Freed sleeves to cards that need a
 * sleeve, reconciled from current state on every call — never at edit time,
 * never stored. Pure: no DOM, no network. Planned swaps are ignored.
 *
 * A Freed sleeve is a sleeve whose copy left the PRISM: per card, old copy
 * count minus new copy count. The old state is rebuilt from the card's open
 * removedCards rows over the current decks, so edit order never matters. Its
 * ticks are read with the closed rows put back too (paintedMarks).
 * Matching is by marks alone (markId in swap.js, the tallyMarks identity), at most
 * MAX_MARKS_TO_CLEAR clears, cheapest first. Commanders get no special rule.
 */

import { processCards, getColorName } from "./processor.js";
import { normalizeCardName, markingCards } from "./parser.js";
import { colorKey, removalOpenCopies, rowDeckCopies, markId, parentStripeId, paintKey, goneMarksOf, recordGoneMark } from "./swap.js";
import { isCardDone, markSingleBatchDone, clonePrism } from "../core/utils.js";

export const MAX_MARKS_TO_CLEAR = 2;

// One per physical mark: a rebuilt parent-stripe row paints the same mark as its group's stripe.
const visibleMarks = (stripes) => [...new Map(stripes
  .filter((s) => s.markType !== 'membership')
  .map((s) => [markId(s), { id: markId(s), side: s.side, position: s.position, markType: s.markType || 'stripe', color: s.color, deckName: s.deckName }])).values()];

// The markedCards key that makes one batch Done: plain name on a single-batch card.
const doneKey = (card, batch) => (card.batches.length === 1 ? card.name : batch.key);
const batchDone = (card, batch, markedSet) => isCardDone(card, markedSet) || markedSet.has(doneKey(card, batch));

// A deleted split variant comes back inside its group as its row recorded it.
// If deleting it dissolved the group, the group comes back too, with the
// variant left standing alone put back inside it.
function restoreGroup(decks, splitGroups, painted) {
  let group = splitGroups.find((g) => g.id === painted.id);
  if (!group) {
    const { id, name, sideAPosition, sideAColor, splitStyle } = painted;
    group = { id, name, sideAPosition, sideAColor, splitStyle, childDeckIds: [] };
    splitGroups.push(group);
  }
  for (const v of painted.variants) {
    let d = decks.find((x) => x.id === v.id);
    if (d?.splitGroupId && d.splitGroupId !== group.id) continue;
    if (!d) {
      d = { id: v.id, cards: [] };
      decks.push(d);
    }
    if (!d.splitGroupId) {
      Object.assign(d, { name: v.name, color: v.color, stripePosition: v.stripePosition, splitGroupId: group.id });
    }
    if (!group.childDeckIds.includes(v.id)) group.childDeckIds.push(v.id);
  }
}

// One card with its quantities raised back by `allRows`, processed. Rows
// carry the deck's slot and color at removal, so a standalone deck that moved
// since is rebuilt where the mark was painted.
// shortcut: a deleted deck without a recorded group (a standalone deck, or a
// variant row from before groups were recorded) comes back as a standalone deck.
// A parent-stripe row (#509) comes back as a deck at the group's slot for the
// copies its rebuilt variants don't hold: a rebuilt variant paints it already,
// and copies pool across decks, so only the copies past theirs are its own.
// shortcut: a variant that painted no child mark writes no row, so in a mixed
// loss its copies come back through the variants with rows; record it if the
// Freed sleeve's marks show wrong.
function rebuildCard(prism, normalizedName, allRows = []) {
  const parentRows = allRows.filter((r) => r.parentStripe);
  const rows = allRows.filter((r) => !r.parentStripe);
  const decks = prism.decks.map((d) => ({
    ...d,
    // One row per deck: main and Sideboard copies (#29) are one card
    cards: markingCards(d.cards.filter((c) => normalizeCardName(c.name) === normalizedName)),
  }));
  const splitGroups = (prism.splitGroups || []).map((g) => ({ ...g, childDeckIds: [...g.childDeckIds] }));
  for (const row of rows) {
    if (row.splitGroup && !decks.some((x) => x.id === row.deckId)) restoreGroup(decks, splitGroups, row.splitGroup);
  }
  for (const row of rows) {
    let d = decks.find((x) => x.id === row.deckId);
    if (!d) {
      d = { id: row.deckId, name: row.deckName, color: row.deckColor, stripePosition: row.stripePosition, cards: [] };
      decks.push(d);
    } else if (!d.splitGroupId) {
      d.color = row.deckColor;
      d.stripePosition = row.stripePosition;
    }
    const quantity = rowDeckCopies(row) - (row.clearedQuantity || 0) - (row.reusedQuantity || 0);
    const c = d.cards[0];
    if (c) c.quantity = Math.max(c.quantity || 1, quantity);
    else d.cards.push({ name: row.cardName, quantity, isCommander: !!row.isCommander, isBasicLand: false });
  }
  let parentCopies = false;
  for (const row of parentRows) {
    const quantity = (row.newQuantity || 0) + removalOpenCopies(row);
    const variants = decks.filter((d) => d.splitGroupId === row.deckId);
    if (quantity <= Math.max(0, ...variants.map((d) => d.cards[0]?.quantity || 0))) continue;
    parentCopies = true;
    decks.push({
      id: row.deckId, name: row.deckName, color: row.deckColor, stripePosition: row.stripePosition,
      cards: [{ name: row.cardName, quantity, isCommander: false, isBasicLand: false }],
    });
  }
  return { card: processCards({ ...prism, decks, splitGroups })[0], parentCopies };
}

// Batch keys (`<name>|#b|<deck ids>|<copies>`, #146) per card name, with the
// copies each stands for. A marked key that is no longer a current batch key
// is a sleeve still in hand: the card gained a deck or copies, so it needs
// marks added, not a fresh sleeve. A single-batch Done stores its batch key
// beside the plain name for this count (#382).
// shortcut: dead keys are pruned only when they claim more copies than are
// painted (#619), so keys from an older layout can overcount sleeves in hand;
// tie them to removal history if that shows up.
function sleevedCopiesByCard(markedSet) {
  const byCard = new Map();
  for (const key of markedSet) {
    const at = key.indexOf('|#b|');
    if (at < 0) continue;
    const name = key.slice(0, at);
    if (!byCard.has(name)) byCard.set(name, []);
    byCard.get(name).push([key, Number(key.split('|').pop()) || 0]);
  }
  return byCard;
}

const fewerChanges =(a, b) => a.clear - b.clear || a.add - b.add;

function cost(fromMarks, toMarks) {
  const to = new Set(toMarks.map((m) => m.id));
  const from = new Set(fromMarks.map((m) => m.id));
  const marksToClear = fromMarks.filter((m) => !to.has(m.id));
  const marksToAdd = toMarks.filter((m) => !from.has(m.id));
  return { marksToClear, marksToAdd, clear: marksToClear.length, add: marksToAdd.length };
}

// The marks on each old batch that is on painted sleeves. The player ticked them before any
// sleeve was reused or cleared, and what is left can have other batches, which no tick
// matches (#649). So the ticks are read on the card as it was then, and each batch left now
// takes sleeves from those, with the most marks that enough of them carry. Sleeves gone since
// come off the total: only painted ones are reused. `allRows` has the closed rows too, as a
// reuse closes those it uses up.
function paintedMarks(prism, normalizedName, allRows, rebuilt, markedSet) {
  // Parent-only copies split a card that was one batch when its plain Done was set.
  const tickedBatches = ({ card, parentCopies }) => card.batches
    .filter((b) => (parentCopies && markedSet.has(card.name)) || batchDone(card, b, markedSet));
  // When a batch was ticked; '' for a tick from before times were kept (#500).
  const tickedAt = (card, b) => [b.key, card.name].filter((k) => markedSet.has(k)).map((k) => prism.markTimes?.[k] || '').sort().pop() || '';
  // What the card's rows say of a mark: a sleeve ticked since was painted again.
  const goneRecords = (mark) => allRows.map((row) => goneMarksOf(row)[paintKey(mark)]).filter(Boolean);
  const goneSince = (mark, at) => goneRecords(mark).some((gone) => !(at > gone.at));
  const asTicked = rebuildCard(prism, normalizedName, allRows.map((r) => ({ ...r, clearedQuantity: 0, reusedQuantity: 0 })));
  const sleeves = tickedBatches(asTicked).map((b) => ({
    decks: b.participantIds.join(),
    marks: visibleMarks(b.stripes),
    copies: b.copyCount,
    at: tickedAt(asTicked.card, b),
  }));
  const copiesOf = (list) => list.reduce((n, s) => n + s.copies, 0);
  const inBoth = (marks, sleeve) => marks.filter((m) => sleeve.marks.some((x) => x.id === m.id));
  const carrying = (marks) => sleeves.filter((s) => inBoth(marks, s).length === marks.length);

  // Copies still carrying each mark: the ticked ones, less those whose mark went after the tick.
  // Marks this doesn't bear out are not claimed: a sleeve wrongly shown as blank costs a fresh
  // sleeve, one shown with a mark it lacks goes into a deck without that mark.
  const copiesLeft = new Map(sleeves.flatMap((s) => s.marks).map((m) => [m.id, copiesOf(carrying([m]))
    - goneRecords(m).reduce((n, gone) => n + Math.min(gone.copies, copiesOf(carrying([m]).filter((s) => !(s.at > gone.at)))), 0)]));

  const painted = new Map();
  let unclaimed = copiesOf(sleeves) - (asTicked.card.totalQuantity - rebuilt.card.totalQuantity);
  const claim = (batch, marks) => {
    painted.set(batch, marks);
    unclaimed -= batch.copyCount;
    marks.forEach((m) => copiesLeft.set(m.id, copiesLeft.get(m.id) - batch.copyCount));
    let need = batch.copyCount;
    for (const s of carrying(marks).sort((x, y) => x.marks.length - y.marks.length)) {
      const take = Math.min(need, s.copies);
      s.copies -= take;
      need -= take;
    }
  };
  const isLeft = (batch) => (m) => copiesLeft.get(m.id) >= batch.copyCount;
  for (const b of tickedBatches(rebuilt)) {
    // A tick for this very batch is enough for a mark that hasn't gone since: the copies as
    // ticked can be other batches than the ones it was set on.
    const own = batchDone(rebuilt.card, b, markedSet);
    const marks = visibleMarks(b.stripes).filter((m) => isLeft(b)(m) || (own && !goneSince(m, tickedAt(rebuilt.card, b))));
    if (marks.length) claim(b, marks);
  }
  // Batches of decks ticked together go first: those sleeves are theirs. Then the claim that
  // keeps the most marks.
  const tickedTogether = (b) => sleeves.some((s) => s.decks === b.participantIds.join());
  const nextClaim = () => rebuilt.card.batches
    .filter((b) => !painted.has(b) && b.copyCount <= unclaimed)
    .map((b) => ({
      b,
      marks: sleeves.map((s) => inBoth(visibleMarks(b.stripes), s).filter(isLeft(b)))
        .sort((x, y) => y.length - x.length)
        .find((shared) => shared.length && copiesOf(carrying(shared)) >= b.copyCount),
    }))
    .filter(({ marks }) => marks)
    .sort((x, y) => tickedTogether(y.b) - tickedTogether(x.b)
      || y.marks.length * y.b.copyCount - x.marks.length * x.b.copyCount
      || y.marks.length - x.marks.length)[0];
  for (let next = nextClaim(); next; next = nextClaim()) claim(next.b, next.marks);
  return painted;
}

// Old sleeves of one card that no current copy needs. The copies still in the
// PRISM keep the sleeves that cost them the fewest changes, so an ambiguous
// multi-batch loss frees the sleeve with the most marks to clear. `clears`
// counts the marks to clear on the sleeves that stay.
function freedSleevesOf(prism, current, normalizedName, allRows, markedSet) {
  // shortcut: a variant's row closes once its own marked sleeves are reused, so its copies in
  // the shared sleeve are forgotten, and paintedMarks can leave that sleeve blank. Reading
  // closed rows brings back cleared ones; tell a reuse from a Clear if it misleads.
  const rows = allRows.filter((r) => removalOpenCopies(r) > 0);
  const rebuilt = rebuildCard(prism, normalizedName, rows);
  const old = rebuilt.card;
  if (!old) return { sleeves: [], clears: 0 };
  const painted = paintedMarks(prism, normalizedName, allRows, rebuilt, markedSet);
  const now = current.find((c) => c.normalizedName === normalizedName);
  const sleeves = old.batches.map((b) => ({ batch: b, done: painted.has(b), marks: painted.get(b) || [], copiesLeft: b.copyCount }));
  let clears = 0;
  for (const batch of now?.batches || []) {
    const need = visibleMarks(batch.stripes);
    let left = batch.copyCount;
    for (const { s, clear } of sleeves.map((s) => ({ s, ...cost(s.marks, need) })).sort(fewerChanges)) {
      const take = Math.min(left, s.copiesLeft);
      s.copiesLeft -= take;
      left -= take;
      clears += clear * take;
    }
  }
  // Copies a Sleeve swap moved out hold their sleeve under the incoming card.
  // Every open row of the card records each swap, so the max is the total.
  // shortcut: which old sleeve they hold isn't recorded, so the first one left
  // goes; record the batch if a multi-batch card shows the wrong freed sleeve.
  let held = Math.max(0, ...rows.map((r) => r.sleeveSwappedQuantity || 0));
  for (const s of sleeves) {
    const take = Math.min(held, s.copiesLeft);
    s.copiesLeft -= take;
    held -= take;
  }
  const freed = sleeves.filter((s) => s.copiesLeft > 0).map((s) => {
    const names = (s.done ? s.marks : visibleMarks(s.batch.stripes)).map((m) => m.deckName);
    return {
      id: `${old.name}|${s.batch.key}`,
      cardName: old.name,
      label: old.batches.length > 1 ? `the ${names.join(' + ')}-only sleeve` : null,
      marks: s.marks,
      copies: s.copiesLeft,
      blank: !s.done,
      deckIds: s.batch.participantIds,
    };
  });
  return { sleeves: freed, clears };
}

// What a sleeving session needs: copies counted, not rows.
function prepTotals({ freed, matches, needsFreshSleeve, stayClears }) {
  const sum = (list, f) => list.reduce((n, x) => n + f(x), 0);
  const spares = sum(freed.filter((s) => s.blank), (s) => s.copies);
  const pens = new Map();
  // Pens go by product name; a custom color has none, so it keeps its own row.
  const paint = (marks, copies) => marks.forEach((m) => {
    const named = getColorName(m.color) !== m.color;
    const id = named ? getColorName(m.color) : m.color.toUpperCase();
    const pen = pens.get(id) || { name: named ? id : 'Custom color', color: m.color, count: 0 };
    pen.count += copies;
    pens.set(id, pen);
  });
  matches.forEach((m) => paint(m.marksToAdd, m.copies));
  needsFreshSleeve.forEach((n) => paint(n.marks, n.copyCount));

  const copiesLeft = new Map(freed.map((s) => [s.id, s.copies]));
  matches.forEach((m) => m.freedSleeves.forEach((s) => copiesLeft.set(s.id, copiesLeft.get(s.id) - s.copies)));
  const pull = new Map();
  freed.forEach((s) => pull.set(s.cardName, (pull.get(s.cardName) || 0) + s.copies));

  return {
    sleevesToGather: Math.max(0, sum(needsFreshSleeve, (n) => n.copyCount) - spares),
    pens: [...pens.values()]
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    // Unmatched Freed sleeves still carry their marks, like any Marks to Clear row.
    marksToClear: stayClears
      + sum(matches, (m) => m.marksToClear.length * m.copies)
      + sum(freed, (s) => s.marks.length * copiesLeft.get(s.id)),
    pullList: [...pull].map(([cardName, copies]) => ({ cardName, copies }))
      .sort((a, b) => a.cardName.localeCompare(b.cardName)),
  };
}

/**
 * @param {Object} prism
 * @returns {{
 *   freedSleeves: Array<{ id, cardName, label, marks, copies, blank: false, deckIds }>,
 *   spareSleeves: Array<{ id, cardName, label, marks: [], copies, blank: true, deckIds }>,
 *   matches: Array<{ id, freedSleeves, incomingBatch, copies, marksToClear, marksToAdd }>,
 *   needsFreshSleeve: Array<{ cardName, key, batchKey, copyCount, marks }>,
 *   prep: { sleevesToGather, pens: Array<{ name, color, count }>, marksToClear, pullList: Array<{ cardName, copies }> },
 * }}
 *   Marks are `{ id, side, position, markType, color, deckName }`. A Freed
 *   sleeve's `label` names it ("the A-only sleeve") only when its card had
 *   several batches, so which sleeve is meant is not obvious; otherwise null. A match uses
 *   `copies` (the incoming batch's copyCount) from one or more Freed sleeves
 *   with identical marks; each `freedSleeves` entry's `copies` is how many of
 *   that sleeve it uses. A need's `key` is the markedCards key that makes it
 *   Done; `batchKey` is its batch key, the same unless the card is
 *   single-batch. `prep` counts copies: sleeves to gather from the box or the
 *   store (fresh-sleeve copies minus spares), marks to paint per pen (product name, or "Custom
 *   color" with its hex for a swatch), marks to clear, and the copies leaving
 *   the PRISM.
 */
export function planSleeveReuse(prism) {
  const current = processCards(prism);
  const markedSet = new Set(prism.markedCards || []);

  // A land that ever had a Land plan (#625): what its old sleeves were painted
  // for isn't stored, so they are never suggested (#636).
  const plannedLands = new Set(Object.keys({ ...prism.landPlans, ...prism.landPlanTimes }));
  const rowsByCard = new Map();
  for (const row of prism.removedCards || []) {
    // A stillInDeck row (#423) is a stale mark on a sleeve still in use: nothing freed.
    // shortcut: a Pool (#548) or proxy (#549) mark row is matched by no deck mark, so a reused
    // sleeve keeps its row open; teach the matcher those marks if that misleads.
    if (typeof row?.cardName !== 'string' || row.stillInDeck || row.poolMark || row.proxyMark) continue;
    const name = normalizeCardName(row.cardName);
    if (plannedLands.has(name)) continue;
    if (!rowsByCard.has(name)) rowsByCard.set(name, []);
    rowsByCard.get(name).push(row);
  }
  const perCard = [...rowsByCard]
    .filter(([, rows]) => rows.some((r) => removalOpenCopies(r) > 0))
    .map(([name, rows]) => freedSleevesOf(prism, current, name, rows, markedSet));
  const stayClears = perCard.reduce((n, c) => n + c.clears, 0);
  const freed = perCard.flatMap((c) => c.sleeves).sort((a, b) => a.id.localeCompare(b.id));
  const freedSleeves = freed.filter((s) => !s.blank);
  const spareSleeves = freed.filter((s) => s.blank);

  const oldKeys = sleevedCopiesByCard(markedSet);
  const needs = current
    .flatMap((card) => {
      const keys = oldKeys.get(card.name) || [];
      const currentKeys = new Set(card.batches.map((b) => b.key));
      const plain = markedSet.has(card.name);
      // A plain mark with no batch key predates them and never said how many
      // copies it covered: every copy is in a sleeve.
      // Outdated ticks for the same decks are the same sleeves at other counts:
      // only the largest counts (#632, as in dropOverclaimed).
      const outdated = new Map(); // key without its count -> copies
      for (const [key, copies] of keys) {
        if (currentKeys.has(key)) continue;
        const decks = key.slice(0, key.lastIndexOf('|'));
        outdated.set(decks, Math.max(copies, outdated.get(decks) || 0));
      }
      let sleeved = plain && !keys.length ? Infinity : [...outdated.values()].reduce((n, copies) => n + copies, 0);
      // A single-batch Done whose batch key went stale: the card gained copies.
      const gained = plain && keys.length > 0 && card.batches.length === 1 && !markedSet.has(card.batches[0].key);
      return card.batches
        .filter((b) => gained || !batchDone(card, b, markedSet))
        .flatMap((b) => {
          const covered = Math.min(sleeved, b.copyCount);
          sleeved -= covered;
          return b.copyCount > covered
            ? [{ cardName: card.name, key: doneKey(card, b), batchKey: b.key, copyCount: b.copyCount - covered, marks: visibleMarks(b.stripes) }]
            : [];
        });
    })
    .sort((a, b) => a.key.localeCompare(b.key));

  // Freed sleeves with identical marks pool, so a 2-copy need can take two
  // 1-copy sleeves.
  const pools = new Map();
  for (const sleeve of freedSleeves) {
    const marksKey = sleeve.marks.map((m) => m.id).sort().join(',');
    if (!pools.has(marksKey)) pools.set(marksKey, []);
    pools.get(marksKey).push(sleeve);
  }
  const candidates = [];
  for (const pool of pools.values()) {
    for (const need of needs) {
      const c = cost(pool[0].marks, need.marks);
      if (c.clear <= MAX_MARKS_TO_CLEAR) candidates.push({ pool, need, ...c });
    }
  }
  candidates.sort(fewerChanges); // stable: ties keep the id/key order above

  const copiesLeft = new Map(freedSleeves.map((s) => [s.id, s.copies]));
  const matched = new Set();
  const matches = [];
  for (const { pool, need, marksToClear, marksToAdd } of candidates) {
    if (matched.has(need.key) || pool.reduce((n, s) => n + copiesLeft.get(s.id), 0) < need.copyCount) continue;
    let wanted = need.copyCount;
    const used = [];
    for (const sleeve of pool) {
      const copies = Math.min(wanted, copiesLeft.get(sleeve.id));
      if (!copies) continue;
      copiesLeft.set(sleeve.id, copiesLeft.get(sleeve.id) - copies);
      wanted -= copies;
      used.push({ ...sleeve, copies });
    }
    matched.add(need.key);
    matches.push({ id: `${used.map((s) => s.id).join('+')}>${need.key}`, freedSleeves: used, incomingBatch: need, copies: need.copyCount, marksToClear, marksToAdd });
  }

  const needsFreshSleeve = needs.filter((n) => !matched.has(n.key));
  return { freedSleeves, spareSleeves, matches, needsFreshSleeve, prep: prepTotals({ freed, matches, needsFreshSleeve, stayClears }) };
}

// Whether a sleeve's mark is the child mark a variant's row counts. It is on Side B,
// unless the deck was Unsplit since: that one is rebuilt standing alone.
function isRowMark(prism, row, mark) {
  const deck = prism.decks.find((d) => d.id === row.deckId);
  return (mark.side === 'b' || (deck && !deck.splitGroupId))
    && mark.position === row.stripePosition && colorKey(mark.color) === colorKey(row.deckColor);
}

// How many of `copies` reused sleeves without a variant's child mark (#647) were the deck's
// copies past the ones with it. The rest had to be ones with it, as the deck had no others left.
// A stillInDeck row's sleeves all stay in use.
const unmarkedCopies = (row, copies) => (row.stillInDeck ? copies
  : Math.min(copies, Math.max(0, rowDeckCopies(row) - row.previousQuantity - (row.reusedQuantity || 0))));

/**
 * Complete one Sleeve reuse in one step: the removedCards rows its Freed
 * sleeve covers count the copies as cleared, one of them records every mark that
 * went with it (goneMarksOf), and the incoming batch is Done.
 * No undo here — the player unticks Done in Results like anywhere else.
 * @returns {{ prism: Object, unmarkedKeys: string[] }} unmarkedKeys: the
 *   stale batch keys a single-batch Done replaces (savePrism records the
 *   un-mark for sync, #500).
 */
export function completeReuse(prism, matchId, { now = new Date().toISOString() } = {}) {
  const match = planSleeveReuse(prism).matches.find((m) => m.id === matchId);
  if (!match) throw new Error('That Sleeve reuse is no longer available.');
  const next = clonePrism(prism);
  for (const { cardName, deckIds, copies, marks } of match.freedSleeves) {
    const name = normalizeCardName(cardName);
    // A parent-stripe row (#509) goes with the sleeve that carries its mark.
    const rows = (next.removedCards || []).filter((row) => normalizeCardName(row.cardName) === name
      && (row.parentStripe ? marks.some((m) => m.id === parentStripeId(row)) : deckIds.includes(row.deckId)));
    // Every mark goes with the sleeve, one of a deck with no row too (#649): the first row keeps them all.
    for (const row of rows) row.goneMarks = goneMarksOf(row);
    if (rows.length) marks.forEach((m) => recordGoneMark(rows[0], paintKey(m), copies, now));
    for (const row of rows) {
      const open = removalOpenCopies(row);
      const unmarked = row.splitGroup && open && !marks.some((m) => isRowMark(next, row, m)) ? unmarkedCopies(row, copies) : 0;
      if (unmarked) row.reusedQuantity = (row.reusedQuantity || 0) + unmarked;
      row.clearedQuantity = (row.clearedQuantity || 0) + Math.min(copies - unmarked, open);
    }
  }
  const { cardName, key, batchKey } = match.incomingBatch;
  let unmarkedKeys = [];
  if (key === batchKey) next.markedCards = [...new Set([...(next.markedCards || []), key])];
  else ({ markedCards: next.markedCards, unmarkedKeys } = markSingleBatchDone(next.markedCards || [], cardName, batchKey));
  next.markedCardsUpdatedAt = now;
  next.updatedAt = now;
  return { prism: next, unmarkedKeys };
}
