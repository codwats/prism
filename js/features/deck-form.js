/**
 * The deck form (#450): one form for Add and Edit, switched by
 * state.deckFormMode. Inline on the empty Decks tab, else in #deck-dialog.
 * Add submission, color swatches, slot row, form reset, parse errors.
 */

import { state } from "../core/state.js";
import { showError, showSuccess, showToast } from "../core/notifications.js";
import { logToSupabase } from "../modules/supabase-client.js";
import { escapeHtml, debugLog } from "../core/utils.js";
import { parseDecklist, validateDecklist, rewriteDecklistCommanders, normalizeCardName } from "../modules/parser.js";
import {
  createDeck,
  commanderNames,
  getNextStripePosition,
  getNextColor,
  isColorUsed,
  addDeckToPrism,
  getUsedPositions,
  MAX_STRIPE_SLOTS,
  DEFAULT_COLORS,
  getColorName,
  isNameTaken,
  nameTakenMessage,
  formatSlotLabel,
  processCards,
} from "../modules/processor.js";
import { baseListOf, ownCards } from "../modules/base-list.js";
import { savePrism } from "../modules/storage.js";
import { canonicalizeCards } from "../modules/scryfall.js";
import { fullNamesFor, renameCards } from "../modules/card-names.js";
import { keepPrintings } from "../modules/printings.js";
import { watchListedRemovals, trackStalePoolMarks, trackStaleProxyMarks } from "../modules/swap.js";
import {
  getMarkTallies,
  unmarkCardsWithNewStripes,
  handleEditConfirm,
  handleBaseEditConfirm,
} from "./deck-list.js";
import { resetFileInput, cancelDeckUrlImport, hideImportMessages } from "./deck-import.js";
import { renderAll } from "./init.js";
import { buildSlotMap, openStripeReorderDialog, openGroupReorderDialog } from "./stripe-reorder-dialog.js";

const SLOTS_FULL_MESSAGE = `All ${MAX_STRIPE_SLOTS} slots in this PRISM carry a mark. Remove a deck to free one, or start another PRISM.`;

// ============================================================================
// Mode, placement and the dialog
// ============================================================================

/**
 * Close or cancel: nothing pending survives into the next session. An Add
 * import never reaches an Edit save or the reverse (#377), and an import
 * still in flight is dropped.
 */
let formSession = 0;
/** Bumped by every close, cancel and mode change; a save that awaited across one is stale. */
export const currentFormSession = () => formSession;

export function endDeckFormSession() {
  formSession++;
  openedWith = null;
  droppedCommanders = [];
  pendingSlot = null;
  cancelDeckUrlImport();
  state.deckFormMode = "add";
  state.deckToEdit = null;
  state.baseToEdit = null;
  state.addSourceUrl = null;
  state.editSourceUrl = null;
  state.editImported = false;
}

// What the dialog's fields held when it opened; null while no dialog session runs.
let openedWith = null;

function formValues() {
  const els = state.elements;
  return [
    els.deckName, els.deckCommander, els.deckCommander2, els.deckFormat,
    els.deckBracket, els.deckColor, els.deckList, els.deckUrl,
  ].map((el) => String(el?.value ?? "")).concat(String(pendingSlot)).join("\0");
}

/** Call once the dialog's fields are filled; closing asks only if they differ from this. */
export function rememberOpenedValues() {
  openedWith = formValues();
}

/** Unsaved entries in the dialog. A save under way still lands after a close, so it doesn't count. */
const hasUnsavedEntries = () => openedWith !== null && !_saving && formValues() !== openedWith;

/** Cancel: close, or ask first when that would lose entries. */
export function requestCloseDeckDialog() {
  if (hasUnsavedEntries()) state.elements.discardDeckDialog?.setAttribute("open", "");
  else closeDeckDialog();
}

/** Escape or the close button: hold the dialog open and ask when entries would be lost. */
export function handleDeckDialogHide(e) {
  // wa-hide bubbles from components inside the form, so check the target.
  if (e.target !== state.elements.deckDialog) return;
  if (hasUnsavedEntries()) {
    e.preventDefault();
    state.elements.discardDeckDialog?.setAttribute("open", "");
  } else endDeckFormSession();
}

