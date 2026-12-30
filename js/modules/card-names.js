/**
 * Half names (#598): a deck saved with one half of a card ("Ice") runs Fire //
 * Ice. canonicalizeCards gives a new list the full name; this gives it to the
 * cards the PRISM already holds under a half, in every deck at once, or the
 * decks would run two cards. Ticks, Marks to Clear, proxies and Planned swaps
 * follow, so nothing painted reads as to add or to clear.
 */
import { cachedCardAttributes, canonicalizeCards } from './scryfall.js';
import { normalizeCardName } from './parser.js';
import { processCards } from './processor.js';
import { closeRemoval, markId, openRemovals, removalKey, removalOpenCopies, trackStaleMarks } from './swap.js';
import { poolMarkKey, poolNameKey } from './pool-mark.js';
import { clonePrism, isCardDone, isRemovedCardRow, markSingleBatchDone, passKeysForCard } from '../core/utils.js';

// Prefix of a markTimes key that records a rename, `full:ice|Fire // Ice`. No
// tick ever has it: it is there because markTimes sync, merge as a union and are
// never pruned, so every copy of the PRISM learns the name (shareFullNames).
const FULL_NAME = 'full:';

/**
 * The names this PRISM holds that are one half of a card in `cards`, a list
 * canonicalizeCards has been over. Scryfall confirms a second half: Lightning
 * Bolt is a card of its own and also one's second half.
 * @returns {Promise<Map<string, string>>} normalized name -> full name, for renameCards
 */
export async function fullNamesFor(prism, cards) {
  const full = cards.map((c) => c.name).filter((name) => name.includes(' // '));
  const fronts = new Map(full.map((name) => [normalizeCardName(name), name]));
  const seconds = new Set(full.flatMap((name) => name.split(' // ').slice(1).map(normalizeCardName)));
  const found = new Map();
  const asked = new Map();
  const held = [...prism.decks.flatMap((d) => d.cards.map((c) => c.name)), ...(prism.removedCards || []).filter(isRemovedCardRow).map((r) => r.cardName)];
  for (const name of held.filter((n) => !n.includes(' // '))) {
    const key = normalizeCardName(name);
    if (fronts.has(key)) found.set(key, fronts.get(key));
    else if (seconds.has(key)) asked.set(key, { name: key });
  }
  await canonicalizeCards([...asked.values()]);
  for (const [key, { name }] of asked) if (full.includes(name)) found.set(key, name);
  return found;
}

/**
 * The PRISM with every second half the card-attribute cache knows under its
 * full name, for a page that looks cards up and saves no list (the Swap Planner).
 */
export function withFullNames(prism) {
  if (!prism) return prism;
  const attributes = cachedCardAttributes([...new Set(prism.decks.flatMap((d) => d.cards.map((c) => c.name)))]);
  renameCards(prism, new Map([...attributes].filter(([, a]) => a?.fullName).map(([name, a]) => [normalizeCardName(name), a.fullName])));
  return prism;
}

/**
 * Versions of one PRISM about to merge or rebase (storage.js): a card one of them
 * gave its full name gets it in all, or a deck changed on another device would
 * bring the half back as a second card, without its tick. Returns them in order;
 * one that changes is a copy, with the PRISM's date as it was.
 */
export function shareFullNames(versions) {
  const known = versions.flatMap((version) => Object.keys(version.markTimes || {}))
    .filter((key) => key.startsWith(FULL_NAME)).map((key) => key.slice(FULL_NAME.length).split('|'));
  if (!known.length) return versions;
  return versions.map((version) => {
    const halves = new Set((version.decks || []).flatMap((d) => (d.cards || []).map((c) => c.name))
      .filter((name) => !name.includes(' // ')).map(normalizeCardName));
    const fullNames = new Map(known.filter(([half]) => halves.has(half)));
    if (!fullNames.size) return version;
    const next = clonePrism(version);
    renameCards(next, fullNames, version.updatedAt);
    return next;
  });
}

