/**
 * Card data for the surplus search (#514): rules text, color identity and mana
 * value of every card a player owns, which can be thousands. Kept in IndexedDB:
 * too big for localStorage, where it would take the room decks need.
 */
import { getCardDetails, COLLECTION_BATCH_SIZE } from './scryfall.js';
import { normalizeCardName } from './parser.js';

// A database of its own: a new store in oracle-tags.js's 'prism' would need a
// version upgrade, which waits on every other open tab.
// shortcut: kept forever, so errata don't arrive; store a date and refetch if that matters.
const idbStore = {
  async run(mode, fn) {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('prism-card-details', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('cards');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('cards', mode);
        const requests = fn(tx.objectStore('cards'));
        tx.oncomplete = () => resolve(requests.map((req) => req.result));
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  },
  async read() {
    const [keys, cards] = await this.run('readonly', (s) => [s.getAllKeys(), s.getAll()]);
    return keys.map((key, i) => [key, cards[i]]);
  },
  write(entries) {
    return this.run('readwrite', (s) => entries.map(([key, card]) => s.put(card, key)));
  },
};

// Normalized name to details; null is a card Scryfall doesn't know, asked again next visit.
const known = new Map();
let restored = false;

/** What is known of a card: its details, null when Scryfall has no such card, undefined when not loaded yet. */
export const cardDetails = (name) => known.get(normalizeCardName(name));

/**
 * Load the details of every card `getNames` lists that are not known yet, 75
 * per request. It is asked again before each request, so cards added meanwhile
 * join in. `onLoaded` runs once with what this browser kept from earlier
 * visits, then after each request.
 * @throws when a request fails; what loaded before that stays
 */
export async function loadCardDetails(getNames, onLoaded, store = idbStore) {
  if (!restored) {
    const kept = await store.read().catch((err) => { console.warn('Card details not read:', err.message); return []; });
    for (const [key, details] of kept) known.set(key, details);
    restored = true;
  }
  onLoaded();
  for (;;) {
    const missing = new Set(getNames().map(normalizeCardName).filter((key) => key && !known.has(key))); // an empty name fails the whole request
    if (missing.size === 0) return;
    const batch = [...missing].slice(0, COLLECTION_BATCH_SIZE);
    const found = await getCardDetails(batch);
    for (const key of batch) known.set(key, found.get(key) || null);
    await store.write([...found]).catch((err) => console.warn('Card details not kept:', err.message));
    onLoaded();
  }
}
