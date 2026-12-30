/**
 * Base list (#644): the cards every Cartridge of a split group shares, kept on
 * the group as `baseList: { cards, sourceUrl?, updatedAt }`. A Cartridge's deck
 * holds the full deck (ADR 0008); this module is the only place that takes the
 * Base list away from it or adds the two together.
 * Base rows hold no printing and no Separate sleeve: those stay on the decks.
 */
import { cardRowKey, cleanCards, isBasicLand } from './parser.js';

/** The most Cartridges a Base list takes, and what an attempt at one more is told. */
export const MAX_CARTRIDGES = 8;
export const TOO_MANY_CARTRIDGES = `A Base list supports a maximum of ${MAX_CARTRIDGES} cartridges.`;

/** The group whose Base list `deck` is a Cartridge of, or undefined. */
export const baseListGroupOf = (prism, deck) =>
  (prism.splitGroups || []).find((g) => g.baseList && g.id === deck.splitGroupId);

/** The Base list `deck` is a Cartridge of, or undefined. */
export const baseListOf = (prism, deck) => baseListGroupOf(prism, deck)?.baseList;

/** A group's `baseList`, from card rows and the link they came from. */
export function makeBaseList(cards, sourceUrl, updatedAt = new Date().toISOString()) {
  return {
    cards: cleanCards(cards).map(({ name, quantity, isCommander, isBasicLand, isSideboard }) => ({
      name, quantity, isCommander: !!isCommander, isBasicLand: !!isBasicLand, ...(isSideboard ? { isSideboard: true } : {}),
    })),
    ...(sourceUrl ? { sourceUrl } : {}),
    updatedAt,
  };
}

/** A `baseList` from an untrusted file, or undefined when it holds no card. */
export function cleanBaseList(value) {
  const { cards, sourceUrl, updatedAt } = value || {};
  const baseList = makeBaseList(cards, typeof sourceUrl === 'string' ? sourceUrl : null, typeof updatedAt === 'string' && Date.parse(updatedAt) ? updatedAt : undefined);
  return baseList.cards.length ? baseList : undefined;
}

// One row per card, copied. A saved list can hold a card on two rows, when its
// two names ("Fire", "Fire // Ice") became one: their copies add up.
const byRow = (cards) => new Map(cleanCards(cards).map((c) => [cardRowKey(c), c]));

/**
 * The cards a Cartridge adds: its full deck less the Base list. Rows keep the
 * deck's fields. A commander fullCards could not get back from the Base list
 * alone stays whole, since it counts once there.
 */
export function ownCards(deckCards, baseCards) {
  const base = byRow(baseCards);
  return cleanCards(deckCards).flatMap((card) => {
    const shared = base.get(cardRowKey(card));
    const copies = card.quantity;
    const left = copies - (shared?.quantity || 0);
    const quantity = card.isCommander && !(shared?.isCommander && left <= 0) ? copies : left;
    return quantity > 0 ? [{ ...card, quantity }] : [];
  });
}

/**
 * A Cartridge's full deck: a card in both lists adds up, except a commander,
 * which counts once. Base rows hold no printing or Separate sleeve, so pass the
 * deck being rebuilt (or a sibling) as `keepFrom` to keep its. A list save does
 * not: keepPrintings and keepSeparateSleeves do it there.
 */
export function fullCards(baseCards, own, keepFrom = []) {
  const rows = byRow(baseCards);
  for (const card of cleanCards(own)) {
    const key = cardRowKey(card);
    const row = rows.get(key);
    const isCommander = !!(row?.isCommander || card.isCommander);
    rows.set(key, row ? {
      ...card,
      ...row,
      quantity: isCommander ? Math.max(row.quantity, card.quantity) : row.quantity + card.quantity,
      isCommander,
    } : { ...card });
  }
  const kept = byRow(keepFrom);
  return [...rows].map(([key, card]) => {
    const { sleeve, printing } = kept.get(key) || {};
    return { ...(sleeve ? { sleeve } : {}), ...(printing ? { printing } : {}), ...card };
  });
}