export function handleDiscardDeck() {
  state.elements.discardDeckDialog?.removeAttribute("open");
  closeDeckDialog();
}

// #644: the form's list is part of a deck: 'base' (a Base list), 'cartridge' (a
// Cartridge's own cards), or null for a whole deck.
export function formPart() {
  if (state.baseToEdit) return "base";
  return formBaseList() ? "cartridge" : null;
}

/** The Base list the form edits, or the one its Cartridge adds to. */
function formBaseList() {
  const { currentPrism: prism, baseToEdit, deckToEdit } = state;
  if (baseToEdit) return prism.splitGroups.find((g) => g.id === baseToEdit)?.baseList;
  const deck = deckToEdit && prism.decks.find((d) => d.id === deckToEdit);
  return deck ? baseListOf(prism, deck) : undefined;
}

/** What the form edits and Refresh reads the link of: a deck or a Base list. */
export const formSource = () => (state.baseToEdit ? formBaseList() : state.currentPrism.decks.find((d) => d.id === state.deckToEdit));

/**
 * Whether a list of `cards` in the form keeps its Sideboard: only when the deck
 * has no commander (#29). For part of a deck (#644) that is the full deck's.
 */
export function formKeepsSideboard(cards) {
  const part = formPart();
  if (!part) return isConstructedForm();
  const base = formBaseList().cards;
  const others = part === "cartridge" ? base : state.currentPrism.decks
    .filter((d) => d.splitGroupId === state.baseToEdit).flatMap((d) => ownCards(d.cards, base));
  return ![...cards, ...others].some((c) => c.isCommander) && !(part === "base" && getInputValue(state.elements.deckCommander));
}

/** Start a session in `mode` ('add' | 'edit' with a deck id | 'base' with a group id) and relabel the form. */
export function setDeckFormMode(mode, id = null) {
  endDeckFormSession();
  const editing = mode !== "add";
  state.deckFormMode = editing ? "edit" : "add";
  if (mode === "edit") state.deckToEdit = id;
  if (mode === "base") state.baseToEdit = id;

  const els = state.elements;
  const deck = editing ? formSource() : null;
  const part = formPart();
  els.deckDialog?.setAttribute("label", { base: "Edit Base list", cartridge: "Edit cartridge" }[part] || (editing ? "Edit deck" : "Add a deck"));
  if (els.deckList) {
    els.deckList.hint = {
      base: "The cards every cartridge shares. Saving changes every deck in the group.",
      cartridge: "Only the cards this cartridge adds to the Base list. To add another commander, put it under a line that says Commander.",
    }[part] || "One card per line, quantity first. Paste from any deck builder.";
  }
  if (els.deckSubmitLabel) els.deckSubmitLabel.textContent = editing ? "Save changes" : "Add deck";
  els.deckSubmitIcon?.setAttribute("name", editing ? "check" : "plus");
  if (els.deckUrlHint) {
    els.deckUrlHint.textContent = part
      ? `The deck must be public. Import replaces only ${part === "base" ? "the Base list" : "this cartridge's cards"}.`
      : editing
      ? "The deck must be public. Import replaces the list and keeps the name and color."
      : "The deck must be public. Import fills in the name, commander, bracket and list.";
  }
  // One loud link button at a time: Refresh when there is a saved link, else Import
  if (els.btnImportDeckUrl) els.btnImportDeckUrl.appearance = deck?.sourceUrl ? "outlined" : "accent";
  if (els.btnRefreshSource) {
    els.btnRefreshSource.hidden = !deck?.sourceUrl;
    els.btnRefreshSource.title = deck?.sourceUrl || "";
  }
  if (els.btnOpenSource) {
    // A restored backup can carry any string here, so only web links become an href.
    const url = /^https?:\/\//i.test(deck?.sourceUrl) ? deck.sourceUrl : "";
    els.btnOpenSource.hidden = !url;
    els.btnOpenSource.href = url;
  }
  if (els.deckSourceGroup) els.deckSourceGroup.hidden = !(deck?.sourceUrl || deck?.cardsUpdatedAt || deck?.createdAt || part === "base");
  if (els.deckListUpdated) els.deckListUpdated.hidden = !editing;
  renderDeckFormSlot();
}

