/**
 * PRISM Archidekt Integration
 * Handles importing decks from Archidekt URLs
 */

import { importError } from './import-error.js';
import { importedPrinting } from './printings.js';

/**
 * Extract deck ID from an Archidekt URL or raw ID
 * @param {string} input - Archidekt URL or deck ID
 * @returns {string|null} The deck ID or null if invalid
 */
export function extractArchidektId(input) {
  if (!input || typeof input !== 'string') return null;

  const trimmed = input.trim();

  // Handle full URL: https://archidekt.com/decks/123456/deck-name
  const urlMatch = trimmed.match(/archidekt\.com\/decks\/(\d+)/);
  if (urlMatch) return urlMatch[1];

  // Handle direct numeric ID
  if (/^\d+$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

/**
 * Fetch deck data from Archidekt via Netlify Edge Function
 * @param {string} deckId - The Archidekt deck ID
 * @returns {Promise<Object>} The deck data
 */
export async function fetchArchidektDeck(deckId) {
  const response = await fetch('/api/archidekt-edge', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ deckId })
  });

  if (!response.ok) throw await importError(response);

  return response.json();
}

/**
 * Transform Archidekt deck data to PRISM format
 * @param {Object} archidektDeck - Raw Archidekt API response
 * @returns {Object} PRISM-compatible deck data
 */
export function transformArchidektDeck(archidektDeck) {
  const cards = [];

  // Maybeboard, Sideboard and any user category set to "not in deck" (#377)
  const outOfDeck = new Set((archidektDeck.categories || [])
    .filter(cat => cat.includedInDeck === false)
    .map(cat => cat.name));

  // A deck with no commander is Constructed (#29): its Sideboard shares the
  // deck box, so those cards stay, flagged. A Commander deck drops them.
  const entries = Array.isArray(archidektDeck.cards) ? archidektDeck.cards : [];
  const isSideboardEntry = (e) => (e.categories?.[0] || '').trim().toLowerCase() === 'sideboard';
  const keepSideboard = !entries.some(e => (e.categories || []).some(cat => cat.trim().toLowerCase() === 'commander'));

  // Process cards from the deck
  if (entries.length > 0) {
    for (const cardEntry of entries) {
      const card = cardEntry.card;
      const quantity = cardEntry.quantity || 1;
      const categories = cardEntry.categories || [];
      const isSideboard = keepSideboard && isSideboardEntry(cardEntry);
      // Archidekt files a card under its first category
      if (outOfDeck.has(categories[0]) && !isSideboard) continue;

      // Exact `Commander` category only (#148): loose substring matching
      // flagged user-authored categories like "Commander Damage" or
      // "Partner Package" and produced false commander flags.
      const isCommander = categories.some(cat =>
        cat.trim().toLowerCase() === 'commander'
      );

      const isBasicLand = isBasicLandCard(card);

      cards.push({
        name: card.oracleCard?.name || card.name,
        quantity,
        isCommander,
        isBasicLand,
        ...(isSideboard ? { isSideboard } : {}),
        ...importedPrinting(card.edition?.editioncode, card.collectorNumber, cardEntry.modifier)
      });
    }
  }

  return {
    name: archidektDeck.name || 'Imported Deck',
    format: archidektDeck.format?.name || 'commander',
    cards,
    source: 'archidekt',
    sourceUrl: `https://archidekt.com/decks/${archidektDeck.id}`,
    sourceId: String(archidektDeck.id)
  };
}

/**
 * Check if a card is a basic land
 * @param {Object} card - Archidekt card object
 * @returns {boolean}
 */
function isBasicLandCard(card) {
  if (!card) return false;

  // Check type line for basic land
  const typeLine = (card.oracleCard?.type || card.type || '').toLowerCase();
  if (typeLine.includes('basic') && typeLine.includes('land')) {
    return true;
  }

  // Check by name for basic lands
  const basicLandNames = [
    'plains', 'island', 'swamp', 'mountain', 'forest', 'wastes',
    'snow-covered plains', 'snow-covered island', 'snow-covered swamp',
    'snow-covered mountain', 'snow-covered forest'
  ];
  const cardName = (card.oracleCard?.name || card.name || '').toLowerCase();
  return basicLandNames.includes(cardName);
}

/**
 * Import a deck from Archidekt URL
 * @param {string} urlOrId - Archidekt URL or deck ID
 * @returns {Promise<Object>} Transformed deck data ready for PRISM
 */
export async function importFromArchidekt(urlOrId) {
  const deckId = extractArchidektId(urlOrId);
  if (!deckId) {
    throw new Error('Invalid Archidekt URL or deck ID');
  }

  const archidektDeck = await fetchArchidektDeck(deckId);
  return transformArchidektDeck(archidektDeck);
}
