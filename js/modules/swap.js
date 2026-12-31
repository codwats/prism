/**
 * Swap engine (#292): one card replacing another in a set of decks, and what
 * that costs in marks. Pure — takes a PRISM, returns a new one; the caller
 * records unmark tombstones and saves. Also owns the removed-card bookkeeping
 * the deck edit/delete paths share with it.
 */

import { marksForParticipants, processCards, unsplitGroup } from "./processor.js";
import { normalizeCardName, markingCards } from "./parser.js";
import { isCardDone, markSingleBatchDone, clonePrism, isRemovedCardRow, MAX_COPIES } from "../core/utils.js";
import { POOL_MARK_COLOR, poolMarkKey, poolNameKey, isPoolTickOf } from "./pool-mark.js";
import { PROXY_MARK_COLOR, proxyMarkKey, proxyMarksPainted, isProxyTickOf, proxyTickName } from "./proxy-mark.js";
import { proxyCopies } from "./proxies.js";
import { fitLandPlans, setPlan } from "./land-plan.js";
import { fullCards, ownCards } from "./base-list.js";

const sameName = (a, b) => normalizeCardName(a) === normalizeCardName(b);
// A time strictly after `floor`, so mergeRemovedCards reads a changed row as newer.
const stampPast = (now, floor) => {
  const floorMs = Date.parse(floor) || 0;
  return Date.parse(now) > floorMs ? now : new Date(floorMs + 1).toISOString();
};
const findCard = (processed, name) => processed.find((c) => sameName(c.name, name));

// A color as part of a mark's identity: the color picker gives lowercase hex,
// the default colors are uppercase, and both are the same paint.
export const colorKey = (color) => String(color ?? '').toUpperCase();

// A removedCards row's identity: card, deck and the mark as painted (#510).
// After Unsplit the kept deck's stale child mark and a later removal at its
// new slot are two marks on one deck, so two rows; inside a split group a
// stillInDeck row and a plain row share the mark and stay one row.
// mergeRemovedCards and the Clear button key on it too. Exact letter case, not
// colorKey: saved PRISMs hold a cleared row and an open one that differ only in
// it, and one key would let a merge clear the open one.
export const removalKey = (row) =>
  `${normalizeCardName(row.cardName)}|${row.deckId}|${row.stripePosition ?? ''}|${row.deckColor ?? ''}`;

// Upsert a removedCards row by removalKey: successive quantity edits
// merge instead of duplicating — previousQuantity keeps its max (5→4→3 must
// not under-report the surplus), the latest newQuantity/removedAt win.
// Mirrors mergeRemovedCards in storage.js. Returns true if the row is new.
// `before` (processCards before the change) lets the copies that left settle
// other rows for the same mark (settleUnlisted).
export function trackRemovedCard(prism, row, before) {
  const list = prism.removedCards;
  const idx = list.findIndex((rc) => removalKey(rc) === removalKey(row));
  const openBefore = idx < 0 ? 0 : removalOpenCopies(list[idx]);
  // A split variant's marks depend on its whole group, so the row keeps the
  // group as painted: Sleeve reuse rebuilds a deleted variant's sleeve from it.
  const deck = prism.decks?.find((d) => d.id === row.deckId);
  const group = deck?.splitGroupId && (prism.splitGroups || []).find((g) => g.id === deck.splitGroupId);
  if (group) {
    row.splitGroup = {
      id: group.id, name: group.name, sideAPosition: group.sideAPosition, sideAColor: group.sideAColor,
      splitStyle: group.splitStyle || 'stripes',
      variants: group.childDeckIds
        .map((id) => prism.decks.find((d) => d.id === id))
        .filter(Boolean)
        .map((d) => ({ id: d.id, name: d.name, color: d.color, stripePosition: d.stripePosition })),
    };
  }
  if (idx >= 0) {
    const old = list[idx];
    // Marks gone from the card's sleeves stay gone, whatever this row was closed for (#649).
    if (old.goneMarks || old.clearedQuantity) row.goneMarks = { ...goneMarksOf(old) };
    // More copies cut from a deck that got none back go on with the row they left (#649).
    const goesOn = row.previousQuantity > 0 && row.previousQuantity <= (old.newQuantity || 0);
    if (removalOpenCopies(old) === 0 && !goesOn) {
      // A closed row (#501) is done: this is a new removal, so a fresh row one
      // generation on, which mergeRemovedCards takes whole over the closed one.
      row.generation = (old.generation || 0) + 1;
      // It counts none of the deck's earlier copies, so not their mark's going either. A
      // parent stripe's copies are counted from its variants' rows, which may be older.
      if (!row.parentStripe && row.goneMarks) delete row.goneMarks[rowMark(row)];
    } else {
      // An old row that counted the deck's copies doesn't compare with this one's marks:
      // only its open copies add up.
      const isOldCount = row.deckQuantity != null && countsDeckCopies(old) && (old.newQuantity || 0) > row.previousQuantity;
      row.previousQuantity = isOldCount
        ? row.previousQuantity + openBefore + (old.clearedQuantity || 0)
        // Copies cleared come on top of the ones painted now, or an old Clear hides a new mark.
        : Math.max((row.previousQuantity || 1) + (old.clearedQuantity || 0), old.previousQuantity || 0);
      if (row.deckQuantity != null || old.deckQuantity != null) row.deckQuantity = Math.max(rowDeckCopies(row), rowDeckCopies(old));
      // Copies already cleared or reused stay so (#376, #647): these only go up.
      if (old.clearedQuantity) row.clearedQuantity = old.clearedQuantity;
      if (old.sleeveSwappedQuantity) row.sleeveSwappedQuantity = old.sleeveSwappedQuantity;
      if (old.reusedQuantity) row.reusedQuantity = old.reusedQuantity;
      // A proxy mark a Sleeve swap moved stays on that sleeve (#549).
      if (old.sleeveNowHolds && !row.sleeveNowHolds) row.sleeveNowHolds = old.sleeveNowHolds;
      if (old.generation) row.generation = old.generation;
      if (old.markType && !row.markType) row.markType = old.markType; // the same row, still that mark (#566)
    }
    list.splice(idx, 1);
  }
  const left = removalOpenCopies(row) - openBefore;
  const key = rowNeededKey(row);
  if (before && key && left > 0) {
    for (const rc of openRemovals(prism)) {
      if (isRemovedCardRow(rc) && rowNeededKey(rc) === key) settleUnlisted(rc, before, left);
    }
  }
  list.push(row);
  return idx < 0;
}

// Copies of a removedCards row whose mark is still on a sleeve. clearedQuantity
// counts copies already dealt with (a Sleeve reuse #376, or closeRemoval); the
// row is closed at 0, and only an open row with clearedQuantity is partly cleared.
// Legacy rows without quantity fields stand for one copy.
export function removalOpenCopies(row) {
  return Math.max(0, (row.previousQuantity ?? 1) - (row.newQuantity ?? 0) - (row.clearedQuantity || 0));
}

