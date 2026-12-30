/**
 * Deck list rendering, edit/delete/split handlers, removed cards, mark toggle.
 */

import { state } from "../core/state.js";
import { showError, showSuccess } from "../core/notifications.js";
import { escapeHtml, debugLog, markSingleBatchDone, clickItemsOnKeyboardSelect } from "../core/utils.js";
import { parseDecklist, validateDecklist, cardsToDecklistText, markingCards, cardRowKey, normalizeCardName } from "../modules/parser.js";
import {
  processCards,
  commanderNames,
  isConstructedDeck,
  removeDeckFromPrism,
  getColorName,
  calculateRemovedCards,
  splitDeck,
  splitIntoCartridges,
  addSplitToGroup,
  removeSplitChild,
  formatSlotLabel,
  createPrism,
  isDotVariant,
  isGroupFull,
  isNameTaken,
  nameTakenMessage,
  updateSplitGroupInPrism,
  applyCommanderFallback,
} from "../modules/processor.js";
import {
  childMarkCopies,
  trackRemovedCard,
  markTallies,
  unmarkCardsWithNewStripes as unmarkCardsWithNewStripesIn,
  clearReturnedRemovals,
  removalMark,
  getRemovalStripePosition,
  trackStaleMarks,
  trackStalePoolMarks,
  trackStaleProxyMarks,
  trackDeckRemoval,
  unsplitWithRemovals,
  keepSeparateSleeves,
  listedRemovals,
  watchListedRemovals,
  clearRemoval,
  removalKey,
} from "../modules/swap.js";
import { baseListOf, bothLists, fullCards, makeBaseList, ownCards, stopBaseList, useBaseList } from "../modules/base-list.js";
import { savePrism, setCurrentPrism, getPrism, stampPlayer } from "../modules/storage.js";
import { keepPrintings } from "../modules/printings.js";
import { startListEdit, listBeforeEdit, finishListEdit } from "../modules/list-edits.js";
import { fitLandPlans, planChangeNote } from "../modules/land-plan.js";
import { trackEvent } from "../modules/supabase-client.js";
import { openMembershipDrawer } from "../modules/membership.js";
import { baseListCopy, cartridgeCopy } from "../modules/deck-export.js";
import { openDeckExportDialog } from "../modules/deck-export-panel.js";
import { openDeckHistoryDialog } from "./deck-history-dialog.js";
import { deckSourceSite } from "../modules/deck-source.js";
import { canonicalizeCards, fetchCard } from "../modules/scryfall.js";
import { fullNamesFor, renameCards } from "../modules/card-names.js";
import {
  initColorSwatches,
  resetDeckForm,
  syncCommanderFieldsFromText,
  applyCommanderFieldsToText,
  commanderRefs,
  setDeckFormMode,
  closeDeckDialog,
  currentFormSession,
  updateColorSwatchSelection,
  checkColorWarning,
  showParseErrors,
  showDeckFields,
  isConstructedForm,
  formKeepsSideboard,
  rememberOpenedValues,
  pendingSlotMove,
  skippedLinesNote,
} from "./deck-form.js";
import { renderAll } from "./init.js";
import { openStripeReorderDialog, openGroupReorderDialog, applySlotMove } from "./stripe-reorder-dialog.js";
import { toggleWhatIfAnalysis } from "./analysis.js";
import { renderResults, updateRemovedFilterBadge, updateMarkedProgress } from "./results.js";

// ============================================================================
// Mark tally helpers (for marked cards regression fix)
// ============================================================================

export function getMarkTallies() {
  return markTallies(state.currentPrism);
}

// True if the two card lists differ in membership or quantity (order-insensitive).
function cardListChanged(oldCards, newCards) {
  if (oldCards.length !== newCards.length) return true;
  const toMap = (cards) => {
    const m = new Map();
    for (const c of cards) m.set(cardRowKey(c), c.quantity);
    return m;
  };
  const oldMap = toMap(oldCards);
  const newMap = toMap(newCards);
  if (oldMap.size !== newMap.size) return true;
  for (const [name, qty] of newMap) {
    if (oldMap.get(name) !== qty) return true;
  }
  return false;
}

export function unmarkCardsWithNewStripes(before, stillPainted) {
  return unmarkCardsWithNewStripesIn(state.currentPrism, before, stillPainted);
}

// ============================================================================
// Mark toggle
// ============================================================================

export function setCardMarked(cardKey, marked) {
  setCardsMarked([cardKey], marked);
}

/**
 * Mark or clear several row keys (plain, `|#b|` batch or pass keys) with one
 * tombstone write and one save. The per-row checkbox, SCRY-Mode and the bulk
 * actions all come through here, so every path writes the same keys.
 */
export function setCardsMarked(cardKeys, marked) {
  const prism = state.currentPrism;
  if (!prism || !cardKeys?.some(Boolean)) return;
  if (!prism.markedCards) prism.markedCards = [];

  let newlyMarked = false;
  for (const cardKey of cardKeys) {
    if (!cardKey) continue;
    const single = state.processedCards?.find((c) => c.name === cardKey && c.batches?.length === 1);
    const keys = single ? [cardKey, single.batches[0].key] : [cardKey];
    if (marked) {
      if (!prism.markedCards.includes(cardKey)) newlyMarked = true;
      if (single) {
        const done = markSingleBatchDone(prism.markedCards, cardKey, single.batches[0].key);
        prism.markedCards = done.markedCards;
      } else if (!prism.markedCards.includes(cardKey)) {
        prism.markedCards.push(cardKey);
      }
    } else {
      prism.markedCards = prism.markedCards.filter((c) => !keys.includes(c));
    }
  }
  // GA-only funnel step (visit → deck → first mark → export); too chatty
  // for app_logs rows. Once per action, so a bulk mark is one event.
  if (newlyMarked) trackEvent('card_marked');

  const now = new Date().toISOString();
  prism.updatedAt = now;
  prism.markedCardsUpdatedAt = now;
  savePrism(prism);
}

export function handleMarkToggle(event) {
  // Delegated from the results tbody, so `currentTarget` is the tbody itself —
  // the checkbox has to come off the event target.
  const checkbox = event.target.closest(".mark-checkbox");
  const row = checkbox?.closest("tr");
  const cardKey = row?.dataset?.cardKey;

  if (!checkbox || !cardKey || !state.currentPrism) {
    console.warn("Mark toggle failed:", {
      cardKey,
      hasPrism: !!state.currentPrism,
    });
    return;
  }

  const isChecked = checkbox.checked;

  if (isChecked) {
    row.classList.add("marked-row");
  } else {
    row.classList.remove("marked-row");
  }

  setCardMarked(cardKey, isChecked);

  // Full re-render when: undone filter active (marked row must disappear) OR
  // sort is by "marked" column (row order needs to update) OR a batch sub-row
  // toggled (the derived parent roll-up checkbox must update).
  if (state.elements.undoneFilter?.checked || state.sortState?.column === 'marked' || row.classList.contains('batch-subrow')) {
    renderResults({ preserveRows: true });
  } else {
    updateMarkedProgress();
  }

  debugLog(
    "Card marked:",
    cardKey,
    "checked:",
    isChecked,
    "total marked:",
    state.currentPrism.markedCards.length,
  );
}