export function openAddDeckDialog() {
  if (getUsedPositions(state.currentPrism).size >= MAX_STRIPE_SLOTS) {
    showError(SLOTS_FULL_MESSAGE);
    return;
  }
  setDeckFormMode("add");
  resetDeckForm();
  rememberOpenedValues();
  state.elements.deckDialog?.setAttribute("open", "");
}

export function closeDeckDialog() {
  state.elements.deckDialog?.removeAttribute("open");
  endDeckFormSession();
}

/**
 * The form is inline only while the PRISM has no deck; otherwise it lives
 * in the dialog behind the Add deck button. Runs on every renderAll.
 */
export function placeDeckForm() {
  const els = state.elements;
  const empty = (state.currentPrism?.decks || []).length === 0;
  if (els.addDeckCard) els.addDeckCard.style.display = empty ? "" : "none";
  if (els.addDeckBar) els.addDeckBar.style.display = empty ? "none" : "";
  // Inline there is nothing to cancel; in the dialog Cancel already clears the form
  if (els.btnCancelDeckForm) els.btnCancelDeckForm.hidden = empty;
  if (els.btnResetForm) els.btnResetForm.hidden = !empty;

  const host = empty ? els.deckFormInlineHost : els.deckDialog;
  if (els.deckForm && host && els.deckForm.parentElement !== host) {
    const hadFocus = els.deckForm.contains(document.activeElement);
    host.append(els.deckForm);
    // First inline add moves the form into the closed dialog; keep keyboard focus on the page
    if (!empty && hadFocus) els.btnOpenAddDeck?.focus();
    if (empty) {
      // The PRISM emptied (last deck deleted, sync, switch): a fresh add form
      els.deckDialog?.removeAttribute("open");
      setDeckFormMode("add");
      resetDeckForm();
    }
  }
  // The actions are the dialog footer in the dialog, so they stay on screen
  // while the form scrolls; their submit button reaches the form by form="deck-form".
  const actions = els.deckFormActions;
  const actionsHost = empty ? els.deckForm : els.deckDialog;
  if (actions && actionsHost && actions.parentElement !== actionsHost) {
    if (empty) actions.removeAttribute("slot");
    else actions.setAttribute("slot", "footer");
    actionsHost.append(actions);
  }
  renderDeckFormSlot();
}

/**
 * Where the form's deck sits, and what Change opens. Add mode shows the next
 * free slot without Change: the deck has no id to move until it is added
 * (#450). A dot variant owns no slot, so it shows its group's slot and Change
 * moves the group. `pending` is a slot chosen but not saved yet.
 */
export function deckFormSlot(prism, mode, deckId, pending = null) {
  const slot = savedFormSlot(prism, mode, deckId);
  if (pending === null || !slot.change) return slot;
  const holder = buildSlotMap(prism).get(pending);
  const whole = slot.change.groupId ? " the whole group" : "";
  const moves = holder ? `Swaps${whole} with "${holder.name}"` : `Moves${whole}`;
  return { ...slot, label: formatSlotLabel(pending), hint: `Now ${slot.label}. ${moves} when you save changes.` };
}

function savedFormSlot(prism, mode, deckId) {
  if (mode !== "edit") {
    const next = getNextStripePosition(prism);
    return next === null
      ? { label: "No free slot", hint: "Every slot carries a mark. Remove a deck to free one.", change: null }
      : { label: formatSlotLabel(next), hint: "The deck takes the next free slot. You can change it after you add the deck.", change: null };
  }
  const deck = prism.decks.find((d) => d.id === deckId);
  if (!deck) return { label: "", hint: "", change: null };
  const group = deck.splitGroupId ? (prism.splitGroups || []).find((g) => g.id === deck.splitGroupId) : null;
  if (group && (group.splitStyle || "stripes") === "dots") {
    return {
      label: formatSlotLabel(group.sideAPosition, "a"),
      hint: `Dot variants share the slot of "${group.name}". Change moves the whole group.`,
      change: { groupId: group.id },
    };
  }
  return { label: formatSlotLabel(deck.stripePosition), hint: "", change: { deckId: deck.id } };
}