// Copies the deck ran when a row's first copy left, for Sleeve reuse. A split
// variant's row counts only the copies with its child mark (#647), so it keeps
// the deck's own count beside them.
export const rowDeckCopies = (row) => row.deckQuantity ?? row.previousQuantity ?? 1;

// Whether a variant's row is from before #647, when a plain one counted the
// deck's copies. A stillInDeck row has always counted marks.
export const countsDeckCopies = (row) => row.deckQuantity == null && !row.stillInDeck;

// The removedCards rows with open copies. Marks to Clear lists fewer: listedRemovals.
export const openRemovals = (prism) => (prism?.removedCards || []).filter((rc) => removalOpenCopies(rc) > 0);

// Done with a row: count its open copies as cleared. Rows close, never go
// (#501): mergeRemovedCards is a union, so a dropped row comes back from the
// other copy, while clearedQuantity only goes up.
export function closeRemoval(row) {
  closeCopies(row, removalOpenCopies(row));
}
function closeCopies(row, copies) {
  if (copies <= 0) return;
  row.goneMarks = goneMarksOf(row); // before the count changes: it reads an older row's
  row.clearedQuantity = (row.clearedQuantity || 0) + copies;
}

/**
 * The marks no longer on a card's old sleeves (#649), as mark -> { copies, at }: a Clear took
 * them off, or a Sleeve reuse took the sleeve. clearedQuantity can't say so: a card that came
 * back closes its row with it too, and a reused sleeve can carry marks of decks with no row.
 * `at` is the latest time, as a sleeve ticked later was painted since. A row from before this
 * was recorded counts every closed copy as gone, from when it was removed.
 */
export const goneMarksOf = (row) => row.goneMarks
  ?? (row.clearedQuantity ? { [rowMark(row)]: { copies: row.clearedQuantity, at: row.removedAt } } : {});

/** Record on a row that `copies` old sleeves of its card no longer carry `mark` (paintKey). */
export function recordGoneMark(row, mark, copies, now) {
  const gone = goneMarksOf(row);
  const at = gone[mark]?.at > now ? gone[mark].at : now;
  row.goneMarks = { ...gone, [mark]: { copies: (gone[mark]?.copies || 0) + copies, at } };
}

/** Two devices' copies of a row: like clearedQuantity, each mark's count only goes up. */
export function mergeGoneMarks(a, b) {
  if (!a.goneMarks && !b.goneMarks) return undefined;
  const merged = { ...goneMarksOf(a) };
  for (const [mark, theirs] of Object.entries(goneMarksOf(b))) {
    const ours = merged[mark];
    merged[mark] = ours ? { copies: Math.max(ours.copies, theirs.copies), at: ours.at > theirs.at ? ours.at : theirs.at } : theirs;
  }
  return merged;
}

// A mark as paint: kind + slot + color. Not the side: a variant's stripe and a
// standalone deck's on one slot are the same paint. A dot shares its group
// stripe's slot, and often its color, so kind matters.
export const paintKey = ({ markType, position, color }) => `${markType || 'stripe'}|${position}|${colorKey(color)}`;
const rowMark = (row) => paintKey({
  markType: row.markType || (row.splitGroup?.splitStyle === 'dots' ? 'dot' : 'stripe'),
  position: row.stripePosition,
  color: row.deckColor,
});
// The mark a row records, on its card.
const neededKey = (cardName, mark) => `${normalizeCardName(cardName)}|${mark}`;
function rowNeededKey(row) {
  // An Unsplit row from before markType was recorded: dot or stripe, no way to tell.
  if (row.stillInDeck && !row.splitGroup && !row.markType) return null;
  return neededKey(row.cardName, rowMark(row));
}

// How many copies of a row's card need that row's mark, from processCards' cards.
function copiesNeeding(cards) {
  const needed = new Map();
  for (const card of cards) {
    for (const batch of card.batches) {
      for (const s of batch.stripes) {
        if (s.markType === 'membership') continue;
        const key = neededKey(card.name, paintKey(s));
        needed.set(key, (needed.get(key) || 0) + batch.copyCount);
      }
    }
  }
  return (row) => needed.get(rowNeededKey(row)) || 0;
}

// A row's open copies whose mark no copy needs, when `needed` copies need it.
const unneededCopies = (row, needed) =>
  Math.max(0, Math.min(removalOpenCopies(row), (row.previousQuantity ?? 1) - (row.clearedQuantity || 0) - needed));

/**
 * What Marks to Clear lists (#566): each open row with its copies no current
 * deck needs the mark on, whichever deck the row came from. Worked out from the
 * decks each time, never stored: a deck moved or recolored off the mark lists
 * the row again, on every device. Pool and proxy mark rows have no slot, so
 * they list as they are.
 * @returns {Map<Object, number>} row -> copies to clear
 */
export function listedRemovals(prism) {
  const rows = openRemovals(prism).filter(isRemovedCardRow);
  if (!rows.length) return new Map();
  const needing = copiesNeeding(processCards(prism));
  return new Map(rows.map((rc) => [rc, unneededCopies(rc, needing(rc))]).filter(([, copies]) => copies > 0));
}

/**
 * Note the rows Marks to Clear lists now, before a change. The function it
 * returns takes the PRISM after it, and counts the ones no longer listed.
 */
export function watchListedRemovals(prism) {
  const listedKeys = (p) => [...listedRemovals(p).keys()].map(removalKey);
  const before = listedKeys(prism);
  return (changed) => {
    const after = new Set(listedKeys(changed));
    return before.filter((key) => !after.has(key)).length;
  };
}

// Copies stop needing a mark because they left (a new row lists them, or a
// Sleeve swap took their sleeve): as many of a row's copies that were unlisted
// while they needed it close, or one sleeve would be listed twice (#566).
// `before` is processCards before the change.
function settleUnlisted(row, before, copies) {
  const needed = copiesNeeding(before.filter((c) => sameName(c.name, row.cardName)))(row);
  closeCopies(row, Math.min(copies, removalOpenCopies(row) - unneededCopies(row, needed)));
}

// Carry each card's Separate sleeve id (#309) from a deck's old rows onto its
// rebuilt ones, by name: decklist text can't hold it, and every path that
// replaces a deck's cards (form save, URL re-import, file upload) saves here.
export function keepSeparateSleeves(oldCards, newCards) {
  const sleeves = new Map(oldCards.filter((c) => c.sleeve).map((c) => [normalizeCardName(c.name), c.sleeve]));
  for (const card of newCards) {
    const sleeve = sleeves.get(normalizeCardName(card.name));
    if (sleeve) card.sleeve = sleeve;
  }
}

// Slot to record in removedCards for a deck's cleared marks. Dot variants own
// no slot of their own (stripePosition null) — their physical marks live at
// the parent group's Side A position, so record that instead of null (which
// rendered as "Remove from Side A - Slot null" in the Removed view).
export function getRemovalStripePosition(prism, deck) {
  if (typeof deck.stripePosition === 'number') return deck.stripePosition;
  const group = (prism.splitGroups || []).find((g) => g.id === deck.splitGroupId);
  return group?.sideAPosition ?? null;
}