// ============================================================================
// Removed cards
// ============================================================================

export function handleClearRemoved(cardName, key) {
  if (!state.currentPrism || !state.currentPrism.removedCards) return;

  for (const [rc, copies] of listedRemovals(state.currentPrism)) {
    if (removalKey(rc) === key) clearRemoval(state.currentPrism, rc, copies); // close, never drop (#501)
  }

  state.currentPrism.updatedAt = new Date().toISOString();
  savePrism(state.currentPrism);

  updateRemovedFilterBadge();
  renderResults({ preserveRows: true });
  showSuccess(`Cleared "${cardName}" from Marks to Clear.`);
}

/**
 * Open the confirm dialog for clearing every stale mark. Each row is paint
 * still on a sleeve, and the list cannot be rebuilt once dropped, so the bulk
 * path is gated the same way deck deletion is.
 */
export function handleClearAllRemovedClick() {
  const count = listedRemovals(state.currentPrism).size;
  if (!count) return;

  const { clearAllRemovedDialog, clearAllRemovedCount } = state.elements;
  if (!clearAllRemovedDialog) {
    // No dialog on this page — fall back to acting directly rather than
    // leaving the button dead.
    handleClearAllRemoved();
    return;
  }
  if (clearAllRemovedCount) {
    clearAllRemovedCount.textContent = `${count} ${count === 1 ? 'mark' : 'marks'}`;
  }
  clearAllRemovedDialog.setAttribute('open', '');
}

export function handleClearAllRemoved() {
  const listed = listedRemovals(state.currentPrism);
  const count = listed.size;
  if (!count) return;

  listed.forEach((copies, rc) => clearRemoval(state.currentPrism, rc, copies)); // close, never drop (#501)
  state.currentPrism.updatedAt = new Date().toISOString();
  savePrism(state.currentPrism);

  state.elements.clearAllRemovedDialog?.removeAttribute('open');
  updateRemovedFilterBadge();
  renderResults();
  showSuccess(`Cleared ${count} ${count === 1 ? 'mark' : 'marks'} from Marks to Clear.`);
}

// ============================================================================
// Edit / Delete / Split handlers
// ============================================================================

export function handleDeleteClick(deckId) {
  const deck = state.currentPrism.decks.find((d) => d.id === deckId);
  if (!deck) return;

  state.deckToDelete = deckId;
  state.elements.deleteDeckName.textContent = deck.name;
  state.elements.deleteDialog.setAttribute('open', '');
}

export function handleEditClick(deckId) {
  const deck = state.currentPrism.decks.find((d) => d.id === deckId);
  if (!deck) return;

  // Edit mode on the one deck form (#450): clears both pending sourceUrls
  setDeckFormMode("edit", deckId);
  resetDeckForm();

  if (state.elements.deckName) state.elements.deckName.value = deck.name;
  if (state.elements.deckBracket)
    state.elements.deckBracket.value = String(deck.bracket);
  if (state.elements.deckColor) state.elements.deckColor.value = deck.color;
  updateColorSwatchSelection();
  checkColorWarning();

  const baseList = baseListOf(state.currentPrism, deck);
  // Not stored (#29): a deck with no commander opens as Constructed
  openListForm(baseList ? ownCards(deck.cards, baseList.cards) : deck.cards,
    isConstructedDeck(deck) ? "constructed" : "commander", deck.cardsUpdatedAt || deck.createdAt);
}

/** The deck form with only a Base list's commander, list and link (#644). */
export function handleEditBaseClick(groupId) {
  const baseList = state.currentPrism.splitGroups.find((g) => g.id === groupId)?.baseList;
  if (!baseList) return;
  setDeckFormMode("base", groupId);
  resetDeckForm();
  openListForm(baseList.cards, "commander", baseList.updatedAt);
}

// Fills the Edit form's list with `cards`, last changed at `ts`, and opens it.
function openListForm(cards, format, ts) {
  if (state.elements.deckList) {
    // Sections carry the commander flags through the textarea round-trip (#147).
    // Printings stay out: one in the box is one the source gave (#624).
    state.elements.deckList.value = cardsToDecklistText(cards.map((c) => ({ ...c, printing: undefined })));
  }
  showDeckFields(format);
  syncCommanderFieldsFromText(commanderRefs());

  if (state.elements.deckListUpdated) {
    state.elements.deckListUpdated.textContent = ts
      ? `Deck list last edited: ${new Date(ts).toLocaleString("en-US", {
          dateStyle: "medium",
          timeStyle: "short",
        })}`
      : "";
  }

  rememberOpenedValues();
  state.elements.deckDialog?.setAttribute('open', '');
}

