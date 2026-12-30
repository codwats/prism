/**
 * PRISM Card Processor
 * Handles card deduplication and stripe assignment across multiple decks
 */

import { normalizeCardName, markingCards, isBasicLand } from "./parser.js";
import { newestPrintings } from "./printings.js";
import { fitPlan } from "./land-plan.js";
import { MAX_CARTRIDGES, TOO_MANY_CARTRIDGES, fullCards, useBaseList } from "./base-list.js";

/**
 * Default color palette - paint pen colors
 * 15 distinct colors for maximum deck support
 */
export const DEFAULT_COLORS = [
	// First five are the WUBRG slots (web palette, updated June 2026)
	"#EEB41B", // Yellow (W)
	"#3995D9", // Blue (U)
	"#8662D2", // Purple (B)
	"#E2484B", // Red (R)
	"#4FAB33", // Green (G)
	"#EEEEEE", // White
	"#7A5E68", // Brown
	"#3C5890", // Navy
	"#C76B61", // Salmon
	"#A3C569", // Light-Green
	"#D69F5D", // Gold
	"#5A9FD7", // Light-Blue
	"#F5F4CF", // Cream
	"#AC638C", // Maroon
	"#CFD964", // Lime
	"#746BA9", // Grape
	"#D388B2", // Pink
	"#D4BC2E", // Dark Yellow
	"#569899", // Teal
	"#ECCAD7", // Pale-Pink
	"#CCA427", // Straw
	"#C2CCD2", // Silver
];

/**
 * Get a color name for display purposes
 * @param {string} hex - Hex color code
 * @returns {string} Human-readable color name
 */
export function getColorName(hex) {
	const colorNames = {
		"#EEB41B": "Yellow",
		"#3995D9": "Blue",
		"#8662D2": "Purple",
		"#E2484B": "Red",
		"#4FAB33": "Green",
		// Legacy WUBRG values (pre-June-2026 palette) kept so existing decks
		// saved with the old hexes still display a color name.
		"#ECC933": "Yellow",
		"#558CC1": "Blue",
		"#6B5597": "Purple",
		"#C73D2B": "Red",
		"#70AF63": "Green",
		"#EEEEEE": "White",
		"#7A5E68": "Brown",
		"#3C5890": "Navy",
		"#C76B61": "Salmon",
		"#A3C569": "Light-Green",
		"#D69F5D": "Gold",
		"#5A9FD7": "Light-Blue",
		"#F5F4CF": "Cream",
		"#AC638C": "Maroon",
		"#CFD964": "Lime",
		"#746BA9": "Grape",
		"#D388B2": "Pink",
		"#D4BC2E": "Dark Yellow",
		"#569899": "Teal",
		"#ECCAD7": "Pale-Pink",
		"#CCA427": "Straw",
		"#C2CCD2": "Silver",
	};
	return colorNames[hex.toUpperCase()] || hex;
}

/**
 * Generate a UUID v4
 * @returns {string} A UUID string
 */
export function generateId() {
	return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (c) {
		const r = (Math.random() * 16) | 0;
		const v = c === "x" ? r : (r & 0x3) | 0x8;
		return v.toString(16);
	});
}

/**
 * Create a new deck object
 * @param {Object} params - Deck parameters
 * @returns {Object} A new deck object
 */
export function createDeck({
	name,
	bracket,
	color,
	stripePosition,
	cards,
	id,
	splitGroupId = null,
	createdAt,
	updatedAt,
	cardsUpdatedAt,
	sourceUrl,
}) {
	const now = new Date().toISOString();
	return {
		id: id || generateId(),
		name,
		bracket: parseInt(bracket, 10),
		color: color.toUpperCase(),
		stripePosition,
		splitGroupId,
		cards,
		createdAt: createdAt || now,
		updatedAt: updatedAt || now,
		cardsUpdatedAt: cardsUpdatedAt || createdAt || now,
		...(sourceUrl ? { sourceUrl } : {}),
	};
}

/**
 * Derive a deck's commander names from its card flags — the only commander
 * source of truth (#147). Alphabetical so the label is stable across syncs
 * (deck_cards has no ORDER BY; paste order does not survive a round-trip).
 * @param {Object} deck
 * @returns {string[]}
 */
export function commanderNames(deck) {
	return (deck.cards || []).filter(c => c.isCommander).map(c => c.name).sort();
}

// A deck with no commander is Constructed (#29): not stored, no bracket.
export function isConstructedDeck(deck) {
	return !(deck.cards || []).some(c => c.isCommander);
}

/**
 * One-time normalization for decks that carry only the legacy commander
 * scalar (form-added, typed name absent from the pasted list). Flags the
 * matching card, or inserts the name as a qty-1 card. No-op when any flag
 * already exists, so it is idempotent across loads.
 * @param {Object} deck - Deck object (mutated)
 * @param {string|null} commanderName - Legacy scalar (or backup fallback)
 * @returns {boolean} Whether the deck changed
 */
export function applyCommanderFallback(deck, commanderName) {
	// Type-check, not just truthiness: the scalar can come from an untrusted
	// backup file, where a number/object would throw inside normalizeCardName.
	if (typeof commanderName !== 'string' || !commanderName) return false;
	const cards = deck.cards || [];
	if (cards.some(c => c.isCommander)) return false;
	const norm = normalizeCardName(commanderName);
	const hit = cards.find(c => normalizeCardName(c.name) === norm);
	if (hit) {
		hit.isCommander = true;
	} else {
		cards.unshift({ name: commanderName, quantity: 1, isCommander: true, isBasicLand: false });
	}
	return true;
}

/**
 * Create a new PRISM object
 * @param {string} name - Optional name for the PRISM
 * @returns {Object} A new PRISM object
 */
