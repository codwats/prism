/**
 * Card data for the surplus search (#514): rules text, color identity and mana
 * value of every card a player owns, which can be thousands. Kept in IndexedDB:
 * too big for localStorage, where it would take the room decks need.
 */
import { getCardDetails, COLLECTION_BATCH_SIZE } from './scryfall.js';
import { normalizeCardName } from './parser.js';

// A database of its own: a new store in oracle-tags.js's 'prism' would need a
// version upgrade, which waits on every other open tab.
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

const MAX_AGE = 30 * 24 * 60 * 60 * 1000; // then asked for again: rules text gets errata

// Normalized name to details; null is a card Scryfall doesn't know, asked again next visit.
const known = new Map();
const loadedAt = new Map(); // by the same name, in ms
let restored = false;

/** What is known of a card: its details, null when Scryfall has no such card, undefined when not loaded yet. */
export const cardDetails = (name) => known.get(normalizeCardName(name));

const isOld = (key) => known.get(key) && !(Date.now() - loadedAt.get(key) < MAX_AGE);

/**
 * Load the details of every card `getNames` lists that are not known yet, 75
 * per request, then again those loaded over 30 days ago. It is asked again
 * before each request, so cards added meanwhile join in. `onLoaded` runs once
 * with what this browser kept from earlier visits, then after each request.
 * @throws when a request for new cards fails; what loaded before that stays
 */
export async function loadCardDetails(getNames, onLoaded, store = idbStore) {
  if (!restored) {
    const kept = await store.read().catch((err) => { console.warn('Card details not read:', err.message); return []; });
    for (const [key, { loadedAt: at, ...details }] of kept) {
      known.set(key, details);
      loadedAt.set(key, at);
    }
    restored = true;
  }
  onLoaded();
  for (;;) {
    const keys = [...new Set(getNames().map(normalizeCardName).filter(Boolean))]; // an empty name fails the whole request
    const missing = keys.filter((key) => !known.has(key));
    const batch = (missing.length > 0 ? missing : keys.filter(isOld)).slice(0, COLLECTION_BATCH_SIZE);
    if (batch.length === 0) return;
    let found;
    try {
      found = await getCardDetails(batch);
    } catch (err) {
      if (missing.length > 0) throw err;
      console.warn('Card details not refreshed:', err.message); // the old ones still work
      return;
    }
    for (const key of batch) {
      known.set(key, found.get(key) || known.get(key) || null);
      loadedAt.set(key, Date.now());
    }
    await store.write(batch.filter((key) => known.get(key)).map((key) => [key, { ...known.get(key), loadedAt: loadedAt.get(key) }]))
      .catch((err) => console.warn('Card details not kept:', err.message));
    onLoaded();
  }
}