export async function handleEditConfirm() {
  if (!state.deckToEdit) return;

  const deck = state.currentPrism.decks.find((d) => d.id === state.deckToEdit);
  if (!deck) return;
  // A Cartridge's form holds only its own cards, maybe none (#644)
  const isCartridge = !!baseListOf(state.currentPrism, deck);

  // Fields → text once at save entry (idempotent) — see handleDeckSubmit
  applyCommanderFieldsToText(commanderRefs());

  const name = (state.elements.deckName?.value || "").trim();
  const commander = (state.elements.deckCommander?.value || "").trim();
  const constructed = isConstructedForm();
  const bracket = constructed ? "2" : state.elements.deckBracket?.value || "2";
  const color = state.elements.deckColor?.value || deck.color;
  const decklistText = state.elements.deckList?.value || "";

  if (!name) {
    showError("Please enter a deck name.");
    return;
  }
  if (!commander && !constructed && !isCartridge) {
    showError("Please enter a commander name.");
    return;
  }
  if (!decklistText.trim() && !isCartridge) {
    showError("Please paste a decklist.");
    return;
  }

  if (isNameTaken(state.currentPrism, name, { exceptDeckId: state.deckToEdit })) {
    showError(nameTakenMessage(name));
    return;
  }

  const parseResult = parseFormList(decklistText);
  // Cancel during the Scryfall wait still saves this edit, but must not touch
  // the next form session (its source URL or its open dialog).
  const session = currentFormSession();
  const editSourceUrl = state.editSourceUrl;
  const slotMove = pendingSlotMove();
  const editKind = state.editImported ? 'import' : 'edit';

  const fullNames = await canonicalizeForSave(parseResult.cards);
  if (decklistText.trim() && !validateAndShowErrors(parseResult)) return;

  const baseList = baseListOf(state.currentPrism, deck);
  if (!!baseList !== isCartridge) { // changed during the wait: the form held the other kind of list
    showError("This deck's group changed while saving. Open the deck and try again.");
    return;
  }
  const newCards = () => (baseList ? fullCards(baseList.cards, parseResult.cards) : parseResult.cards);

  const cardsChanged = cardListChanged(deck.cards, newCards());
  const listBefore = deck.cards;
  const plansBefore = state.currentPrism.landPlans; // startListEdit can put one back (#625)
  // Cards an earlier edit changed and nobody touched since count from before it (#565)
  startListEdit(state.currentPrism, deck);
  // After that, which goes by the names the earlier edit found (#598)
  renameCards(state.currentPrism, fullNames);
  const beforeEdit = listBeforeEdit(state.currentPrism, deck);

  const now = new Date().toISOString();
  const { removedCount, note } = saveLists([{
    deck,
    cards: newCards(),
    // listBefore too: a printing picked since a rewound row was remembered (#624)
    printingsFrom: [...listBefore, ...deck.cards],
    fields: {
      name,
      bracket: parseInt(bracket, 10),
      color,
      // A URL re-import repoints the source; a manual edit keeps it (#377)
      ...(editSourceUrl && { sourceUrl: editSourceUrl }),
      updatedAt: now,
      ...(cardsChanged && { cardsUpdatedAt: now }),
    },
  }], { now, kind: editKind, plansBefore, slotMove });
  finishListEdit(state.currentPrism, deck, beforeEdit);
  closeSavedForm(session);

  renderAll();

  let message = `Updated "${name}" with ${parseResult.uniqueCards} card${parseResult.uniqueCards === 1 ? "" : "s"}${baseList ? " in its cartridge" : ""}.`;
  if (removedCount > 0)
    message += ` ${removedCount} card${removedCount > 1 ? "s" : ""} marked for removal.`;
  message += note + (baseList ? bothListsNote(bothLists(baseList.cards, parseResult.cards)) : "") + skippedLinesNote(parseResult.errors);
  showSuccess(message);
}

/** Save a group's Base list, and with it every deck in the group (#644). */
export async function handleBaseEditConfirm() {
  const groupId = state.baseToEdit;
  if (!groupId) return;

  applyCommanderFieldsToText(commanderRefs());
  const decklistText = state.elements.deckList?.value || "";
  if (!decklistText.trim()) {
    showError("Please paste a decklist.");
    return;
  }

  const parseResult = parseFormList(decklistText);
  const { cards } = parseResult;
  const session = currentFormSession();
  const { editSourceUrl } = state;
  const kind = state.editImported ? 'import' : 'edit';

  const fullNames = await canonicalizeForSave(cards);
  if (!validateAndShowErrors(parseResult)) return;

  const prism = state.currentPrism;
  const group = prism.splitGroups.find((g) => g.id === groupId);
  if (!group?.baseList) { // Stop, Merge or a delete during the wait
    showError("This group no longer has a Base list.");
    return;
  }
  renameCards(prism, fullNames);

  const now = new Date().toISOString();
  const old = group.baseList;
  const both = [];
  const decks = prism.decks.filter((d) => d.splitGroupId === groupId);
  // The group, its Base list and every deck built on it carry one time: a merge
  // reads by it. Past each version here and in storage, or the save would date them apart.
  const at = [prism, getPrism(prism.id)]
    .flatMap((p) => [...(p?.decks || []).filter((d) => d.splitGroupId === groupId), ...(p?.splitGroups || []).filter((g) => g.id === groupId)])
    .reduce((time, { updatedAt }) => (updatedAt ? stampPlayer(time, updatedAt) : time), now);
  const lists = decks.map((deck) => {
    // Without the deck's printings, which would read as ones this list gave (#624)
    const own = ownCards(deck.cards, old.cards).map((c) => ({ ...c, printing: undefined }));
    both.push(...bothLists(cards, own));
    const full = fullCards(cards, own);
    return {
      deck,
      cards: full,
      printingsFrom: deck.cards,
      fields: { updatedAt: at, ...(cardListChanged(deck.cards, full) && { cardsUpdatedAt: now }) },
    };
  });
  group.baseList = makeBaseList(cards, editSourceUrl || old.sourceUrl, at);
  group.updatedAt = at;

  const listed = new Set([...listedRemovals(prism).keys()].map(removalKey));
  const { note } = saveLists(lists, { now, kind, plansBefore: prism.landPlans });
  // By card, and any mark: a card cut from every deck leaves the group's stripe
  const removedCount = new Set([...listedRemovals(prism).keys()].filter((rc) => !listed.has(removalKey(rc)))
    .map((rc) => normalizeCardName(rc.cardName))).size;
  closeSavedForm(session);

  renderAll();

  showSuccess(`Updated the Base list with ${getDeckCardCount(group.baseList).count} cards, in ${lists.length} decks.${
    removedCount > 0 ? ` ${removedCount} card${removedCount > 1 ? "s have" : " has"} marks to clear.` : ""
  }${note}${bothListsNote(both)}${skippedLinesNote(parseResult.errors)}`);
}

// The form's list as cards, with the Sideboard only when it is kept.
function parseFormList(text) {
  return parseDecklist(text, { keepSideboard: formKeepsSideboard(parseDecklist(text).cards) });
}

// Rewrites `cards` to their Scryfall names, with the save button's spinner on, and
// returns the renames for the cards the PRISM already holds (#598).
async function canonicalizeForSave(cards) {
  // Spinner for the Scryfall round-trip — the only network-bound wait here.
  const saveBtn = state.elements.btnSubmitDeck;
  saveBtn?.setAttribute("loading", "");
  try {
    await canonicalizeCards(cards);
    return await fullNamesFor(state.currentPrism, cards);
  } catch (err) {
    console.warn("Card canonicalization failed, using raw names:", err.message);
    return new Map();
  } finally {
    saveBtn?.removeAttribute("loading");
  }
}

// Shows the lines that couldn't be read and what is wrong; false when the list can't be saved.
function validateAndShowErrors(parseResult) {
  const validation = validateDecklist(parseResult);
  if (parseResult.errors.length > 0) showParseErrors(parseResult.errors);
  if (!validation.isValid) showError(validation.messages.join(" "));
  return validation.isValid;
}

function closeSavedForm(session) {
  if (session === currentFormSession()) closeDeckDialog();
}

