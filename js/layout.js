/**
 * PRISM Shared Layout
 * Injects shared <head> resources, nav, header, footer, and auth dialog
 * into every page. Each HTML page only needs its <main> content.
 *
 * Usage:
 *   import { initLayout } from './js/layout.js';
 *   initLayout({ activePage: 'build', title: 'Build Your PRISM' });
 */

import { startAuth, getCurrentUser, onAuthChange, canPaintAuthState } from './modules/auth.js';
import { isEntitled, knownEntitlement, isMembershipDrawerAvailable } from './modules/billing.js';
import { hasStoredSession, loadSupabaseSdk } from './modules/supabase-client.js';
import {
  getColorScheme,
  setColorScheme,
  getPreferences,
  updatePreferences,
  getStripeNumbersMode,
  STRIPE_NUMBERS_MODES,
  getAllPrisms,
  getCurrentPrism,
  onSyncStatusChange,
  isCloudLoadFailed,
  retryCloudLoad,
} from './modules/storage.js';
import { applyColorScheme } from './modules/theme.js';
import { initGlobalErrorReporting } from './core/telemetry.js';
import { debounce, clickItemsOnKeyboardSelect } from './core/utils.js';

// Re-apply when the OS theme changes, but only while preference is 'auto'
window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  if (getColorScheme() === 'auto') applyColorScheme('auto');
});

// Every page in the nav, keyed by the activePage its own page passes
const NAV_PAGES = {
  build: { href: 'build.html', label: 'My PRISM', icon: 'layer-group' },
  swap: { href: 'swap-planner.html', label: 'Swap Planner', icon: 'right-left' },
  surplus: { href: 'surplus.html', label: 'Surplus list', icon: 'box-open' },
  land: { href: 'land-planner.html', label: 'Land Planner', icon: 'mountain' },
  compare: { href: 'compare-prisms.html', label: 'Compare PRISMs', icon: 'code-compare' },
  mpc: { href: 'mpc-stripes.html', label: 'MPC Stripes', icon: 'print' },
  calendar: { href: 'calendar.html', label: 'Calendar', icon: 'calendar' },
  gallery: { href: 'gallery.html', label: 'Gallery', icon: 'image' },
  guide: { href: 'guide.html', label: 'Guide', icon: 'book-open' },
  tools: { href: 'tools.html', label: 'Supplies', icon: 'paintbrush' },
};

const NAV_GROUPS = [
  { title: 'Explore', pages: ['calendar', 'gallery'] },
  { title: 'Getting started', pages: ['guide', 'tools'] },
];

// Extras are Members-only (ADR 0003): nobody else's nav contains them
const VISITOR_NAV = { links: ['build', 'surplus'], tabs: ['build', 'surplus', 'guide'], groups: NAV_GROUPS };
const MEMBER_NAV = {
  links: ['build', 'swap'],
  tabs: ['build', 'swap', 'surplus'],
  groups: [{ title: 'Tools', pages: ['surplus', 'land', 'compare', 'mpc'] }, ...NAV_GROUPS],
};

/**
 * Initialize shared layout components.
 * @param {Object} options
 * @param {string} options.activePage - Which nav link to highlight (a NAV_PAGES key; any other value marks none)
 */
export function initLayout(options = {}) {
  const { activePage = '' } = options;

  initGlobalErrorReporting();
  initButtonHrefFallback();
  injectHeadResources();
  injectHeader();
  injectTabBar();
  renderNav(activePage, isRememberedMember());
  injectFooter();
  injectAuthDialog();
  injectSettingsDrawer();
  const accountMenu = document.getElementById('account-menu');
  if (accountMenu) clickItemsOnKeyboardSelect(accountMenu);
  // Nothing here waits on Web Awesome: startAuth only sets style.display on
  // plain elements and attaches listeners, and both work before an upgrade.
  // Before startAuth, so the session-restore load can't fail unheard
  initCloudLoadNotice();
  startAuth();
  const updateNav = () => updateNavForMembership(activePage);
  onAuthChange(updateNav);
  onAuthChange(updateAccountMembership);
  updateNav();
  // A save follows a redeemed code too, so check Membership again, not only the count.
  // Not without a user: one may still be signing in, and signing out redraws the nav itself.
  // Debounced: a mark toggle saves too, and the count runs processCards
  window.addEventListener('prism:saved', debounce(() => (getCurrentUser() ? updateNav() : updateReuseCount()), 300));
}

// A failed cloud load stops cloud writes on every page (#563), so say so.
export function initCloudLoadNotice() {
  // build.html says it with its own indicator
  if (document.getElementById('sync-status')) return;
  onSyncStatusChange(renderCloudLoadNotice);
  onAuthChange(renderCloudLoadNotice);
}

// A load that works emits no status: call this after running one in place.
export function renderCloudLoadNotice() {
  const shown = document.getElementById('cloud-load-notice');
  if (!getCurrentUser() || !isCloudLoadFailed()) return shown?.remove();
  if (shown) return;

  const notice = document.createElement('wa-callout');
  notice.id = 'cloud-load-notice';
  notice.setAttribute('variant', 'warning');
  notice.setAttribute('role', 'alert');
  const text = document.createElement('p');
  text.textContent = "Sync failed: your PRISMs didn't load from the cloud. Changes stay on this device for now.";
  const retry = document.createElement('wa-button');
  retry.setAttribute('size', 's');
  retry.textContent = 'Retry';
  retry.addEventListener('click', async () => {
    retry.loading = true;
    await retryCloudLoad();
    retry.loading = false;
  });
  notice.append(text, retry);
  document.querySelector('main')?.prepend(notice);
}

// Whether the last Membership check on this device found a Member. It only picks
// which nav to draw while the real check runs, so links don't move under a Member.
const NAV_MEMBER_KEY = 'prism_nav_member';

function isRememberedMember() {
  try {
    return hasStoredSession() && localStorage.getItem(NAV_MEMBER_KEY) === '1';
  } catch {
    return false;
  }
}