// The slot picked in Edit, held until the save like every other field.
let pendingSlot = null;

/** The held move for applySlotMove, or null. Read it before the save awaits: a close clears it. */
export function pendingSlotMove() {
  const { change } = deckFormSlot(state.currentPrism, state.deckFormMode, state.deckToEdit);
  return pendingSlot === null || !change ? null : { ...change, position: pendingSlot };
}

export function setPendingSlot(position) {
  pendingSlot = position;
  renderDeckFormSlot();
}

export function handleUndoSlot() {
  setPendingSlot(null);
  state.elements.btnChangeSlot?.focus(); // Undo just hid itself
}

export function renderDeckFormSlot() {
  const els = state.elements;
  if (!els?.deckSlotLabel || !state.currentPrism) return;
  const slot = deckFormSlot(state.currentPrism, state.deckFormMode, state.deckToEdit, pendingSlot);
  els.deckSlotLabel.textContent = slot.label;
  if (els.deckSlotHint) {
    els.deckSlotHint.textContent = slot.hint;
    els.deckSlotHint.hidden = !slot.hint;
  }
  if (els.btnChangeSlot) els.btnChangeSlot.hidden = !slot.change;
  if (els.btnUndoSlot) els.btnUndoSlot.hidden = pendingSlot === null;
}

export function handleChangeSlot() {
  const { change } = deckFormSlot(state.currentPrism, state.deckFormMode, state.deckToEdit);
  if (change?.groupId) openGroupReorderDialog(change.groupId, setPendingSlot);
  else if (change?.deckId) openStripeReorderDialog(change.deckId, setPendingSlot);
}

let _saving = false;

/** The form's one submit: Add or Save changes by mode. */
export async function handleDeckFormSubmit(e) {
  if (e) {
    e.preventDefault();
    e.stopPropagation();
  }
  if (_saving) return;
  // A double-click's second submit lands while the saved dialog is still closing
  if (openedWith === null && state.elements.deckForm.parentElement === state.elements.deckDialog) return;
  _saving = true;
  try {
    if (state.baseToEdit) await handleBaseEditConfirm();
    else if (state.deckFormMode === "edit") await handleEditConfirm();
    else await handleDeckSubmit();
  } finally {
    _saving = false;
  }
}

// ============================================================================
// Color Swatches
// ============================================================================

export function initColorSwatches() {
  if (!state.elements.colorSwatches) return;

  state.elements.colorSwatches.innerHTML = "";

  DEFAULT_COLORS.forEach((color) => {
    const swatch = document.createElement("button");
    swatch.type = "button";
    swatch.className = "color-swatch";
    swatch.style.backgroundColor = color;
    swatch.title = getColorName(color);
    swatch.setAttribute("aria-label", getColorName(color));
    swatch.setAttribute("aria-pressed", "false");
    swatch.dataset.color = color;

    swatch.addEventListener("click", () => {
      state.elements.deckColor.value = color;
      updateColorSwatchSelection();
      checkColorWarning();
    });

    state.elements.colorSwatches.appendChild(swatch);
  });

  // Set initial color
  const nextColor = getNextColor(state.currentPrism);
  state.elements.deckColor.value = nextColor;
  updateColorSwatchSelection();
}

export function updateColorSwatchSelection() {
  const selectedColor = state.elements.deckColor.value.toUpperCase();
  if (state.elements.deckColorName) {
    const name = getColorName(selectedColor);
    state.elements.deckColorName.textContent = name.toUpperCase() === selectedColor ? "Custom" : name;
  }

  state.elements.colorSwatches
    .querySelectorAll(".color-swatch")
    .forEach((swatch) => {
      const isSelected = swatch.dataset.color.toUpperCase() === selectedColor;
      swatch.classList.toggle("selected", isSelected);
      swatch.setAttribute("aria-pressed", String(isSelected));
    });
}

// ============================================================================
// Commander field <-> decklist text sync (#147)
// ============================================================================
// The parsed decklist text is the sole commander authority; the fields are a
// text-authoring shortcut kept in sync both ways. All reconciliation happens
// visibly in the textarea.