// The rows of `cards` left once the copies in `taken` are gone.
function without(cards, taken) {
  const gone = byRow(taken);
  return cleanCards(cards).flatMap((card) => {
    const quantity = card.quantity - (gone.get(cardRowKey(card))?.quantity || 0);
    return quantity > 0 ? [{ ...card, quantity }] : [];
  });
}

/**
 * The Base list a deck was most likely built on, when nothing recorded it: as
 * first made or as it is now, card by card, the larger count if the deck runs it.
 */
export function likelyBase(deckCards, made, now) {
  const run = byRow(deckCards);
  const counts = [byRow(made), byRow(now)];
  return [...new Map([...counts[1], ...counts[0]])].flatMap(([key, card]) => {
    const [fewer, more] = counts.map((rows) => rows.get(key)?.quantity || 0).sort((a, b) => a - b);
    const quantity = (run.get(key)?.quantity || 0) >= more ? more : fewer;
    return quantity ? [{ ...card, quantity }] : [];
  });
}

/** Whether a deck runs every copy of the Base list. */
export const runsWholeBase = (deckCards, baseCards) => !without(baseCards, deckCards).length;

/**
 * A deck built on the Base list `from`, moved to `to`, with its own cards kept.
 * A Base card it no longer ran (cut while its device had no Base list) stays cut.
 * `rewritten`: the same deck already on `to`, for the sleeve of a card new to this one.
 */
export const moveToBase = (deckCards, from, to, rewritten = []) =>
  fullCards(without(to, without(from, deckCards)), ownCards(deckCards, from), [...rewritten, ...deckCards]);

/** Names of cards a Base list and a Cartridge's own cards both hold, copies adding up; basics aside. */
export function bothLists(baseCards, own) {
  const base = byRow(baseCards);
  return own.filter((c) => !c.isCommander && !isBasicLand(c.name) && base.has(cardRowKey(c)) && !base.get(cardRowKey(c)).isCommander)
    .map((c) => c.name);
}

// Every card all the decks run, at the lowest count, a commander only when it is in each.
function sharedCards(decks) {
  const [first, ...others] = decks.map((d) => byRow(d.cards));
  return [...first].flatMap(([key, card]) => {
    const rows = [card, ...others.map((o) => o.get(key))];
    if (!rows.every(Boolean)) return [];
    return [{ ...card, quantity: Math.min(...rows.map((r) => r.quantity || 1)), isCommander: rows.every((r) => r.isCommander) }];
  });
}

// The group with `baseList` set, or without one when undefined. Its variants
// lose their links either way: a refresh from a link that holds the other kind
// of list would replace a full deck with a partial one, or the reverse.
function withBaseList(prism, groupId, baseList, now) {
  return {
    ...prism,
    splitGroups: prism.splitGroups.map((g) => {
      if (g.id !== groupId) return g;
      const group = { ...g, baseList, updatedAt: now };
      if (!baseList) delete group.baseList;
      return group;
    }),
    decks: prism.decks.map((d) => (d.splitGroupId === groupId && d.sourceUrl ? { ...d, sourceUrl: null, updatedAt: now } : d)),
    updatedAt: now,
  };
}

/**
 * Gives a stripes group a Base list of the cards all its variants share. Decks'
 * cards, slots and ticks stay. Throws when they share none or are too many.
 * @param {string} [sourceUrl] - the Base list's own link
 */
export function useBaseList(prism, groupId, sourceUrl) {
  const decks = prism.decks.filter((d) => d.splitGroupId === groupId);
  if (decks.length > MAX_CARTRIDGES) throw new Error(TOO_MANY_CARTRIDGES);
  const cards = sharedCards(decks);
  if (!cards.length) throw new Error('These variants share no cards, so there is nothing to put in a Base list.');
  const now = new Date().toISOString();
  return withBaseList(prism, groupId, makeBaseList(cards, sourceUrl, now), now);
}

/** Makes the group's Cartridges ordinary variants, each with its full deck. */
export const stopBaseList = (prism, groupId) => withBaseList(prism, groupId, undefined, new Date().toISOString());