// For a save's message, from unmarkCardsWithNewStripes' keys: one card can lose several.
function uncheckedNote(unmarkedKeys) {
  const count = new Set(unmarkedKeys.map((key) => key.split("|")[0])).size;
  return count ? ` ${count} card${count > 1 ? "s" : ""} unchecked (new marks needed).` : "";
}

// #644: a pasted full deck puts most of the Base list in both, so not every name
function bothListsNote(names) {
  const unique = [...new Set(names)];
  if (!unique.length) return "";
  const shown = unique.length > 5 ? [...unique.slice(0, 4), `${unique.length - 4} more`] : unique;
  return ` In both the Base list and a cartridge, so the copies add up: ${new Intl.ListFormat('en').format(shown)}.`;
}

/**
 * Gives decks their new lists and saves once, with the marks accounting: ticks,
 * Marks to Clear, Separate sleeves, printings and Land plans.
 * @param {Array<{deck, cards, printingsFrom, fields}>} lists - one deck, or every
 *   deck of an edited Base list (#644). `fields`: what else to set on the deck.
 * @param {{ now, kind, plansBefore, slotMove? }} options - slotMove: the one deck's
 * @returns {{ removedCount: number, note: string }} note: for the save's message
 */
function saveLists(lists, { now, kind, plansBefore, slotMove }) {
  const beforeTallies = getMarkTallies();
  const beforeCards = processCards(state.currentPrism);
  const countAutoCleared = watchListedRemovals(state.currentPrism);

  if (!state.currentPrism.removedCards) state.currentPrism.removedCards = [];

  let removedCount = 0;
  for (const { deck, cards } of lists) {
    for (const removedCard of calculateRemovedCards(deck.cards, cards)) {
      // Copies cut from every variant at once: only those with a deck's own mark (copies
      // it alone runs more of, or in a Separate sleeve) leave it behind.
      const previousQuantity = lists.length > 1
        ? Math.min(removedCard.previousQuantity, childMarkCopies(beforeCards.find((c) => c.normalizedName === removedCard.normalizedName), deck.id))
        : removedCard.previousQuantity;
      if (removedCard.newQuantity >= previousQuantity) continue;
      const mark = removalMark(state.currentPrism, beforeCards, deck, removedCard.name, previousQuantity, removedCard.newQuantity);
      if (!mark) continue;
      const isNew = trackRemovedCard(state.currentPrism, {
        cardName: removedCard.name,
        deckId: deck.id,
        ...mark,
        removedAt: now,
        previousQuantity,
        isCommander: removedCard.isCommander,
        newQuantity: removedCard.newQuantity,
      }, beforeCards);
      if (isNew) removedCount++;
    }
  }

  // The deck moves in this save: a card coming back needs its mark at the new
  // slot, so its rows at the old one must not count as painted again below. Nor
  // must another dot variant's row for a card leaving this one: its dot moves too (#617).
  // Nor this variant's own for a card leaving it for good (#626); a partial cut
  // stays in, or trackStaleMarks writes a second row for the same mark.
  const oldSlotRows = new Set();
  if (slotMove) {
    const [{ deck, cards }] = lists;
    const removedFromDeck = calculateRemovedCards(deck.cards, cards);
    const slot = getRemovalStripePosition(state.currentPrism, deck);
    const addedNames = new Set(calculateRemovedCards(cards, deck.cards).map((c) => c.normalizedName));
    const removedNames = new Set(removedFromDeck.map((c) => c.normalizedName));
    const dotGroup = state.currentPrism.splitGroups?.find((g) => g.id === slotMove.groupId);
    const otherVariants = (dotGroup?.childDeckIds || []).filter((id) => id !== deck.id);
    const goneNames = new Set(dotGroup?.splitStyle === "dots" ? removedFromDeck.filter((c) => !c.newQuantity).map((c) => c.normalizedName) : []);
    for (const rc of state.currentPrism.removedCards) {
      if (rc.stripePosition !== slot) continue;
      const cardName = normalizeCardName(rc.cardName);
      const own = rc.deckId === deck.id || rc.deckId === deck.splitGroupId;
      // Not the group's stripe row for goneNames: trackStaleParentStripes would list it twice.
      if ((own && addedNames.has(cardName))
        || (rc.deckId === deck.id && goneNames.has(cardName))
        || (otherVariants.includes(rc.deckId) && removedNames.has(cardName))) oldSlotRows.add(rc);
    }
    state.currentPrism.removedCards = state.currentPrism.removedCards.filter((rc) => !oldSlotRows.has(rc));
  }

  for (const { deck, cards, printingsFrom, fields } of lists) {
    keepSeparateSleeves(deck.cards, cards);
    keepPrintings(printingsFrom, cards);
    Object.assign(deck, fields, { cards });
  }

  // A card back in this deck whose stale mark is still on the sleeve keeps
  // its done state (#307).
  const stillPainted = lists.flatMap(({ deck }) => clearReturnedRemovals(state.currentPrism, deck, now));
  const stalePainted = trackStaleMarks(state.currentPrism, beforeCards, now);
  const unmarkedKeys = unmarkCardsWithNewStripes(beforeTallies, [...stillPainted, ...stalePainted]);

  state.currentPrism.updatedAt = now;
  // Moved last: the Marks to Clear rows above must name the slot that is painted now
  state.currentPrism.removedCards.push(...oldSlotRows);
  const slotMessage = slotMove ? ` ${applySlotMove(slotMove)}.` : "";
  const autoClearedCount = countAutoCleared(state.currentPrism);
  const changedPlans = fitLandPlans(state.currentPrism, plansBefore);
  savePrism(state.currentPrism, kind);

  let note = uncheckedNote(unmarkedKeys);
  if (autoClearedCount > 0)
    note += ` ${autoClearedCount} card${autoClearedCount > 1 ? "s" : ""} auto-cleared from Marks to Clear.`;
  return { removedCount, note: note + slotMessage + planChangeNote(changedPlans) };
}