// Web Awesome inputs may hold their value in shadow DOM before upgrade
function getInputValue(element) {
  if (!element) return "";
  const shadowInput = element.shadowRoot?.querySelector("input, textarea");
  if (shadowInput && shadowInput.value) {
    return String(shadowInput.value).trim();
  }
  if (
    element.value !== undefined &&
    element.value !== null &&
    element.value !== ""
  ) {
    return String(element.value).trim();
  }
  return "";
}

export function commanderRefs() {
  return {
    textarea: state.elements.deckList,
    field1: state.elements.deckCommander,
    field2: state.elements.deckCommander2,
    toggle: state.elements.deckTwoCommanders,
  };
}

/**
 * text → fields: repopulate the commander fields from the parsed decklist.
 * Toggle auto-enables at ≥2 flags; >2 flags disables the fields (edit the
 * Commander section directly). With 0 flags the typed field-1 value is kept —
 * paste-99-then-type is the dominant flow and the save-entry rewrite will
 * carry it into the text.
 */
export function syncCommanderFieldsFromText(refs) {
  if (!refs.textarea || !refs.field1 || formPart() === "cartridge") return; // no fields there (#644)
  const names = parseDecklist(refs.textarea.value || "")
    .cards.filter((c) => c.isCommander)
    .map((c) => c.name);
  // A list with a commander is a Commander deck (#29)
  if (names.length > 0 && isConstructedForm()) showDeckFields("commander");

  const many = names.length > 2;
  if (names.length > 0) refs.field1.value = names[0];
  if (refs.field2) {
    refs.field2.value = names[1] || "";
    refs.field2.hidden = names.length < 2;
  }
  if (refs.toggle) {
    refs.toggle.checked = names.length >= 2;
    refs.toggle.disabled = many;
  }
  refs.field1.disabled = many;
  if (refs.field2) refs.field2.disabled = many;
  refs.field1.hint = many
    ? `${names.length} commanders detected — edit the Commander section directly`
    : "";
}

/**
 * fields → text: rewrite the decklist's Commander section to exactly the
 * field names. Runs on field change and once more at save entry (idempotent)
 * so a value typed without blurring is not lost. No-op while the fields are
 * disabled (>2 flags: the text is being edited directly).
 */
export function applyCommanderFieldsToText(refs) {
  if (!refs.textarea || !refs.field1 || refs.field1.disabled || isConstructedForm() || formPart() === "cartridge") return;
  const names = [getInputValue(refs.field1)];
  if (refs.toggle?.checked) names.push(getInputValue(refs.field2));
  const wanted = names.filter(Boolean);
  if (wanted.length === 0) return; // nothing to author; save validation catches empty
  refs.textarea.value = rewriteDecklistCommanders(refs.textarea.value || "", wanted);
}

/** Toggle switched: show the second field, or collapse the section to field 1. */
export function handleTwoCommandersToggle(refs) {
  if (!refs.toggle || !refs.field2) return;
  if (refs.toggle.checked) {
    refs.field2.hidden = false;
  } else {
    refs.field2.value = "";
    refs.field2.hidden = true;
    applyCommanderFieldsToText(refs);
  }
}

// ============================================================================
// Format picker (#29)
// ============================================================================
// Commander | Constructed is not stored: a deck with no commander is a
// Constructed deck (CONTEXT.md). Constructed hides the commander fields and
// the bracket, keeps the Sideboard, and saves the placeholder bracket 2.

export const isConstructedForm = () => state.elements.deckFormat?.value === "constructed";

// Web Awesome checks a field before its inner input redraws, so a new `required`
// would count one update late, and an empty field no longer required block the submit.
function setRequired(field, required) {
  field.required = required;
  field.updateComplete?.then(() => field.updateValidity());
}

/**
 * Set the format and show the fields it and formPart() take: a whole deck, a
 * Cartridge or a Base list. Constructed also empties the commander fields and
 * drops the text's Commander section.
 */
