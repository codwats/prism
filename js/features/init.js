/**
 * App initialization: getElements, init, renderAll, renderPrismHeader.
 */

import { state } from '../core/state.js';
import { getLogicalDeckCount, debugLog, pausedSyncDetail } from '../core/utils.js';
import { createPrism, getUsedPositions, MAX_STRIPE_SLOTS, applyCommanderFallback } from '../modules/processor.js';
import { getCurrentPrism, savePrism, setCurrentPrism, getPreferences, onSyncStatusChange, forceSyncCurrentPrism, getAllPrisms, isCloudWritePaused, getLastCloudSyncDate, isPrismLocalOnly, isOtherAccountPrism, isCloudLoadFailed, retryCloudLoad } from '../modules/storage.js';
import { startAuth, getCurrentUser, onAuthChange } from '../modules/auth.js';
import { logToSupabase } from '../modules/supabase-client.js';
import { initColorSwatches, placeDeckForm } from './deck-form.js';
import { renderDecksList, handleSwitchPrism } from './deck-list.js';
import { setupStripeReorderDialog } from './stripe-reorder-dialog.js';
import { setupScryMode } from './scry-mode.js';
import { setupBulkMark } from './bulk-mark.js';
import { setupAudit } from './audit.js';
import { setupTokenPack } from './token-pack.js';
import { setupMarkingLayout } from './marking-layout.js';
import { renderResults, updateRemovedFilterBadge } from './results.js';
import { renderExport } from './export-view.js';
import { setupEventListeners } from './events.js';
import { initMembershipDrawer } from '../modules/membership.js';

// ============================================================================
// Element references
// ============================================================================