export function handleDeleteConfirm() {
  if (!state.deckToDelete) return;

  const deck = state.currentPrism.decks.find(
    (d) => d.id === state.deckToDelete,
  );
  if (!deck) return;

  const now = new Date().toISOString();
  const beforeCards = processCards(state.currentPrism);
  const removedCount = trackDeckRemoval(state.currentPrism, deck, beforeCards, now);

  const deckName = deck.name;
  const isSplitChild = !!deck.splitGroupId;
  if (isSplitChild) {
    state.currentPrism = removeSplitChild(
      state.currentPrism,
      state.deckToDelete,
    );
    // Cards the remaining variants now all share leave child marks painted (#428).
    trackStaleMarks(state.currentPrism, beforeCards, now);
  } else {
    state.currentPrism = removeDeckFromPrism(
      state.currentPrism,
      state.deckToDelete,
    );
    // A pool batch the deck leaves core keeps its painted Pool mark (#548).
    trackStalePoolMarks(state.currentPrism, beforeCards, now);
    trackStaleProxyMarks(state.currentPrism, now); // copies gone take their proxies' marks (#549)
  }
  const changedPlans = fitLandPlans(state.currentPrism);
  savePrism(state.currentPrism);

  // Drop the deleted deck from the Results deck filter — a stale ID there
  // matches no stripes and silently empties the whole table.
  state.selectedDeckIds.delete(state.deckToDelete);

  state.deckToDelete = null;
  state.elements.deleteDialog.removeAttribute('open');

  renderAll();

  if (removedCount > 0 || changedPlans.length) {
    const removal = removedCount > 0 ? ` ${removedCount} card${removedCount > 1 ? "s" : ""} marked for removal.` : "";
    showSuccess(`Deleted "${deckName}".${removal}${planChangeNote(changedPlans)}`);
  }
}

export function handleSplitClick(deckId) {
  const deck = state.currentPrism.decks.find((d) => d.id === deckId);
  if (!deck) return;

  state.elements.splitDeckId.value = deckId;
  state.elements.splitDeckName.textContent = deck.name;
  state.elements.splitCount.value = "2";
  if (state.elements.splitStyle) {
    state.elements.splitStyle.value = "stripes";
  }
  if (state.elements.splitCount) {
    state.elements.splitCount.setAttribute('max', '8');
  }
  state.elements.splitDialog.setAttribute('open', '');
}

export function handleSplitConfirm() {
  const deckId = state.elements.splitDeckId.value;
  const count = parseInt(state.elements.splitCount.value) || 2;

  const splitStyle = state.elements.splitStyle?.value || 'stripes';
  const maxCount = splitStyle === 'dots' ? 2 : 8;

  if (count < 2 || count > maxCount) {
    showError(splitStyle === 'dots'
      ? "Dot groups support a maximum of 2 variants (one dot hole per card)."
      : "Split count must be between 2 and 8.");
    return;
  }
  let updatedPrism;
  try {
    updatedPrism = splitStyle === 'base'
      ? splitIntoCartridges(state.currentPrism, deckId, count)
      : splitDeck(state.currentPrism, deckId, count, splitStyle);
  } catch (err) {
    showError(err.message);
    return;
  }
  state.currentPrism = updatedPrism;
  savePrism(state.currentPrism);

  state.elements.splitDialog.removeAttribute('open');
  renderAll();
  showSuccess(splitStyle === 'base' ? `Split into a Base list and ${count} cartridges.` : `Split into ${count} variants.`);
}

export function handleAddSplit(groupId) {
  const beforeTallies = getMarkTallies();
  let updatedPrism;
  try {
    updatedPrism = addSplitToGroup(state.currentPrism, groupId);
  } catch (err) {
    showError(err.message);
    return;
  }
  state.currentPrism = updatedPrism;
  // A card every other variant runs and this one lacks now needs their child marks.
  const unmarkedKeys = unmarkCardsWithNewStripes(beforeTallies);
  savePrism(state.currentPrism);
  renderAll();

  const group = state.currentPrism.splitGroups.find((g) => g.id === groupId);
  if (group)
    showSuccess(
      `Added variant ${group.childDeckIds.length} to "${group.name}".${uncheckedNote(unmarkedKeys)}`,
    );
}

export function handleUnsplit(groupId) {
  const group = state.currentPrism.splitGroups.find((g) => g.id === groupId);
  if (!group) return;

  const groupName = group.name;
  state.currentPrism = unsplitWithRemovals(state.currentPrism, groupId);
  const changedPlans = fitLandPlans(state.currentPrism);
  savePrism(state.currentPrism);
  renderAll();
  showSuccess(`Merged "${groupName}" back into a single deck.${planChangeNote(changedPlans)}`);
}

const sourceLinks = (groupId) => state.currentPrism.decks.filter((d) => d.splitGroupId === groupId && d.sourceUrl).length;

/** Turn a stripes group into a Base list and cartridges: no deck, tick or slot changes. */
export function handleUseBaseList(groupId) {
  const linked = sourceLinks(groupId);
  try {
    state.currentPrism = useBaseList(state.currentPrism, groupId);
  } catch (err) {
    showError(err.message);
    return;
  }
  savePrism(state.currentPrism);
  renderAll();
  const group = state.currentPrism.splitGroups.find((g) => g.id === groupId);
  showSuccess(`"${group.name}" now has a Base list of ${getDeckCardCount(group.baseList).count} cards.${linked ? " Its variants' source links were cleared, because they hold full decks." : ""}`);
}

export function handleStopBaseList(groupId) {
  const group = state.currentPrism.splitGroups.find((g) => g.id === groupId);
  if (!group?.baseList) return;
  const linked = group.baseList.sourceUrl || sourceLinks(groupId);
  state.currentPrism = stopBaseList(state.currentPrism, groupId);
  savePrism(state.currentPrism);
  renderAll();
  showSuccess(`"${group.name}" no longer uses a Base list. Each variant keeps its full deck.${linked ? " The source links were cleared, because they hold partial lists." : ""}`);
}

export function handleEditGroupClick(groupId) {
  const group = state.currentPrism.splitGroups?.find((g) => g.id === groupId);
  if (!group) return;
  state.elements.editGroupId.value = groupId;
  state.elements.editGroupName.value = group.name;
  state.elements.editGroupColor.value = group.sideAColor;
  state.elements.editGroupDialog.setAttribute('open', '');
}

export function handleEditGroupConfirm() {
  const groupId = state.elements.editGroupId.value;
  const name = (state.elements.editGroupName?.value || '').trim();
  const color = state.elements.editGroupColor?.value || '';

  if (!name) {
    showError('Group name is required.');
    return;
  }

  if (isNameTaken(state.currentPrism, name, { exceptGroupId: groupId })) {
    showError(nameTakenMessage(name));
    return;
  }

  state.currentPrism = updateSplitGroupInPrism(state.currentPrism, groupId, {
    name,
    sideAColor: color.toUpperCase(),
  });
  savePrism(state.currentPrism);
  state.elements.editGroupDialog.removeAttribute('open');
  renderAll();
  showSuccess(`Updated group "${name}".`);
}

export function handleNewPrism() {
  savePrism(state.currentPrism);
  state.currentPrism = createPrism();
  savePrism(state.currentPrism);
  setCurrentPrism(state.currentPrism.id);

  state.elements.newPrismDialog.removeAttribute('open');

  resetDeckForm();
  initColorSwatches();
  renderAll();
  const createdId = state.currentPrism.id;
  // Let the create confirmation finish closing before opening another surface.
  state.elements.newPrismDialog.addEventListener('wa-after-hide', () => {
    openMembershipDrawer({ createdId });
  }, { once: true });
}