export function createPrism(name = "") {
	const now = new Date().toISOString();
	return {
		id: generateId(),
		name: name || `PRISM ${new Date().toLocaleDateString()}`,
		decks: [],
		splitGroups: [], // Split group definitions for deck variants
		markedCards: [], // Track which cards have been physically marked
		markedCardsUpdatedAt: now,
		useDedicatedCommanderCopies: false, // Synced per-PRISM setting (#145)
		useDedicatedCommanderCopiesUpdatedAt: now,
		useProxies: false, // Synced per-PRISM setting (#547)
		useProxiesUpdatedAt: now,
		usePoolMarks: false, // Synced per-PRISM setting (#548)
		usePoolMarksUpdatedAt: now,
		useProxyMarks: false, // Synced per-PRISM setting, nested under Proxies (#549)
		useProxyMarksUpdatedAt: now,
		nameUpdatedAt: now, // name merges on its own timestamp (#506)
		removedCards: [], // Track cards removed from decks that need marks removed
		createdAt: now,
		updatedAt: now,
	};
}

/**
 * Process all decks in a PRISM to find shared cards and generate marking instructions
 * @param {Object} prism - The PRISM object containing decks
 * @returns {Array} Array of ProcessedCard objects sorted by deck count (descending) then name
 */
/**
 * Re-derive the marks for one batch's exact participant set (#146/#149).
 * Cannot be a filter over the card's processed stripes: processCards decides
 * shared-vs-subset over the WHOLE split group, so a group at A5/B2 emits no
 * child indicator at all, while the 5-copy tier (A only) requires one.
 * Emits the same stripe entry shapes as processCards, including 'membership'
 * anchors so deck-filtering keeps working on batch rows.
 * @param {Array} decks - prism.decks
 * @param {Map} groupMap - split group id -> group
 * @param {Set} participantIds - deck ids participating in this batch
 * @param {Map} quantities - deckId -> quantity for this card
 * @returns {Array} stripes, Side A first then by position
 */
// A deck's split group, only if that group exists and lists it; any other
// deck (including one with an orphaned splitGroupId, #420) is standalone.
function groupOf(deck, groupMap) {
	const group = deck.splitGroupId ? groupMap.get(deck.splitGroupId) : null;
	return group?.childDeckIds.includes(deck.id) ? group : null;
}

export function marksForParticipants(decks, groupMap, participantIds, quantities) {
	const stripes = [];

	for (const deck of decks) {
		if (!groupOf(deck, groupMap) && participantIds.has(deck.id)) {
			stripes.push({
				position: deck.stripePosition,
				color: deck.color,
				side: "a",
				deckName: deck.name,
				deckId: deck.id,
				groupId: null,
				bracket: deck.bracket,
				quantity: quantities.get(deck.id),
			});
		}
	}

	for (const group of groupMap.values()) {
		const variantDecks = group.childDeckIds
			.map((id) => decks.find((d) => d.id === id))
			.filter((d) => d && groupOf(d, groupMap) === group);
		const inBatch = variantDecks.filter((d) => participantIds.has(d.id));
		if (inBatch.length === 0) continue;

		stripes.push({
			position: group.sideAPosition,
			color: group.sideAColor,
			side: "a",
			deckName: group.name,
			deckId: null,
			groupId: group.id,
			bracket: null,
			quantity: null,
		});

		const isShared = inBatch.length === variantDecks.length;
		const isDotStyle = (group.splitStyle || "stripes") === "dots";
		const anchor = (variantDeck, markType, position) => ({
			position,
			color: variantDeck.color,
			side: "b",
			deckName: variantDeck.name,
			deckId: variantDeck.id,
			groupId: group.id,
			bracket: variantDeck.bracket,
			quantity: quantities.get(variantDeck.id),
			markType,
		});

		if (isShared) {
			inBatch.forEach((d) => stripes.push(anchor(d, "membership", group.sideAPosition)));
		} else if (isDotStyle) {
			if (inBatch.length === 1) {
				stripes.push(anchor(inBatch[0], "dot", group.sideAPosition));
			} else {
				inBatch.forEach((d) => stripes.push(anchor(d, "membership", group.sideAPosition)));
			}
		} else {
			inBatch.forEach((d) => stripes.push(anchor(d, "stripe", d.stripePosition)));
		}
	}

	return stripes.sort((a, b) => {
		if (a.side !== b.side) return a.side === "a" ? -1 : 1;
		return a.position - b.position;
	});
}