function getElements() {
  return {
    // PRISM name: the title text and the in-place rename input
    prismName: document.getElementById('prism-name'),
    prismTitleText: document.getElementById('prism-title-text'),
    deckCountTag: document.getElementById('deck-count-tag'),

    // Tabs
    mainTabs: document.getElementById('main-tabs'),

    // Deck form (#450): one form for Add and Edit
    deckForm: document.getElementById('deck-form'),
    deckSectionList: document.getElementById('deck-section-list'),
    deckSectionDetails: document.getElementById('deck-section-details'),
    deckSectionMark: document.getElementById('deck-section-mark'),
    deckSourceGroup: document.getElementById('deck-source-group'),
    deckUrlGroup: document.getElementById('deck-url-group'),
    deckListGroup: document.getElementById('deck-list-group'),
    deckListOr: document.getElementById('deck-list-or'),
    deckImportMessages: document.getElementById('deck-import-messages'),
    discardDeckDialog: document.getElementById('discard-deck-dialog'),
    btnKeepEditing: document.getElementById('btn-keep-editing'),
    btnDiscardDeck: document.getElementById('btn-discard-deck'),
    deckFormInlineHost: document.getElementById('deck-form-inline-host'),
    deckFormActions: document.getElementById('deck-form-actions'),
    addDeckCard: document.getElementById('add-deck-card'),
    addDeckBar: document.getElementById('add-deck-bar'),
    btnOpenAddDeck: document.getElementById('btn-open-add-deck'),
    deckDialog: document.getElementById('deck-dialog'),
    deckName: document.getElementById('deck-name'),
    deckCommander: document.getElementById('deck-commander'),
    deckCommander2: document.getElementById('deck-commander-2'),
    deckCommanderGroup: document.getElementById('deck-commander-group'),
    deckTwoCommanders: document.getElementById('deck-two-commanders'),
    deckBracket: document.getElementById('deck-bracket'),
    deckFormat: document.getElementById('deck-format'),
    deckColor: document.getElementById('deck-color'),
    deckColorName: document.getElementById('deck-color-name'),
    deckList: document.getElementById('deck-list'),
    deckListUpdated: document.getElementById('deck-list-updated'),
    deckFileInput: document.getElementById('deck-file-input'),
    btnDeckFile: document.getElementById('btn-deck-file'),
    dedicatedCommanderToggle: document.getElementById('dedicated-commander-copies'),
    proxiesToggle: document.getElementById('use-proxies'),
    poolMarksToggle: document.getElementById('use-pool-marks'),
    proxyMarksToggle: document.getElementById('use-proxy-marks'),
    colorSwatches: document.getElementById('color-swatches'),
    colorWarning: document.getElementById('color-warning'),
    parseErrors: document.getElementById('parse-errors'),
    deckSlotLabel: document.getElementById('deck-slot-label'),
    deckSlotHint: document.getElementById('deck-slot-hint'),
    btnChangeSlot: document.getElementById('btn-change-slot'),
    btnSubmitDeck: document.getElementById('btn-submit-deck'),
    deckSubmitLabel: document.getElementById('deck-submit-label'),
    deckSubmitIcon: document.getElementById('deck-submit-icon'),
    btnResetForm: document.getElementById('btn-reset-form'),
    btnCancelDeckForm: document.getElementById('btn-cancel-deck-form'),

    // Deck URL import
    deckUrl: document.getElementById('deck-url'),
    deckUrlHint: document.getElementById('deck-url-hint'),
    btnImportDeckUrl: document.getElementById('btn-import-deck-url'),
    btnRefreshSource: document.getElementById('btn-refresh-source'),
    btnOpenSource: document.getElementById('btn-open-source'),
    deckUrlError: document.getElementById('deck-url-error'),
    deckUrlSuccess: document.getElementById('deck-url-success'),

    // Decks list
    decksList: document.getElementById('decks-list'),

    // Results
    overlapMatrixContainer: document.getElementById('overlap-matrix-container'),
    overlapMatrix: document.getElementById('overlap-matrix'),
    resultsStats: document.getElementById('results-stats'),
    statTotal: document.getElementById('stat-total'),
    statShared: document.getElementById('stat-shared'),
    statSaved: document.getElementById('stat-saved'),
    statSavedWrap: document.getElementById('stat-saved-wrap'),
    statProxies: document.getElementById('stat-proxies'),
    proxiesOnly: document.querySelectorAll('.proxies-only'), // shown while Proxies is on (#547)
    statMarked: document.getElementById('stat-marked'),
    markedProgress: document.getElementById('marked-progress'),
    resultsFilter: document.getElementById('results-filter'),
    resultsSearch: document.getElementById('results-search'),
    showAllSlots: document.getElementById('show-all-slots'),
    undoneFilter: document.getElementById('undone-filter'),
    oneMarkFilter: document.getElementById('one-mark-filter'),
    proxiesFilter: document.getElementById('proxies-filter'),
    poolMarksFilter: document.getElementById('pool-marks-filter'),
    poolMarksOnly: document.querySelectorAll('.pool-marks-only'), // shown while Pool marks is on (#548)
    proxyMarksFilter: document.getElementById('proxy-marks-filter'),
    proxyMarksOnly: document.querySelectorAll('.proxy-marks-only'), // shown while proxy marks are painted (#549)
    deckFilterDropdown: document.getElementById('deck-filter-dropdown'),
    resultsSortMenu: document.getElementById('results-sort-menu'),
    markingLayout: document.getElementById('marking-layout'),
    barMarked: document.getElementById('bar-marked'),
    barProgress: document.getElementById('bar-progress'),
    resultsTbody: document.getElementById('results-tbody'),
    // Tokens view toolbar (#412, token-pack.js), updated on every render and tick
    tokensToolbar: document.getElementById('tokens-toolbar'),
    tokenTally: document.getElementById('token-tally'),
    tokenStatus: document.getElementById('token-status'),
    tokenHiddenMenu: document.getElementById('token-hidden-menu'),
    tokenHiddenLabel: document.getElementById('token-hidden-label'),
    noResults: document.getElementById('no-results'),
    btnGoToDecks: document.getElementById('btn-go-to-decks'),

    // Legend (rail / sheet) and Export dropdown on the Mark sleeves tab
    deckLegend: document.getElementById('deck-legend'),
    btnExportCSV: document.getElementById('btn-export-csv'),
    btnExportJSON: document.getElementById('btn-export-json'),
    btnPrintGuide: document.getElementById('btn-print-guide'),
    btnCopyUndone: document.getElementById('btn-copy-undone'),
    btnDownloadUndone: document.getElementById('btn-download-undone'),

    // Import backup dialog (opened from the PRISM menu)
    btnImportBackup: document.getElementById('btn-import-backup'),
    btnComparePrisms: document.getElementById('btn-compare-prisms'),
    importDialog: document.getElementById('import-dialog'),
    btnCancelImport: document.getElementById('btn-cancel-import'),
    prismJsonInput: document.getElementById('prism-json-input'),
    btnImportCube: document.getElementById('btn-import-cube'),
    cubeDialog: document.getElementById('cube-dialog'),
    cubeUrl: document.getElementById('cube-url'),
    btnLoadCube: document.getElementById('btn-load-cube'),
    cubeError: document.getElementById('cube-error'),
    cubeTags: document.getElementById('cube-tags'),
    cubeCapacity: document.getElementById('cube-capacity'),
    btnCancelCube: document.getElementById('btn-cancel-cube'),
    btnCreateCube: document.getElementById('btn-create-cube'),

    // Dialogs
    deleteDialog: document.getElementById('delete-dialog'),
    deleteDeckName: document.getElementById('delete-deck-name'),
    btnCancelDelete: document.getElementById('btn-cancel-delete'),
    btnConfirmDelete: document.getElementById('btn-confirm-delete'),

    newPrismDialog: document.getElementById('new-prism-dialog'),
    btnNewPrism: document.getElementById('btn-new-prism'),
    btnCancelNew: document.getElementById('btn-cancel-new'),
    btnConfirmNew: document.getElementById('btn-confirm-new'),
    newPrismCurrentName: document.getElementById('new-prism-current-name'),

    // PRISM menu (switcher entries injected into it)
    prismOverflow: document.getElementById('prism-overflow'),
    prismSwitchDivider: document.getElementById('prism-switch-divider'),
    btnRenamePrism: document.getElementById('btn-rename-prism'),

    // Clear-all stale marks confirmation
    importReplaceDialog: document.getElementById('import-replace-dialog'),
    importReplaceName: document.getElementById('import-replace-name'),
    clearAllRemovedDialog: document.getElementById('clear-all-removed-dialog'),
    clearAllRemovedCount: document.getElementById('clear-all-removed-count'),
    btnCancelClearAllRemoved: document.getElementById('btn-cancel-clear-all-removed'),
    btnConfirmClearAllRemoved: document.getElementById('btn-confirm-clear-all-removed'),

    // Edit group dialog
    editGroupDialog: document.getElementById('edit-group-dialog'),
    editGroupId: document.getElementById('edit-group-id'),
    editGroupName: document.getElementById('edit-group-name'),
    editGroupColor: document.getElementById('edit-group-color'),
    btnCancelEditGroup: document.getElementById('btn-cancel-edit-group'),
    btnConfirmEditGroup: document.getElementById('btn-confirm-edit-group'),

    // Split dialog
    splitDialog: document.getElementById('split-dialog'),
    splitDeckId: document.getElementById('split-deck-id'),
    splitDeckName: document.getElementById('split-deck-name'),
    splitCount: document.getElementById('split-count'),
    splitStyle: document.getElementById('split-style'),
    btnCancelSplit: document.getElementById('btn-cancel-split'),
    btnConfirmSplit: document.getElementById('btn-confirm-split'),

    // Stripe reorder dialog
    stripeReorderDialog: document.getElementById('stripe-reorder-dialog'),

    // Pre-marking warning (#476)
    markingPrereq: document.getElementById('marking-prereq-callout'),
    markingPrereqDismiss: document.getElementById('marking-prereq-dismiss'),

    // SCRY-Mode
    btnScry: document.getElementById('btn-scry'),
    scryDialog: document.getElementById('scry-dialog'),
    scryContent: document.getElementById('scry-content'),
    scryProgress: document.getElementById('scry-progress'),
    scryBar: document.getElementById('scry-bar'),
    btnScrySkip: document.getElementById('btn-scry-skip'),
    btnScryDone: document.getElementById('btn-scry-done'),
    scrySearch: document.getElementById('scry-search'),
    scrySearchInput: document.getElementById('scry-search-input'),
    scrySearchResults: document.getElementById('scry-search-results'),

    // Sync status
    syncStatus: document.getElementById('sync-status'),
    btnSyncNow: document.getElementById('btn-sync-now'),
    syncPausedNotice: document.getElementById('sync-paused-notice'),
    syncPausedDetail: document.getElementById('sync-paused-detail'),
    localOnlyNotice: document.getElementById('local-only-notice'),
    localOnlyReason: document.getElementById('local-only-reason'),
  };
}