/**
 * Switch the active PRISM. The current one is saved first so nothing in
 * progress is lost, then the target is loaded from storage.
 * @param {string} prismId
 */
export function handleSwitchPrism(prismId) {
  if (!prismId || prismId === state.currentPrism?.id) return;

  const target = getPrism(prismId);
  if (!target) {
    showError('That PRISM could not be loaded.');
    return;
  }

  savePrism(state.currentPrism);
  setCurrentPrism(prismId);
  state.currentPrism = target;

  // Legacy scalar-commander decks are normalized once at page load; a PRISM
  // switched to at runtime never passed through that, so do it here too.
  let normalized = false;
  for (const deck of state.currentPrism.decks || []) {
    if (applyCommanderFallback(deck, deck.commander)) normalized = true;
  }
  if (normalized) savePrism(state.currentPrism);

  resetDeckForm();
  initColorSwatches();
  renderAll();
  showSuccess(`Switched to "${target.name}".`);
}

// ============================================================================
// Pool/Core count helpers
// ============================================================================

export function getDeckPoolCoreCounts(deck, processedCards) {
  // Batch-based (#146): a deck participates in every batch containing it, so
  // its pool + core equals its trusted decklist quantity for every card.
  let pool = 0;
  let core = 0;

  for (const card of processedCards) {
    for (const batch of card.batches || []) {
      if (!batch.participantIds.includes(deck.id)) continue;
      if (batch.isPool) pool += batch.copyCount;
      else core += batch.copyCount;
    }
  }

  return { pool, core };
}

// ============================================================================
// Render deck card + deck list
// ============================================================================

// Tooltip + icon button; ids are unique per deck/group so wa-tooltip can bind.
function iconButton(cls, idAttr, id, tip, label, icon) {
  return `
    <wa-button id="tip-${cls}-${id}" appearance="plain" variant="neutral" size="s"
      class="${cls}" ${idAttr}="${id}" aria-label="${label}">
      <wa-icon name="${icon}"></wa-icon>
    </wa-button>
    <wa-tooltip for="tip-${cls}-${id}">${tip}</wa-tooltip>
  `;
}

// A dot variant owns no slot, so its Move moves the whole group (same as the
// Edit form's Change). Everything else moves its own slot.
function getMoveButtonHtml(deck, isInGroup) {
  const group = isInGroup ? state.currentPrism.splitGroups?.find(g => g.id === deck.splitGroupId) : null;
  const name = escapeHtml(deck.name);
  if (isInGroup && group?.splitStyle === 'dots') {
    return iconButton("btn-move-group", "data-group-id", group.id,
      "Move group (dot variants share its slot)", `Move the group that ${name} belongs to`, "up-down-left-right");
  }
  return iconButton("btn-move-deck", "data-deck-id", deck.id,
    "Move to a different slot", `Move ${name} to a different slot`, "up-down-left-right");
}

// wa-dropdown-item (not wa-button): arrow keys and Enter work, and
// clickItemsOnKeyboardSelect turns a keyboard choice into the click that the
// btn-* listeners wait for.
function kebabItem(id, idAttr, cls, icon, label, site, variant) {
  return `
    <wa-dropdown-item class="${cls}" ${idAttr}="${id}"${site ? ` data-site="${site}"` : ""}${variant ? ` variant="${variant}"` : ""}>
      <wa-icon slot="icon" name="${icon}"></wa-icon>${label}
    </wa-dropdown-item>
  `;
}

function kebabTrigger(name) {
  return `
    <wa-button slot="trigger" appearance="plain" variant="neutral" size="s"
      aria-label="More actions for ${name}">
      <wa-icon name="ellipsis-vertical"></wa-icon>
    </wa-button>
  `;
}

// A list with a link copies in its site's format; one with no source gets one
// item per site (#377).
function copyItems(id, idAttr, cls, sourceUrl) {
  return deckSourceSite(sourceUrl)
    ? kebabItem(id, idAttr, cls, "file-export", "Copy for Moxfield or Archidekt")
    : `${kebabItem(id, idAttr, cls, "file-export", "Copy for Moxfield", "moxfield")}
       ${kebabItem(id, idAttr, cls, "file-export", "Copy for Archidekt", "archidekt")}`;
}

function getDeckActionsKebabHtml(deck, isInGroup) {
  const id = deck.id;
  const item = (cls, icon, label, site, variant) => kebabItem(id, "data-deck-id", cls, icon, label, site, variant);
  return `
    <wa-dropdown class="deck-actions-kebab" placement="bottom-end">
      ${kebabTrigger(escapeHtml(deck.name))}
      ${state.currentPrism.decks.length >= 2 ? item("btn-what-if", "flask", "What if I remove this deck?") : ""}
      ${!isInGroup ? item("btn-split-deck", "code-branch", "Split into variants") : ""}
      ${copyItems(id, "data-deck-id", "btn-export-deck", deck.sourceUrl)}
      ${item("btn-deck-history", "clock-rotate-left", "Deck history")}
      <wa-divider></wa-divider>
      ${item("btn-delete-deck", "trash", "Delete deck", null, "danger")}
    </wa-dropdown>
  `;
}

// Main-deck card total (sideboard excluded, #537); Commander decks aim at 100
export function getDeckCardCount(deck) {
  const count = (deck.cards || []).reduce((n, c) => n + (c.isSideboard ? 0 : c.quantity || 1), 0);
  const target = isConstructedDeck(deck) ? null : 100;
  return { count, target, warn: target !== null && count !== target };
}

// Commander names, then counts; a deck with no commander has no leading separator
function deckMetaLine(deck, processedCards) {
  const counts = processedCards
    ? (({ pool, core }) => `${pool} pool • ${core} core`)(getDeckPoolCoreCounts(deck, processedCards))
    : `${markingCards(deck.cards).length} cards`;
  return [commanderNames(deck).join(' / '), counts].filter(Boolean).join(' • ');
}

// One flat list row (#451 follow-up): color bar, name and actions on the first
// line at every width; slot and bracket tags and the meta line under the name.
function deckRowHtml({ color, nameTag, nameClass, name, tags, meta, actions }) {
  return `
      <div class="deck-row">
        <div class="deck-color-indicator" style="background-color: ${color};" title="${getColorName(color)}"></div>
        <${nameTag} class="${nameClass} deck-row-name">${name}</${nameTag}>
        ${actions ? `<div class="wa-cluster wa-gap-2xs deck-row-actions">${actions}</div>` : ""}
        <div class="deck-row-meta">
          <div class="wa-cluster wa-gap-xs">${tags}</div>
          <div class="wa-caption-m deck-row-sub">${meta}</div>
        </div>
      </div>`;
}