const isChildMark = (s, deckId) => s.side === 'b' && s.deckId === deckId && s.markType !== 'membership';

// Copies of a card that carry a split variant's child mark (Side B stripe or dot).
function childMarkCopies(card, deckId) {
  return (card?.batches || [])
    .filter((b) => b.stripes.some((s) => isChildMark(s, deckId)))
    .reduce((n, b) => n + b.copyCount, 0);
}

/**
 * The mark and copies of a removedCards row for `cardName` leaving `deck`, as
 * { deckName, deckColor, stripePosition, previousQuantity, newQuantity }, or
 * null when there is no row to write (#423). A split variant's row stands for
 * its child mark only and counts the copies with it (#647): a card every
 * variant shared had none painted, so it gets no row. How many of them a
 * variant that keeps copies still needs depends on its whole group, so
 * trackStaleMarks writes that row, and the group's parent stripe's (#509).
 * `before` is processCards of the PRISM before the change.
 */
export function removalRow(prism, before, deck, cardName, previousQuantity, newQuantity) {
  const own = { deckName: deck.name, deckColor: deck.color, stripePosition: getRemovalStripePosition(prism, deck), previousQuantity, newQuantity };
  if (!deck.splitGroupId) return own;
  if (newQuantity > 0) return null;
  const painted = childMarkCopies(findCard(before, cardName), deck.id);
  const flagged = openRemovals(prism).some((rc) => rc.stillInDeck && sameName(rc.cardName, cardName) && rc.deckId === deck.id);
  return painted > 0 || flagged ? { ...own, previousQuantity: painted, deckQuantity: previousQuantity } : null;
}

// A parentStripe row's mark (#509): the group's Side A stripe as painted.
export const parentStripeId = (row) => markId({ side: 'a', position: row.stripePosition, color: row.deckColor });

/**
 * #509: a split group's parent Side A stripe on copies that no deck needs it
 * on any more. Each variant's row is its child mark, so the parent stripe
 * gets a row of its own, owned by the group: deckId = group id, parentStripe.
 * Copies are counted by physical mark (markId), so the kept deck of an
 * Unsplit, standing at the group's slot in its color, still needs it.
 * previousQuantity counts the copies painted with it, newQuantity the copies
 * that need it now. The row closes once every painted copy needs it again.
 * Returns the closed rows still painted, for unmarkCardsWithNewStripes.
 */
function trackStaleParentStripes(prism, before, after, now) {
  for (const card of before) {
    const painted = tallyMarks([card]);
    const needed = tallyMarks([findCard(after, card.name)]);
    const parents = card.batches.flatMap((b) => b.stripes).filter((s) => s.side === 'a' && s.groupId);
    for (const s of new Map(parents.map((p) => [p.groupId, p])).values()) {
      const copies = painted.get(markId(s));
      const left = needed.get(markId(s)) || 0;
      if (left >= copies) continue;
      trackRemovedCard(prism, {
        cardName: card.name,
        deckId: s.groupId,
        deckName: s.deckName,
        deckColor: s.color,
        stripePosition: s.position,
        removedAt: now,
        previousQuantity: copies,
        newQuantity: left,
        isCommander: false, // the group's stripe, not one deck's card row
        parentStripe: true,
      }, before);
    }
  }
  const stillPainted = [];
  for (const rc of openRemovals(prism)) {
    if (!rc.parentStripe) continue;
    const needed = tallyMarks([findCard(after, rc.cardName)]).get(parentStripeId(rc)) || 0;
    // As clearReturnedRemovals: a partly cleared or Sleeve-swapped row's mark isn't on every copy.
    const painted = !rc.clearedQuantity && !rc.sleeveSwappedQuantity;
    const returnedCopies = Math.min(needed, rc.previousQuantity) - (rc.newQuantity ?? 0);
    if (needed >= rc.previousQuantity) {
      if (painted) stillPainted.push({ ...rc, returnedCopies });
      closeRemoval(rc);
    } else if (painted && needed > (rc.newQuantity ?? 0)) {
      // A partial return (#511): the copies back go in stale sleeves.
      rc.newQuantity = needed;
      rc.removedAt = stampPast(now, rc.removedAt);
      stillPainted.push({ ...rc, returnedCopies });
    }
  }
  return stillPainted;
}

/**
 * Marks an edit leaves painted that the copies no longer need, other than
 * those of a deck the card left for good or a standalone deck's (those rows
 * come from the edit path, removalRow): a variant's child marks, a group's
 * parent stripe, the Pool mark (trackStalePoolMarks, #548) and the proxy mark
 * (trackStaleProxyMarks, #549).
 * A variant's row counts copies by child mark (#647): previousQuantity the
 * copies painted with it, newQuantity the copies that still need it, so the
 * open copies are the stale ones. It is a plain row when the variant lost
 * copies, and a stillInDeck row (#423) when it keeps them all (another variant
 * gained the card, so it is shared). Either takes over an open row for the
 * same mark. A stillInDeck row closes once the mark is needed on every copy it
 * was painted on; clearReturnedRemovals closes a plain one.
 * Also tracks the parent stripe (trackStaleParentStripes, #509).
 * Returns the stillInDeck rows whose mark is painted where the deck now is,
 * and the closed parent-stripe rows, for unmarkCardsWithNewStripes. `before`
 * is processCards before the change.
 */
export function trackStaleMarks(prism, before, now) {
  prism.removedCards ??= [];
  const after = processCards(prism);
  for (const card of before) {
    const afterCard = findCard(after, card.name);
    for (const deck of prism.decks) {
      // A deck no longer split (Unsplit, #428) still has its old child marks painted.
      const deckCard = markingCards(deck.cards).find((c) => sameName(c.name, card.name)); // main + Sideboard (#29)
      if (!deckCard) continue;
      const painted = childMarkCopies(card, deck.id);
      const needed = childMarkCopies(afterCard, deck.id);
      if (needed >= painted) continue;
      // Slot and color as painted: an unsplit deck has moved to the group's Side A.
      const mark = card.batches.flatMap((b) => b.stripes).find((s) => isChildMark(s, deck.id));
      const deckQuantity = card.batches.filter((b) => b.participantIds.includes(deck.id)).reduce((n, b) => n + b.copyCount, 0);
      trackRemovedCard(prism, {
        cardName: card.name,
        deckId: deck.id,
        deckName: deck.name,
        deckColor: mark.color,
        stripePosition: mark.position,
        removedAt: now,
        previousQuantity: painted,
        newQuantity: needed,
        deckQuantity,
        isCommander: !!deckCard.isCommander,
        ...(deckQuantity <= (deckCard.quantity || 1) && { stillInDeck: true }),
        markType: mark.markType, // Unsplit leaves no splitGroup to tell a dot by (#566)
      }, before);
    }
  }
  const painted = [];
  for (const rc of prism.removedCards) {
    if (!rc.stillInDeck || removalOpenCopies(rc) === 0) continue;
    const deck = prism.decks.find((d) => d.id === rc.deckId);
    if (!deck || rc.stripePosition !== getRemovalStripePosition(prism, deck) || colorKey(rc.deckColor) !== colorKey(deck.color)) continue;
    // Without splitGroup, unmarkCardsWithNewStripes reads the row as the deck's
    // own mark only: it says nothing about the parent stripe.
    painted.push({ ...rc, splitGroup: undefined });
    const needed = childMarkCopies(findCard(after, rc.cardName), deck.id);
    if (needed >= rc.previousQuantity) closeRemoval(rc);
    else rc.newQuantity = needed;
  }
  trackStalePoolMarks(prism, before, now, after);
  trackStaleProxyMarks(prism, now, after);
  return [...painted, ...trackStaleParentStripes(prism, before, after, now)];
}

