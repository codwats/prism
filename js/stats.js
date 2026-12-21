/**
 * stats.html (#515): the public totals from /api/prism-savings, rebuilt daily.
 */
import { formatUsd } from './modules/savings.js';

/** Text per stat; null when there is no real number, so a failed count never reads as 0. */
export function statText({ usd, perPrism, decksPerPrism, decks, topCard, solRings } = {}) {
  const show = (n, format = (v) => v.toLocaleString('en-US')) => (n > 0 ? format(n) : null);
  return {
    usd: show(usd, formatUsd),
    perPrism: show(perPrism, formatUsd),
    decksPerPrism: show(decksPerPrism),
    decks: show(decks),
    topCard: topCard?.name || null,
    solRings: show(solRings),
  };
}

export async function loadStats() {
  const data = await fetch('/api/prism-savings').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  if (!data) {
    document.getElementById('stats-grid').hidden = true;
    document.getElementById('stats-error').hidden = false;
    return;
  }
  for (const [key, text] of Object.entries(statText(data))) {
    document.querySelector(`[data-stat="${key}"]`).textContent = text ?? 'Not counted yet';
  }
}
