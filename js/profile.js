/**
 * PRISM Profile Page
 * Handles user profile, PRISM management, and account settings
 */

import { startAuth, onAuthChange, getCurrentUser, signOut, updatePassword, updateEmail, updateAuthUI, ensureAuthReady, canPaintAuthState, connectDiscord, getIdentities, disconnectIdentity, deleteAccount } from './modules/auth.js';
import { getAllPrisms, setCurrentPrism, deletePrism, savePrism, getCurrentPrism, getLastCloudSyncDate, syncWithSupabase, queueSurplusSync } from './modules/storage.js';
import { surplusBackup, isSurplusBackup, restoreSurplus } from './modules/surplus.js';
import { renderCloudLoadNotice } from './layout.js';
import { createPrism, processCards } from './modules/processor.js';
import { downloadJSON, downloadFile } from './modules/export.js';
import { buildPrismFromJson, unreadableDecks } from './modules/prism-import.js';
import { isMembershipDrawerAvailable, getSubscription, isEntitled, openBillingPortal, redeemCode, isYearCode, getYearMembershipEnd } from './modules/billing.js';
import { initMembershipDrawer } from './modules/membership.js';
import { showError, showSuccess } from './core/notifications.js';
import { escapeHtml, getLogicalDeckCount, pausedSyncDetail } from './core/utils.js';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from './modules/supabase-client.js';

// DOM Elements
let elements = {};

function getElements() {
  return {
    // Profile sections
    profileLoading: document.getElementById('profile-loading'),
    profileLoggedOut: document.getElementById('profile-logged-out'),
    profileLoggedIn: document.getElementById('profile-logged-in'),
    profileEmail: document.getElementById('profile-email'),
    profileAvatar: document.getElementById('profile-avatar'),
    profileMeta: document.getElementById('profile-meta'),
    accountEmailCaption: document.getElementById('account-email-caption'),
    artistPageSection: document.getElementById('artist-page-section'),
    artistPageName: document.getElementById('artist-page-name'),
    btnViewArtistPage: document.getElementById('btn-view-artist-page'),

    // PRISMs list
    prismsList: document.getElementById('prisms-list'),
    btnNewPrism: document.getElementById('btn-new-prism'),

    // Email change (dialog)
    emailDialog: document.getElementById('email-dialog'),
    btnOpenEmailDialog: document.getElementById('btn-open-email-dialog'),
    changeEmailForm: document.getElementById('change-email-form'),
    newEmail: document.getElementById('new-email'),
    emailError: document.getElementById('email-error'),
    emailSuccess: document.getElementById('email-success'),
    btnChangeEmail: document.getElementById('btn-change-email'),

    // Password change (dialog)
    passwordDialog: document.getElementById('password-dialog'),
    btnOpenPasswordDialog: document.getElementById('btn-open-password-dialog'),
    changePasswordForm: document.getElementById('change-password-form'),
    newPassword: document.getElementById('new-password'),
    confirmPassword: document.getElementById('confirm-password'),
    passwordError: document.getElementById('password-error'),
    passwordSuccess: document.getElementById('password-success'),
    btnChangePassword: document.getElementById('btn-change-password'),

    // Discord
    discordCaption: document.getElementById('discord-caption'),
    btnConnectDiscord: document.getElementById('btn-connect-discord'),
    btnDisconnectDiscord: document.getElementById('btn-disconnect-discord'),

    // Data download / restore
    btnDownloadData: document.getElementById('btn-download-data'),
    restoreDialog: document.getElementById('restore-dialog'),
    btnOpenRestoreDialog: document.getElementById('btn-open-restore-dialog'),
    profileJsonInput: document.getElementById('profile-json-input'),

    // Delete account
    deleteAccountDialog: document.getElementById('delete-account-dialog'),
    btnOpenDeleteAccountDialog: document.getElementById('btn-open-delete-account-dialog'),
    btnConfirmDeleteAccount: document.getElementById('btn-confirm-delete-account'),
    deleteAccountConfirm: document.getElementById('delete-account-confirm'),
    deleteAccountError: document.getElementById('delete-account-error'),

    // Subscription
    subscriptionSection: document.getElementById('subscription-section'),
    subscriptionStatusTag: document.getElementById('subscription-status-tag'),
    subscriptionCaption: document.getElementById('subscription-caption'),
    btnManageBilling: document.getElementById('btn-manage-billing'),
    backerCodeCard: document.getElementById('backer-code-card'),
    backerCodeForm: document.getElementById('backer-code-form'),
    backerCode: document.getElementById('backer-code'),
    btnRedeemCode: document.getElementById('btn-redeem-code'),
    backerCodeMessage: document.getElementById('backer-code-message'),
    yearCodeDialog: document.getElementById('year-code-dialog'),
    btnConfirmYearCode: document.getElementById('btn-confirm-year-code'),
    profileLoggedOutText: document.getElementById('profile-logged-out-text'),

    // Auth
    btnProfileLogin: document.getElementById('btn-profile-login'),
    btnProfileLogout: document.getElementById('btn-profile-logout'),
    authDialog: document.getElementById('auth-dialog'),

    // Delete PRISM dialog
    deletePrismDialog: document.getElementById('delete-prism-dialog'),
    deletePrismName: document.getElementById('delete-prism-name'),
    btnCancelDeletePrism: document.getElementById('btn-cancel-delete-prism'),
    btnConfirmDeletePrism: document.getElementById('btn-confirm-delete-prism')
  };
}