// ============================================================================
// Initialization
// ============================================================================

export async function init() {
  debugLog('PRISM: Initializing...');

  // Wait a tick for Web Awesome components to upgrade, for the rendering this
  // function goes on to do. Auth itself doesn't need it — startAuth only
  // touches plain elements and attaches listeners, both of which work before
  // an upgrade.
  await new Promise(resolve => setTimeout(resolve, 100));

  // Continue rendering local data even if auth/sync fails, so the loading
  // skeletons never stick.
  await startAuth();

  logToSupabase('info', 'app_loaded', { page: 'build', url: window.location.pathname });

  // Get element references
  state.elements = getElements();

  // Verify critical elements exist
  if (!state.elements.deckForm) {
    console.error('PRISM: Could not find deck form element');
    return;
  }

  // Load or create PRISM
  state.currentPrism = getCurrentPrism();
  if (!state.currentPrism) {
    state.currentPrism = createPrism();
    savePrism(state.currentPrism);
    setCurrentPrism(state.currentPrism.id);
  } else {
    // One-time #147 normalization: legacy form-added decks may carry only the
    // commander scalar with zero card flags. Idempotent, saves only on change;
    // the stale scalar is left in place, unread, and decays on its own.
    let normalized = false;
    for (const deck of state.currentPrism.decks || []) {
      if (applyCommanderFallback(deck, deck.commander)) normalized = true;
    }
    if (normalized) savePrism(state.currentPrism);
  }

  if (state.elements.undoneFilter) {
    state.elements.undoneFilter.checked = !!getPreferences().undoneOnly;
  }

  // Initialize UI
  initColorSwatches();
  renderAll();

  // Deep link (#400): Swap Planner's back button lands on Results.
  if (window.location.hash === '#results') state.elements.mainTabs?.setAttribute('active', 'results');

  // Set up event listeners
  setupEventListeners();
  setupMarkingLayout();
  setupStripeReorderDialog();
  setupScryMode();
  setupBulkMark();
  setupAudit();
  setupTokenPack();
  setupSyncStatus();
  initMembershipDrawer();

  debugLog('PRISM: Initialization complete');
}