const poolCopies = (card, ticked = () => true) =>
  (card?.batches || []).filter((b) => b.isPool && ticked(b)).reduce((n, b) => n + b.copyCount, 0);

/**
 * #548: the Pool mark on copies no longer in a pool batch. One row per card,
 * counted by copies like a parent-stripe row: previousQuantity = copies whose
 * Pool mark was ticked done, newQuantity = copies in pool batches now. It
 * closes once every painted copy is in a pool batch again. Owned by no deck
 * (deckId 'pool', poolMark), so the auto-clear, the return check and Sleeve
 * reuse pass it by. Also un-ticks a card's name tick once more copies need
 * the mark than it stood for. `before` is processCards before the change.
 */
export function trackStalePoolMarks(prism, before, now = new Date().toISOString(), after = processCards(prism)) {
  prism.removedCards ??= [];
  const marked = new Set(prism.markedCards || []);
  for (const card of before) {
    // A name tick stands for every copy that was Pool since it was ticked (the
    // retire below keeps that so); a batch tick for its own batch.
    const painted = Math.max(
      marked.has(poolNameKey(card.name)) ? poolCopies(card) : 0,
      poolCopies(card, (b) => marked.has(poolMarkKey(card, b))),
    );
    const left = poolCopies(findCard(after, card.name));
    if (left >= painted) continue;
    trackRemovedCard(prism, {
      cardName: card.name,
      deckId: 'pool',
      deckName: 'Pool mark',
      deckColor: POOL_MARK_COLOR,
      stripePosition: null,
      removedAt: now,
      previousQuantity: painted,
      newQuantity: left,
      isCommander: false,
      poolMark: true,
    });
  }
  const openRows = openRemovals(prism).filter((rc) => rc.poolMark);
  // A name tick covers the copies that were Pool, or under an open row (still
  // painted). More copies needing the mark retire it, whatever the card's
  // batches now: it reads Done again once the card has one batch. A batch
  // tick carries its own copy count.
  const retired = new Set();
  for (const card of after) {
    const rows = openRows.filter((rc) => sameName(rc.cardName, card.name));
    const covered = Math.max(poolCopies(findCard(before, card.name)), ...rows.map((rc) => rc.previousQuantity));
    if (poolCopies(card) > covered) retired.add(poolNameKey(card.name));
  }
  if (retired.size) prism.markedCards = prism.markedCards.filter((k) => !retired.has(k));
  for (const rc of openRows) {
    // Uncleared, its ticks stay: back in a pool batch, the mark is still painted.
    const needed = poolCopies(findCard(after, rc.cardName));
    if (needed >= rc.previousQuantity) closeRemoval(rc);
    else if (needed > (rc.newQuantity ?? 0)) {
      rc.newQuantity = needed;
      rc.removedAt = stampPast(now, rc.removedAt);
    }
  }
}

/**
 * #549: proxy marks ticked on more sleeves than the card has proxies now (the
 * count was lowered, or copies left the PRISM). One row per card, like a Pool
 * mark row: previousQuantity = marks ticked, newQuantity = proxies now. It
 * closes once the count is back up; its tick stays, as the marks are still
 * painted. Owned by no deck (deckId 'proxy', proxyMark), so the auto-clear,
 * the return check and Sleeve reuse pass it by.
 */
export function trackStaleProxyMarks(prism, now = new Date().toISOString(), after = processCards(prism)) {
  prism.removedCards ??= [];
  const proxiesNow = (name) => {
    const card = findCard(after, name);
    return card ? proxyCopies(prism, card) : 0;
  };
  const ticked = new Set((prism.markedCards || []).map(proxyTickName).filter((name) => name !== null));
  for (const name of ticked) {
    const painted = proxyMarksPainted(prism.markedCards, name);
    const left = proxiesNow(name);
    if (left >= painted) continue;
    // An open row that already says this changes nothing: leave its time, so
    // running this again (a sync merge, a second spelling's tick) is a no-op.
    const open = openRemovals(prism).find((rc) => rc.proxyMark && sameName(rc.cardName, name));
    if (open && open.previousQuantity >= painted && (open.newQuantity ?? 0) === left) continue;
    trackRemovedCard(prism, {
      cardName: name,
      deckId: "proxy",
      deckName: "Proxy mark",
      deckColor: PROXY_MARK_COLOR,
      stripePosition: null,
      removedAt: now,
      previousQuantity: painted,
      newQuantity: left,
      isCommander: false,
      proxyMark: true,
    });
  }
  for (const rc of openRemovals(prism)) {
    if (rc.proxyMark && proxiesNow(rc.cardName) >= rc.previousQuantity) closeRemoval(rc);
  }
}

/**
 * Close a row's listed copies, which the player cleared (#501), and record a deck mark's
 * as gone (goneMarksOf, #649). A cleared Pool mark row (#548) took
 * the mark off its sleeves, so the card's ticks for pool batches gone since
 * go too: one back with the same decks and copies reads as to add. A cleared
 * proxy mark row (#549) leaves a mark on each proxy still counted.
 */
export function clearRemoval(prism, row, copies = removalOpenCopies(row), now = new Date().toISOString()) {
  closeCopies(row, copies);
  if (!row.proxyMark && !row.poolMark) recordGoneMark(row, rowMark(row), copies, now);
  if (row.proxyMark) {
    // #549: a mark stays on each proxy still counted, so the tick says that many.
    prism.markedCards = (prism.markedCards || []).filter((k) => !isProxyTickOf(k, row.cardName));
    if (row.newQuantity) prism.markedCards.push(proxyMarkKey(row.cardName, row.newQuantity));
    // The clear beats any tick another device made before it and syncs later:
    // each count, the one left included, changes now (markTimes, #500).
    // shortcut: up to the copies this device knows of, raise the bound if
    // another device's tick for more copies than that ever reopens a cleared row.
    const most = Math.min(MAX_COPIES, Math.max(row.previousQuantity || 0, findCard(processCards(prism), row.cardName)?.totalQuantity || 0));
    prism.markTimes = { ...prism.markTimes };
    for (let n = 1; n <= most; n++) prism.markTimes[proxyMarkKey(row.cardName, n)] = now;
    return;
  }
  if (!row.poolMark) return;
  const card = findCard(processCards(prism), row.cardName);
  const live = new Set((card?.batches || []).filter((b) => b.isPool).map((b) => poolMarkKey(card, b)));
  prism.markedCards = (prism.markedCards || []).filter((k) => !isPoolTickOf(k, row.cardName) || live.has(k));
}