// PRISM id pending deletion while the confirm dialog is open.
let pendingDeleteId = null;

// Arrived through /redeem, the address on the printed cards (netlify.toml).
// Read off the URL, which the reload after a sign-in keeps.
const redeemRequested = new URLSearchParams(location.search).has('redeem');
let redeemShown = false;

// The account's Discord identity, as the Discord row last read it.
let discordIdentity = null;
// Bumped per Discord row render, so a slow identity read never paints over a newer one.
let discordRowSeq = 0;

async function init() {
  // Wait for Web Awesome components, for this function's own rendering below.
  // Auth itself doesn't need the wait.
  await new Promise(resolve => setTimeout(resolve, 100));

  await startAuth();

  // Get elements
  elements = getElements();

  // Setup event listeners
  setupEventListeners();
  initMembershipDrawer();

  // Subscribe to auth changes
  onAuthChange(handleAuthChange);

  // Initial render based on current auth state — but only once auth has a
  // verdict. Before that a null user means "unknown", and rendering the
  // logged-out page (and repainting the nav) at a signed-in user is #199.
  // The loading skeleton stays up until the SDK retry resolves it.
  if (canPaintAuthState()) handleAuthChange(getCurrentUser());

  // Returning from Stripe Checkout
  const checkoutResult = new URLSearchParams(window.location.search).get('checkout');
  if (checkoutResult) {
    if (checkoutResult === 'success') {
      // Stripe redirects here before the webhook necessarily lands, so don't
      // claim the subscription is already active — the card below may still
      // read "Free" for a moment.
      showSuccess('Payment received. Your Membership will activate shortly.');
    } else if (checkoutResult === 'cancel') {
      showError('Checkout was cancelled — you have not been charged.');
    }
    history.replaceState(null, '', window.location.pathname);
  }
}