// ============================================================================
// Render orchestration
// ============================================================================

export function renderAll() {
  renderPrismHeader();
  renderSyncPausedNotice();
  renderLocalOnlyNotice();
  // Per-PRISM toggles reflect the loaded/synced prism, not just user clicks
  if (state.elements.dedicatedCommanderToggle) {
    state.elements.dedicatedCommanderToggle.checked = !!state.currentPrism?.useDedicatedCommanderCopies;
  }
  if (state.elements.proxiesToggle) state.elements.proxiesToggle.checked = !!state.currentPrism?.useProxies;
  if (state.elements.poolMarksToggle) state.elements.poolMarksToggle.checked = !!state.currentPrism?.usePoolMarks;
  if (state.elements.proxyMarksToggle) state.elements.proxyMarksToggle.checked = !!state.currentPrism?.useProxyMarks;
  renderDecksList();
  placeDeckForm();
  renderResults();
  renderExport();
  updateRemovedFilterBadge();
}

/**
 * Populate the PRISM menu with one entry per stored PRISM.
 *
 * This is the only route back to a previous PRISM for a logged-out user —
 * profile.html lists PRISMs inside its logged-in block only — so without it
 * creating a new PRISM strands every deck and every mark record.
 */
function renderPrismSwitcher() {
  const { prismOverflow, prismSwitchDivider } = state.elements;
  if (!prismOverflow || !prismSwitchDivider) return;

  // Drop previously injected entries; everything from the divider down is static.
  prismOverflow
    .querySelectorAll('[data-prism-switch]')
    .forEach((el) => el.remove());

  const prisms = getAllPrisms();
  const currentId = state.currentPrism?.id;

  // A lone PRISM needs no switcher; the divider would then float above
  // "New PRISM" with nothing over it, so hide it too.
  const showSwitcher = prisms.length > 1;
  prismSwitchDivider.hidden = !showSwitcher;
  if (!showSwitcher) return;

  const label = document.createElement('span');
  label.dataset.prismSwitch = '';
  label.className = 'wa-caption-s';
  label.style.cssText =
    'display:block;padding:var(--wa-space-s) var(--wa-space-m) var(--wa-space-2xs);color:var(--wa-color-neutral-text-subtle);';
  label.textContent = 'Switch PRISM';
  prismOverflow.insertBefore(label, prismSwitchDivider);

  for (const prism of prisms) {
    const isCurrent = prism.id === currentId;
    const item = document.createElement('wa-dropdown-item');
    item.dataset.prismSwitch = '';
    item.dataset.prismId = prism.id;
    if (isCurrent) item.setAttribute('checked', '');

    const count = getLogicalDeckCount(prism);
    const icon = document.createElement('wa-icon');
    icon.setAttribute('slot', 'icon');
    icon.setAttribute('name', isCurrent ? 'circle-check' : 'gem');
    item.appendChild(icon);
    item.appendChild(
      document.createTextNode(
        `${prism.name || 'Untitled PRISM'} (${count} ${count === 1 ? 'deck' : 'decks'})`,
      ),
    );

    item.addEventListener('click', () => handleSwitchPrism(prism.id));
    prismOverflow.insertBefore(item, prismSwitchDivider);
  }
}