/** Give each card in `fullNames` (fullNamesFor) its full name. Changes `prism`; the caller saves. */
export function renameCards(prism, fullNames, now = new Date().toISOString()) {
  for (const full of new Set(fullNames.values())) {
    renameCard(prism, new Set([normalizeCardName(full), ...[...fullNames].filter(([, name]) => name === full).map(([key]) => key)]), full, now);
  }
}

const msPast = (time, ms) => new Date(Date.parse(time) + ms || Date.now()).toISOString();

// A half's times go to the full name too, unless that has a later one: a merge
// then compares the last change made under either name.
function carryTimes(times = {}, nameNow) {
  const carried = { ...times };
  for (const [key, at] of Object.entries(times)) {
    const to = nameNow(key);
    if (!(Date.parse(carried[to]) >= Date.parse(at))) carried[to] = at;
  }
  return carried;
}

const visible = (batch) => batch.stripes.filter((s) => s.markType !== 'membership');

// `keys`: every normalized name the card goes by in this PRISM.
function renameCard(prism, keys, full, now) {
  const isHalf = (name) => name !== full && keys.has(normalizeCardName(name));
  const fullName = (name) => (isHalf(name) ? full : name);
  const before = processCards(prism);
  const named = before.filter((c) => keys.has(normalizeCardName(c.name)));
  const painted = paintedCopies(named, new Set(prism.markedCards || []));

  for (const deck of prism.decks) {
    const halves = deck.cards.filter((c) => isHalf(c.name));
    if (!halves.length) continue;
    for (const c of halves) c.name = full;
    // Just past the version it renames, with that one's time kept: an edit to or
    // a delete of this deck on another device wins the merge (getEditedAt, storage.js).
    // 2 ms, and 3 more per later rename: an edit saved with it on a clock that is
    // behind is dated 1 ms past (stampAfter), a slot repair a multiple of 3 (slotMoveStamp).
    const last = deck.updatedAt || prism.updatedAt;
    const again = deck.renamed?.at === last;
    const at = msPast(last, again ? 3 : 2);
    deck.renamed = { from: again ? deck.renamed.from : last, at };
    deck.updatedAt = at;
  }
  for (const row of openRemovals(prism)) if (isRemovedCardRow(row) && isHalf(row.cardName)) renameRemoval(prism, row, full);
  const front = normalizeCardName(full);
  prism.proxyTimes = carryTimes(prism.proxyTimes, (name) => (keys.has(name) ? front : name));
  for (const key of keys) {
    if (key === front || !prism.proxies?.[key]) continue;
    const { [key]: copies, ...others } = prism.proxies;
    prism.proxies = { ...others, [front]: Math.max(copies, others[front] || 0) };
  }
  if (prism.plannedSwaps) {
    prism.plannedSwaps = prism.plannedSwaps.map((s) => (isHalf(s.incoming) || (s.outgoing && isHalf(s.outgoing))
      ? { ...s, incoming: fullName(s.incoming), ...(s.outgoing && { outgoing: fullName(s.outgoing) }), updatedAt: msPast(s.updatedAt, 2) } : s));
  }
  const keyNow = (key) => key.replace(/^(pool:|proxy:)?([^|]+)/, (_, prefix = '', name) => prefix + fullName(name));
  prism.markedCards = [...new Set((prism.markedCards || []).map(keyNow))];
  prism.markTimes = carryTimes(prism.markTimes, keyNow);
  for (const half of keys) prism.markTimes[`${FULL_NAME}${half}|${full}`] = now;
  // Two variants that wrote the card differently now share it: their child marks go stale (#423).
  if (named.length > 1) trackStaleMarks(prism, before.map((c) => ({ ...c, name: fullName(c.name) })), now);
  const card = processCards(prism).find((c) => c.name === full);
  if (card) prism.markedCards = tickPainted(card, prism.markedCards, painted);
  prism.markedCardsUpdatedAt = now;
  prism.updatedAt = now;
}