function rememberMember(member) {
  try {
    if (member) localStorage.setItem(NAV_MEMBER_KEY, '1');
    else localStorage.removeItem(NAV_MEMBER_KEY);
  } catch { /* storage blocked: the nav waits for the check on every load */ }
}

// Bring everything that differs for Members in line with the Membership check:
// which nav is drawn, the hint for the next page, Compare PRISMs in build.html's
// menu, and the reuse count. It follows entitlement, not the enforcement flag:
// with the flag off every signed-in account is a Member.
export async function updateNavForMembership(activePage) {
  // No verdict yet: "no user" doesn't mean signed out. The drawn nav can still count
  if (!canPaintAuthState()) return updateReuseCount();
  const user = getCurrentUser();
  const answerOrGuess = user ? await isEntitled() : false;
  if (user !== getCurrentUser()) return;
  // A failed check says yes too, and that must not outlive the page: remember only the server's answer
  const known = user ? knownEntitlement() : false;
  if (known !== null) rememberMember(known);
  const entitled = known ?? answerOrGuess;
  renderNav(activePage, entitled);
  const compare = document.getElementById('btn-compare-prisms');
  if (compare) compare.hidden = !entitled;
  updateReuseCount();
}

// The Swap Planner count, in the header and in the tab bar
async function updateReuseCount() {
  if (!document.querySelector('.nav-reuse')) return;
  const prism = getCurrentPrism();
  let reuse = 0;
  if (prism?.decks?.length) {
    const { planSleeveReuse } = await import('./modules/sleeve-reuse.js');
    reuse = planSleeveReuse(prism).matches.length;
  }
  document.querySelectorAll('.nav-reuse').forEach((badge) => {
    badge.textContent = reuse;
    badge.hidden = !reuse;
    badge.setAttribute('aria-label', `${reuse} ${reuse === 1 ? 'sleeve' : 'sleeves'} to reuse`);
  });
}

/**
 * `<wa-button href>` only navigates once Web Awesome upgrades the element, so
 * until the kit arrives every link-button on the page is dead. On a slow or
 * blocked CDN that includes each page's primary CTA.
 *
 * Delegated from `document` rather than bound per element, so it also covers
 * anything a page adds later. It bails as soon as `wa-button` is defined:
 * `customElements.define` upgrades every matching element already in the
 * document synchronously, so a resolved constructor means WA owns the click and
 * nothing should navigate twice.
 */
function initButtonHrefFallback() {
  if (document.__prismHrefFallback) return;
  document.__prismHrefFallback = true;

  document.addEventListener('click', (event) => {
    if (window.customElements && customElements.get('wa-button')) return;
    const btn = event.target.closest?.('wa-button[href]');
    if (!btn || btn.hasAttribute('disabled')) return;
    const href = btn.getAttribute('href');
    if (!href) return;
    if (btn.getAttribute('target') === '_blank') window.open(href, '_blank', 'noopener');
    else window.location.href = href;
  });
}

// ============================================================
// <head> resource injection
// ============================================================