export function processCards(prism) {
	const { decks, splitGroups = [] } = prism;

	if (!decks || decks.length === 0) {
		return [];
	}

	// Build split group lookup
	const groupMap = new Map(splitGroups.map((g) => [g.id, g]));

	// Build a map of normalized card name -> card data
	const cardMap = new Map();

	for (const deck of decks) {
		const group = groupOf(deck, groupMap);

		for (const card of markingCards(deck.cards)) {
			const normalizedName = normalizeCardName(card.name);

			if (!cardMap.has(normalizedName)) {
				cardMap.set(normalizedName, {
					name: card.name, // Keep original display name from first occurrence
					isBasicLand: card.isBasicLand,
					quantities: new Map(), // deckId -> quantity
					stripes: [],
					sideAGroups: new Set(), // Track which split groups already have a Side A stripe
					deckIds: new Set(), // Track unique deck IDs for deckCount
					commanderDeckIds: new Set(), // Decks where this card is isCommander-flagged (#150)
					sleeveOf: new Map(), // deckId -> Separate sleeve id (#309)
				});
			}

			const cardData = cardMap.get(normalizedName);

			// Track quantity per deck (for basics)
			cardData.quantities.set(deck.id, card.quantity);
			cardData.deckIds.add(deck.id);
			if (card.isCommander) cardData.commanderDeckIds.add(deck.id);
			if (card.sleeve) cardData.sleeveOf.set(deck.id, card.sleeve);

			if (group) {
				// Split deck: add Side A stripe (deduplicated per group)
				if (!cardData.sideAGroups.has(group.id)) {
					cardData.sideAGroups.add(group.id);
					cardData.stripes.push({
						position: group.sideAPosition,
						color: group.sideAColor,
						side: "a",
						deckName: group.name,
						deckId: null, // Side A is a group-level mark, not deck-specific
						groupId: group.id,
						bracket: null,
						quantity: null,
					});
				}
				// Child variant marks are deferred to the post-loop pass below,
				// where shared-vs-subset membership is known for the whole group.
			} else {
				// Standalone deck: single Side A stripe
				cardData.stripes.push({
					position: deck.stripePosition,
					color: deck.color,
					side: "a",
					deckName: deck.name,
					deckId: deck.id,
					groupId: null,
					bracket: deck.bracket,
					quantity: card.quantity,
				});
			}
		}
	}

	// Post-loop: emit child variant marks with full shared-vs-subset analysis.
	// Both stripes-style and dots-style handled here (main loop only set Side A).
	//
	// Rules:
	//   card in ALL children (isShared)   → parent stripe only; membership anchor per variant for deck-filter
	//   subset, stripes-style             → child stripe (Side B, variant's own slot) per variant with card
	//   subset, dots-style, 1 variant     → 1 dot (Side B at group's sideAPosition, variant color)
	//   subset, dots-style, 2+ variants   → dot conflict (1-hole physical limit); membership per variant, parent only
	for (const group of splitGroups) {
		const variantDecks = group.childDeckIds
			.map(id => decks.find(d => d.id === id))
			.filter(d => d && groupOf(d, groupMap) === group);
		const isDotStyle = (group.splitStyle || 'stripes') === 'dots';

		for (const [, cardData] of cardMap) {
			if (!cardData.sideAGroups.has(group.id)) continue; // Card not in this group at all
			const variantsWithCard = variantDecks.filter(d => cardData.quantities.has(d.id));
			const isShared = variantsWithCard.length === variantDecks.length;

			if (isShared) {
				// All children have this card — parent stripe only; membership anchors carry deckId for filtering
				for (const variantDeck of variantsWithCard) {
					cardData.stripes.push({
						position: group.sideAPosition,
						color: variantDeck.color,
						side: 'b',
						deckName: variantDeck.name,
						deckId: variantDeck.id,
						groupId: group.id,
						bracket: variantDeck.bracket,
						quantity: cardData.quantities.get(variantDeck.id),
						markType: 'membership',
					});
				}
			} else if (isDotStyle) {
				if (variantsWithCard.length === 1) {
					// Exactly one variant — emit dot
					const variantDeck = variantsWithCard[0];
					cardData.stripes.push({
						position: group.sideAPosition,
						color: variantDeck.color,
						side: 'b',
						deckName: variantDeck.name,
						deckId: variantDeck.id,
						groupId: group.id,
						bracket: variantDeck.bracket,
						quantity: cardData.quantities.get(variantDeck.id),
						markType: 'dot',
					});
				} else {
					// 2+ variants have this card — dot conflict; fall back to parent stripe only
					for (const variantDeck of variantsWithCard) {
						cardData.stripes.push({
							position: group.sideAPosition,
							color: variantDeck.color,
							side: 'b',
							deckName: variantDeck.name,
							deckId: variantDeck.id,
							groupId: group.id,
							bracket: variantDeck.bracket,
							quantity: cardData.quantities.get(variantDeck.id),
							markType: 'membership',
						});
					}
				}
			} else {
				// Stripes-style subset — child stripe per variant that has this card
				for (const variantDeck of variantsWithCard) {
					cardData.stripes.push({
						position: variantDeck.stripePosition,
						color: variantDeck.color,
						side: 'b',
						deckName: variantDeck.name,
						deckId: variantDeck.id,
						groupId: group.id,
						bracket: variantDeck.bracket,
						quantity: cardData.quantities.get(variantDeck.id),
						markType: 'stripe',
					});
				}
			}
		}
	}

	// Convert map to array of ProcessedCard objects
	const processedCards = [];
	const printings = newestPrintings(decks.flatMap((d) => d.cards || [])); // #624: shown only, never part of a key or batch

	for (const [normalizedName, cardData] of cardMap) {
		// Sort stripes: Side A first (by position), then Side B (by position)
		const sortedStripes = cardData.stripes.sort((a, b) => {
			if (a.side !== b.side) return a.side === "a" ? -1 : 1;
			return a.position - b.position;
		});

		// Logical deck count: standalone decks + split groups each count as 1.
		// A card shared only among variants of the same split group = logicalDeckCount 1 (core, not pool).
		const standaloneIds = new Set();
		const splitGroupIds = new Set();
		for (const stripe of sortedStripes) {
			if (stripe.groupId) {
				splitGroupIds.add(stripe.groupId);
			} else if (stripe.deckId) {
				standaloneIds.add(stripe.deckId);
			}
		}
		const logicalDeckCount = standaloneIds.size + splitGroupIds.size;

		// Quantity-tier marking batches (#146): thresholds are the distinct
		// quantities ascending; each batch is the gap to the previous threshold
		// with everyone at >= that tier participating. Participant sets strictly
		// shrink as tiers rise, so Σ copyCount === totalQuantity.
		let parts = [...cardData.quantities.entries()].map(([deckId, qty]) => ({
			deckId,
			qty: qty || 1,
		}));
		const batches = [];
		const logicalIdOf = (deckId) => {
			const deck = decks.find((d) => d.id === deckId);
			return (deck && groupOf(deck, groupMap)) ? deck.splitGroupId : deckId;
		};
		const pushBatch = (participantIds, copyCount, flags = {}) => {
			const logical = new Set(participantIds.map(logicalIdOf));
			batches.push({
				copyCount,
				participantIds,
				key: `${cardData.name}|#b|${participantIds.join(",")}|${copyCount}`,
				logicalDeckCount: logical.size,
				isPool: logical.size > 1,
				...flags,
				stripes: marksForParticipants(decks, groupMap, new Set(participantIds), cardData.quantities),
			});
		};
		// One batch per distinct quantity tier of `tierParts`, stamped with
		// `flags`. With equal quantities this is one batch at that quantity.
		const pushTiers = (tierParts, flags = {}, push = pushBatch) => {
			const tiers = [...new Set(tierParts.map((p) => p.qty))].sort((a, b) => a - b);
			let prevTier = 0;
			for (const tier of tiers) {
				const participantIds = tierParts
					.filter((p) => p.qty >= tier)
					.map((p) => p.deckId)
					.sort();
				push(participantIds, tier - prevTier, flags);
				prevTier = tier;
			}
		};

		// A Land plan (#625) decides this basic land's split instead: its groups,
		// then the copies outside it split the suggested way, joining a group
		// with the same decks (a batch key holds only decks and count).
		const plan = isBasicLand(normalizedName) && prism.landPlans?.[normalizedName];
		if (plan) {
			const copies = new Map(); // deck ids -> copies
			const count = (ids, n) => copies.set(ids.join(), (copies.get(ids.join()) || 0) + n);
			const groups = fitPlan(plan, new Map(parts.map((p) => [p.deckId, p.qty])));
			for (const g of groups) count(g.decks, g.copies);
			const outside = parts
				.map((p) => ({ ...p, qty: p.qty - groups.reduce((n, g) => n + (g.decks.includes(p.deckId) ? g.copies : 0), 0) }))
				.filter((p) => p.qty > 0);
			pushTiers(outside, {}, count);
			// A group's own printings ride its batch, for Mark sleeves and SCRY-Mode.
			const prints = new Map(groups.filter((g) => g.prints).map((g) => [g.decks.join(), g.prints]));
			for (const [ids, n] of copies) pushBatch(ids.split(","), n, prints.has(ids) ? { prints: prints.get(ids) } : {});
			parts = [];
		}

		// Dedicated commander copies (#150): one rule per (commander card,
		// logical deck) — emit that logical deck's quantity tiers as dedicated
		// batches carrying their normal marks (#424), and REMOVE that logical
		// deck from the shared derivation (replace, not add on top: a
		// commander with no other home still costs exactly one copy). A group
		// dedicates when the card is flagged in at least one child variant, as
		// a whole group, never per variant. Its tiers span one logical deck, so
		// they are core by construction.
		if (prism.useDedicatedCommanderCopies && cardData.commanderDeckIds.size > 0) {
			const byLogical = new Map(); // logicalId -> parts[]
			for (const p of parts) {
				const lid = logicalIdOf(p.deckId);
				if (!byLogical.has(lid)) byLogical.set(lid, []);
				byLogical.get(lid).push(p);
			}
			const dedicatedDeckIds = new Set();
			for (const [, logicalParts] of byLogical) {
				if (!logicalParts.some((p) => cardData.commanderDeckIds.has(p.deckId))) continue;
				pushTiers(logicalParts, { isDedicated: true });
				logicalParts.forEach((p) => dedicatedDeckIds.add(p.deckId));
			}
			parts = parts.filter((p) => !dedicatedDeckIds.has(p.deckId));
		}

		// Separate sleeves (#309): rows sharing a sleeve id get their own
		// quantity tiers (#424) and leave the shared derivation — the same
		// replace-not-add rule as dedication, which runs first and wins.
		const sleeves = new Map(); // sleeve id -> parts[]
		for (const p of parts) {
			const id = cardData.sleeveOf.get(p.deckId);
			if (!id) continue;
			if (!sleeves.has(id)) sleeves.set(id, []);
			sleeves.get(id).push(p);
		}
		for (const [, sleeveParts] of sleeves) pushTiers(sleeveParts, { isSeparateSleeve: true });
		parts = parts.filter((p) => !sleeves.has(cardData.sleeveOf.get(p.deckId)));

		pushTiers(parts);

		// Physical total (#146 as amended by #150): the sum of batch quantities —
		// dedicated and Separate sleeve tiers plus the maximum across the
		// remaining participants.
		// With dedication off this equals the plain max across decks. Singleton
		// cards stay 1; basics and "any number" cards report the real count.
		const totalQuantity = Math.max(1, batches.reduce((s, b) => s + b.copyCount, 0));

		processedCards.push({
			name: cardData.name,
			normalizedName,
			isBasicLand: cardData.isBasicLand,
			totalQuantity,
			deckCount: cardData.deckIds.size, // Number of actual decks, not stripe count
			logicalDeckCount, // Standalone decks + split groups (variants of same group = 1)
			stripes: sortedStripes,
			batches,
			...(printings.has(normalizedName) ? { printingKey: printings.get(normalizedName).key } : {}),
		});
	}

	// Sort: most logical decks first, then alphabetically
	processedCards.sort((a, b) => {
		if (b.logicalDeckCount !== a.logicalDeckCount) {
			return b.logicalDeckCount - a.logicalDeckCount;
		}
		return a.name.localeCompare(b.name);
	});

	return processedCards;
}