// Art URL and accent per commander from its last wa-load. renderAll rebuilds the
// list on every mark or edit; with this a rebuilt row paints at once instead of
// fading in again with neutral labels.
const loadedArt = new Map();

// Commander art tints the row via wa-ambiance; src is filled in by applyDeckArt after render
function withCommanderArt(deck, html) {
  const commander = deck && commanderNames(deck)[0];
  if (!commander) return html;
  const art = loadedArt.get(commander);
  const host = art
    ? `class="deck-ambiance art-ready" style="--ambiance-accent: ${art.accent}; --ambiance-on-accent: ${art.onAccent};"`
    : `class="deck-ambiance"`;
  const src = art ? ` src="${escapeHtml(art.src)}"` : "";
  return `<wa-ambiance ${host}><img class="deck-art" crossorigin="anonymous" alt="" data-commander="${escapeHtml(commander)}"${src}>${html}</wa-ambiance>`;
}

// The Base list's own row, above the cartridges it goes into (#644)
function baseListRowHtml(group) {
  const { baseList } = group;
  return withCommanderArt(baseList, `
    <div class="deck-card-inner split-child-card" style="--deck-color: ${group.sideAColor};">
      ${deckRowHtml({
        color: group.sideAColor,
        nameTag: "h4",
        nameClass: "wa-heading-s",
        name: "Base list",
        tags: `<wa-tag size="s" class="deck-tag" variant="neutral">${getDeckCardCount(baseList).count} cards</wa-tag>`,
        meta: escapeHtml([commanderNames(baseList).join(' / '), "In every cartridge"].filter(Boolean).join(' • ')),
        actions: `${iconButton("btn-edit-base-list", "data-group-id", group.id, "Edit Base list", `Edit ${escapeHtml(group.name)} Base list`, "pen-to-square")}
          <wa-dropdown class="deck-actions-kebab" placement="bottom-end">
            ${kebabTrigger(`${escapeHtml(group.name)} Base list`)}
            ${copyItems(group.id, "data-group-id", "btn-export-base", baseList.sourceUrl)}
          </wa-dropdown>`,
      })}
    </div>
  `);
}

export function renderDeckCard(deck, showActions = true, processedCards = null) {
  const isInGroup = !!deck.splitGroupId;
  const isDot = isDotVariant(deck, state.currentPrism);
  const slotTagHtml = isDot
    ? `<wa-tag size="s" variant="brand">Dot variant</wa-tag>`
    : `<wa-tag size="s" class="deck-tag" variant="${isInGroup ? "brand" : "neutral"}">${formatSlotLabel(deck.stripePosition)}</wa-tag>`;

  const { count, target, warn } = getDeckCardCount(deck);
  const baseList = baseListOf(state.currentPrism, deck);
  const countText = baseList
    ? `${count} cards, ${getDeckCardCount({ cards: ownCards(deck.cards, baseList.cards) }).count} in cartridge`
    : `${count}${target ? `/${target}` : ""} cards`;
  // A short deck keeps its warning tag, not the art's accent (so no deck-tag class)
  const countTag = `<wa-tag size="s" ${warn ? 'variant="warning"' : 'class="deck-tag" variant="neutral"'}>${countText}</wa-tag>`;

  return withCommanderArt(deck, `
    <div class="deck-card-inner ${isInGroup ? "split-child-card" : ""}" data-deck-id="${deck.id}"${isInGroup ? ` style="--deck-color: ${deck.color};"` : ""}>
      ${deckRowHtml({
        color: deck.color,
        nameTag: isInGroup ? "h4" : "h3",
        nameClass: isInGroup ? "wa-heading-s" : "wa-heading-m",
        name: escapeHtml(deck.name),
        // A Constructed deck (no commander, #29) has no bracket to show
        tags: `${slotTagHtml}${countTag}${isConstructedDeck(deck) ? "" : `<wa-tag size="s" class="deck-tag" variant="neutral">Bracket ${deck.bracket}</wa-tag>`}`,
        meta: escapeHtml(deckMetaLine(deck, processedCards)),
        actions: showActions
          ? `${iconButton("btn-edit-deck", "data-deck-id", deck.id, "Edit deck", `Edit ${escapeHtml(deck.name)}`, "pen-to-square")}
          ${getMoveButtonHtml(deck, isInGroup)}
          ${getDeckActionsKebabHtml(deck, isInGroup)}`
          : "",
      })}
      <div class="what-if-container" id="what-if-${deck.id}" style="display: none;"></div>
    </div>
  `);
}

// Scryfall's CDN sends CORS headers, so wa-ambiance can read the art crop's pixels
function applyDeckArt(root) {
  for (const ambiance of root.querySelectorAll("wa-ambiance.deck-ambiance")) {
    const img = ambiance.querySelector("img.deck-art");
    const commander = img.dataset.commander;
    ambiance.addEventListener("wa-load", () => {
      if (ambiance.accent) loadedArt.set(commander, { src: img.src, accent: ambiance.accent.color, onAccent: ambiance.accent.on });
    });
    if (img.getAttribute("src")) continue; // painted from loadedArt
    fetchCard(commander)
      .then((card) => { if (card?.image_uri) img.src = card.image_uri.replace("/normal/", "/art_crop/"); })
      .catch(() => {}); // no art: the row keeps its plain look
  }
}

