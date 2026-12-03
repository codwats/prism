/**
 * Proxies (#547): copies of a card held as printed stand-ins, counted per
 * card across the PRISM in `prism.proxies` (normalized card name -> copies).
 * Never on deck rows, so deck edits, re-imports and Swaps leave it alone. The
 * raw count is kept and read capped at the copies the PRISM needs, so a card
 * that leaves every deck and comes back keeps its count, and new copies count
 * as real. savePrism times each changed name in `proxyTimes`, which merges
 * per name, newer wins.
 */

/** Proxy copies of a processed card, at most the copies the PRISM needs. */
export const proxyCopies = (prism, card) => Math.min(prism.proxies?.[card.normalizedName] || 0, card.totalQuantity);

/**
 * Set a processed card's proxy count (0 to its copies needed). Mutates, then
 * the caller saves. A count the card already shows (a step past either end)
 * changes nothing, so a raw count above the copies needed stays.
 * @returns {boolean} whether the count changed
 */
export function setProxyCopies(prism, card, copies) {
  const count = Math.max(0, Math.min(Math.floor(copies) || 0, card.totalQuantity));
  if (count === proxyCopies(prism, card)) return false;
  const proxies = { ...prism.proxies };
  if (count) proxies[card.normalizedName] = count;
  else delete proxies[card.normalizedName];
  prism.proxies = proxies;
  // A PRISM with no newer updatedAt than its last sync is not uploaded.
  prism.updatedAt = new Date().toISOString();
  return true;
}
