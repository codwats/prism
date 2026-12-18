/**
 * Proxy mark (#549): a dot painted through the jig's proxy hole on proxy
 * sleeves (MARK_HOLES.proxy in card-preview.js), and printed by MPC Stripes
 * (#550) on every card it prints. Shown while Proxies and its nested "Also
 * paint the proxy mark" (`useProxyMarks`) are both on. It belongs to the card,
 * not a batch: nothing says which sleeve holds the proxy, so it reads "proxy
 * mark on N sleeves". Its Done tick counts the marks painted, apart from the
 * stripe Done gate, so isCardDone never sees it.
 */
import { proxyCopies } from './proxies.js';
import { normalizeCardName } from './parser.js';
import { marksWithPool, POOL_MARK_TEXT } from './pool-mark.js';

export const PROXY_MARK_COLOR = '#3C5890'; // Navy: one fixed colour, no setting; dark, so it never reads as the white Pool mark

/** Whether the PRISM paints proxy marks: the nested option does nothing while Proxies is off. */
export const paintsProxyMarks = (prism) => !!(prism?.useProxies && prism.useProxyMarks);

// The legend line, the same wherever the proxy mark is listed.
export const proxyMarkText = (copies) =>
  `Navy proxy mark on ${copies} ${copies === 1 ? 'sleeve' : 'sleeves'}, Side B, at the Slot 1 end`;

/**
 * The proxy mark on `copies` sleeves: a render-only mark, never in
 * processCards output (a stale one gets its own row, trackStaleProxyMarks).
 * Position -Infinity sorts it before every slot, as it sits at the Slot 1 end.
 */
export const proxyMark = (copies) => ({
  markType: 'proxy', side: 'b', position: -Infinity, color: PROXY_MARK_COLOR, copies, deckName: 'Proxy mark',
});

/** Whether a mark is one painted through a jig hole: the Pool mark or the proxy mark. */
export const isHoleMark = (s) => s.markType === 'pool' || s.markType === 'proxy';

/** A hole mark's legend line. */
export const holeMarkText = (s) => (s.markType === 'proxy' ? proxyMarkText(s.copies) : POOL_MARK_TEXT);

/** The Done tick for proxy marks painted on `copies` of a card's sleeves. */
export const proxyMarkKey = (name, copies) => `proxy:${name}|${copies}`;

/** The card name a proxy mark tick is for, or null for any other key. */
export const proxyTickName = (key) =>
  (typeof key === 'string' && key.startsWith('proxy:') ? key.slice('proxy:'.length, key.lastIndexOf('|')) : null);

/** Whether a markedCards key is one of the card's proxy mark ticks: matched by normalized name, as the proxy count is. */
export function isProxyTickOf(key, name) {
  const tick = proxyTickName(key);
  return tick !== null && normalizeCardName(tick) === normalizeCardName(name);
}

/** Proxy marks painted on a card: the highest count ticked (another device's tick can sit beside this one's). */
export function proxyMarksPainted(markedCards, name) {
  return (markedCards || []).reduce(
    (n, k) => (isProxyTickOf(k, name) ? Math.max(n, Number(k.slice(k.lastIndexOf('|') + 1)) || 0) : n), 0);
}

/**
 * A row's marks plus its hole marks: the Pool mark (marksWithPool), and the
 * proxy mark when the PRISM paints them and the card has proxies. `card` is
 * the processed card the row belongs to: a batch row passes its card and
 * itself as `row`. Pass, token and to-add rows carry no count of their own.
 */
export function marksWithHoles(prism, card, row = card) {
  const stripes = marksWithPool(prism, row);
  const copies = paintsProxyMarks(prism) && card?.normalizedName && !card.isToken ? proxyCopies(prism, card) : 0;
  return copies ? [proxyMark(copies), ...stripes] : stripes;
}

/**
 * Proxy marks a card still needs (the Proxy marks to add view, #549). A card
 * with no proxies is never counted: it can never need a mark, so its ticks are skipped.
 */
export function proxyMarksToAdd(prism, card) {
  const copies = proxyCopies(prism, card);
  return copies ? Math.max(0, copies - proxyMarksPainted(prism.markedCards, card.name)) : 0;
}