export function showDeckFields(format) {
  const els = state.elements;
  if (els.deckFormat) els.deckFormat.value = format;
  const constructed = format === "constructed";
  if (constructed) {
    const refs = commanderRefs();
    if (refs.textarea && parseDecklist(refs.textarea.value || "").cards.some((c) => c.isCommander)) {
      refs.textarea.value = rewriteDecklistCommanders(refs.textarea.value, []);
    }
    for (const field of [refs.field1, refs.field2]) {
      if (!field) continue;
      field.value = "";
      field.disabled = false;
      field.hint = "";
    }
    if (refs.field2) refs.field2.hidden = true;
    if (refs.toggle) {
      refs.toggle.checked = false;
      refs.toggle.disabled = false;
    }
  }
  // Part of a deck (#644): a Cartridge names no commander, a Base list is no one deck's
  const part = formPart();
  const noCommander = constructed || part === "cartridge";
  // A hidden required field would block the native submit
  if (els.deckCommander) {
    els.deckCommander.hidden = noCommander;
    setRequired(els.deckCommander, !noCommander && !part);
  }
  if (els.deckTwoCommanders) els.deckTwoCommanders.hidden = noCommander;
  if (els.deckCommanderGroup) els.deckCommanderGroup.hidden = noCommander; // or its gap stays
  if (els.deckBracket) els.deckBracket.hidden = constructed || part === "base";
  if (els.deckFormat) els.deckFormat.hidden = !!part;
  if (els.deckName) {
    els.deckName.hidden = part === "base";
    setRequired(els.deckName, part !== "base");
  }
  if (els.deckSectionMark) els.deckSectionMark.hidden = part === "base";
  if (els.deckList) setRequired(els.deckList, part !== "cartridge"); // it can add nothing yet
}

// Commanders the picker's switch to Constructed took the flag from.
let droppedCommanders = [];

/** The player changed the format. Back to Commander restores what Constructed dropped, if still in the list. */
export function handleFormatPick() {
  const refs = commanderRefs();
  const cards = parseDecklist(refs.textarea?.value || "").cards;
  if (isConstructedForm()) {
    droppedCommanders = cards.filter((c) => c.isCommander).map((c) => c.name);
    showDeckFields("constructed");
    return;
  }
  showDeckFields("commander");
  const inList = new Set(cards.map((c) => normalizeCardName(c.name)));
  const back = droppedCommanders.filter((name) => inList.has(normalizeCardName(name)));
  if (back.length === 0) return;
  refs.textarea.value = rewriteDecklistCommanders(refs.textarea.value, back);
  syncCommanderFieldsFromText(refs);
}

// ============================================================================
// Deck Submit
// ============================================================================

let _submitting = false;