// Removal rows for every card of a deck leaving the PRISM. Returns the count of new rows.
export function trackDeckRemoval(prism, deck, before, now) {
  prism.removedCards ??= [];
  let removedCount = 0;
  // One row per card: main and Sideboard copies (#29) share the mark
  for (const card of markingCards(deck.cards)) {
    const mark = removalRow(prism, before, deck, card.name, card.quantity || 1, 0);
    if (!mark) continue;
    const isNew = trackRemovedCard(prism, {
      cardName: card.name,
      deckId: deck.id,
      ...mark,
      removedAt: now,
      isCommander: !!card.isCommander,
    }, before);
    if (isNew) removedCount++;
  }
  return removedCount;
}

/**
 * Unsplit with its Marks to Clear rows. Keeps the first variant's cards: the
 * other variants leave like a delete, and the first one's child marks and the
 * group's parent stripe go stale (#428, #509). `before` is processCards of
 * the group as painted. Returns the new PRISM; rows land on its removedCards.
 */
export function unsplitWithRemovals(prism, groupId, before = processCards(prism), now = new Date().toISOString()) {
  const group = (prism.splitGroups || []).find((g) => g.id === groupId);
  if (!group) return prism;
  for (const id of group.childDeckIds.slice(1)) {
    const deck = prism.decks.find((d) => d.id === id);
    if (deck) trackDeckRemoval(prism, deck, before, now);
  }
  const next = unsplitGroup(prism, groupId, now);
  trackStaleMarks(next, before, now);
  return next;
}

// Copies per physical mark, per card name: the snapshot unmarkCardsWithNewStripes
// compares an edit against. 'membership' entries carry no paint and don't count.
// `batchKeys` on the Map holds the keys of the batches there then (#618).
export function markTallies(prism) {
  const cards = prism?.decks?.length ? processCards(prism) : [];
  const tallies = new Map(cards.map((c) => [c.name, tallyMarks([c])]));
  tallies.batchKeys = new Set(cards.flatMap((c) => c.batches.map((b) => b.key)));
  return tallies;
}

// Stale-mark rows for cards back in the deck they left, with the deck still
// in the slot and color the row recorded: that mark is still on the sleeve
// and valid again (#307). A full return closes the row (#501); a partial one
// (#511) raises newQuantity to the copies back, so the returned copies go in
// stale sleeves, as Sleeve reuse counts them. Returns copies of the rows with
// `returnedCopies`, for unmarkCardsWithNewStripes and the Swap summary. Copies
// back that don't need the mark (every variant runs the card now) leave the
// row open (#566), so call it once every deck has its new cards.
export function clearReturnedRemovals(prism, deck, now = new Date().toISOString()) {
  const openRows = openRemovals(prism).filter((rc) => rc.deckId === deck.id);
  if (!openRows.length) return [];
  const needing = copiesNeeding(processCards(prism));
  const position = getRemovalStripePosition(prism, deck);
  const cleared = [];
  // A closed row (#501) has nothing left to close: a Clear took its mark off,
  // or the card already came back. Leaving again opens a new generation.
  for (const rc of openRows) {
    const quantity = needing(rc);
    // An open row with copies cleared (#376, a Sleeve reuse or a Clear merged
    // in from another device) no longer has its mark on every copy,
    // nor does a row whose card's sleeve a Sleeve swap gave to another card
    // (#401): both stay open, and listedRemovals leaves out the copies back.
    // A stillInDeck row (#423) never left, nor did a Pool mark (#548): trackStaleMarks
    // and trackStalePoolMarks close them.
    const back = !rc.stillInDeck
      && !rc.poolMark
      && !rc.clearedQuantity
      && !rc.sleeveSwappedQuantity
      && quantity > (rc.newQuantity ?? 0)
      && rc.stripePosition === position
      && colorKey(rc.deckColor) === colorKey(deck.color);
    if (!back) continue;
    const returnedCopies = Math.min(quantity, rc.previousQuantity ?? 1) - (rc.newQuantity ?? 0);
    if (quantity >= (rc.previousQuantity ?? 1)) closeRemoval(rc);
    else {
      rc.newQuantity = quantity;
      rc.removedAt = stampPast(now, rc.removedAt);
    }
    cleared.push({ ...rc, returnedCopies });
  }
  return cleared;
}

// Marks on `card` needed on more copies than are painted: `painted` tallies
// the marks before (markTallies), plus the stillPainted rows' marks. Each as
// { stripe, copies, painted }: the copies short of paint and the copies painted.
function gainedMarks(card, painted, stillPainted) {
  const marks = new Map(); // markId -> { copies, stripe }
  for (const batch of card?.batches || []) {
    for (const s of batch.stripes) {
      if (s.markType === 'membership') continue;
      const mark = marks.get(markId(s)) || { copies: 0, stripe: s };
      mark.copies += batch.copyCount;
      marks.set(markId(s), mark);
    }
  }
  const gained = [];
  for (const [id, { copies, stripe }] of marks) {
    // A returned row accounts for its deck's own mark and, for a split
    // variant, the parent stripe of the group as it was painted. A
    // parent-stripe row (#509) accounts for that physical mark.
    const rows = stillPainted.filter((r) => sameName(r.cardName, card.name) && (r.parentStripe
      ? parentStripeId(r) === id
      : stripe.deckId
      ? r.deckId === stripe.deckId
      : r.splitGroup?.id === stripe.groupId
        && r.splitGroup.sideAPosition === stripe.position
        && colorKey(r.splitGroup.sideAColor) === colorKey(stripe.color)));
    const paintedCopies = Math.max(painted?.get(id) || 0, ...rows.map((r) => r.previousQuantity || 1));
    if (copies > paintedCopies) gained.push({ stripe, copies: copies - paintedCopies, painted: paintedCopies });
  }
  return gained;
}