export function renderDecksList() {
  if (!state.elements.decksList) return;

  const sortedDecks = [...state.currentPrism.decks].sort(
    (a, b) => a.stripePosition - b.stripePosition,
  );
  const splitGroups = state.currentPrism.splitGroups || [];
  const processed = sortedDecks.length > 0 ? processCards(state.currentPrism) : [];

  // The inline deck form under the list is the empty state (#450)
  state.elements.decksList.hidden = sortedDecks.length === 0;
  if (sortedDecks.length === 0) {
    state.elements.decksList.innerHTML = "";
    return;
  }

  const renderedGroupIds = new Set();
  const renderItems = [];

  for (const deck of sortedDecks) {
    if (!deck.splitGroupId) {
      renderItems.push({
        type: "standalone",
        deck,
        sortPosition: deck.stripePosition,
      });
    } else if (!renderedGroupIds.has(deck.splitGroupId)) {
      renderedGroupIds.add(deck.splitGroupId);
      const group = splitGroups.find((g) => g.id === deck.splitGroupId);
      if (group)
        renderItems.push({
          type: "group",
          group,
          sortPosition: group.sideAPosition,
        });
    }
  }

  renderItems.sort((a, b) => a.sortPosition - b.sortPosition);

  const htmlParts = renderItems.map((item) => {
    if (item.type === "standalone") {
      return `<div class="deck-card" data-deck-id="${item.deck.id}">${renderDeckCard(item.deck, true, processed)}</div>`;
    }
    const group = item.group;
    const children = group.childDeckIds
      .map((id) => state.currentPrism.decks.find((d) => d.id === id))
      .filter(Boolean);

    return `
      <div class="deck-card split-group-card" data-group-id="${group.id}">
        ${withCommanderArt(children.find((c) => commanderNames(c).length), `<div class="split-group-header">
          ${deckRowHtml({
            color: group.sideAColor,
            nameTag: "h3",
            nameClass: "wa-heading-m",
            name: escapeHtml(group.name),
            tags: `<wa-tag size="s" class="deck-tag" variant="neutral">${formatSlotLabel(group.sideAPosition, "a")}</wa-tag>
                  <wa-tag size="s" variant="brand" appearance="outlined">
                    <wa-icon name="code-branch" style="font-size: 0.8em;"></wa-icon>
                    ${children.length} ${group.baseList ? "cartridges" : "variants"}
                  </wa-tag>
                  <wa-tag size="s" variant="${(group.splitStyle || 'stripes') === 'dots' ? 'success' : 'neutral'}" appearance="outlined">
                    <wa-icon name="${(group.splitStyle || 'stripes') === 'dots' ? 'ellipsis' : 'grip-lines'}" style="font-size: 0.8em;"></wa-icon>
                    ${(group.splitStyle || 'stripes') === 'dots' ? 'Dots' : 'Stripes'}
                  </wa-tag>`,
            meta: escapeHtml([children[0] ? commanderNames(children[0]).join(' / ') : "", "Split deck group"].filter(Boolean).join(' • ')),
            actions: `${iconButton("btn-edit-group", "data-group-id", group.id, "Edit group name and color", `Edit ${escapeHtml(group.name)} name and color`, "pen-to-square")}
              ${iconButton("btn-move-group", "data-group-id", group.id, "Move group to a different slot", `Move ${escapeHtml(group.name)} to a different slot`, "up-down-left-right")}
              <wa-dropdown class="deck-actions-kebab" placement="bottom-end">
                ${kebabTrigger(escapeHtml(group.name))}
                ${isGroupFull(group) ? "" : kebabItem(group.id, "data-group-id", "btn-add-split", "plus", "Add another variant")}
                ${(group.splitStyle || 'stripes') === 'dots' ? "" : group.baseList
                  ? kebabItem(group.id, "data-group-id", "btn-stop-base-list", "link-slash", "Stop using a Base list")
                  : kebabItem(group.id, "data-group-id", "btn-use-base-list", "layer-group", "Use a Base list")}
                ${kebabItem(group.id, "data-group-id", "btn-unsplit", "code-merge", "Merge back into one deck")}
              </wa-dropdown>`,
          })}
        </div>`)}
        <div class="split-children">
          ${group.baseList ? baseListRowHtml(group) : ""}
          ${children.map((child) => renderDeckCard(child, true, processed)).join("")}
        </div>
      </div>
    `;
  });

  state.elements.decksList.innerHTML = htmlParts.join("");
  applyDeckArt(state.elements.decksList);

  // Add event listeners
  state.elements.decksList.querySelectorAll(".btn-move-deck").forEach((btn) => {
    btn.addEventListener("click", () => openStripeReorderDialog(btn.dataset.deckId));
  });
  state.elements.decksList.querySelectorAll(".btn-move-group").forEach((btn) => {
    btn.addEventListener("click", () => openGroupReorderDialog(btn.dataset.groupId));
  });
  state.elements.decksList.querySelectorAll(".btn-edit-group").forEach((btn) => {
    btn.addEventListener("click", () => handleEditGroupClick(btn.dataset.groupId));
  });
  state.elements.decksList.querySelectorAll(".btn-export-deck").forEach((btn) => {
    btn.addEventListener("click", () => {
      const deck = state.currentPrism.decks.find((d) => d.id === btn.dataset.deckId);
      if (deck) openDeckExportDialog(cartridgeCopy(state.currentPrism, deck), btn.dataset.site);
    });
  });
  state.elements.decksList.querySelectorAll(".btn-export-base").forEach((btn) => {
    btn.addEventListener("click", () => {
      const group = state.currentPrism.splitGroups.find((g) => g.id === btn.dataset.groupId);
      if (group?.baseList) openDeckExportDialog(baseListCopy(state.currentPrism, group), btn.dataset.site);
    });
  });
  state.elements.decksList.querySelectorAll(".btn-deck-history").forEach((btn) => {
    btn.addEventListener("click", () => {
      const deck = state.currentPrism.decks.find((d) => d.id === btn.dataset.deckId);
      if (deck) openDeckHistoryDialog(deck);
    });
  });
  state.elements.decksList.querySelectorAll(".btn-edit-deck").forEach((btn) => {
    btn.addEventListener("click", () => handleEditClick(btn.dataset.deckId));
  });
  state.elements.decksList
    .querySelectorAll(".btn-delete-deck")
    .forEach((btn) => {
      btn.addEventListener("click", () =>
        handleDeleteClick(btn.dataset.deckId),
      );
    });
  state.elements.decksList.querySelectorAll(".btn-what-if").forEach((btn) => {
    btn.addEventListener("click", () =>
      toggleWhatIfAnalysis(btn.dataset.deckId),
    );
  });
  state.elements.decksList
    .querySelectorAll(".btn-split-deck")
    .forEach((btn) => {
      btn.addEventListener("click", () => handleSplitClick(btn.dataset.deckId));
    });
  state.elements.decksList.querySelectorAll(".btn-add-split").forEach((btn) => {
    btn.addEventListener("click", () => handleAddSplit(btn.dataset.groupId));
  });
  state.elements.decksList.querySelectorAll(".btn-use-base-list").forEach((btn) => {
    btn.addEventListener("click", () => handleUseBaseList(btn.dataset.groupId));
  });
  state.elements.decksList.querySelectorAll(".btn-edit-base-list").forEach((btn) => {
    btn.addEventListener("click", () => handleEditBaseClick(btn.dataset.groupId));
  });
  state.elements.decksList.querySelectorAll(".btn-stop-base-list").forEach((btn) => {
    btn.addEventListener("click", () => handleStopBaseList(btn.dataset.groupId));
  });
  state.elements.decksList.querySelectorAll(".btn-unsplit").forEach((btn) => {
    btn.addEventListener("click", () => handleUnsplit(btn.dataset.groupId));
  });
  state.elements.decksList.querySelectorAll(".deck-actions-kebab").forEach(clickItemsOnKeyboardSelect);
}