export async function handleDeckSubmit(e) {
  if (e) {
    e.preventDefault();
    e.stopPropagation();
  }

  if (_submitting) return;
  _submitting = true;

  // Spinner while card names are canonicalized via Scryfall — the await below
  // is network-bound and can exceed 300ms with no other feedback.
  const submitBtn = state.elements.btnSubmitDeck;
  submitBtn?.setAttribute("loading", "");

  try {
    debugLog("PRISM: Form submitted");

    // Check slot limit — a new standalone deck consumes one of the 48 physical
    // stripe slots (dot variants don't own a slot, so they're excluded here).
    if (getUsedPositions(state.currentPrism).size >= MAX_STRIPE_SLOTS) {
      showError(SLOTS_FULL_MESSAGE);
      return;
    }

    // Fields → text once at save entry (idempotent) so a commander typed
    // without blurring still lands in the Commander section (#147)
    applyCommanderFieldsToText(commanderRefs());

    const name = getInputValue(state.elements.deckName);
    const commander = getInputValue(state.elements.deckCommander);
    const constructed = isConstructedForm();
    const bracket = constructed ? "2" : state.elements.deckBracket?.value || "2";
    const color = state.elements.deckColor?.value || "#FF0000";
    const decklistText = getInputValue(state.elements.deckList);

    debugLog("PRISM: Form values:", {
      name,
      commander,
      bracket,
      color,
      decklistLength: decklistText.length,
    });

    // Basic validation
    if (!name) {
      showError("Please enter a deck name.");
      return;
    }
    if (!commander && !constructed) {
      showError("Please enter a commander name.");
      return;
    }
    if (!decklistText.trim()) {
      showError("Please paste a decklist.");
      return;
    }

    // Parse decklist — the text is the sole commander authority
    const parseResult = parseDecklist(decklistText, { keepSideboard: constructed });
    const validation = validateDecklist(parseResult);

    debugLog("PRISM: Parse result:", {
      cards: parseResult.cards.length,
      errors: parseResult.errors.length,
    });

    // Show parse errors if any
    if (parseResult.errors.length > 0) {
      showParseErrors(parseResult.errors);
    } else {
      hideParseErrors();
    }

    if (!validation.isValid) {
      showError(validation.messages.join(" "));
      return;
    }

    // Check for duplicate deck name
    if (isNameTaken(state.currentPrism, name)) {
      showError(nameTakenMessage(name));
      return;
    }

    // The form can close or reopen during the Scryfall wait; this save keeps its own URL
    const session = currentFormSession();
    const sourceUrl = state.addSourceUrl;

    // Canonicalize card names via Scryfall
    let fullNames = new Map();
    try {
      await canonicalizeCards(parseResult.cards);
      fullNames = await fullNamesFor(state.currentPrism, parseResult.cards);
    } catch (err) {
      console.warn("Card canonicalization failed, using raw names:", err.message);
    }
    // A deck saved with one half of a card this one runs gets its full name (#598)
    renameCards(state.currentPrism, fullNames);

    // Add-time hint (#150): a commander shared by two standalone decks is a
    // modeling mistake the split group already handles — one non-blocking
    // nudge toward Split; the save proceeds either way. Add-time only: once
    // both decks exist the hint has no action behind it.
    const newCommanderNames = new Set(
      parseResult.cards.filter((c) => c.isCommander).map((c) => normalizeCardName(c.name)),
    );
    for (const existing of state.currentPrism.decks) {
      const shared = (existing.cards || []).find(
        (c) => c.isCommander && newCommanderNames.has(normalizeCardName(c.name)),
      );
      if (shared) {
        showToast(
          `"${shared.name}" already commands "${existing.name}". If these are variants of one physical deck, use Split on that deck instead.`,
          'warning',
          'triangle-exclamation',
        );
        break;
      }
    }

    // Copies per mark before the add: any mark the new deck gives copies to
    // retires that mark's stale Done keys, even on a card that left the PRISM (#421)
    const beforeTallies = getMarkTallies();
    const beforeCards = processCards(state.currentPrism); // for the Pool mark ticks (#548)
    const countAutoCleared = watchListedRemovals(state.currentPrism);

    keepPrintings([], parseResult.cards);

    // Create deck
    const deck = createDeck({
      name,
      bracket,
      color,
      stripePosition: getNextStripePosition(state.currentPrism),
      cards: parseResult.cards,
      sourceUrl,
    });

    // Add to PRISM
    state.currentPrism = addDeckToPrism(state.currentPrism, deck);

    const unmarkedKeys = unmarkCardsWithNewStripes(beforeTallies);
    const unmarkedCount = new Set(unmarkedKeys.map((key) => key.split("|")[0])).size; // cards: one can lose several keys

    // A deck only adds copies: a stale Pool mark may be needed again, a ticked one on more copies (#548)
    trackStalePoolMarks(state.currentPrism, beforeCards);
    trackStaleProxyMarks(state.currentPrism); // copies back may close a proxy mark row (#549)
    // Marks to Clear entries the new deck needs the mark of (#566)
    const autoClearedCount = countAutoCleared(state.currentPrism);

    savePrism(state.currentPrism);

    debugLog("PRISM: Deck added:", deck.name);
    logToSupabase('info', 'deck_added', { name: deck.name, commander: commanderNames(deck).join(' / '), bracket: deck.bracket, cardCount: parseResult.uniqueCards });

    // Reset form and re-render; the first deck moves the form into the dialog.
    // A newer form session keeps its own fields and stays open.
    const stale = session !== currentFormSession();
    if (!stale) resetDeckForm();
    renderAll();
    if (!stale) closeDeckDialog();

    // Show success feedback
    let message = `Added "${name}" with ${parseResult.uniqueCards} cards.`;
    if (unmarkedCount > 0) {
      message += ` ${unmarkedCount} card${unmarkedCount > 1 ? "s" : ""} unchecked (new stripes added).`;
    }
    if (autoClearedCount > 0) {
      message += ` ${autoClearedCount} card${autoClearedCount > 1 ? "s" : ""} auto-cleared from Marks to Clear.`;
    }
    message += skippedLinesNote(parseResult.errors);
    showSuccess(message);
  } finally {
    _submitting = false;
    submitBtn?.removeAttribute("loading");
  }
}