// Adds to `dropped` the card's outdated batch ticks (no batch has the key now)
// that claim one of `marks` (gainedMarks) on more copies than are painted (#619):
// a later change back to that count would read Done. A tick's claim is its own
// copies plus those other kept ticks put the mark on; ticks for the same decks
// stand for the same sleeves at another count, so only the largest adds up.
// Current ticks are kept first, then those `before` had as batches: they say
// what is painted.
function dropOverclaimed(prism, card, before, marks, dropped) {
  const current = new Set(card.batches.map((b) => b.key));
  const rank = (key) => (current.has(key) ? 0 : before.batchKeys.has(key) ? 1 : 2);
  const prefix = `${card.name}|#b|`;
  const kept = new Map(); // deck ids -> { copies, on: the marks those decks' batch carries }
  const groups = new Map((prism.splitGroups || []).map((g) => [g.id, g]));
  const ticks = prism.markedCards.filter((k) => k.startsWith(prefix) && !dropped.has(k)).sort((a, b) => rank(a) - rank(b));
  for (const key of ticks) {
    const [ids, count] = key.slice(prefix.length).split('|');
    const deckIds = new Set(ids.split(','));
    if (![...deckIds].every((id) => prism.decks.some((d) => d.id === id))) continue; // a deleted deck: never matches again
    const copies = Number(count);
    const on = kept.get(ids)?.on
      ?? new Set(marksForParticipants(prism.decks, groups, deckIds, new Map()).map(markId));
    const claimed = (id) => [...kept].reduce((n, [k, tick]) => (k !== ids && tick.on.has(id) ? n + tick.copies : n), copies);
    if (!current.has(key) && marks.some((m) => on.has(markId(m.stripe)) && claimed(markId(m.stripe)) > m.painted)) dropped.add(key);
    else kept.set(ids, { on, copies: Math.max(copies, kept.get(ids)?.copies || 0) });
  }
}

// Retire Done on cards an edit gave paint work (#422): a mark is needed on more
// copies than in `before` (markTallies), whether the mark is new or its deck now
// runs more copies. Drops the plain key, the pass key of each such mark, and the
// key of a batch with such a mark that was not there in `before`: the key holds
// no slot or color, so an old tick would match again (#618). With such a batch,
// outdated ticks that claim more copies than are painted go too (#619). A mark a
// stillPainted row accounts for is already on the sleeve, on the copies the
// row recorded: rows from clearReturnedRemovals and trackStaleMarks. Returns the removed keys
// (savePrism records the un-mark for sync, #500).
export function unmarkCardsWithNewStripes(prism, before, stillPainted = []) {
  if (!prism?.markedCards?.length) return [];
  const gained = new Map(); // card name -> deck names of the marks that gained copies
  const keysToDrop = new Set(); // batch keys
  for (const card of processCards(prism)) {
    const marks = gainedMarks(card, before.get(card.name), stillPainted);
    if (!marks.length) continue;
    gained.set(card.name, new Set(marks.map((m) => m.stripe.deckName)));
    const carries = (batch, mark) => batch.stripes.some((s) => markId(s) === markId(mark.stripe));
    const newBatches = card.batches.filter((b) => !before.batchKeys.has(b.key));
    for (const b of newBatches) if (marks.some((m) => carries(b, m))) keysToDrop.add(b.key);
    // A recolor alone makes no new batch: the ticks stay, as for a deck that moves.
    dropOverclaimed(prism, card, before, marks.filter((m) => newBatches.some((b) => carries(b, m))), keysToDrop);
  }
  const unmarkedKeys = [];
  prism.markedCards = prism.markedCards.filter((cardKey) => {
    const bar = cardKey.indexOf("|");
    const deckNames = gained.get(bar < 0 ? cardKey : cardKey.slice(0, bar));
    if (!keysToDrop.has(cardKey) && (!deckNames || (bar >= 0 && !deckNames.has(cardKey.slice(bar + 1))))) return true;
    unmarkedKeys.push(cardKey);
    return false;
  });
  return unmarkedKeys;
}

/** Copies of a card in a list, its main and Sideboard rows together. */
export const copiesOf = (cards, name) => cards.reduce((n, c) => n + (sameName(c.name, name) ? c.quantity || 1 : 0), 0);

// A card list with `copies` of `outgoing` gone and `incoming` where they were.
// A card's main and Sideboard rows (#29) are one card with one mark: copies
// leave the main row first.
function moveCopies(cards, { outgoing, incoming }, copies) {
  const next = cards.map((c) => ({ ...c }));
  let left = copies;
  for (const row of next.filter((c) => sameName(c.name, outgoing)).sort((a, b) => !!a.isSideboard - !!b.isSideboard)) {
    const take = Math.min(left, row.quantity || 1);
    if (!take) break;
    row.quantity = (row.quantity || 1) - take;
    left -= take;
    const existing = next.find((c) => sameName(c.name, incoming) && !!c.isSideboard === !!row.isSideboard);
    if (existing) existing.quantity = (existing.quantity || 1) + take;
    else next.push({ name: incoming, quantity: take, isCommander: false, isBasicLand: false, ...(row.isSideboard ? { isSideboard: true } : {}) });
  }
  return next.filter((c) => c.quantity !== 0);
}

/**
 * The lists a Swap changes: `decks` (deck id -> its new cards) and `bases`
 * (group id -> its new Base list cards). Copies leave a Cartridge's own cards
 * first; the rest leave the Base list, which changes every deck in the group
 * (#644). Throws when a deck can't give up the copies.
 */
function swappedCards(prism, { outgoing, incoming, deckIds, copies }) {
  const chosen = deckIds.map((id) => {
    const deck = prism.decks.find((d) => d.id === id);
    if (!deck || copiesOf(deck.cards, outgoing) < copies) throw new Error(`${deck?.name ?? id} doesn't run ${copies} ${outgoing}.`);
    if (deck.cards.some((c) => c.isCommander && sameName(c.name, outgoing))) throw new Error(`${outgoing} is ${deck.name}'s commander.`);
    return deck;
  });
  const move = (cards, n) => moveCopies(cards, { outgoing, incoming }, n);
  const groups = (prism.splitGroups || []).filter((g) => g.baseList && chosen.some((d) => d.splitGroupId === g.id));
  const decks = new Map(chosen.map((d) => [d.id, move(d.cards, copies)]));
  const bases = new Map();
  for (const { id, baseList } of groups) {
    const own = new Map(prism.decks.filter((d) => d.splitGroupId === id).map((d) => [d, ownCards(d.cards, baseList.cards)]));
    const isChosen = (d) => decks.has(d.id);
    const fromBase = Math.max(0, ...[...own].filter(([d]) => isChosen(d)).map(([, cards]) => copies - copiesOf(cards, outgoing)));
    const baseCards = move(baseList.cards, fromBase);
    if (fromBase) bases.set(id, baseCards);
    for (const [d, cards] of [...own].filter(([d]) => fromBase || isChosen(d))) {
      decks.set(d.id, fullCards(baseCards, isChosen(d) ? move(cards, copies - fromBase) : cards, d.cards));
    }
  }
  return { decks, bases };
}

/** Whether every deck of a Swap can still give up its copies. */
export function canSwap(prism, swap) {
  try {
    return !!swappedCards(prism, swap);
  } catch {
    return false;
  }
}

/**
 * The Base lists a Swap changes (#644), each with its group's name and deck
 * count, and the names of the decks it leaves with more than one copy of the
 * incoming card (`doubled`), or a card `short` or `over`: a commander counts
 * once, so a Cartridge whose own commander is the incoming card gains none,
 * and one whose own commander is the outgoing card keeps it.
 */