function renderPrismHeader() {
  if (state.elements.prismName) {
    state.elements.prismName.value = state.currentPrism.name;
  }
  if (state.elements.prismTitleText) {
    state.elements.prismTitleText.textContent = state.currentPrism.name || 'Untitled PRISM';
  }
  renderPrismSwitcher();
  if (state.elements.deckCountTag) {
    const logicalCount = getLogicalDeckCount(state.currentPrism);
    state.elements.deckCountTag.textContent = `${logicalCount} ${logicalCount === 1 ? 'deck' : 'decks'}`;

    // Plain text; it turns to warning only when all 48 physical slots are used
    // (dot variants pack 2 decks into one slot, so the deck count can't tell).
    state.elements.deckCountTag.classList.toggle('is-full', getUsedPositions(state.currentPrism).size >= MAX_STRIPE_SLOTS);
    const explainer = document.getElementById('prism-explainer');
    if (explainer) explainer.hidden = logicalCount > 0;
  }
}

// ============================================================================
// Sync status indicator
// ============================================================================

/**
 * The date of the cloud copy a lapsed member still has, or null.
 *
 * Null is not only "not paused": a signed-in account that never synced has no
 * sync to pause and no date to show, and telling it that sync is *paused*
 * would claim a cloud copy it has never had. What that account is offered
 * instead is #189's.
 */
function pausedSyncDate() {
  return isCloudWritePaused() ? getLastCloudSyncDate(state.currentPrism?.id) : null;
}

/**
 * A lapsed Membership pauses cloud writes (#212). The failure mode is not lost
 * data — the cloud copy is kept and still readable — it is a member editing
 * for six weeks believing it is going up, so the state is stated in full and
 * dated rather than left to the small indicator alone.
 *
 * Re-rendered from renderAll() because the date is per-PRISM: switching PRISM
 * re-renders in place and would otherwise leave the previous one's date up.
 */