// The row under its full name. The old one closes rather than goes, or a merge
// would bring it back (#501). A row the full name has for the same mark is of
// other sleeves, so their copies add up.
function renameRemoval(prism, row, full) {
  const renamed = { ...row, cardName: full };
  const at = prism.removedCards.findIndex((rc) => removalKey(rc) === removalKey(renamed));
  const twin = prism.removedCards[at];
  if (twin === row) { // a front half: the same key
    row.cardName = full;
    return;
  }
  closeRemoval(row);
  if (!twin) {
    prism.removedCards.push(renamed);
    return;
  }
  if (removalOpenCopies(twin) === 0) {
    renamed.generation = (twin.generation || 0) + 1;
  } else {
    const sum = (field, none = 0) => (renamed[field] ?? none) + (twin[field] ?? none);
    Object.assign(renamed, {
      previousQuantity: sum('previousQuantity', 1),
      newQuantity: sum('newQuantity'),
      clearedQuantity: sum('clearedQuantity'),
      sleeveSwappedQuantity: sum('sleeveSwappedQuantity'),
      generation: twin.generation || 0,
      removedAt: new Date(Math.max(Date.parse(row.removedAt) || 0, Date.parse(twin.removedAt) || 0) + 1).toISOString(),
    });
  }
  prism.removedCards[at] = renamed;
}

// Copies each mark is ticked as painted on, over the names the card went by.
function paintedCopies(cards, marked) {
  const painted = new Map();
  const paint = (id, copies) => painted.set(id, (painted.get(id) || 0) + copies);
  for (const card of cards) {
    const done = isCardDone(card, marked);
    for (const batch of card.batches) {
      const batchDone = done || (card.batches.length > 1 && marked.has(batch.key));
      for (const s of visible(batch)) if (batchDone || marked.has(`${card.name}|${s.deckName}`)) paint(markId(s), batch.copyCount);
      if (batch.isPool && marked.has(poolMarkKey(card, batch))) paint('pool', batch.copyCount);
    }
  }
  return painted;
}

// The card's ticks, given what is painted: a batch is Done when every mark it
// carries is painted on enough copies, as unmarkCardsWithNewStripes counts them.
// So two names both ticked stay Done as one card, and one ticked does not.
function tickPainted(card, keys, painted) {
  const ticked = new Set(keys);
  const donePart = (batches, marksOf, keyOf) => {
    const left = new Map(painted);
    return [...batches].sort((a, b) => ticked.has(keyOf(b)) - ticked.has(keyOf(a))).filter((batch) => {
      const marks = marksOf(batch);
      if (!marks.every((id) => (left.get(id) || 0) >= batch.copyCount)) return false;
      for (const id of marks) left.set(id, left.get(id) - batch.copyCount);
      return true;
    }).map(keyOf);
  };
  const poolBatches = card.batches.filter((b) => b.isPool);
  const poolKey = (b) => poolMarkKey(card, b);
  const needed = (id) => card.batches.reduce((n, b) => n + (visible(b).some((s) => markId(s) === id) ? b.copyCount : 0), 0);
  const passDone = (key) => card.batches.flatMap(visible).filter((s) => `${card.name}|${s.deckName}` === key)
    .every((s) => (painted.get(markId(s)) || 0) >= needed(markId(s)));

  const passKeys = passKeysForCard(card);
  const current = new Set([card.name, ...card.batches.map((b) => b.key), ...passKeys,
    ...(poolBatches.length ? [poolNameKey(card.name), ...poolBatches.map(poolKey)] : [])]);
  const done = donePart(card.batches, (b) => visible(b).map(markId), (b) => b.key);
  const next = [...keys.filter((key) => !current.has(key)),
    ...passKeys.filter((key) => ticked.has(key) && passDone(key)),
    ...donePart(poolBatches, () => ['pool'], poolKey)];
  if (card.batches.length > 1) return [...next, ...done];
  return done.length ? markSingleBatchDone(next, card.name, done[0]).markedCards : next;
}
