/**
 * Surplus search (#514): every card the player owns, on the surplus list and in
 * the decks of all their PRISMs, and which of them match a search. Pure.
 */
import { normalizeCardName } from './parser.js';
import { foldText } from '../core/utils.js';

/**
 * @returns {Array<{ key: string, name: string, surplus: number, decks: Array<{ prism: string, deck: string, quantity: number }> }>}
 *   one entry per card, by name; `surplus` is its copies on the surplus list
 */
export function ownedCards(surplus, prisms) {
  const cards = new Map();
  const entry = (name) => {
    const key = normalizeCardName(name);
    if (!cards.has(key)) cards.set(key, { key, name, surplus: 0, decks: [] });
    return cards.get(key);
  };
  for (const { name, quantity } of surplus) entry(name).surplus = quantity;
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