function renderSyncPausedNotice() {
  const { syncPausedNotice, syncPausedDetail } = state.elements;
  if (!syncPausedNotice) return;
  const lastSync = pausedSyncDate();
  if (lastSync && syncPausedDetail) {
    syncPausedDetail.textContent = pausedSyncDetail(lastSync);
  }
  syncPausedNotice.style.display = lastSync ? '' : 'none';
}

/**
 * The server refused this PRISM a cloud copy: the account is at its 25 cloud
 * PRISMs (#209), or the PRISM belongs to another account (#579). It is still
 * here, so say where it lives and why. Per-PRISM, so re-rendered from
 * renderAll() like the paused notice.
 */
function renderLocalOnlyNotice() {
  const { localOnlyNotice, localOnlyReason } = state.elements;
  if (!localOnlyNotice) return;
  if (localOnlyReason) {
    localOnlyReason.textContent = isOtherAccountPrism(state.currentPrism?.id)
      ? 'It belongs to another account.'
      : 'You have 25 cloud PRISMs.';
  }
  localOnlyNotice.style.display = isPrismLocalOnly(state.currentPrism?.id) ? '' : 'none';
}

function setupSyncStatus() {
  const { syncStatus, btnSyncNow } = state.elements;
  if (!syncStatus || !btnSyncNow) return;

  // Visibility follows auth rather than a one-shot check here: auth can now
  // resolve after this runs (a CDN load that failed and was retried), and a
  // one-shot check would leave the sync controls hidden for the rest of the
  // session even once the user is known to be signed in (#199).
  const applyVisibility = (user) => {
    const paused = !!user && !!pausedSyncDate();
    syncStatus.style.display = user ? '' : 'none';
    // Nothing to sync while writes are paused, so the button would only lie.
    btnSyncNow.style.display = user && !paused ? '' : 'none';
    // A failed load keeps its label: it is the one that offers the retry (#563).
    if (paused && !isCloudLoadFailed()) {
      syncStatus.textContent = 'Sync paused';
      syncStatus.className = 'sync-status-indicator sync-status-paused';
    }
    renderSyncPausedNotice();
  };
  applyVisibility(getCurrentUser());
  onAuthChange(applyVisibility);

  let lastSyncedAt = null;
  let statusInterval = null;

  function updateStatusText() {
    if (!lastSyncedAt) return;
    const mins = Math.floor((Date.now() - lastSyncedAt) / 60000);
    if (mins < 1) {
      syncStatus.textContent = 'Synced just now';
    } else {
      syncStatus.textContent = `Synced ${mins}m ago`;
    }
  }

  function showStatus(status) {
    clearInterval(statusInterval);
    if (status === 'syncing') {
      syncStatus.textContent = 'Syncing…';
      syncStatus.className = 'sync-status-indicator';
    } else if (status === 'synced') {
      lastSyncedAt = Date.now();
      updateStatusText();
      syncStatus.className = 'sync-status-indicator sync-status-ok';
      statusInterval = setInterval(updateStatusText, 60000);
    } else if (status === 'failed') {
      syncStatus.textContent = 'Sync failed — Retry';
      syncStatus.className = 'sync-status-indicator sync-status-failed';
    } else if (status === 'local-only') {
      syncStatus.textContent = 'On this device only';
      syncStatus.className = 'sync-status-indicator sync-status-paused';
    }
    renderLocalOnlyNotice();
  }
  onSyncStatusChange(showStatus);
  // The cloud load ran before this page listened (#563).
  if (isCloudLoadFailed()) showStatus('failed');

  async function retry() {
    if (!isCloudLoadFailed()) return forceSyncCurrentPrism();
    showStatus('syncing');
    await retryCloudLoad();
    if (isCloudLoadFailed()) showStatus('failed');
  }

  syncStatus.addEventListener('click', () => {
    if (syncStatus.classList.contains('sync-status-failed')) {
      retry();
    }
  });

  btnSyncNow.addEventListener('click', async () => {
    btnSyncNow.loading = true;
    try {
      await retry();
    } finally {
      btnSyncNow.loading = false;
    }
  });
}