/**
 * Calculate overlap statistics between decks
 * @param {Object} prism - The PRISM object
 * @returns {Object} Overlap statistics
 */
export function calculateOverlap(prism) {
	const processedCards = processCards(prism);

	const totalUniqueCards = processedCards.length;
	const sharedCards = processedCards.filter((c) => c.logicalDeckCount > 1);
	const uniqueToOneDeck = processedCards.filter((c) => c.logicalDeckCount === 1);

	// Calculate pairwise overlap between decks
	const pairwiseOverlap = [];
	const decks = prism.decks;

	for (let i = 0; i < decks.length; i++) {
		for (let j = i + 1; j < decks.length; j++) {
			const deck1Cards = new Set(
				decks[i].cards.map((c) => normalizeCardName(c.name)),
			);
			const deck2Cards = new Set(
				decks[j].cards.map((c) => normalizeCardName(c.name)),
			);

			let overlap = 0;
			for (const card of deck1Cards) {
				if (deck2Cards.has(card)) overlap++;
			}

			pairwiseOverlap.push({
				deck1: decks[i].id,
				deck2: decks[j].id,
				overlapCount: overlap,
			});
		}
	}

	return {
		totalUniqueCards,
		sharedCardCount: sharedCards.length,
		uniqueCardCount: uniqueToOneDeck.length,
		sharedCards,
		pairwiseOverlap,
		// Cards shared by most decks
		mostShared: sharedCards.slice(0, 10),
	};
}