function injectHeadResources() {
  const head = document.head;

  // Web Awesome CDN — CSS links
  const WA_BASE = 'https://ka-p.webawesome.com/kit/da021fed1e5141f2/webawesome@3.16.0';
  const waStyles = [
    `${WA_BASE}/styles/themes/default.css`,
    `${WA_BASE}/styles/native.css`,
    `${WA_BASE}/styles/utilities.css`,
  ];
  waStyles.forEach(href => {
    if (!head.querySelector(`link[href="${href}"]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      head.appendChild(link);
    }
  });

  // Fonts
  const fonts = [
    'https://fonts.bunny.net/css2?family=Geist+Mono:wght@100..900&display=swap',
    'https://use.typekit.net/gbw6ibc.css',
  ];
  fonts.forEach(href => {
    if (!head.querySelector(`link[href="${href}"]`)) {
      const link = document.createElement('link');
      link.rel = 'stylesheet';
      link.href = href;
      head.appendChild(link);
    }
  });

  // Web Awesome autoloader (module)
  if (!head.querySelector('script[src*="webawesome.loader"]')) {
    const wa = document.createElement('script');
    wa.type = 'module';
    wa.src = `${WA_BASE}/webawesome.loader.js`;
    head.appendChild(wa);
  }

  // Custom theme overrides (CSS variables)
  if (!head.querySelector('style[data-prism-theme]')) {
    const style = document.createElement('style');
    style.setAttribute('data-prism-theme', '');
    style.textContent = `
      :root {
    --wa-color-brand-05: #180a2e;
    --wa-color-brand-10: #23173b;
    --wa-color-brand-20: #3a2e55;
    --wa-color-brand-30: #4d4169;
    --wa-color-brand-40: #60547e;
    --wa-color-brand-50: #7d719c;
    --wa-color-brand-60: #9c90bd;
    --wa-color-brand-70: #b5a9d7;
    --wa-color-brand-80: #cec2f2;
    --wa-color-brand-90: #eadeff;
    --wa-color-brand-95: #f6eeff;
    --wa-color-neutral-05: #121218;
    --wa-color-neutral-10: #1e1e25;
    --wa-color-neutral-20: #34353c;
    --wa-color-neutral-30: #47474f;
    --wa-color-neutral-40: #5a5a62;
    --wa-color-neutral-50: #76767f;
    --wa-color-neutral-60: #9797a0;
    --wa-color-neutral-70: #b0b0b9;
    --wa-color-neutral-80: #c9c9d3;
    --wa-color-neutral-90: #e5e5ef;
    --wa-color-neutral-95: #f2f2fc;
    --wa-color-success-05: #001900;
    --wa-color-success-10: #002500;
    --wa-color-success-20: #003d00;
    --wa-color-success-30: #025200;
    --wa-color-success-40: #216802;
    --wa-color-success-50: #42882e;
    --wa-color-success-60: #60a74d;
    --wa-color-success-70: #79c066;
    --wa-color-success-80: #90d97d;
    --wa-color-success-90: #aef89b;
    --wa-color-success-95: #bbffa8;
    --wa-color-warning-05: #1d0e00;
    --wa-color-warning-10: #2b1900;
    --wa-color-warning-20: #472e00;
    --wa-color-warning-30: #5f4000;
    --wa-color-warning-40: #795300;
    --wa-color-warning-50: #9c7100;
    --wa-color-warning-60: #bb8f24;
    --wa-color-warning-70: #d5a843;
    --wa-color-warning-80: #eec05d;
    --wa-color-warning-90: #ffdc7a;
    --wa-color-warning-95: #ffeca9;
    --wa-color-danger-05: #300;
    --wa-color-danger-10: #480001;
    --wa-color-danger-20: #700006;
    --wa-color-danger-30: #89101c;
    --wa-color-danger-40: #a22e31;
    --wa-color-danger-50: #c64f4e;
    --wa-color-danger-60: #e96f6b;
    --wa-color-danger-70: #ff8883;
    --wa-color-danger-80: #ffb0aa;
    --wa-color-danger-90: #ffd7d3;
    --wa-color-danger-95: #ffeae7;

    /* Semantic tokens (DESIGN.md §2.5). WA 3.11 renamed/dropped its own
       versions of these (neutral-text -> text-normal, etc.), so PRISM now
       defines them itself rather than relying on the CDN theme to. */
    --wa-color-surface-1: var(--wa-color-surface-default);
    --wa-color-surface-2: var(--wa-color-neutral-95);
    --wa-color-surface-3: var(--wa-color-neutral-90);
    --wa-color-neutral-stroke: var(--wa-color-neutral-80);
    --wa-color-neutral-text: var(--wa-color-neutral-20);
    --wa-color-neutral-text-subtle: var(--wa-color-neutral-40);
    /* WA's own token, used by every wa-caption-* utility and several components.
       PRISM never defined it, so caption color came from the CDN theme alone and
       a WA update could recolor it sitewide. Aliased to the PRISM subtle role so
       both stay in step. This also fixes dark mode: WA drops text-quiet to
       neutral-60, which DESIGN.md §2.6 forbids on dark (never darker than step
       80). The .wa-dark remap below resolves through this alias automatically,
       and PRISM's block is unlayered so it outranks @layer wa-theme either way. */
    --wa-color-text-quiet: var(--wa-color-neutral-text-subtle);
    --wa-color-brand-text: var(--wa-color-brand-30);
    --wa-color-brand-fill: var(--wa-color-brand-40);
    --wa-color-brand-fill-subtle: var(--wa-color-brand-90);
    --wa-color-brand-stroke: var(--wa-color-brand-50);
    --wa-color-brand-stroke-subtle: var(--wa-color-brand-70);
    --wa-color-success-text: var(--wa-color-success-40);
    --wa-color-success-fill: var(--wa-color-success-50);
    --wa-color-warning-text: var(--wa-color-warning-40);
    --wa-color-warning-surface: var(--wa-color-warning-90);
    --wa-color-warning-surface-subtle: var(--wa-color-warning-95);
    --wa-color-warning-stroke-subtle: var(--wa-color-warning-70);
    --wa-color-danger-text: var(--wa-color-danger-40);
    --wa-color-danger-surface: var(--wa-color-danger-90);
    --wa-color-danger-surface-subtle: var(--wa-color-danger-95);
    --wa-color-danger-border: var(--wa-color-danger-70);

    --wa-font-family-body: "halyard-micro",sans-serif;
    --wa-font-family-heading: "adobe-aldine", serif;
    --wa-font-family-code: "Geist Mono", monospace;
    --wa-font-family-longform: "adobe-aldine", serif;
    --wa-font-weight-body: 400;
    --wa-font-weight-heading: 600;
    --wa-font-weight-code: 400;
    --wa-font-weight-longform: 400;
    --wa-border-radius-scale: 0.5;
    --wa-border-width-scale: 1;
    --wa-space-scale: 1.125;
      }

      /* Dark-mode remap for the ramp-derived semantic tokens above (DESIGN.md
         §2.5: "surfaces to neutral-10/20/30, neutral-text to neutral-95,
         brand-text to brand-80, state text to the 80 step, state surfaces to
         the 20 step"). Tokens built from WA's own native tokens (surface-1,
         via surface-default) don't need a remap here — WA already themes those. */
      .wa-dark {
    --wa-color-surface-2: var(--wa-color-neutral-20);
    --wa-color-surface-3: var(--wa-color-neutral-30);
    --wa-color-neutral-stroke: var(--wa-color-neutral-30);
    --wa-color-neutral-text: var(--wa-color-neutral-95);
    --wa-color-neutral-text-subtle: var(--wa-color-neutral-80);
    --wa-color-brand-text: var(--wa-color-brand-80);
    --wa-color-brand-stroke: var(--wa-color-brand-70);
    /* WA's dark fill-loud is brand-50: white on it is 4.45:1. A 20% step toward
       brand-40 reaches 4.85:1 and stays >=3:1 against dark surfaces. */
    --wa-color-brand-fill-loud: color-mix(in srgb, var(--wa-color-brand-40) 20%, var(--wa-color-brand-50));
    --wa-color-success-text: var(--wa-color-success-80);
    --wa-color-warning-text: var(--wa-color-warning-80);
    --wa-color-warning-surface: var(--wa-color-warning-20);
    --wa-color-warning-surface-subtle: var(--wa-color-warning-10);
    --wa-color-danger-text: var(--wa-color-danger-80);
    --wa-color-danger-surface: var(--wa-color-danger-20);
    --wa-color-danger-surface-subtle: var(--wa-color-danger-10);
      }
    `;
    head.appendChild(style);
  }

  // Theme + palette always; dark mode honors the stored colorScheme preference
  document.documentElement.classList.add('wa-theme-default', 'wa-palette-default');
  applyColorScheme(getColorScheme());

  // Supabase SDK — eager-load only when a session may exist: a stored auth
  // token (returning user) or an auth redirect hash (an email
  // link, Discord). Anonymous visitors skip the SDK entirely; it loads on
  // demand when they open the login dialog (ensureAuthReady in auth.js).
  if (hasStoredSession() || window.location.hash.includes('access_token')) {
    loadSupabaseSdk();
  }

  // Favicon
  if (!head.querySelector('link[rel="icon"]')) {
    const fav = document.createElement('link');
    fav.rel = 'icon';
    fav.type = 'image/x-icon';
    fav.href = './assets/Prism-Small-Icon-Invert.svg';
    head.appendChild(fav);
  }

  // iOS Home Screen icon. 180x180, opaque, square corners on purpose: iOS
  // applies its own mask to web clips and composites transparent pixels
  // against black, so a pre-rounded source shows black wedges at the corners.
  // No `sizes` attribute — one source, iOS scales it per slot.
  // Pages ship this as a static tag too — Safari reads the head when the user
  // taps Add to Home Screen, so the static tag is the reliable path and this
  // is the fallback (same arrangement as the WA/font tags above).
  if (!head.querySelector('link[rel="apple-touch-icon"]')) {
    const touchIcon = document.createElement('link');
    touchIcon.rel = 'apple-touch-icon';
    touchIcon.href = './assets/apple-touch-icon.png';
    head.appendChild(touchIcon);
  }

  // Web App Manifest — Android/Chrome install metadata, and Safari 16.4+ reads
  // it for Home Screen web apps too (notably `display`).
  if (!head.querySelector('link[rel="manifest"]')) {
    const manifest = document.createElement('link');
    manifest.rel = 'manifest';
    manifest.href = './assets/site.webmanifest';
    head.appendChild(manifest);
  }

  // Browser UI tint; kept in sync with theme_color in site.webmanifest.
  if (!head.querySelector('meta[name="theme-color"]')) {
    const themeColor = document.createElement('meta');
    themeColor.name = 'theme-color';
    themeColor.content = '#281645';
    head.appendChild(themeColor);
  }

  // Home Screen label. Without this iOS uses <title>, which is long enough on
  // every page here to get truncated under the icon.
  if (!head.querySelector('meta[name="apple-mobile-web-app-title"]')) {
    const appTitle = document.createElement('meta');
    appTitle.name = 'apple-mobile-web-app-title';
    appTitle.content = 'PRISM';
    head.appendChild(appTitle);
  }

  // Custom CSS (skip if already loaded)
  if (!head.querySelector('link[href*="custom.css"]')) {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = 'css/custom.css';
    head.appendChild(css);
  }
}

// ============================================================
// Navigation: header links on desktop, tab bar and More drawer on phones
// ============================================================

/** The nav's three pieces as HTML, for a Member or for anyone else. */
export function navHtml(activePage, member) {
  const { links, tabs, groups } = member ? MEMBER_NAV : VISITOR_NAV;
  const current = (page) => (page === activePage ? ' aria-current="page"' : '');
  const icon = (page, slot = '') => `<wa-icon${slot} name="${NAV_PAGES[page].icon}"></wa-icon>`;
  const count = (page) => (page === 'swap' ? '<wa-badge class="nav-reuse" variant="brand" pill hidden></wa-badge>' : '');
  const link = (page, withIcon) =>
    `<a href="${NAV_PAGES[page].href}" class="nav-link"${current(page)}>${withIcon ? icon(page) : ''}<span>${NAV_PAGES[page].label}</span>${count(page)}</a>`;

  const menu = ({ title, pages }) => {
    const here = pages.includes(activePage);
    return `<wa-dropdown>
      <wa-button slot="trigger" appearance="plain" variant="neutral" with-caret${here ? ' class="has-current"' : ''}>${title}${here ? '<span class="visually-hidden">, current section</span>' : ''}</wa-button>
      ${pages.map(page => `<wa-dropdown-item href="${NAV_PAGES[page].href}"${current(page)}>${icon(page, ' slot="icon"')}${NAV_PAGES[page].label}</wa-dropdown-item>`).join('')}
    </wa-dropdown>`;
  };

  const rest = groups
    .map(({ title, pages }) => ({ title, pages: pages.filter(page => !tabs.includes(page)) }))
    .filter(({ pages }) => pages.length);
  const inMore = rest.some(({ pages }) => pages.includes(activePage));

  return {
    header: links.map(page => link(page)).join('') + groups.map(menu).join(''),
    tabs: `${tabs.map(page => `<a href="${NAV_PAGES[page].href}" class="tab-bar-item"${current(page)}><span class="tab-bar-icon">${icon(page)}${count(page)}</span><span>${NAV_PAGES[page].label}</span></a>`).join('')}
      <button type="button" id="btn-nav-more" class="tab-bar-item" aria-haspopup="dialog"${inMore ? ' aria-current="true"' : ''}><span class="tab-bar-icon"><wa-icon name="ellipsis"></wa-icon></span><span>More</span></button>`,
    more: `<div class="wa-stack wa-gap-l">${rest.map(({ title, pages }) => `<section class="wa-stack wa-gap-2xs">
        <h2 class="wa-heading-s">${title}</h2>
        ${pages.map(page => link(page, true)).join('')}
      </section>`).join('')}</div>`,
  };
}

function injectTabBar() {
  if (document.getElementById('tab-bar')) return;

  const bar = document.createElement('nav');
  bar.id = 'tab-bar';
  bar.className = 'tab-bar';
  bar.setAttribute('aria-label', 'Main');

  const more = document.createElement('wa-drawer');
  more.id = 'nav-more';
  more.setAttribute('label', 'More');
  more.setAttribute('placement', 'bottom');
  more.setAttribute('light-dismiss', '');

  document.body.appendChild(bar);
  document.body.appendChild(more);
}

/** What takes focus when a redraw replaces `old`: the same link, or the menu or button now holding it. */
export function navFocusTarget(area, old) {
  const href = old.getAttribute('href');
  const same = href
    ? area.querySelector(`[href="${href}"]`)
    : [...area.querySelectorAll('wa-button')].find(button => button.textContent === old.textContent);
  return same?.closest('wa-dropdown')?.querySelector('wa-button') || same
    || area.querySelector('#btn-nav-more') || area.querySelector('a');
}

let navDrawnFor = null; // true: the Member nav, false: everyone else's

function renderNav(activePage, member) {
  const header = document.getElementById('header-nav');
  const bar = document.getElementById('tab-bar');
  const more = document.getElementById('nav-more');
  if (!header || !bar || !more || navDrawnFor === member) return;
  const focused = navDrawnFor === null ? null : document.activeElement;
  const area = focused && [header, bar, more].find(el => el.contains(focused));
  const oldButton = document.getElementById('btn-nav-more');
  navDrawnFor = member;

  const html = navHtml(activePage, member);
  header.innerHTML = html.header;
  bar.innerHTML = html.tabs;
  more.innerHTML = html.more;

  const button = document.getElementById('btn-nav-more');
  if (oldButton) {
    // An open drawer returns focus to the button that opened it, so keep that one
    if (button.hasAttribute('aria-current')) oldButton.setAttribute('aria-current', 'true');
    else oldButton.removeAttribute('aria-current');
    button.replaceWith(oldButton);
  } else {
    button.addEventListener('click', () => more.setAttribute('open', ''));
  }

  if (!area) return;
  const target = navFocusTarget(area, focused);
  // A new wa-button can't take focus until it has rendered
  Promise.resolve(target?.updateComplete).then(() => target?.focus());
}

// ============================================================
// Header
// ============================================================

function injectHeader() {
  const waPage = document.querySelector('wa-page');
  if (!waPage) return;

  // Don't inject if header already exists
  if (waPage.querySelector('header[slot="header"]')) return;

  const header = document.createElement('header');
  header.slot = 'header';
  header.className = 'wa-split';

  header.innerHTML = `
        <div class="wa-cluster wa-gap-m wa-align-items-center">
          <a href="index.html" class="header-home wa-cluster wa-gap-xs wa-align-items-center" style="text-decoration: none; color: inherit;">
            <img src="./assets/Prism-Small-Icon-Invert.svg" alt="Prism Logo" style="height:1.5em;" class="wa-border-radius-square theme-logo-dark">
            <img src="./assets/Prism-Icon-Main.svg" alt="Prism Logo" style="height:1.5em;" class="wa-border-radius-square theme-logo-light">
            <span class="wa-heading-l wa-desktop-only">PRISM</span>
          </a>
          <wa-tag size="s" variant="brand" appearance="outlined" title="PRISM is in open beta — expect rough edges and tell us about them">Beta</wa-tag>
        </div>
        <nav id="header-nav" class="header-nav" aria-label="Main"></nav>
        ${accountMenuHtml()}`;

  waPage.insertBefore(header, waPage.firstChild);
}

// The account menu. Each auth state is one or more of its children, marked
// data-auth and toggled by updateAuthUI (auth.js): wa-dropdown only finds items
// that are its direct children, so a state can't sit in one wrapper. Opening
// the menu runs no code of ours, so a logged-out visitor still loads the auth
// SDK only from Log in (ensureAuthReady). Pages with a Membership drawer wire
// the Membership item themselves (initMembershipDrawer); elsewhere it links to
// the Profile's drawer.
function accountMenuHtml() {
  const membershipHref = document.getElementById('membership-drawer') ? '' : ' href="profile.html#membership"';
  const off = ' style="display: none;"';
  return `<wa-dropdown id="account-menu" placement="bottom-end">
            <wa-button slot="trigger" id="btn-account" appearance="plain" variant="neutral" size="s" aria-label="Account">
              <wa-icon id="account-icon" name="circle-user"></wa-icon>
              <wa-avatar id="account-avatar" class="account-avatar" label="Account" hidden></wa-avatar>
            </wa-button>
            <!-- Sized to the state we expect to resolve to: logged in shows two items -->
            <div id="auth-loading" data-auth="loading" class="account-menu-loading wa-stack wa-gap-xs">
              <wa-skeleton effect="pulse" class="nav-auth-skeleton"></wa-skeleton>
              ${hasStoredSession() ? '<wa-skeleton effect="pulse" class="nav-auth-skeleton-secondary"></wa-skeleton>' : ''}
            </div>
            <!-- Shown only once the SDK is out of retries AND a stored session
                 says the user is probably signed in (showAuthUnavailable) -->
            <p data-auth="unavailable" class="account-menu-note wa-caption-s"${off}>Couldn't reach the login service. Your decks are saved on this device.</p>
            <wa-dropdown-item id="btn-auth-retry" data-auth="unavailable"${off}>
              <wa-icon slot="icon" name="rotate-right"></wa-icon>
              Retry
            </wa-dropdown-item>
            <wa-dropdown-item id="btn-login" data-auth="logged-out"${off}>
              <wa-icon slot="icon" name="right-to-bracket"></wa-icon>
              Log in
            </wa-dropdown-item>
            <wa-dropdown-item data-auth="logged-in" href="profile.html"${off}>
              <wa-icon slot="icon" name="circle-user"></wa-icon>
              Profile
            </wa-dropdown-item>
            <wa-dropdown-item id="btn-settings">
              <wa-icon slot="icon" name="gear"></wa-icon>
              Settings
            </wa-dropdown-item>
            <wa-dropdown-item data-auth="logged-in" data-open-membership${membershipHref} hidden${off}>
              <wa-icon slot="icon" name="gem"></wa-icon>
              Membership
            </wa-dropdown-item>
            <wa-divider data-auth="logged-in"${off}></wa-divider>
            <wa-dropdown-item id="btn-logout" data-auth="logged-in"${off}>
              <wa-icon slot="icon" name="right-from-bracket"></wa-icon>
              Log out
            </wa-dropdown-item>
          </wa-dropdown>`;
}

// On pages without a Membership drawer nothing else owns the item's
// visibility, so it follows the same availability check the drawer uses.
// Logged-in only, so the SDK is already loaded by the time this reads.
async function updateAccountMembership(user) {
  if (!user || document.getElementById('membership-drawer')) return;
  const item = document.querySelector('#account-menu [data-open-membership]');
  if (item) item.hidden = !(await isMembershipDrawerAvailable());
}

// ============================================================
// Footer
// ============================================================

function injectFooter() {
  const main = document.querySelector('wa-page > main');
  if (!main) return;

  // Don't inject if footer already exists
  if (main.querySelector('footer')) return;

  const footer = document.createElement('footer');
  footer.style.cssText = 'margin-top: var(--wa-space-4xl); padding-block: var(--wa-space-xl); border-top: 1px solid var(--wa-color-surface-border);';
  footer.innerHTML = `
          <div class="wa-stack wa-gap-m">
            <div class="wa-split">
              <div class="wa-cluster wa-gap-s wa-align-items-center">
                <img src="./assets/Prism-Small-Icon-Invert.svg" alt="" style="height:1em;" class="wa-border-radius-square theme-logo-dark">
                <img src="./assets/Prism-Icon-Main.svg" alt="" style="height:1em;" class="wa-border-radius-square theme-logo-light">
                <span>PRISM</span>
                <span style="color: var(--wa-color-neutral-text-subtle);">&bull;</span>
                <span style="color: var(--wa-color-neutral-text-subtle);">Made for Magic players, by Magic players</span>
              </div>
              <div class="wa-cluster wa-gap-m" style="color: var(--wa-color-neutral-text-subtle);">
                <a href="https://www.kickstarter.com/projects/prismmtg/prism-one-card-every-deck" target="_blank" rel="noopener" title="PRISM on Kickstarter" aria-label="PRISM on Kickstarter">
                  <wa-icon name="kickstarter-k" family="brands"></wa-icon>
                </a>
                <a href="https://discord.gg/4NUUKGvY7" target="_blank" rel="noopener" title="Join the PRISM Discord" aria-label="Join the PRISM Discord">
                  <wa-icon name="discord" family="brands"></wa-icon>
                </a>
              </div>
            </div>
            <div class="wa-cluster wa-gap-m" style="justify-content: center;">
              <span class="wa-caption-s" style="color: var(--wa-color-neutral-text-subtle);">
                PRISM is in open beta — found a bug or have feedback?
                <a href="https://discord.gg/4NUUKGvY7" target="_blank" rel="noopener">Tell us on Discord</a>
              </span>
            </div>
            <div class="wa-cluster wa-gap-m" style="justify-content: center;">
              <a href="privacy.html" class="wa-caption-s" style="color: var(--wa-color-neutral-text-subtle);">Privacy Policy</a>
              <a href="terms.html" class="wa-caption-s" style="color: var(--wa-color-neutral-text-subtle);">Terms of Service</a>
            </div>
            <p class="wa-caption-s" style="margin: 0; text-align: center; color: var(--wa-color-neutral-text-subtle);">PRISM is unofficial Fan Content permitted under the <a href="https://company.wizards.com/en/legal/fancontentpolicy" target="_blank" rel="noopener">Fan Content Policy</a>. Not approved/endorsed by Wizards. Portions of the materials used are property of Wizards of the Coast. &copy;Wizards of the Coast LLC. Card data and images from <a href="https://scryfall.com" target="_blank" rel="noopener">Scryfall</a>.</p>
          </div>`;

  main.appendChild(footer);
}

// ============================================================
// Auth Dialog
// ============================================================

// The auth fields are native <input>, not <wa-input>, on purpose. A wa-input
// keeps its real <input> in its own shadow root, so a password manager
// scanning the page finds no input[type=password] to offer, and the email and
// password controls end up in separate shadow roots with no shared <form> to
// pair them by. Web Awesome's native styles theme a bare input already; see
// .auth-field in custom.css for the label and required marker. Don't convert
// these back to <wa-input> — autofill is the reason they are native.
function injectAuthDialog() {
  // Don't inject if dialog already exists
  if (document.getElementById('auth-dialog')) return;

  const dialog = document.createElement('wa-dialog');
  dialog.id = 'auth-dialog';
  dialog.style.setProperty('--width', 'min(45ch, 92vw)');
  dialog.innerHTML = `
      <span slot="label" id="auth-dialog-title">Login</span>

      <!-- Login View -->
      <div id="auth-login-view" class="wa-stack wa-gap-m">
        <form id="login-form" class="wa-stack wa-gap-m">
          <div class="auth-field wa-stack wa-gap-2xs">
            <label for="login-email">Email</label>
            <input id="login-email" name="username" type="email" placeholder="you@example.com" autocomplete="username" required>
          </div>
          <div class="auth-field wa-stack wa-gap-2xs">
            <label for="login-password">Password</label>
            <input id="login-password" name="password" type="password" placeholder="Your password" autocomplete="current-password" required minlength="6">
          </div>
          <a href="#" id="btn-forgot-password" class="wa-caption-m" style="color: var(--wa-color-brand-text);">Having trouble signing in?</a>
          <div id="login-turnstile"></div>
          <div id="login-error" role="alert" hidden class="wa-caption-m" style="color: var(--wa-color-danger-text);"></div>
          <wa-button id="btn-login-submit" type="submit" variant="brand" style="width: 100%;">Sign in</wa-button>
        </form>
        <wa-button id="btn-login-discord" type="button" appearance="outlined" style="width: 100%;">
          <wa-icon slot="start" name="discord" family="brands"></wa-icon>
          Log in with Discord
        </wa-button>
        <p class="wa-caption-xs" style="color: var(--wa-color-neutral-text-subtle);">By continuing, you agree to our <a href="terms.html">Terms of Service</a> and <a href="privacy.html">Privacy Policy</a>.</p>
        <wa-divider></wa-divider>
        <wa-button id="btn-show-signup" type="button" appearance="plain" size="small" style="align-self: center;">
          Don't have an account? Sign up
        </wa-button>
      </div>

      <!-- Signup View -->
      <div id="auth-signup-view" class="wa-stack wa-gap-m" style="display: none;">
        <p class="wa-body-m" style="color: var(--wa-color-neutral-text-subtle);">You don't need to sign in to use PRISM, but if you want to save multiple PRISMs or sync across devices, create an account.</p>
        <form id="signup-form" class="wa-stack wa-gap-m">
          <div class="auth-field wa-stack wa-gap-2xs">
            <label for="signup-email">Email</label>
            <input id="signup-email" name="username" type="email" placeholder="you@example.com" autocomplete="username" required>
          </div>
          <p class="wa-caption-m" style="color: var(--wa-color-neutral-text-subtle);">We'll email you a link. You choose your password after you open it.</p>
          <div id="signup-turnstile"></div>
          <div id="signup-error" role="alert" hidden class="wa-caption-m" style="color: var(--wa-color-danger-text);"></div>
          <div id="signup-success" hidden class="wa-caption-m" style="color: var(--wa-color-success-text);"></div>
          <wa-button id="btn-signup-submit" type="submit" variant="brand" style="width: 100%;">Email me a link</wa-button>
        </form>
        <p class="wa-caption-xs" style="color: var(--wa-color-neutral-text-subtle);">By continuing, you agree to our <a href="terms.html">Terms of Service</a> and <a href="privacy.html">Privacy Policy</a>.</p>
        <wa-divider></wa-divider>
        <wa-button id="btn-show-login" type="button" appearance="plain" size="small" style="align-self: center;">
          Already have an account? Log in
        </wa-button>
      </div>

      <!-- Forgot Password View -->
      <div id="auth-forgot-view" class="wa-stack wa-gap-m" style="display: none;">
        <p class="wa-body-m" style="color: var(--wa-color-neutral-text-subtle);">Enter your email and we'll send you a link to reset your password.</p>
        <form id="forgot-form" class="wa-stack wa-gap-m">
          <div class="auth-field wa-stack wa-gap-2xs">
            <label for="forgot-email">Email</label>
            <input id="forgot-email" name="username" type="email" placeholder="you@example.com" autocomplete="username" required>
          </div>
          <div id="forgot-turnstile"></div>
          <div id="forgot-error" role="alert" hidden class="wa-caption-m" style="color: var(--wa-color-danger-text);"></div>
          <div id="forgot-success" hidden class="wa-caption-m" style="color: var(--wa-color-success-text);"></div>
          <wa-button id="btn-forgot-submit" type="submit" variant="brand" style="width: 100%;">Send Reset Link</wa-button>
        </form>
        <wa-divider></wa-divider>
        <wa-button id="btn-back-to-login" type="button" appearance="plain" size="s" style="align-self: center;">
          Back to login
        </wa-button>
      </div>

      <!-- Sign-in Link View (a session that came by link, not from this browser) -->
      <div id="auth-landing-view" class="wa-stack wa-gap-m" style="display: none;">
        <p id="landing-intro" class="wa-body-m" style="color: var(--wa-color-neutral-text-subtle);"></p>
        <p class="wa-body-m">Account: <strong class="landing-email"></strong></p>
        <p class="wa-body-m" style="color: var(--wa-color-neutral-text-subtle);">Sign in only if this account is yours. The PRISMs in this browser are saved to it.</p>
        <div id="landing-error" hidden class="wa-caption-m" style="color: var(--wa-color-danger-text);"></div>
        <wa-button id="btn-landing-accept" type="button" variant="brand" style="width: 100%;">Sign in</wa-button>
        <wa-button id="btn-landing-cancel" type="button" appearance="plain" size="s" style="align-self: center;">Not my account</wa-button>
      </div>

      <!-- Set New Password View (sign-up, invite or password reset landing) -->
      <div id="auth-recovery-view" class="wa-stack wa-gap-m" style="display: none;">
        <p id="recovery-intro" class="wa-body-m" style="color: var(--wa-color-neutral-text-subtle);"></p>
        <p class="wa-body-m">Account: <strong class="landing-email"></strong>. If this account is not yours, close this window.</p>
        <form id="recovery-form" class="wa-stack wa-gap-m">
          <!-- Not shown: tells a password manager which account the password is for -->
          <input id="recovery-username" name="username" type="email" autocomplete="username" hidden>
          <div class="auth-field wa-stack wa-gap-2xs">
            <label for="recovery-password">New password</label>
            <input id="recovery-password" name="password" type="password" placeholder="At least 6 characters" autocomplete="new-password" required minlength="6">
          </div>
          <div class="auth-field wa-stack wa-gap-2xs">
            <label for="recovery-password-confirm">Confirm new password</label>
            <input id="recovery-password-confirm" name="confirm" type="password" placeholder="Repeat new password" autocomplete="new-password" required minlength="6">
          </div>
          <wa-button id="btn-recovery-submit" type="submit" variant="brand" style="width: 100%;">Save password and sign in</wa-button>
        </form>
        <div id="recovery-error" hidden class="wa-caption-m" style="color: var(--wa-color-danger-text);"></div>
        <div id="recovery-success" hidden class="wa-caption-m" style="color: var(--wa-color-success-text);"></div>
        <div id="recovery-identities" hidden class="wa-stack wa-gap-m">
          <p class="wa-body-m">These can also sign in to this account. Disconnect any that are not yours.</p>
          <div id="recovery-identity-list" class="wa-stack wa-gap-s"></div>
          <wa-button id="btn-recovery-continue" type="button" variant="brand" style="width: 100%;">Continue</wa-button>
        </div>
      </div>`;

  document.body.appendChild(dialog);
}

// ============================================================
// Settings Drawer (global, device-level preferences only, #398; opened from the account menu)
// ============================================================

function injectSettingsDrawer() {
  if (document.getElementById('settings-drawer')) return;

  const prefs = getPreferences();
  const corner = prefs.stripeStartCorner || 'top-right';
  const numbersValue = STRIPE_NUMBERS_MODES.indexOf(getStripeNumbersMode()) + 1;

  const drawer = document.createElement('wa-drawer');
  drawer.id = 'settings-drawer';
  drawer.setAttribute('label', 'Settings');
  drawer.setAttribute('placement', 'end');
  drawer.setAttribute('light-dismiss', '');
  drawer.innerHTML = `
      <div class="wa-stack wa-gap-l">
        <div class="wa-stack wa-gap-m">
          <div class="wa-cluster wa-gap-s wa-align-items-center">
            <wa-icon name="circle-half-stroke" style="color: var(--wa-color-brand-fill);"></wa-icon>
            <span class="wa-heading-s">Display</span>
          </div>
          <wa-select id="color-scheme" label="Color Scheme" value="${getColorScheme()}" size="s">
            <wa-option value="auto">Auto (match system)</wa-option>
            <wa-option value="light">Light</wa-option>
            <wa-option value="dark">Dark</wa-option>
          </wa-select>
          <p class="wa-caption-s" style="color: var(--wa-color-neutral-text-subtle); margin: 0;">Display changes save instantly.</p>
        </div>

        <wa-divider></wa-divider>

        <div class="wa-stack wa-gap-m">
          <div class="wa-cluster wa-gap-s wa-align-items-center">
            <wa-icon name="palette" style="color: var(--wa-color-brand-fill);"></wa-icon>
            <span class="wa-heading-s">Stripes</span>
          </div>
          <p class="wa-caption-m" style="color: var(--wa-color-neutral-text-subtle); margin: 0;">Choose which corner of the card stripes originate from.</p>
          <wa-radio-group id="stripe-start-corner" label="Starting Corner" value="${corner}">
            <wa-radio value="top-right">Top Right (default)</wa-radio>
            <wa-radio value="top-left">Top Left</wa-radio>
            <wa-radio value="bottom-right">Bottom Right</wa-radio>
            <wa-radio value="bottom-left">Bottom Left</wa-radio>
          </wa-radio-group>
          <wa-button id="stripe-start-corner-apply" class="stripe-apply" appearance="filled" variant="brand" size="s" disabled>Apply</wa-button>
          <p class="wa-caption-s" style="color: var(--wa-color-neutral-text-subtle); margin: 0;">Slot numbers stay the same: stripes move so Slot 1 starts at the chosen corner.</p>
          <wa-slider
            id="stripe-position-numbers-mode"
            label="Slot Numbers"
            name="position-numbers"
            min="1"
            max="3"
            value="${numbersValue}"
            with-markers
            hint="Counting aid: None hides numbers, Some overlays every 5th slot (5 / 10 / 15 / 20 per side), All numbers every mark."
          >
            <span slot="reference">None</span>
            <span slot="reference">Some</span>
            <span slot="reference">All</span>
          </wa-slider>
        </div>

        <wa-divider></wa-divider>

        <p class="wa-caption-s" style="color: var(--wa-color-neutral-text-subtle); margin: 0;">Your PRISMs are in the PRISM menu on <a href="build.html">My PRISM</a>. Email and password live on your <a href="profile.html">Profile</a>.</p>
      </div>`;

  document.body.appendChild(drawer);

  // Account menu's Settings item opens the drawer (attribute works before WA upgrade)
  document.getElementById('btn-settings')?.addEventListener('click', () => {
    drawer.setAttribute('open', '');
  });

  // Color scheme — persist and apply live
  drawer.querySelector('#color-scheme')?.addEventListener('change', (e) => {
    setColorScheme(e.target.value);
    applyColorScheme(e.target.value);
  });

  // Starting corner — Apply enabled only while the pending value differs
  const cornerGroup = drawer.querySelector('#stripe-start-corner');
  const applyBtn = drawer.querySelector('#stripe-start-corner-apply');
  cornerGroup?.addEventListener('change', () => {
    const applied = getPreferences().stripeStartCorner || 'top-right';
    if (cornerGroup.value !== applied) applyBtn?.removeAttribute('disabled');
    else applyBtn?.setAttribute('disabled', '');
  });
  applyBtn?.addEventListener('click', () => {
    const newCorner = cornerGroup?.value;
    if (!newCorner) return;
    const currentCorner = getPreferences().stripeStartCorner || 'top-right';
    if (newCorner !== currentCorner) {
      const hasMarks = getAllPrisms().some((p) => (p.markedCards || []).length > 0);
      // ponytail: native confirm(); upgrade to wa-dialog if UX polish needed
      if (hasMarks && !window.confirm(
        "You've already marked cards. Marks already on your sleeves won't move, but new marks will be painted from the new corner — so your existing marks won't match the new ones. Continue?"
      )) {
        cornerGroup.value = currentCorner;
        applyBtn.setAttribute('disabled', '');
        return;
      }
      updatePreferences({ stripeStartCorner: newCorner });
      window.dispatchEvent(new CustomEvent('prism-settings-changed', { detail: { setting: 'stripeStartCorner' } }));
    }
    applyBtn.setAttribute('disabled', '');
  });

  // Position-numbers mode (counting aid overlay): none / some / all
  drawer.querySelector('#stripe-position-numbers-mode')?.addEventListener('change', (e) => {
    updatePreferences({ stripeNumbersMode: STRIPE_NUMBERS_MODES[Number(e.target.value) - 1] || 'none' });
    window.dispatchEvent(new CustomEvent('prism-settings-changed', { detail: { setting: 'stripeNumbersMode' } }));
  });
}