export function changedBaseLists(prism, swap) {
  const { decks: changed, bases } = swappedCards(prism, swap);
  const size = (cards) => cards.reduce((n, c) => n + (c.quantity || 1), 0);
  return (prism.splitGroups || []).filter((g) => bases.has(g.id)).map((g) => {
    const decks = prism.decks.filter((d) => d.splitGroupId === g.id);
    const names = (test) => decks.filter((d) => test(d.cards, changed.get(d.id))).map((d) => d.name);
    return {
      name: g.name,
      decks: decks.length,
      doubled: names((was, now) => copiesOf(was, swap.incoming) && copiesOf(now, swap.incoming) > copiesOf(was, swap.incoming)),
      short: names((was, now) => size(now) < size(was)),
      over: names((was, now) => size(now) > size(was)),
    };
  });
}

/** Whether a Swap takes exactly one marking batch's copies: all of them, and no other deck's. */
export function fillsBatch(prism, batch, swap) {
  const { decks } = swappedCards(prism, swap);
  const lost = (id) => copiesOf(prism.decks.find((d) => d.id === id).cards, swap.outgoing) - copiesOf(decks.get(id), swap.outgoing);
  return decks.size === batch.participantIds.length
    && batch.participantIds.every((id) => decks.has(id) && lost(id) === batch.copyCount);
}

/**
 * Whether swapping `outgoing` for `incoming` across one marking batch can be
 * a Sleeve swap: no deck in the batch has the outgoing card as its commander
 * or already runs the incoming card. An incoming card elsewhere in the PRISM
 * is fine — the Sleeve swap gives it a Separate sleeve (#309) — unless it is a
 * dedicated commander in a sibling split variant: dedication would fold the
 * new copy into that commander's sleeve. Nor can it when the copies come from a
 * Base list (#644) that also changes decks outside the batch. Color-identity fit is the caller's
 * check.
 */
export function canSleeveSwap(prism, batch, { outgoing, incoming }) {
  const dedicatedGroups = new Set(prism.useDedicatedCommanderCopies
    ? prism.decks
      .filter((d) => d.splitGroupId && d.cards.some((c) => c.isCommander && sameName(c.name, incoming)))
      .map((d) => d.splitGroupId)
    : []);
  return !prism.decks.some(
    (d) => batch.participantIds.includes(d.id)
      && (dedicatedGroups.has(d.splitGroupId)
        || d.cards.some((c) => sameName(c.name, incoming) || (c.isCommander && sameName(c.name, outgoing)))),
  ) && fillsBatch(prism, batch, { outgoing, incoming, deckIds: batch.participantIds, copies: batch.copyCount });
}

// A physical mark's identity: side, slot, mark type, color. Sleeve reuse
// matches sleeves by it too.
export const markId = (s) => `${s.side}|${s.position}|${s.markType || 'stripe'}|${colorKey(s.color)}`;

// Copies per physical mark on a card: { markId: copies }.
function tallyMarks(cards, tally = new Map()) {
  for (const card of cards) {
    for (const batch of card?.batches || []) {
      for (const s of batch.stripes) {
        if (s.markType === 'membership') continue;
        tally.set(markId(s), (tally.get(markId(s)) || 0) + batch.copyCount);
      }
    }
  }
  return tally;
}

function diffMarks(before, after) {
  let add = 0;
  let stale = 0;
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const delta = (after.get(id) || 0) - (before.get(id) || 0);
    if (delta > 0) add += delta;
    else stale -= delta;
  }
  return { add, stale };
}

/**
 * Apply a Swap: `copies` of `outgoing` leave each deck in `deckIds` and the
 * same number of `incoming` come in. With `sleeve`, it is a Sleeve swap:
 * the decks it changes must be exactly one of the outgoing card's marking
 * batches, `copies` its copyCount, and canSleeveSwap must hold. No stale-mark rows,
 * and the batch's done state carries to the incoming card. An incoming card
 * already in the PRISM gets a Separate sleeve: the new rows share a `sleeve`
 * id, and its existing sleeves keep their marks and done state. Otherwise it
 * is a plain Swap per deck. The outgoing card's mark keys are never pruned,
 * so swapping back resurrects them. Copies that come from a Base list (#644)
 * leave every deck in its group, and `incoming` joins the Base list.
 *
 * @returns {{ prism: Object, summary: { sleeveSwap: boolean, marksToAdd: number,
 *   staleMarks: number, copiesToBuy: number, unmarkedKeys: string[], carriedKey: string|null,
 *   deckIds: string[], baseLists: { name: string, decks: number, doubled: string[], short: string[], over: string[] }[] } }}
 *   summary.deckIds: every deck it changed. summary.baseLists: changedBaseLists.
 *   summary.unmarkedKeys: the keys it un-marked (savePrism records them for sync, #500).
 */