/**
 * Total physical stripe slots available per PRISM (Side A: 1-24, Side B: 25-48).
 * This is the real capacity limit: stripe-only decks/variants each consume one
 * slot (48 max), while dot variants share a Side A slot (up to 96 decks).
 */
export const MAX_STRIPE_SLOTS = 48;

/**
 * Get all used stripe positions in a PRISM (from decks AND split group Side A positions)
 * @param {Object} prism - The PRISM object
 * @returns {Set<number>} Set of used position numbers
 */
export function getUsedPositions(prism) {
	const used = new Set();
	const groupMap = new Map((prism.splitGroups || []).map((g) => [g.id, g]));
	if (prism.decks) {
		for (const d of prism.decks) {
			if (typeof d.stripePosition !== 'number') continue;
			// Dot-style variants don't own a slot — their mark lives on the group's sideAPosition.
			if (d.splitGroupId && (groupMap.get(d.splitGroupId)?.splitStyle || 'stripes') === 'dots') continue;
			used.add(d.stripePosition);
		}
	}
	if (prism.splitGroups) {
		for (const g of prism.splitGroups) {
			used.add(g.sideAPosition);
		}
	}
	return used;
}

/**
 * Whether a deck is a dot-style split variant (no slot of its own).
 */
export function isDotVariant(deck, prism) {
	if (!deck?.splitGroupId) return false;
	const group = (prism.splitGroups || []).find((g) => g.id === deck.splitGroupId);
	return (group?.splitStyle || 'stripes') === 'dots';
}

/**
 * Move a deck's stripe to a specific position, swapping with any occupant
 * @param {Object} prism - The PRISM object
 * @param {string} deckId - The deck ID to move
 * @param {number} targetPosition - The target slot number
 * @returns {{prism: Object, swapped: boolean, swappedWithName: string|null}}
 */
export function moveStripeToPosition(prism, deckId, targetPosition) {
	const now = new Date().toISOString();
	const deck = prism.decks.find((d) => d.id === deckId);
	if (!deck) return { prism, swapped: false, swappedWithName: null };

	const currentPosition = deck.stripePosition;
	if (currentPosition === targetPosition) {
		return { prism, swapped: false, swappedWithName: null };
	}

	// Check if a split group owns this deck's current position (Side A)
	const ownerGroup = prism.splitGroups?.find(
		(g) => g.sideAPosition === currentPosition && g.childDeckIds.includes(deckId),
	);

	// Find what's at the target position
	const targetDeck = prism.decks.find(
		(d) => d.id !== deckId && d.stripePosition === targetPosition,
	);
	const targetGroup = prism.splitGroups?.find(
		(g) => g.sideAPosition === targetPosition,
	);

	let swappedWithName = null;

	// Update decks
	const updatedDecks = prism.decks.map((d) => {
		if (d.id === deckId) {
			return { ...d, stripePosition: targetPosition, updatedAt: now };
		}
		// Swap: move the target occupant to the current position
		if (targetDeck && d.id === targetDeck.id) {
			swappedWithName = d.name;
			return { ...d, stripePosition: currentPosition, updatedAt: now };
		}
		return d;
	});

	// Update split groups if needed
	const updatedGroups = (prism.splitGroups || []).map((g) => {
		if (ownerGroup && g.id === ownerGroup.id) {
			return { ...g, sideAPosition: targetPosition, updatedAt: now };
		}
		if (targetGroup && g.id === targetGroup.id && !ownerGroup) {
			swappedWithName = swappedWithName || g.name;
			return { ...g, sideAPosition: currentPosition, updatedAt: now };
		}
		return g;
	});

	return {
		prism: {
			...prism,
			decks: updatedDecks,
			splitGroups: updatedGroups,
			updatedAt: now,
		},
		swapped: swappedWithName !== null,
		swappedWithName,
	};
}

/**
 * Move a split group's Side A position to a new slot, swapping with any occupant.
 */
export function moveGroupToPosition(prism, groupId, targetPosition) {
	const now = new Date().toISOString();
	const group = prism.splitGroups?.find((g) => g.id === groupId);
	if (!group) return { prism, swapped: false, swappedWithName: null };

	const currentPosition = group.sideAPosition;
	if (currentPosition === targetPosition) {
		return { prism, swapped: false, swappedWithName: null };
	}

	// Occupants that would be displaced
	const targetDeck = prism.decks.find(
		(d) => d.stripePosition === targetPosition && !d.splitGroupId,
	) || prism.decks.find(
		(d) => d.stripePosition === targetPosition &&
			(prism.splitGroups?.find((g) => g.id === d.splitGroupId)?.splitStyle || 'stripes') === 'stripes',
	);
	const targetGroup = prism.splitGroups?.find(
		(g) => g.id !== groupId && g.sideAPosition === targetPosition,
	);

	let swappedWithName = null;

	const updatedDecks = prism.decks.map((d) => {
		if (targetDeck && d.id === targetDeck.id) {
			swappedWithName = d.name;
			return { ...d, stripePosition: currentPosition, updatedAt: now };
		}
		return d;
	});

	const updatedGroups = (prism.splitGroups || []).map((g) => {
		if (g.id === groupId) {
			return { ...g, sideAPosition: targetPosition, updatedAt: now };
		}
		if (targetGroup && g.id === targetGroup.id) {
			swappedWithName = swappedWithName || g.name;
			return { ...g, sideAPosition: currentPosition, updatedAt: now };
		}
		return g;
	});

	return {
		prism: { ...prism, decks: updatedDecks, splitGroups: updatedGroups, updatedAt: now },
		swapped: swappedWithName !== null,
		swappedWithName,
	};
}

/**
 * Get the next available stripe position for a new deck
 * @param {Object} prism - The PRISM object
 * @param {string} side - 'a' for Side A (1-24 preferred), 'b' for Side B (25-48 preferred)
 * @returns {number} The next available position (1-48)
 */
