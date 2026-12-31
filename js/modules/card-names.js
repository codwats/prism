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
import { closeRemoval, goneMarksOf, markId, recordGoneMark, removalKey, removalOpenCopies, rowDeckCopies, trackStaleMarks } from './swap.js';
import { poolMarkKey, poolNameKey } from './pool-mark.js';
import { clonePrism, isCardDone, isRemovedCardRow, markSingleBatchDone, passKeysForCard } from '../core/utils.js';

// Prefix of a markTimes key that records a rename, `full:ice|Fire // Ice`. No
// tick ever has it: it is there because markTimes sync, merge as a union and are
// never pruned, so every copy of the PRISM learns the name (shareFullNames).
const FULL_NAME = 'full:';

// The Marks to Clear rows a rename has yet to move to the full name, closed ones
// too: the copies a player cleared under the half must close the full name's row
// on every device. A row the rename itself closed is `renamed`, and is no Clear.
const rowsToRename = (prism) => (prism.removedCards || []).filter((row) => isRemovedCardRow(row) && !row.renamed);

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
  const held = [...prism.decks.flatMap((d) => d.cards.map((c) => c.name)), ...rowsToRename(prism).map((r) => r.cardName)];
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

// The renames a version of a PRISM records, as [half, full name, when].
const renamesIn = (version) => Object.entries(version.markTimes || {}).filter(([key]) => key.startsWith(FULL_NAME))
  .map(([key, at]) => [...key.slice(FULL_NAME.length).split('|'), at]);

// Every Base list row (#644), the merge's older copies included (storage.js).
const baseCards = (prism) => (prism.splitGroups || []).flatMap((g) => [g.baseList, g.stoppedBaseList])
  .flatMap((b) => [...(b?.cards || []), ...(b?.first?.cards || [])]);

// `version` with every half in `renames` it holds renamed: a copy, with the PRISM's
// date as it was, or `version` itself when it holds none.
function withRenames(version, renames) {
  if (!renames.length) return version;
  const halves = new Set([...[...(version.decks || []).flatMap((d) => d.cards || []), ...baseCards(version)].map((c) => c.name), ...rowsToRename(version).map((r) => r.cardName)]
    .filter((name) => !name.includes(' // ')).map(normalizeCardName));
  // A front half's proxies are under the full name's key already.
  const held = renames.filter(([half, full]) => halves.has(half) || (version.proxies?.[half] && half !== normalizeCardName(full)));
  if (!held.length) return version;
  const next = clonePrism(version);
  renameCards(next, new Map(held), version.updatedAt);
  return next;
}

/**
 * Versions of one PRISM about to merge or rebase (storage.js): a card one of them
 * gave its full name gets it in all, or a deck changed on another device would
 * bring the half back as a second card, without its tick. Returns them in order.
 */
export function shareFullNames(versions) {
  const known = versions.flatMap(renamesIn);
  return versions.map((version) => withRenames(version, known));
}

/**
 * The stored PRISM a save replaces, with the cards that save renames renamed: a
 * tick or a proxy count that only changed names is then no change, and keeps its date.
 */
export function renamedAs(previous, next) {
  return withRenames(previous, renamesIn(next).filter(([half, full, at]) => previous.markTimes?.[`${FULL_NAME}${half}|${full}`] !== at));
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
    // 2 ms, and 3 more per later rename: a slot repair is dated a multiple of 3 past
    // (slotMoveStamp), an edit on a clock that is behind well past both (stampPlayer).
    const last = deck.updatedAt || prism.updatedAt;
    const again = deck.renamed?.at === last;
    const at = msPast(last, again ? 3 : 2);
    deck.renamed = { from: again ? deck.renamed.from : last, at };
    deck.updatedAt = at;
  }
  // A Base list is taken from its decks by name (#644), so it follows them.
  for (const c of baseCards(prism)) if (isHalf(c.name)) c.name = full;
  for (const row of rowsToRename(prism)) if (isHalf(row.cardName)) renameRemoval(prism, row, full);
  const front = normalizeCardName(full);
  renameProxies(prism, [...keys], front, new Set(named.map((c) => c.normalizedName)));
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

// The card's proxy count, given the names the decks ran it under. Two names were two
// cards on the page, each with its own count, so those add up. Else one count is left
// from a deck since gone, and the last one made is the card's, with its date.
function renameProxies(prism, names, front, run) {
  const { proxies = {}, proxyTimes = {} } = prism;
  const time = (name) => Date.parse(proxyTimes[name]) || 0;
  const held = names.filter((name) => proxies[name] || run.has(name));
  const counts = run.size > 1 ? held.filter((name) => run.has(name))
    : held.sort((a, b) => time(b) - time(a) || run.has(b) - run.has(a)).slice(0, 1);
  const copies = counts.reduce((sum, name) => sum + (proxies[name] || 0), 0);
  prism.proxies = { ...Object.fromEntries(Object.entries(proxies).filter(([name]) => !names.includes(name))), ...(copies && { [front]: copies }) };
  if (counts.every((name) => name === front)) return;
  // Past the full name's own date, and a sum past every count in it: another
  // device can hold one of those counts, and equal dates would leave each its own.
  const at = Math.max(time(front) + 1, ...counts.map((name) => time(name) + counts.length - 1));
  if (at > 1) prism.proxyTimes = { ...proxyTimes, [front]: new Date(at).toISOString() };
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
  row.renamed = true;
  if (!twin) {
    prism.removedCards.push(renamed);
    return;
  }
  for (const [mark, { copies, at }] of Object.entries(goneMarksOf(twin))) recordGoneMark(renamed, mark, copies, at);
  if (removalOpenCopies(twin) === 0) {
    renamed.generation = (twin.generation || 0) + 1;
  } else {
    const sum = (field, none = 0) => (renamed[field] ?? none) + (twin[field] ?? none);
    Object.assign(renamed, {
      previousQuantity: sum('previousQuantity', 1),
      newQuantity: sum('newQuantity'),
      ...((renamed.deckQuantity ?? twin.deckQuantity) != null && { deckQuantity: rowDeckCopies(renamed) + rowDeckCopies(twin), reusedQuantity: sum('reusedQuantity') }),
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