function setupEventListeners() {
  // Profile login button
  if (elements.btnProfileLogin) {
    elements.btnProfileLogin.addEventListener('click', () => {
      // Warm the lazily-loaded SDK while the user types credentials
      ensureAuthReady();
      if (elements.authDialog) {
        elements.authDialog.setAttribute('open', '');
      }
    });
  }

  // Profile logout button
  if (elements.btnProfileLogout) {
    elements.btnProfileLogout.addEventListener('click', async () => {
      try {
        await signOut();
        window.location.href = 'index.html';
      } catch (err) {
        console.error('Logout error:', err);
      }
    });
  }

  // New PRISM button
  if (elements.btnNewPrism) {
    elements.btnNewPrism.addEventListener('click', handleNewPrism);
  }

  // Any dialog footer Cancel closes its own dialog
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dialog-close]');
    if (btn) btn.closest('wa-dialog')?.removeAttribute('open');
  });

  // Change email dialog
  if (elements.btnOpenEmailDialog) {
    elements.btnOpenEmailDialog.addEventListener('click', () => {
      if (elements.emailError) elements.emailError.hidden = true;
      if (elements.emailSuccess) elements.emailSuccess.hidden = true;
      elements.emailDialog?.setAttribute('open', '');
    });
  }
  if (elements.changeEmailForm) {
    elements.changeEmailForm.addEventListener('submit', handleChangeEmail);
  }
  if (elements.btnChangeEmail) {
    elements.btnChangeEmail.addEventListener('click', () => elements.changeEmailForm?.requestSubmit());
  }

  // Change password dialog
  if (elements.btnOpenPasswordDialog) {
    elements.btnOpenPasswordDialog.addEventListener('click', () => {
      if (elements.passwordError) elements.passwordError.hidden = true;
      if (elements.passwordSuccess) elements.passwordSuccess.hidden = true;
      elements.passwordDialog?.setAttribute('open', '');
    });
  }
  if (elements.changePasswordForm) {
    elements.changePasswordForm.addEventListener('submit', handleChangePassword);
  }
  if (elements.btnChangePassword) {
    elements.btnChangePassword.addEventListener('click', () => elements.changePasswordForm?.requestSubmit());
  }

  // Discord: Connect leaves for Discord and comes back here (#556)
  if (elements.btnConnectDiscord) {
    elements.btnConnectDiscord.addEventListener('click', async () => {
      elements.btnConnectDiscord.loading = true;
      try {
        await connectDiscord();
      } catch (err) {
        console.error('Connect Discord error:', err);
        showError(err.message || 'Could not connect Discord.');
        elements.btnConnectDiscord.loading = false;
      }
    });
    // Back from Discord can restore this page from the back/forward cache, still spinning.
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) elements.btnConnectDiscord.loading = false;
    });
  }
  if (elements.btnDisconnectDiscord) {
    elements.btnDisconnectDiscord.addEventListener('click', async () => {
      if (!discordIdentity) return;
      elements.btnDisconnectDiscord.loading = true;
      try {
        await disconnectIdentity(discordIdentity);
        showSuccess('Discord disconnected.');
        const user = getCurrentUser();
        if (user) await renderDiscordRow(user);
      } catch (err) {
        console.error('Disconnect Discord error:', err);
        showError(err.message || 'Could not disconnect Discord.');
      } finally {
        elements.btnDisconnectDiscord.loading = false;
      }
    });
  }

  // Download my data — one .json backup per PRISM and one for the surplus list
  // (each restorable on its own)
  if (elements.btnDownloadData) {
    elements.btnDownloadData.addEventListener('click', () => {
      const prisms = getAllPrisms();
      const surplus = surplusBackup();
      if (prisms.length === 0 && !surplus) {
        showError('Nothing to download yet.');
        return;
      }
      prisms.forEach(prism => downloadJSON(prism));
      if (surplus) downloadFile(surplus, 'prism_surplus_list.json', 'application/json');
    });
  }

  // Restore from backup — a PRISM's file becomes a NEW PRISM
  if (elements.btnOpenRestoreDialog) {
    elements.btnOpenRestoreDialog.addEventListener('click', () => {
      elements.restoreDialog?.setAttribute('open', '');
    });
  }
  if (elements.profileJsonInput) {
    elements.profileJsonInput.addEventListener('change', handleRestoreBackup);
  }

  // Delete account
  if (elements.btnOpenDeleteAccountDialog) {
    elements.btnOpenDeleteAccountDialog.addEventListener('click', () => {
      elements.deleteAccountConfirm.value = '';
      elements.btnConfirmDeleteAccount.disabled = true;
      elements.deleteAccountError.hidden = true;
      elements.deleteAccountDialog?.setAttribute('open', '');
    });
  }
  elements.deleteAccountConfirm?.addEventListener('input', () => {
    elements.btnConfirmDeleteAccount.disabled = elements.deleteAccountConfirm.value !== 'DELETE';
  });
  elements.btnConfirmDeleteAccount?.addEventListener('click', async () => {
    elements.btnConfirmDeleteAccount.loading = true;
    elements.deleteAccountError.hidden = true;
    try {
      await deleteAccount();
      window.location.href = 'index.html';
    } catch (err) {
      console.error('Account deletion error:', err);
      elements.deleteAccountError.textContent = err.message;
      elements.deleteAccountError.hidden = false;
      elements.btnConfirmDeleteAccount.loading = false;
    }
  });

  if (redeemRequested && elements.profileLoggedOutText) {
    elements.profileLoggedOutText.textContent = 'Sign in or create a free account to redeem your code. If we email you a link to confirm your address, open it, then come back to prismmtg.com/redeem.';
  }

  // Redeem a code. The emailed link carries the code in the hash, which
  // never reaches a server or analytics; prefill it and drop it from the URL.
  // sessionStorage keeps it across a Discord sign-in redirect in this tab.
  if (elements.backerCodeForm) {
    const linked = new URLSearchParams(location.hash.slice(1)).get('claim');
    if (linked) {
      try { sessionStorage.setItem(CLAIM_CODE_KEY, linked); } catch { /* prefill still works this load */ }
      history.replaceState(null, '', location.pathname + location.search);
    }
    let pending = linked;
    try { pending ??= sessionStorage.getItem(CLAIM_CODE_KEY); } catch { /* no storage, no carry-over */ }
    if (pending && elements.backerCode) elements.backerCode.value = pending;
    elements.backerCodeForm.addEventListener('submit', (e) => {
      e.preventDefault();
      const code = enteredCode();
      if (!code) return;
      // The year starts at once, so its terms come first (#574).
      if (isYearCode(code)) {
        yearCodeAccount = getCurrentUser()?.id;
        elements.yearCodeDialog.setAttribute('open', '');
      } else handleRedeemCode(code);
    });
    elements.btnConfirmYearCode.addEventListener('click', () => {
      elements.yearCodeDialog.removeAttribute('open');
      // Another tab can switch accounts while the question is open, and a code spends once.
      if (getCurrentUser()?.id !== yearCodeAccount) {
        elements.backerCodeMessage.style.color = 'var(--wa-color-danger-text)';
        elements.backerCodeMessage.textContent = 'The signed-in account changed, so the code was not used. Check the account above, then redeem it again.';
        elements.backerCodeMessage.hidden = false;
        return;
      }
      handleRedeemCode(enteredCode());
    });
  }

  // Manage billing — redirect to Stripe's hosted portal
  if (elements.btnManageBilling) {
    elements.btnManageBilling.addEventListener('click', async () => {
      elements.btnManageBilling.loading = true;
      try {
        await openBillingPortal(); // navigates away on success
      } catch (err) {
        console.error('Billing portal error:', err);
        showError(err.message || 'Could not open the billing portal.');
        elements.btnManageBilling.loading = false;
      }
    });
    // Back from the Stripe portal can restore this page from the back/forward cache, still spinning.
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) elements.btnManageBilling.loading = false;
    });
  }

  // Delete PRISM dialog
  if (elements.btnCancelDeletePrism) {
    elements.btnCancelDeletePrism.addEventListener('click', () => {
      pendingDeleteId = null;
      elements.deletePrismDialog?.removeAttribute('open');
    });
  }
  if (elements.btnConfirmDeletePrism) {
    elements.btnConfirmDeletePrism.addEventListener('click', () => {
      if (pendingDeleteId) {
        deletePrism(pendingDeleteId);
        renderPrismsList();
      }
      pendingDeleteId = null;
      elements.deletePrismDialog?.removeAttribute('open');
    });
  }
}