// ============================================================================
// Form Reset & Warnings
// ============================================================================

export function resetDeckForm() {
  state.addSourceUrl = null;
  cancelDeckUrlImport();
  hideImportMessages();
  if (state.elements.deckForm) state.elements.deckForm.reset();
  if (state.elements.deckUrl) state.elements.deckUrl.value = "";
  if (state.elements.deckListUpdated) state.elements.deckListUpdated.textContent = "";
  if (state.elements.deckName) state.elements.deckName.value = "";
  if (state.elements.deckCommander) {
    state.elements.deckCommander.value = "";
    state.elements.deckCommander.disabled = false;
    state.elements.deckCommander.hint = "";
  }
  if (state.elements.deckCommander2) {
    state.elements.deckCommander2.value = "";
    state.elements.deckCommander2.hidden = true;
    state.elements.deckCommander2.disabled = false;
  }
  if (state.elements.deckTwoCommanders) {
    state.elements.deckTwoCommanders.checked = false;
    state.elements.deckTwoCommanders.disabled = false;
  }
  if (state.elements.deckBracket) state.elements.deckBracket.value = "2";
  if (state.elements.deckList) state.elements.deckList.value = "";
  showDeckFields("commander");
  resetFileInput(state.elements.deckFileInput);

  const nextColor = getNextColor(state.currentPrism);
  if (state.elements.deckColor) state.elements.deckColor.value = nextColor;
  updateColorSwatchSelection();

  hideParseErrors();
  hideColorWarning();
}

export function checkColorWarning() {
  const color = state.elements.deckColor?.value;
  if (!color) return;

  // Editing: the deck's own color is not a clash
  const existingDeck = isColorUsed(state.currentPrism, color, state.deckToEdit);
  if (existingDeck) {
    showColorWarning(`This color is already used by "${existingDeck.name}".`);
  } else {
    hideColorWarning();
  }
}

export function showColorWarning(message) {
  if (!state.elements.colorWarning) return;
  const span = state.elements.colorWarning.querySelector("span");
  if (span) span.textContent = message;
  state.elements.colorWarning.style.display = "flex";
}

export function hideColorWarning() {
  if (state.elements.colorWarning) {
    state.elements.colorWarning.style.display = "none";
  }
}

export function showParseErrors(errors) {
  if (!state.elements.parseErrors) return;
  state.elements.parseErrors.style.display = "";
  state.elements.parseErrors.innerHTML = `
    <wa-callout variant="warning">
      <strong>Some lines couldn't be parsed:</strong>
      <ul style="margin: 0.5em 0 0 1.5em; padding: 0;">
        ${errors
          .slice(0, 5)
          .map((e) => `<li>Line ${e.lineNumber}: ${escapeHtml(e.content)}</li>`)
          .join("")}
        ${errors.length > 5 ? `<li>...and ${errors.length - 5} more</li>` : ""}
      </ul>
    </wa-callout>
  `;
}

/** The form closes on save, so the toast is the only place left to say a line was dropped. */
export function skippedLinesNote(errors) {
  if (errors.length === 0) return "";
  return ` ${errors.length} line${errors.length > 1 ? "s" : ""} couldn't be read and ${errors.length > 1 ? "were" : "was"} skipped.`;
}

export function hideParseErrors() {
  if (state.elements.parseErrors) {
    state.elements.parseErrors.style.display = "none";
    state.elements.parseErrors.innerHTML = "";
  }
}

export function handlePrismNameChange(e) {
  const value = e.target.value || "Untitled PRISM";
  const now = new Date().toISOString();
  state.currentPrism.name = value;
  state.currentPrism.nameUpdatedAt = now; // own merge timestamp (#506)
  state.currentPrism.updatedAt = now;
  savePrism(state.currentPrism);
}