export function getNextStripePosition(prism, side = "a") {
	const usedPositions = getUsedPositions(prism);

	if (side === "b") {
		// Side B: prefer 25-48, overflow to 1-24
		for (let i = 25; i <= 48; i++) {
			if (!usedPositions.has(i)) return i;
		}
		for (let i = 1; i <= 24; i++) {
			if (!usedPositions.has(i)) return i;
		}
	} else {
		// Side A: prefer 1-24, overflow to 25-48
		for (let i = 1; i <= 24; i++) {
			if (!usedPositions.has(i)) return i;
		}
		for (let i = 25; i <= 48; i++) {
			if (!usedPositions.has(i)) return i;
		}
	}

	// All 48 stripe slots are occupied — no position available.
	return null;
}

/**
 * Get the next available position for a split-group variant.
 * Variants fill the Side B range from the far end (48) downward so they
 * cluster separately from standalone Side B overflow (which grows 25 → 48).
 * Falls back to 1 → 24 ascending if Side B is full.
 * @param {Object} prism - The PRISM object
 * @returns {number|null} The next available variant position, or null when
 *   all 48 slots are occupied.
 */
export function getNextVariantPosition(prism) {
	const usedPositions = getUsedPositions(prism);
	for (let i = 48; i >= 25; i--) {
		if (!usedPositions.has(i)) return i;
	}
	for (let i = 1; i <= 24; i++) {
		if (!usedPositions.has(i)) return i;
	}
	return null;
}

/**
 * Get the next available color from the default palette
 * @param {Object} prism - The PRISM object
 * @returns {string} The next available hex color
 */
export function getNextColor(prism) {
	if (!prism.decks || prism.decks.length === 0) {
		return DEFAULT_COLORS[0];
	}

	const usedColors = new Set(prism.decks.map((d) => d.color.toUpperCase()));

	for (const color of DEFAULT_COLORS) {
		if (!usedColors.has(color.toUpperCase())) {
			return color;
		}
	}

	// All default colors used, return first one (user should pick different)
	return DEFAULT_COLORS[0];
}

/**
 * Check if a color is already used in the PRISM
 * @param {Object} prism - The PRISM object
 * @param {string} color - The hex color to check
 * @param {string} excludeDeckId - Optional deck ID to exclude from check (for editing)
 * @returns {Object|null} The deck using this color, or null if available
 */
export function isColorUsed(prism, color, excludeDeckId = null) {
	const normalizedColor = color.toUpperCase();

	for (const deck of prism.decks) {
		if (excludeDeckId && deck.id === excludeDeckId) continue;
		if (deck.color.toUpperCase() === normalizedColor) {
			return deck;
		}
	}

	return null;
}

/**
 * Add a deck to a PRISM
 * @param {Object} prism - The PRISM object
 * @param {Object} deck - The deck to add
 * @returns {Object} Updated PRISM
 */
export function addDeckToPrism(prism, deck) {
	return {
		...prism,
		decks: [...prism.decks, deck],
		updatedAt: new Date().toISOString(),
	};
}

/**
 * Remove a deck from a PRISM
 * @param {Object} prism - The PRISM object
 * @param {string} deckId - The ID of the deck to remove
 * @returns {Object} Updated PRISM
 */
export function removeDeckFromPrism(prism, deckId) {
	return {
		...prism,
		decks: prism.decks.filter((d) => d.id !== deckId),
		updatedAt: new Date().toISOString(),
	};
}

/**
 * Update a deck in a PRISM
 * @param {Object} prism - The PRISM object
 * @param {string} deckId - The ID of the deck to update
 * @param {Object} updates - The fields to update
 * @returns {Object} Updated PRISM
 */
export function updateDeckInPrism(prism, deckId, updates) {
	return {
		...prism,
		decks: prism.decks.map((d) => {
			if (d.id !== deckId) return d;
			return {
				...d,
				...updates,
				updatedAt: new Date().toISOString(),
			};
		}),
		updatedAt: new Date().toISOString(),
	};
}

/**
 * Calculate which cards were removed from a deck (old cards not in new list)
 * @param {Array} oldCards - Previous card list
 * @param {Array} newCards - New card list
 * @returns {Array} Array of removed card names
 */
export function calculateRemovedCards(oldCards, newCards) {
	const newByName = new Map(markingCards(newCards).map((c) => [normalizeCardName(c.name), c]));
	const removedCards = [];

	for (const card of markingCards(oldCards)) {
		const normalizedName = normalizeCardName(card.name);
		const newCard = newByName.get(normalizedName);
		const previousQuantity = card.quantity || 1;
		const newQuantity = newCard ? (newCard.quantity || 1) : 0;
		// A quantity decrease is a removal of copies; full removal is the
		// newQuantity === 0 special case (#151).
		if (newQuantity < previousQuantity) {
			removedCards.push({
				name: card.name,
				normalizedName,
				isBasicLand: card.isBasicLand,
				isCommander: !!card.isCommander,
				previousQuantity,
				newQuantity,
			});
		}
	}

	return removedCards;
}

/**
 * Whether a deck or split group already holds `name` (trimmed, case-insensitive).
 * Pass keys are `<card>|<name>`, so a deck and a group sharing a name would merge
 * their passes (#419). Every path that sets a name calls this.
 * @param {Object} prism
 * @param {string} name
 * @param {{ exceptDeckId?: string, exceptGroupId?: string }} [except]
 * @returns {boolean}
 */
export function isNameTaken(prism, name, { exceptDeckId, exceptGroupId } = {}) {
	const n = String(name).trim().toLowerCase();
	return (
		(prism.decks || []).some((d) => d.id !== exceptDeckId && d.name.trim().toLowerCase() === n) ||
		(prism.splitGroups || []).some((g) => g.id !== exceptGroupId && g.name.trim().toLowerCase() === n)
	);
}