// The account the 1-year question was opened for.
let yearCodeAccount;

function handleAuthChange(user) {
  // Update nav auth UI
  updateAuthUI(user);

  // Auth resolved — hide the loading skeleton
  if (elements.profileLoading) elements.profileLoading.style.display = 'none';

  if (user) {
    // Show logged in state - use style.display for reliability with Web Awesome CSS
    if (elements.profileLoggedOut) elements.profileLoggedOut.style.display = 'none';
    if (elements.profileLoggedIn) {
      elements.profileLoggedIn.hidden = false;
      elements.profileLoggedIn.style.display = '';
    }
    if (elements.profileEmail) elements.profileEmail.textContent = user.email;
    if (elements.accountEmailCaption) elements.accountEmailCaption.textContent = user.email;
    if (elements.profileAvatar) {
      elements.profileAvatar.setAttribute('initials', (user.email?.[0] || 'P').toUpperCase());
    }
    if (elements.profileMeta) {
      const prisms = getAllPrisms();
      const deckCount = prisms.reduce((n, p) => n + getLogicalDeckCount(p), 0);
      const since = user.created_at
        ? new Date(user.created_at).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
        : null;
      elements.profileMeta.textContent =
        `${prisms.length} PRISM${prisms.length === 1 ? '' : 's'} · ` +
        `${deckCount} deck${deckCount === 1 ? '' : 's'}` +
        (since ? ` · member since ${since}` : '');
    }

    // Load PRISMs
    renderPrismsList();

    // Subscription section (hidden unless enforcement flag or PRISM_DEBUG)
    renderSubscriptionSection();
    renderArtistPageSection(user);
    renderDiscordRow(user);
  } else {
    // Show logged out state
    if (elements.profileLoggedOut) elements.profileLoggedOut.style.display = '';
    if (elements.profileLoggedIn) elements.profileLoggedIn.style.display = 'none';
    if (elements.subscriptionSection) elements.subscriptionSection.hidden = true;
    if (elements.artistPageSection) elements.artistPageSection.hidden = true;
  }
}

/**
 * The Discord row (#556): the connected Discord username, Connect when there
 * is none, and Disconnect only while the account keeps another way to sign in
 * (Supabase refuses to remove the last one).
 */