export function applySwap(prism, { outgoing, incoming, deckIds, copies = 1, sleeve = false, now = new Date().toISOString() }) {
  const before = processCards(prism);
  const outgoingBefore = findCard(before, outgoing);
  const incomingBefore = findCard(before, incoming);
  const sleeveBatch = sleeve
    ? (outgoingBefore?.batches || []).find(
      (b) => b.copyCount === copies
        && deckIds.every((id) => b.participantIds.includes(id))
        && canSleeveSwap(prism, b, { outgoing, incoming })
        && fillsBatch(prism, b, { outgoing, incoming, deckIds, copies }),
    )
    : null;
  if (sleeve && !sleeveBatch) throw new Error(`No Sleeve swap of ${outgoing} for ${incoming} in these decks.`);
  const deckSet = sleeveBatch?.participantIds.join(",");
  const separateSleeve = sleeveBatch && incomingBefore ? crypto.randomUUID() : null;
  const changed = swappedCards(prism, { outgoing, incoming, deckIds, copies });

  const next = clonePrism(prism);
  fitLandPlans(next); // the groups as shown, when the decks have outgrown the stored plan (#625)
  next.removedCards ??= [];
  next.markedCards ??= [];
  // Stale marks a plain Swap brings back into use. A Sleeve swap puts the
  // incoming card in the outgoing card's sleeve, so its old sleeve stays stale.
  const returned = [];

  for (const group of next.splitGroups || []) {
    if (!changed.bases.has(group.id)) continue;
    group.baseList = { ...group.baseList, cards: changed.bases.get(group.id), updatedAt: now };
    group.updatedAt = now;
  }
  for (const [deckId, cards] of changed.decks) {
    const deck = next.decks.find((d) => d.id === deckId);
    const out = deck.cards.find((c) => sameName(c.name, outgoing));
    const previousQuantity = copiesOf(deck.cards, outgoing);
    const newQuantity = copiesOf(cards, outgoing);
    deck.cards = cards;
    // No deck of a Sleeve swap ran the incoming card, so its rows are all new.
    if (separateSleeve) for (const c of cards) if (sameName(c.name, incoming)) c.sleeve = separateSleeve;
    deck.updatedAt = now;
    deck.cardsUpdatedAt = now;
    if (newQuantity >= previousQuantity) continue; // its own commander, which only the Base list ran as a plain card

    const mark = !sleeveBatch && removalRow(next, before, deck, out.name, previousQuantity, newQuantity);
    if (mark) {
      trackRemovedCard(next, {
        cardName: out.name,
        deckId: deck.id,
        ...mark,
        removedAt: now,
        isCommander: false, // a commander throws in swappedCards
      }, before);
    }
  }
  // A Sleeve swap of a planned land (#625) takes the group picked, not the cut order's.
  const landName = normalizeCardName(outgoing);
  const plan = sleeveBatch && next.landPlans?.[landName];
  if (plan) setPlan(next, landName, plan.filter((g) => g.decks.join(",") !== deckSet));
  const changedPlans = fitLandPlans(next, prism.landPlans);
  if (!sleeveBatch) {
    for (const deck of next.decks.filter((d) => changed.decks.has(d.id))) returned.push(...clearReturnedRemovals(next, deck, now));
  }
  // The outgoing card's open rows rebuild its old sleeves in Sleeve reuse, but
  // this swap wrote none: they record the copies whose sleeve the incoming
  // card now holds, so those sleeves don't count as freed (#401).
  if (sleeveBatch) {
    const neededBefore = copiesNeeding(before);
    const neededAfter = copiesNeeding(processCards(next));
    for (const row of openRemovals(next).filter((rc) => sameName(rc.cardName, outgoing))) {
      settleUnlisted(row, before, neededBefore(row) - neededAfter(row));
    }
    for (const row of next.removedCards) {
      if (sameName(row.cardName, outgoing) && removalOpenCopies(row) > 0) {
        row.sleeveSwappedQuantity = (row.sleeveSwappedQuantity || 0) + copies;
      }
    }
    // The incoming card's open rows are marks on its old sleeves. The copies
    // coming in sit in sleeves painted already, so an open row for a mark they
    // use counts them as painted and needed: the old sleeve stays listed (#566).
    for (const row of openRemovals(next).filter((rc) => sameName(rc.cardName, incoming))) {
      const gained = neededAfter(row) - neededBefore(row);
      if (gained <= 0) continue;
      if (row.deckQuantity != null) row.deckQuantity += gained;
      row.previousQuantity = (row.previousQuantity ?? 1) + gained;
      row.newQuantity = (row.newQuantity ?? 0) + gained;
      row.removedAt = stampPast(now, row.removedAt);
    }
  }
  next.updatedAt = now;

  const beforeTallies = markTallies(prism);
  // A Separate sleeve's marks are on the new sleeve, never the existing ones.
  if (separateSleeve) beforeTallies.set(incomingBefore.name, { get: () => Infinity });
  // A Sleeve swap moves the outgoing copies' marks with their sleeve: none goes
  // stale, but copies gone can lower the card's capped proxy count (#549).
  const stalePainted = sleeveBatch ? [] : trackStaleMarks(next, before, now);
  if (sleeveBatch) {
    const proxyRow = () => openRemovals(next).find((rc) => rc.proxyMark && sameName(rc.cardName, outgoing));
    const openBefore = removalOpenCopies(proxyRow() || { previousQuantity: 0 });
    trackStaleProxyMarks(next, now);
    // The marks went with the sleeves: a proxy mark this swap left stale is on
    // a sleeve the incoming card holds. Copies per holder, as swaps add up.
    const row = proxyRow();
    const moved = row ? removalOpenCopies(row) - openBefore : 0;
    const held = typeof row?.sleeveNowHolds === 'object' ? row.sleeveNowHolds : null; // an older row holds one card's name
    if (moved > 0) row.sleeveNowHolds = { ...held, [incoming]: (held?.[incoming] || 0) + moved };
  }
  const unmarkedKeys = unmarkCardsWithNewStripes(next, beforeTallies, [...returned, ...stalePainted]);

  const after = processCards(next);
  // A returned copy is one already owned. Copies pool across decks (the max),
  // so a copy back in several decks, or under a variant's and its group's
  // rows, is one copy.
  const returnedCopies = Math.max(0, ...[...returned, ...stalePainted].map((r) => r.returnedCopies || 0));
  const outgoingAfter = findCard(after, outgoing);
  const incomingAfter = findCard(after, incoming);

  let carriedKey = null;
  const markedSet = new Set(prism.markedCards || []);
  if (sleeveBatch && (markedSet.has(sleeveBatch.key) || isCardDone(outgoingBefore, markedSet))) {
    const match = incomingAfter?.batches.find(
      (b) => b.participantIds.join(",") === deckSet && b.copyCount === copies,
    );
    if (match) {
      carriedKey = incomingAfter.batches.length === 1 ? incomingAfter.name : match.key;
      if (carriedKey === match.key) {
        if (!next.markedCards.includes(carriedKey)) next.markedCards.push(carriedKey);
      } else {
        const done = markSingleBatchDone(next.markedCards, carriedKey, match.key);
        next.markedCards = done.markedCards;
        unmarkedKeys.push(...done.unmarkedKeys);
      }
      next.markedCardsUpdatedAt = now;
    }
  }

  // A Separate sleeve can make the incoming card multi-batch, where only batch
  // keys count: each existing sleeve that was done stays done under its key.
  if (separateSleeve) {
    const wasDone = isCardDone(incomingBefore, markedSet);
    const doneBefore = (b) => wasDone || markedSet.has(incomingBefore.batches.length === 1 ? incomingBefore.name : b.key);
    for (const b of incomingBefore.batches.filter(doneBefore)) {
      const key = incomingAfter.batches.find((a) => a.key === b.key)?.key;
      if (key && incomingAfter.batches.length > 1 && !next.markedCards.includes(key)) {
        next.markedCards.push(key);
        next.markedCardsUpdatedAt = now;
      }
    }
  }

  // A Sleeve swap moves marks from one card to the other in the same sleeve,
  // so both cards are tallied together; a plain Swap paints a new sleeve and
  // leaves a stale mark on the old one, so each card is tallied alone.
  const cost = sleeveBatch
    ? diffMarks(tallyMarks([outgoingBefore, incomingBefore]), tallyMarks([outgoingAfter, incomingAfter]))
    : [[outgoingBefore, outgoingAfter], [incomingBefore, incomingAfter]]
      .map(([b, a]) => ({
        ...diffMarks(tallyMarks([b]), tallyMarks([a])),
        // A returned stale mark is already painted (#511): only the rest are added.
        add: gainedMarks(a, tallyMarks([b]), [...returned, ...stalePainted]).reduce((n, m) => n + m.copies, 0),
      }))
      .reduce((s, d) => ({ add: s.add + d.add, stale: s.stale + d.stale }));

  return {
    prism: next,
    summary: {
      sleeveSwap: !!sleeveBatch,
      marksToAdd: cost.add,
      staleMarks: cost.stale,
      copiesToBuy: Math.max(0, (incomingAfter?.totalQuantity || 0) - (incomingBefore?.totalQuantity || 0) - returnedCopies),
      unmarkedKeys,
      carriedKey,
      changedPlans,
      deckIds: [...changed.decks.keys()],
      baseLists: changedBaseLists(prism, { outgoing, incoming, deckIds, copies }),
    },
  };
}