export const nameTakenMessage = (name) => `A deck or group named "${name}" already exists.`;

// `<base> (N)` with the first N >= from that no deck or group holds.
function freeVariantName(prism, base, from = 1) {
	let n = from;
	while (isNameTaken(prism, `${base} (${n})`)) n++;
	return `${base} (${n})`;
}

/**
 * Update a split group's name and/or sideAColor in a PRISM
 * @param {Object} prism - The PRISM object
 * @param {string} groupId - The split group ID
 * @param {Object} updates - Fields to update (name, sideAColor)
 * @returns {Object} Updated PRISM
 */
export function updateSplitGroupInPrism(prism, groupId, updates) {
	const now = new Date().toISOString();
	return {
		...prism,
		splitGroups: (prism.splitGroups || []).map((g) => {
			if (g.id !== groupId) return g;
			return { ...g, ...updates, updatedAt: now };
		}),
		updatedAt: now,
	};
}

// ============================================================================
// Split Group Functions
// ============================================================================

/**
 * Create a new split group
 * @param {Object} params - Split group parameters
 * @returns {Object} A new split group object
 */
export function createSplitGroup({
	name,
	sideAPosition,
	sideAColor,
	splitStyle = 'stripes',
	id,
	createdAt,
	updatedAt,
}) {
	const now = new Date().toISOString();
	return {
		id: id || generateId(),
		name,
		sideAPosition,
		sideAColor: sideAColor.toUpperCase(),
		childDeckIds: [],
		splitStyle,
		createdAt: createdAt || now,
		updatedAt: updatedAt || now,
	};
}

/**
 * Split a standalone deck into N variants.
 * The original deck becomes the first child, and N-1 duplicates are created.
 * A split group is created to hold them all.
 * @param {Object} prism - The PRISM object
 * @param {string} deckId - The ID of the deck to split
 * @param {number} splitCount - Number of splits (2-8)
 * @returns {Object} Updated PRISM with split group and child decks
 */
export function splitDeck(prism, deckId, splitCount, splitStyle = 'stripes') {
	const deck = prism.decks.find((d) => d.id === deckId);
	if (!deck || deck.splitGroupId) return prism; // Can't split a deck that's already in a group

	if (splitStyle === 'dots' && splitCount > 2) {
		throw new Error('Dot groups support a maximum of 2 variants (one dot hole per card).');
	}

	// The original deck's position becomes the split group's Side A position
	const group = createSplitGroup({
		name: deck.name,
		sideAPosition: deck.stripePosition,
		sideAColor: deck.color,
		splitStyle,
	});

	const now = new Date().toISOString();
	const updatedDecks = [];
	const childDeckIds = [];

	const isDots = splitStyle === 'dots';

	for (const d of prism.decks) {
		if (d.id === deckId) {
			// Dot-style: variant decks have no slot of their own.
			// Stripes-style: each variant gets a Side B slot (assigned 48 → 25).
			const firstPosition = isDots
				? null
				: getNextVariantPosition({ ...prism, splitGroups: [...(prism.splitGroups || []), group] });
			if (!isDots && firstPosition === null) {
				throw new Error('All 48 slots are occupied.');
			}
			const firstChild = {
				...d,
				name: freeVariantName({
					decks: prism.decks.filter((x) => x.id !== deckId),
					splitGroups: [...(prism.splitGroups || []), group],
				}, d.name),
				stripePosition: isDots ? null : firstPosition,
				splitGroupId: group.id,
				updatedAt: now,
			};
			updatedDecks.push(firstChild);
			childDeckIds.push(firstChild.id);

			const otherDecks = prism.decks.filter((d) => d.id !== deckId);
			const tempPrism = {
				decks: [...otherDecks, ...updatedDecks],
				splitGroups: [...(prism.splitGroups || []), group],
			};

			for (let i = 2; i <= splitCount; i++) {
				let childPosition = null;
				if (!isDots) {
					childPosition = getNextVariantPosition(tempPrism);
					if (childPosition === null) {
						throw new Error('All 48 slots are occupied.');
					}
				}
				const childColor = getNextColor(tempPrism);
				const child = createDeck({
					name: freeVariantName(tempPrism, deck.name, i),
					bracket: deck.bracket,
					color: childColor,
					stripePosition: childPosition,
					splitGroupId: group.id,
					cards: deck.cards.map((c) => ({ ...c })),
				});
				updatedDecks.push(child);
				childDeckIds.push(child.id);
				tempPrism.decks.push(child);
			}
		} else {
			updatedDecks.push(d);
		}
	}

	group.childDeckIds = childDeckIds;
	group.updatedAt = now;

	return {
		...prism,
		decks: updatedDecks,
		splitGroups: [...(prism.splitGroups || []), group],
		updatedAt: now,
	};
}

/**
 * Split a standalone deck into a Base list and Cartridges (#644): the deck and
 * its link become the Base list, and every Cartridge starts with nothing added.
 * @param {Object} prism - The PRISM object
 * @param {string} deckId - The ID of the deck to split
 * @param {number} count - Number of Cartridges (2-8)
 * @returns {Object} Updated PRISM
 */
export function splitIntoCartridges(prism, deckId, count) {
	const next = splitDeck(prism, deckId, count);
	if (next === prism) return prism;
	const { splitGroupId } = next.decks.find((d) => d.id === deckId);
	return useBaseList(next, splitGroupId, prism.decks.find((d) => d.id === deckId).sourceUrl);
}

/** Whether a split group takes no more variants: 2 with dots, 8 with a Base list (#644). */
export const isGroupFull = (group) =>
	group.childDeckIds.length >= (group.splitStyle === 'dots' ? 2 : group.baseList ? MAX_CARTRIDGES : Infinity);

/**
 * Add a new split to an existing split group. In a group with a Base list it
 * is a Cartridge that adds nothing yet; else a copy of the first variant.
 * @param {Object} prism - The PRISM object
 * @param {string} groupId - The split group ID
 * @returns {Object} Updated PRISM with the new split child added
 */