async function renderDiscordRow(user) {
  const { discordCaption: caption, btnConnectDiscord: connect, btnDisconnectDiscord: disconnect } = elements;
  if (!caption) return;
  const seq = ++discordRowSeq;
  let identities;
  try {
    identities = await getIdentities();
  } catch (err) {
    if (seq !== discordRowSeq || user.id !== getCurrentUser()?.id) return;
    console.error('Identity lookup failed:', err);
    caption.textContent = "Couldn't check your Discord connection.";
    discordIdentity = null;
    connect.hidden = disconnect.hidden = true;
    return;
  }
  if (seq !== discordRowSeq || user.id !== getCurrentUser()?.id) return;
  discordIdentity = identities.find(i => i.provider === 'discord') || null;
  const onlyWay = identities.length < 2;
  const username = discordIdentity?.identity_data?.full_name || discordIdentity?.identity_data?.name;
  connect.hidden = !!discordIdentity;
  disconnect.hidden = !discordIdentity || onlyWay;
  if (!discordIdentity) caption.textContent = 'Connect it to sign in with Discord too';
  else caption.textContent = `Connected${username ? ` as ${username}` : ''}`
    + (onlyWay ? '. Your account was made with Discord, so it stays connected.' : '');
}

/**
 * Link to the account's gallery Artist page, if it owns one (#345). A public
 * anon-key read, like the gallery's; a failure just leaves the section hidden.
 */
