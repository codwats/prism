/**
 * Surplus search (#514): every card the player owns, on the surplus list and in
 * the decks of all their PRISMs, and which of them match a search. Pure.
 */
import { normalizeCardName } from './parser.js';
import { foldText } from '../core/utils.js';

/**
 * Card data tells that "Ice" and "Fire // Ice" are one card (#598). The list
 * keeps both rows and they add up here: a merge of the rows themselves could
 * lose copies another device changed meanwhile.
 * @param {(name: string) => object|null|undefined} [detailsOf] - card-details.js cardDetails
 * @returns {Array<{ key: string, name: string, surplus: number, surplusRows: Array<{ name: string, quantity: number }>, decks: Array<{ prism: string, deck: string, quantity: number }> }>}
 *   one entry per card, by name; `surplus` is its copies on the surplus list, `surplusRows` the rows they are on
 */
export function ownedCards(surplus, prisms, detailsOf = () => undefined) {
  const cards = new Map();
  const entry = (name) => {
    const fullName = detailsOf(name)?.name || name;
    const card = normalizeCardName(fullName);
    if (!cards.has(card)) cards.set(card, { key: normalizeCardName(name), name: fullName, surplus: 0, surplusRows: [], decks: [] });
    return cards.get(card);
  };
  for (const row of surplus) {
    const card = entry(row.name);
    card.surplus += row.quantity;
    card.surplusRows.push({ name: row.name, quantity: row.quantity });
  }
  for (const prism of prisms) {
    for (const deck of prism.decks) {
      const inDeck = new Map();
      for (const { name, quantity } of deck.cards) {
        const { key, decks } = entry(name);
        if (!inDeck.has(key)) {
          inDeck.set(key, { prism: prism.name, deck: deck.name, quantity: 0 });
          decks.push(inDeck.get(key));
        }
        inDeck.get(key).quantity += quantity;
      }
    }
  }
  return [...cards.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The rows to set so a card has `copies` on the surplus list. The row under its
 * own name takes the change; another ("Ice") loses copies only when that one runs out.
 */
export function surplusFor({ name, surplusRows }, copies) {
  const own = (row) => normalizeCardName(row.name) === normalizeCardName(name);
  const [first, ...others] = [...surplusRows].sort((a, b) => own(b) - own(a));
  let left = copies;
  const kept = others.map((row) => {
    const quantity = Math.min(row.quantity, left);
    left -= quantity;
    return { name: row.name, quantity };
  });
  return [{ name: first.name, quantity: left }, ...kept];
}

/**
 * The cards that match every filter given. All but `name` need card data, so a
 * card without it matches none of those.
 * @param {ReturnType<typeof ownedCards>} cards
 * @param {{ name?: string, text?: string, colors?: string[], from?: number|null, to?: number|null }} filters
 *   colors: W U B R G, matching what fits a deck of those colors; C alone matches only colorless.
 * @param {(key: string) => object|null|undefined} detailsOf - card-details.js cardDetails
 */
export function searchOwned(cards, { name = '', text = '', colors = [], from = null, to = null }, detailsOf) {
  const inName = foldText(name).trim();
  const inText = foldText(text).trim();
  return cards.filter((card) => {
    const details = detailsOf(card.key);
    if (![card.name, details?.name || ''].some((n) => foldText(n).includes(inName))) return false;
    if (!inText && !colors.length && from === null && to === null) return true;
    return !!details
      && foldText(details.text).includes(inText)
      && (!colors.length || details.colorIdentity.every((c) => colors.includes(c)))
      && (from === null || details.cmc >= from)
      && (to === null || details.cmc <= to);
  });
}