export function addSplitToGroup(prism, groupId) {
	const group = (prism.splitGroups || []).find((g) => g.id === groupId);
	if (!group) return prism;

	if (isGroupFull(group)) {
		throw new Error(group.splitStyle === 'dots'
			? 'Dot groups support a maximum of 2 variants (one dot hole per card).'
			: TOO_MANY_CARTRIDGES);
	}

	// Find an existing child to copy from (use the first one)
	const templateDeck = prism.decks.find((d) => d.id === group.childDeckIds[0]);
	if (!templateDeck) return prism;

	const now = new Date().toISOString();
	const isDots = (group.splitStyle || 'stripes') === 'dots';
	let childPosition = null;
	if (!isDots) {
		childPosition = getNextVariantPosition(prism);
		if (childPosition === null) {
			throw new Error('All 48 slots are occupied.');
		}
	}
	const childColor = getNextColor(prism);
	// Number the new variant past the highest existing "(N)" suffix, not by
	// child count — after removing a middle variant, count+1 would collide
	// with a surviving sibling's name (and its Name|DeckName done-keys).
	const existingNumbers = group.childDeckIds
		.map((id) => prism.decks.find((d) => d.id === id))
		.map((d) => {
			const m = d?.name?.match(/\((\d+)\)\s*$/);
			return m ? parseInt(m[1], 10) : 0;
		});
	const splitNumber = Math.max(group.childDeckIds.length, ...existingNumbers) + 1;

	const newChild = createDeck({
		name: freeVariantName(prism, group.name, splitNumber),
		bracket: templateDeck.bracket,
		color: childColor,
		stripePosition: childPosition,
		splitGroupId: group.id,
		cards: group.baseList
			? fullCards(group.baseList.cards, [], templateDeck.cards)
			: templateDeck.cards.map((c) => ({ ...c })),
	});

	const updatedGroups = prism.splitGroups.map((g) => {
		if (g.id !== groupId) return g;
		return {
			...g,
			childDeckIds: [...g.childDeckIds, newChild.id],
			updatedAt: now,
		};
	});

	return {
		...prism,
		decks: [...prism.decks, newChild],
		splitGroups: updatedGroups,
		updatedAt: now,
	};
}

/**
 * Unsplit a split group — merge back into a single standalone deck.
 * Uses the first child's card list and the group's Side A position/color.
 * @param {Object} prism - The PRISM object
 * @param {string} groupId - The split group ID
 * @param {string} [now] - Stamp for the kept deck and the PRISM
 * @returns {Object} Updated PRISM with the group removed and a standalone deck restored
 */
export function unsplitGroup(prism, groupId, now = new Date().toISOString()) {
	const group = (prism.splitGroups || []).find((g) => g.id === groupId);
	if (!group) return prism;

	const childIds = new Set(group.childDeckIds);

	// Convert first child back to standalone at the group's Side A position
	const updatedDecks = prism.decks
		.filter((d) => !childIds.has(d.id) || d.id === group.childDeckIds[0])
		.map((d) => {
			if (d.id !== group.childDeckIds[0]) return d;
			return {
				...d,
				name: group.name,
				stripePosition: group.sideAPosition,
				color: group.sideAColor,
				splitGroupId: null,
				// A cartridge's link holds only its own cards: a refresh would lose the rest (#644).
				...(group.baseList ? { sourceUrl: null } : {}),
				updatedAt: now,
			};
		});

	return {
		...prism,
		decks: updatedDecks,
		splitGroups: prism.splitGroups.filter((g) => g.id !== groupId),
		updatedAt: now,
	};
}

/**
 * Remove a single split child from a group.
 * If only 1 child remains, auto-unsplit the group.
 * @param {Object} prism - The PRISM object
 * @param {string} deckId - The child deck ID to remove
 * @returns {Object} Updated PRISM
 */
export function removeSplitChild(prism, deckId) {
	const deck = prism.decks.find((d) => d.id === deckId);
	if (!deck || !deck.splitGroupId) {
		// Not a split child, use normal remove
		return removeDeckFromPrism(prism, deckId);
	}

	const group = (prism.splitGroups || []).find(
		(g) => g.id === deck.splitGroupId,
	);
	if (!group) return removeDeckFromPrism(prism, deckId);

	const remainingChildIds = group.childDeckIds.filter((id) => id !== deckId);

	// If only 1 child would remain, auto-unsplit
	if (remainingChildIds.length === 1) {
		// First remove the deck, then unsplit
		const withoutDeck = {
			...prism,
			decks: prism.decks.filter((d) => d.id !== deckId),
			splitGroups: prism.splitGroups.map((g) => {
				if (g.id !== group.id) return g;
				return {
					...g,
					childDeckIds: remainingChildIds,
					updatedAt: new Date().toISOString(),
				};
			}),
		};
		return unsplitGroup(withoutDeck, group.id);
	}

	// Multiple children remain — just remove this one
	return {
		...prism,
		decks: prism.decks.filter((d) => d.id !== deckId),
		splitGroups: prism.splitGroups.map((g) => {
			if (g.id !== group.id) return g;
			return {
				...g,
				childDeckIds: remainingChildIds,
				updatedAt: new Date().toISOString(),
			};
		}),
		updatedAt: new Date().toISOString(),
	};
}

/**
 * Get the side label for a stripe position
 * @param {number} position - The stripe position
 * @returns {string} 'A' or 'B'
 */
export function getPositionSide(position) {
	return position <= 24 ? "A" : "B";
}

/**
 * Format a slot label with side information
 * @param {number} position - The stripe position
 * @param {string} side - Optional explicit side ('a' or 'b')
 * @returns {string} Formatted label like "Side A - Slot 3"
 */
export function formatSlotLabel(position, side) {
	const sideLabel = side ? side.toUpperCase() : getPositionSide(position);
	// Callers put this in markup unescaped, and a stored slot can be any value.
	return `Side ${sideLabel} - Slot ${Number.isInteger(position) ? position : '?'}`;
}