async function renderArtistPageSection(user) {
  const section = elements.artistPageSection;
  if (!section) return;
  section.hidden = true;
  try {
    const res = await fetch(`${SUPABASE_URL}/rest/v1/gallery_artists?user_id=eq.${encodeURIComponent(user.id)}&select=id,name&limit=1`,
      { headers: { apikey: SUPABASE_ANON_KEY, Authorization: `Bearer ${SUPABASE_ANON_KEY}` } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const [artist] = await res.json();
    if (!artist || user.id !== getCurrentUser()?.id) return;
    elements.artistPageName.textContent = artist.name;
    elements.btnViewArtistPage.setAttribute('href', `gallery.html?artist=${encodeURIComponent(artist.id)}`);
    section.hidden = false;
  } catch (err) {
    console.error('Artist page lookup failed:', err);
  }
}

/**
 * Show subscription state on the profile page. The section stays hidden
 * unless payment enforcement is switched on (app_config) or the PRISM_DEBUG
 * localStorage flag is set — the payment pipe ships ahead of the paid tier.
 */
async function renderSubscriptionSection() {
  const section = elements.subscriptionSection;
  if (!section) return;

  if (!(await isMembershipDrawerAvailable())) {
    section.hidden = true;
    return;
  }

  // The row is still needed for the renewal date and which rail the user is on.
  // Only the entitled/not boolean moved to is_entitled(); a Founder is entitled
  // with no row at all, so every read of it below is optional-chained.
  const user = getCurrentUser();
  // yearEnd: a running 1-year code, which has no subscriptions row either.
  const [subscription, yearEnd, active] = await Promise.all([getSubscription(), getYearMembershipEnd(), isEntitled()]);
  const tag = elements.subscriptionStatusTag;
  const caption = elements.subscriptionCaption;
  if (!user || user !== getCurrentUser()) return;
  section.hidden = false;
  if (tag) tag.hidden = false;
  // Dunning, not entitlement: past_due and unpaid stay entitled on purpose
  // (the rail's own retry window — #187), but the user still has to fix a card.
  // This list is presentation, not the membership rule, which lives only in
  // is_entitled().
  const paymentFailed = ['past_due', 'unpaid'].includes(subscription?.status);

  if (active && paymentFailed) {
    if (tag) { tag.setAttribute('variant', 'warning'); tag.textContent = 'Past due'; }
    if (caption) caption.textContent = 'Your last payment failed. Use Manage billing to update your card. Your Membership stays active while your card is retried.';
  } else if (active) {
    if (tag) { tag.setAttribute('variant', 'success'); tag.textContent = 'Member'; }
    if (caption) {
      // The Membership ends on that date; access does not. A lapse pauses cloud
      // writes and leaves everything readable, editable and exportable forever
      // (PRODUCT.md, "Gate adding, never access"), so the word here is
      // Membership — never access, locked or lost (CONTEXT.md, Paused sync).
      // A lapsed subscription keeps its row, so only a live one says anything
      // here: the Membership is then a 1-year code's or a Founder's.
      const live = ['active', 'trialing'].includes(subscription?.status);
      const renews = live && !subscription.cancel_at_period_end;
      const periodEnd = live ? subscription.current_period_end : null;
      const endDate = !renews && yearEnd && new Date(yearEnd) > new Date(periodEnd ?? 0) ? yearEnd : periodEnd;
      const periodSentence = endDate ? ` ${renews ? 'Renews' : 'Membership ends'} ${formatDate(endDate)}.` : '';
      // Only mention cancellation where the button that does it is visible —
      // Patreon/Founder members hit this same branch with no Stripe row (#218) —
      // and never offer to cancel a Membership that is already ending (#252).
      const cancelHint = renews
        ? ' Manage Billing also lets you cancel your membership.'
        : '';
      caption.textContent = `Thanks for supporting PRISM.${periodSentence}${cancelHint}`;
    }
  } else {
    // A lapse pauses cloud writes and keeps cloud reads (#212). Say so, and
    // date it: a member who has cloud data behind them needs to know their
    // edits stopped going up, not just that they are no longer billed. An
    // account with no cloud copy has no sync to pause and keeps the pre-lapse
    // wording — what it is offered instead is #189's.
    const lastSync = getLastCloudSyncDate();
    if (lastSync) {
      if (tag) { tag.setAttribute('variant', 'warning'); tag.textContent = 'Sync paused'; }
      if (caption) {
        caption.textContent =
          `Cloud sync is paused. ${pausedSyncDetail(lastSync)} It stays readable on every device you sign in on.`;
      }
    } else {
      if (tag) tag.hidden = true;
      if (caption) caption.textContent = 'Your PRISMs stay on this device. Membership adds cloud sync and Extras.';
    }
  }

  // Stripe rail only: a Patreon member or Founder has no subscriptions row and
  // no Stripe customer, so the portal has nothing to show them.
  if (elements.btnManageBilling) elements.btnManageBilling.hidden = !subscription;
  // A Stripe member who backed can still redeem and then cancel, and a 1-year
  // code can give way to a lifetime one. A Founder or Patreon member (entitled,
  // no row) has no use for it, unless /redeem sent them: then they are told why.
  if (elements.backerCodeCard) {
    elements.backerCodeCard.hidden = active && !subscription && !yearEnd && !redeemRequested;
    if (redeemRequested && !redeemShown) {
      redeemShown = true;
      elements.backerCodeCard.scrollIntoView({ block: 'center' });
      elements.backerCode?.focus();
    }
  }
}

const CLAIM_CODE_KEY = 'prism_claim_code';
// Subscription statuses Stripe still charges, so a claim should prompt a cancel.
const BILLING_STATUSES = ['active', 'trialing', 'past_due'];

// What redeemCode answers, for either kind of code.
const REDEEM_MESSAGES = {
  already_founder: ['neutral', 'This account is already a Founder, so the code was not used. You can give it to someone else.'],
  invalid: ['danger', 'That code does not match. Check it against your email or card and try again.'],
  rate_limited: ['danger', 'Too many tries. Wait an hour, then try again.'],
};

const LIFETIME_CODE_MESSAGES = {
  ...REDEEM_MESSAGES,
  claimed: ['success', 'Your lifetime Membership is on this account now.'],
  yours: ['success', 'This code is already on this account: your lifetime Membership is active.'],
  used: ['danger', 'That code has already been redeemed. If that was not you, email prismmtg@gmail.com with your backer number.'],
};

const YEAR_CODE_MESSAGES = {
  ...REDEEM_MESSAGES,
  claimed: ['success', 'Your Membership has started. It lasts one year and does not renew.'],
  yours: ['success', 'This code is already on this account. Its year started when you redeemed it.'],
  used: ['danger', 'That code has already been redeemed. If that was not you, email prismmtg@gmail.com with a photo of your card.'],
  cancelled: ['danger', 'That code has been cancelled. Email prismmtg@gmail.com with a photo of your card.'],
  already_member: ['neutral', 'This account already has a paid Membership, so the code was not used. Redeem it after your Membership ends, or give it to someone else.'],
  already_running: ['neutral', 'This account already has a 1-year code running, so this one was not used. Redeem it after that year ends, or give it to someone else.'],
};

function enteredCode() {
  const input = elements.backerCode;
  return (input?.value || input?.shadowRoot?.querySelector('input')?.value || '').trim();
}

async function handleRedeemCode(code) {
  const isYear = isYearCode(code);
  const messages = isYear ? YEAR_CODE_MESSAGES : LIFETIME_CODE_MESSAGES;
  try { sessionStorage.removeItem(CLAIM_CODE_KEY); } catch { /* nothing to clear */ }
  const message = elements.backerCodeMessage;
  if (message) message.hidden = true;
  if (elements.btnRedeemCode) elements.btnRedeemCode.loading = true;
  let tone, text;
  try {
    [tone, text] = messages[await redeemCode(code)] ?? messages.invalid;
    if (tone === 'success') {
      const sub = await getSubscription();
      if (!isYear && BILLING_STATUSES.includes(sub?.status) && !sub.cancel_at_period_end) {
        text += ' Cancel your paid Membership in Manage billing so you are not charged again.';
      }
      if (elements.backerCode) elements.backerCode.value = '';
      // The storage write gate is read once per load; re-sync so edits paused by
      // a lapse go up now, not on the next page load.
      await syncWithSupabase().catch(err => console.error('Sync after claim failed:', err));
      renderCloudLoadNotice();
      await renderSubscriptionSection();
    }
  } catch (err) {
    console.error('Code redeem failed:', err);
    [tone, text] = ['danger', 'Could not reach PRISM. Try again in a moment.'];
  } finally {
    if (elements.btnRedeemCode) elements.btnRedeemCode.loading = false;
  }
  if (message) {
    message.style.color = `var(--wa-color-${tone}-text${tone === 'neutral' ? '-subtle' : ''})`;
    message.textContent = text;
    message.hidden = false;
    // After a claim the card hides; keep the confirmation where it can be read.
    if (tone === 'success' && elements.backerCodeCard?.hidden) showSuccess(text);
  }
}

function renderPrismsList() {
  if (!elements.prismsList) return;

  const prisms = getAllPrisms();
  const currentPrism = getCurrentPrism();
  const currentPrismId = currentPrism?.id;

  if (prisms.length === 0) {
    elements.prismsList.innerHTML = `
      <wa-card appearance="outlined" style="text-align: center; padding: var(--wa-space-xl);">
        <div class="wa-stack wa-gap-m wa-align-items-center">
          <wa-icon name="layer-group" style="font-size: 2.5rem; color: var(--wa-color-neutral-text-subtle);"></wa-icon>
          <p style="color: var(--wa-color-neutral-text-subtle);">You don't have any PRISMs yet.</p>
          <wa-button href="build.html" variant="brand">
            <wa-icon slot="start" name="wand-magic-sparkles"></wa-icon>
            Create Your First PRISM
          </wa-button>
        </div>
      </wa-card>
    `;
    return;
  }

  elements.prismsList.innerHTML = prisms.map(prism => {
    const isActive = prism.id === currentPrismId;
    const deckCount = getLogicalDeckCount(prism);
    const cardCount = processCards(prism).reduce((n, card) => n + card.totalQuantity, 0);
    const sortedDecks = [...prism.decks].sort((a, b) => a.stripePosition - b.stripePosition);
    return `
    <wa-card class="prism-card ${isActive ? 'prism-active' : ''}" data-prism-id="${prism.id}">
      <div class="wa-stack wa-gap-s">
        <div class="wa-split wa-align-items-center">
          <span class="wa-heading-s">${escapeHtml(prism.name)}</span>
          ${isActive ? '<wa-tag size="s" variant="brand">Current</wa-tag>' : '<span></span>'}
        </div>
        <span class="wa-caption-m" style="color: var(--wa-color-neutral-text-subtle);">
          ${deckCount} deck${deckCount === 1 ? '' : 's'} · ${cardCount} card${cardCount === 1 ? '' : 's'} · updated ${formatDate(prism.updatedAt)}
        </span>
        <div class="wa-cluster wa-gap-2xs">
          ${sortedDecks.map(deck => `<span class="stripe-indicator" style="background: ${deck.color};"></span>`).join('')}
        </div>
        <div class="wa-cluster wa-gap-s" style="padding-block-start: var(--wa-space-xs);">
          <wa-button variant="brand" appearance="outlined" size="s" class="btn-open-prism" data-prism-id="${prism.id}">
            <wa-icon slot="start" name="wand-magic-sparkles"></wa-icon>
            Open
          </wa-button>
          <wa-button appearance="plain" variant="danger" size="s" class="btn-delete-prism" data-prism-id="${prism.id}" title="Delete PRISM">
            <wa-icon name="trash"></wa-icon>
          </wa-button>
        </div>
      </div>
    </wa-card>
  `;
  }).join('');

  // Add event listeners
  elements.prismsList.querySelectorAll('.btn-open-prism').forEach(btn => {
    btn.addEventListener('click', () => handleOpenPrism(btn.dataset.prismId));
  });

  elements.prismsList.querySelectorAll('.btn-delete-prism').forEach(btn => {
    btn.addEventListener('click', () => handleDeletePrism(btn.dataset.prismId));
  });
}

function handleOpenPrism(prismId) {
  setCurrentPrism(prismId);
  window.location.href = 'build.html';
}

/**
 * Stage a PRISM for deletion and open the confirmation dialog. The actual
 * delete runs from the dialog's confirm button (see setupEventListeners).
 * @param {string} prismId - ID of the PRISM to delete
 */
function handleDeletePrism(prismId) {
  const prisms = getAllPrisms();
  const prism = prisms.find(p => p.id === prismId);

  if (!prism) return;

  pendingDeleteId = prismId;
  if (elements.deletePrismName) elements.deletePrismName.textContent = prism.name;
  elements.deletePrismDialog?.setAttribute('open', '');
}

function handleNewPrism() {
  const newPrism = createPrism('New PRISM');
  savePrism(newPrism);
  setCurrentPrism(newPrism.id);
  try { sessionStorage.setItem('prism_membership_created', newPrism.id); } catch { /* creation still succeeds */ }
  window.location.href = 'build.html';
}

/**
 * Restore a backup .json as a NEW PRISM (fresh id, existing PRISMs untouched),
 * or a surplus list backup into the surplus list.
 */
function handleRestoreBackup(e) {
  const file = e.target.files?.[0];
  if (!file) return;

  const reader = new FileReader();
  reader.onload = (event) => {
    try {
      const jsonData = JSON.parse(event.target.result);
      if (isSurplusBackup(jsonData)) {
        const count = restoreSurplus(jsonData);
        queueSurplusSync();
        elements.restoreDialog?.removeAttribute('open');
        showSuccess(`Restored ${count} card${count === 1 ? '' : 's'} on your surplus list.`);
        return;
      }
      const newPrism = buildPrismFromJson(jsonData, { preserveId: false });
      const unread = unreadableDecks(jsonData);
      savePrism(newPrism);
      renderPrismsList();
      elements.restoreDialog?.removeAttribute('open');
      showSuccess(`Imported "${newPrism.name}" as a new PRISM with ${newPrism.decks.length} deck${newPrism.decks.length === 1 ? '' : 's'}.${unread ? ` ${unread} could not be read.` : ''}`);
    } catch (err) {
      console.error('Backup restore error:', err);
      showError(err.message || 'Failed to parse JSON file. Please check the format.');
    }
  };
  reader.onerror = () => showError('Failed to read file. Please try again.');
  reader.readAsText(file);
  try { e.target.value = ''; } catch { /* wa-file-input may not allow value reset before upgrade */ }
}

async function handleChangeEmail(e) {
  e.preventDefault();

  const newEmailValue = elements.newEmail?.value;

  // Clear previous messages
  if (elements.emailError) elements.emailError.hidden = true;
  if (elements.emailSuccess) elements.emailSuccess.hidden = true;

  // Validate email
  if (!newEmailValue || !newEmailValue.includes('@')) {
    if (elements.emailError) {
      elements.emailError.textContent = 'Please enter a valid email address.';
      elements.emailError.hidden = false;
    }
    return;
  }

  try {
    if (elements.btnChangeEmail) elements.btnChangeEmail.loading = true;

    await updateEmail(newEmailValue);

    // Show success
    if (elements.emailSuccess) {
      elements.emailSuccess.textContent = 'Check your new email to confirm the change.';
      elements.emailSuccess.hidden = false;
    }

    // Clear form
    if (elements.newEmail) elements.newEmail.value = '';

  } catch (err) {
    console.error('Email update error:', err);
    if (elements.emailError) {
      elements.emailError.textContent = err.message || 'Failed to update email.';
      elements.emailError.hidden = false;
    }
  } finally {
    if (elements.btnChangeEmail) elements.btnChangeEmail.loading = false;
  }
}

async function handleChangePassword(e) {
  e.preventDefault();

  const newPass = elements.newPassword?.value;
  const confirmPass = elements.confirmPassword?.value;

  // Clear previous messages
  if (elements.passwordError) elements.passwordError.hidden = true;
  if (elements.passwordSuccess) elements.passwordSuccess.hidden = true;

  // Validate passwords match
  if (newPass !== confirmPass) {
    if (elements.passwordError) {
      elements.passwordError.textContent = 'Passwords do not match.';
      elements.passwordError.hidden = false;
    }
    return;
  }

  // Validate password length
  if (newPass.length < 6) {
    if (elements.passwordError) {
      elements.passwordError.textContent = 'Password must be at least 6 characters.';
      elements.passwordError.hidden = false;
    }
    return;
  }

  try {
    if (elements.btnChangePassword) elements.btnChangePassword.loading = true;

    await updatePassword(newPass);

    // Show success
    if (elements.passwordSuccess) {
      elements.passwordSuccess.textContent = 'Password updated successfully!';
      elements.passwordSuccess.hidden = false;
    }

    // Clear form
    if (elements.newPassword) elements.newPassword.value = '';
    if (elements.confirmPassword) elements.confirmPassword.value = '';

  } catch (err) {
    console.error('Password update error:', err);
    if (elements.passwordError) {
      elements.passwordError.textContent = err.message || 'Failed to update password.';
      elements.passwordError.hidden = false;
    }
  } finally {
    if (elements.btnChangePassword) elements.btnChangePassword.loading = false;
  }
}

// Utility functions
function formatDate(dateString) {
  if (!dateString) return 'Unknown';
  const date = new Date(dateString);
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
}

// Initialize when DOM is ready
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}
