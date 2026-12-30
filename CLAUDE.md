# PRISM — MTG Sleeve Marking Tool

Helps MTG players who share cards across decks mark sleeves with colored stripes, so each sleeve's deck is identifiable at a glance.

## Read before touching

- **Storage, cloud sync, auth init, deck history, Surplus list** (`storage.js`, `deck-history.js`, `surplus.js`, `card-details.js`, `auth.js`, `turnstile.js`, `syncState`, build.html sync UI) → `docs/agents/sync.md`
- **Marks, batches, split groups, decklist parsing, Swap** (`processor.js`, `parser.js`, `card-names.js`, `swap.js`, `sleeve-reuse.js`, `results.js`, `deck-form.js`, `deck-list.js`, `list-edits.js`, `markedCards`/`removedCards`) → `docs/agents/marking.md`
- **Billing, Membership, entitlement, stats page** (`billing.js`, `stripe-*-edge.ts`, `founders`/`subscriptions`/`year_codes`/`app_config`, `isEntitled()`, `/redeem`, `stats.html`) → `docs/agents/billing.md`
- **Deck export / `sourceUrl`** (`deck-export.js`, Copy for Moxfield/Archidekt) → `docs/agents/deck-export.md`
- **Gallery** (`gallery.html`, `js/gallery.js`, `gallery_*` tables/RPCs, `gallery-artist`/`gallery-notify`/`commission` edge functions) → `docs/agents/gallery.md`
- **Team ops** (`ops.html`, `js/ops.js`, `team_members`/`is_team()`, `ops_items`/`ops_comments`/`contacts`/`contact_notes`, Discord app `discord-interactions-edge.ts`/`netlify/functions/ops-digest.mts`/`founder-roles.mts`) → `docs/agents/ops.md`
- **Token pack** (`tokens.js`, `features/token-pack.js`, `getTokenTypes`/`searchTokens`, `tokenChoices`/`token_choices`) → `docs/agents/token-pack.md`
- **Calendar data** (the weekly release-calendar routine) → `docs/agents/calendar-routine.md`
- **Privacy, legal, analytics, new third-party services** (`privacy.html`, `terms.html`, `trackEvent`) → `docs/agents/privacy.md`
- **Domain terms** → `CONTEXT.md`; product policy → `PRODUCT.md`; decisions → `docs/adr/`
- **Reviewing a diff** → `CODING_STANDARDS.md` (judgement calls; mechanical rules are in lint and `tests/schema-rules.test.js`)

New domain facts go in the matching `docs/agents/*.md`, not here.

## Tech Stack

- **Frontend:** Vanilla JS, ES modules, no bundler, no build step
- **UI:** [Web Awesome 3.16.0](https://www.webawesome.com/) via CDN kit. WA CSS, autoloader, fonts, `custom.css` are **static tags in every page's `<head>`** (preload scanner starts them at byte 0); `injectHeadResources` in layout.js skips present tags, fallback only. Bump versions in static blocks and layout.js URLs together.
- **Persistence:** localStorage-first (`prism_data`), optional Supabase sync when authed, merge-before-write
- **Auth:** Supabase Auth (email/password, Discord: `docs/agents/sync.md`). SDK is **lazy**: layout.js eager-loads only when `hasStoredSession()` (sync localStorage check for `sb-<ref>-auth-token`) or `access_token` URL hash; anonymous visitors get it on demand via `ensureAuthReady()` (login click, or top of `signUp`/`signIn`/`signInWithDiscord`/`resetPassword`). Init details in `docs/agents/sync.md`.
- **Hosting:** Netlify, `publish = "."` (root), edge functions Deno/TypeScript

## Layout notes

`js/core/` shared helpers, `js/features/` build.html modules, `js/modules/` business logic shared across pages, `netlify/edge-functions/` Deno proxies + Stripe/gallery/Discord endpoints, `netlify/functions/` scheduled functions (ops digest). Non-obvious pages:

- `mpc-stripes.html`, `swap-planner.html`, `compare-prisms.html` (#446) — paid Extras, Members-only via `initExtraGate()` in membership.js (soft gate, ADR 0003). Swap Planner's `initExtraGate(onTool)` starts Scryfall/tag fetches for Members only.
- `land-planner.html` (#625) — the fourth Extra, same gate, except that a former Member with a Land plan keeps it read-only (`initExtraGate`'s second argument). `land-planner.js` is the page, `modules/land-planner.js` its logic, `features/land-planner-entry.js` the Mark sleeves button.
- `swap-planner.js`: search → `rankComparables` → rows; "Other swaps" costs fill in after render (`applySwap` per deck); confirm dialog previews and applies through same `applySwap` call, then `savePrism`. `oracle-tags.js` builds the pinned Tagger jobs (`JOBS`) + land families from Oracle Tags bulk file, IndexedDB, daily.
- `card-preview.js`: `wireCardPreview(root, stripesFor, imageNameFor)` wires hover tooltip / mobile tap-to-open on any page.
- `surplus.html` (#514) — Surplus list, and a search over every card the player owns. Free, works signed out. `js/surplus.js` is the page, `js/modules/surplus.js` the list.
- `stats.html` (#515) — public PRISM stats from `/api/prism-savings`, linked from the home savings counter.
- `/redeem` (#574) — no page of its own: `netlify.toml` redirects to `profile.html?redeem=1`, which opens at the code box.
- `links.html` (#243) — standalone: no layout.js, no nav, own inlined tokens, so it moves domains unchanged.

## Key Architecture Patterns

### Layout Injection

`js/layout.js` exports `initLayout({ activePage })`. Every page calls it to inject header (with nav), phone tab bar, footer, auth dialog. Pages hold only `<main>`.

- `<wa-page mobile-breakpoint="1000">` on every page picks the nav (#605): header links and menus from 1000px, a fixed bottom tab bar plus **More** drawer (`#nav-more`) below. No sidebar, no `slot="navigation"`. Page content still switches at 768px, so 769–999px is desktop content with the tab bar.
- Pages live in `NAV_PAGES`; `VISITOR_NAV` and `MEMBER_NAV` place them. A new Extra goes in **Tools**, a new public page in **Explore**. `activePage` is the `NAV_PAGES` key.
- `updateNavForMembership` redraws the nav when the Membership check disagrees with what is drawn. `prism_nav_member` (localStorage) remembers the last answer so a Member's links don't move on load; it is only a drawing hint, never read as entitlement.
- Anything sticky or fixed at the bottom clears the bar with `var(--tab-bar-height)` under `wa-page[view='mobile']`.

### Circular imports

Feature modules import circularly (`deck-form ↔ deck-list`, `deck-list → init → deck-list`). Safe: all exports are hoisted function declarations, called only at runtime (user interactions), never during module evaluation.

### PRISM Data Model

```
Prism: { id, name, decks[], splitGroups[], markedCards[], markTimes{}, removedCards[], plannedSwaps[], tokenChoices[],
         landPlans{}, landPlanTimes{},   (#625: see docs/agents/marking.md)
         useDedicatedCommanderCopies, useDedicatedCommanderCopiesUpdatedAt, useProxies, useProxiesUpdatedAt,
         usePoolMarks, usePoolMarksUpdatedAt, useProxyMarks, useProxyMarksUpdatedAt, proxies{}, proxyTimes{},
         nameUpdatedAt, createdAt, updatedAt }   (proxies #547, Pool marks #548, proxy mark #549: see docs/agents/sync.md)
TokenChoice: { kind ('added'|'paired'|'hidden'), oracleId, updatedAt, deckId+name+included | pairedWith | hidden }  (#412, one per kind+oracleId+deckId)
Deck:  { id, name, bracket (1-5), color (hex), stripePosition (1-48), cards[], splitGroupId?, sourceUrl?, cardsUpdatedAt? }
SplitGroup: { id, name, sideAPosition, sideAColor, childDeckIds[], splitStyle ('stripes'|'dots'), createdAt?, updatedAt?,
              baseList? { cards[], sourceUrl?, updatedAt } }   (#644: decks still hold the full list, see docs/agents/marking.md)
Card:  { name, quantity, isCommander, isBasicLand, sleeve?, isSideboard?, printing? { key, updatedAt, imported?, importedAt? } }  (#624)
Preferences: { colorScheme, defaultColors, stripeStartCorner ('top-right'|'top-left'|'bottom-right'|'bottom-left') }
```

Marks, batches, split groups and decklist parsing are covered in `docs/agents/marking.md`. These facts matter everywhere:

- Commanders come from per-card `isCommander` flags, read through `commanderNames(deck)`. There is no `deck.commander` field.
- `isCardDone` (core/utils.js) is the only done gate.
- Pool and core belong to marking batches, not card names.
- **syncState** — local-only merge metadata, not domain model. See `docs/agents/sync.md`.

## Common Debugging

### Web Awesome Components

- Menus are `wa-dropdown` with `wa-dropdown-item`; no page uses `wa-menu`.
- WA inputs hold values in shadow DOM. Fallback when `.value` empty: `element.shadowRoot?.querySelector('input')?.value`.
- FOUC prevention: every page includes `<style>wa-page:not(:defined){visibility:hidden}</style>`.
- **Dialog open/close:** `dialog.setAttribute('open', '')` / `dialog.removeAttribute('open')`. Property setter works only after WA upgrades element; attribute observed via `attributeChangedCallback`, works before upgrade. Lint enforces. `<wa-details>` accordions still use `.open` property.
- **`<wa-button href>` navigation** works only after upgrade. Add `click` fallback (`window.location.href = ...`) for nav `<wa-button href>` that must work at page load.

### Scryfall Rate Limiting

`scryfall.js`: 500ms between requests (chained requests are `/cards/named`, `/cards/collection` or `/cards/search`, limited 2/s — #279, or a single card by id or printing), localStorage cache 24h TTL, request queue. Spacing enforced by **one shared promise chain** (`rateLimit()`) every path awaits — single-name GET queue, fuzzy fallback (on 404), batched `/cards/collection` POSTs of `canonicalizeCards`, `getCardAttributes` and `getCardDetails` (Surplus search; `card-details.js` keeps the answers in IndexedDB and asks again after 30 days). All go through `scryfallFetch`, which owns 429 lockout. Shared mutable timestamp not enough: two loops read it, sleep to same deadline, fire same tick (#194). `/cards/collection` is batched POST, deliberately not in `requestQueue` (single-name GETs) — gate it, don't queue it. `canonicalizeCards()` fixes name spelling/capitalization. 429 never retried (#280): Scryfall locks client out 30 s, so `scryfallFetch` fails that request and every request in next 30 s without fetching; `canonicalizeCards` leaves names as-is, `getCardAttributes`, `getCardDetails` and `fetchCard` throw. Mark sleeves then shows the cached types and asks for the rest once the lockout ends (`updateCardAttributes`). Null `image_uri` entries not cached (prevents 24h cache poisoning). `card-preview.js` strips DFC back-face names before lookup, dual-caches under front-face and full Oracle name.

### Edge Function Proxies

Moxfield and Archidekt block browser requests (CORS). `/api/moxfield-edge` and `/api/archidekt-edge` are POST proxies: validate input format, forward upstream.

## Development

```bash
# Dev server (defined in .claude/launch.json)
npx http-server -p 3456

# Checks (CI runs all three; test:sql needs docker)
npm run lint && npm test && npm run test:sql
```

Preview viewport 1280px+ for desktop layout (header nav); below 1000px = tab bar, 768px and below = phone content.

## Conventions

- `state.elements.xxx` for cached DOM refs; never re-query by ID in hot paths
- `state.currentPrism`, not a local variable — single source of truth
- `renderAll()` = safe full re-render after state changes
- `savePrism(state.currentPrism)` persists to localStorage after mutations
- Marking or un-marking: change `markedCards` and `savePrism()`; the save stamps each changed key in `markTimes`, which syncs, so the newest change per key wins on every device (#500). No tombstone call
- Trace logs via `debugLog(...)` (core/utils.js), no-op unless `PRISM_DEBUG` localStorage flag set. Lint enforces; `console.error`/`console.warn` stay ungated
- `app_logs` rows expire after 30 days (#214): `prune_app_logs(p_retain_days DEFAULT 30)` scheduled nightly by `pg_cron` as `prune-app-logs`, EXECUTE revoked from `anon` and `authenticated`. Nothing needing >1 month goes in `app_logs`; `logToSupabase` writes only, nothing reads back. The `app_logs_limit` trigger dates each client row, cuts it to size and drops an account's rows past 1,000 in 24 hours without an error
- URL deck imports (add + edit) and deck export share `resolveDeckSource(urlOrId)` / `deckSourceSite` in `modules/deck-source.js` — extend it, don't duplicate detection
- build.html onboarding callout dismissal persists in `prism_onboarding_dismissed` localStorage flag; the pre-marking warning (#476) in `prism_marking_prereq_dismissed` (device-only list of PRISM ids; dismissed, or retired by `retireMarkingPrereq` once the PRISM has a mark)
- Share cards: every indexable page carries Open Graph + Twitter tags and `rel="canonical"`, anchored on `https://prismmtg.com` (absolute — scrapers resolve relative paths against themselves). One image, `assets/og-card.png` (1200×630), made by hand outside the repo — no generator. `noindex` pages carry no share tags. Add the block to every new indexable page
- Supabase Auth emails (#341): six templates in `docs/email-templates/`, generated from one layout by `node scripts/build-email-templates.mjs` (inline styles, table layout, Georgia/system-sans fallbacks, `{{ .Var }}` verbatim; `tests/email-templates.test.js` fails when stale). Pasted into Supabase dashboard by hand; Auth sends via Resend SMTP; `scripts/setup-auth-email.sh` walks both. Edit generator, never HTML
- `sitemap.xml`, `robots.txt` at publish root. Sitemap generated by `node scripts/build-sitemap.mjs`: globs root `*.html`, drops `noindex` pages, `links.html` and `profile.html` (account stub, keeps share tags). `<loc>` only: Google ignores `changefreq`/`priority`, stale `lastmod` worse than none. Regenerate after adding page. `robots.txt` does **not** `Disallow` noindexed page — disallowed URL never fetched, so its `noindex` never read
- Loading skeletons (`<wa-skeleton effect="pulse">`): header account menu renders `#auth-loading` (sized via `hasStoredSession()`: one bar logged-out, two logged-in), hidden by `updateAuthUI`; build.html ships static skeletons in `#decks-list`/`#results-tbody`, destroyed by first render; profile.html `#profile-loading` hidden by `handleAuthChange`. CSS in custom.css (`.skeleton-*`, `.nav-auth-skeleton*`). Skeletons cover only post-`wa-cloak` wait (auth/sync) — anything under cloak invisible
- 22 paint pen colors in `DEFAULT_COLORS` (processor.js), matched to real products
- Bracket 1–5 = Commander power level
- `formatSlotLabel(position, side?)` renders "Side A - Slot 1" labels
- Header account menu (`#account-menu`, `accountMenuHtml` in layout.js) on every page: Profile, Settings, Membership, Log out, or Log in and Settings; auth states are `data-auth` children toggled by `showAuthState` (auth.js), since `wa-dropdown` only sees direct-child items. Opening it loads nothing; only Log in calls `ensureAuthReady()` (#455)
- Settings drawer (`layout.js`, opened from the account menu) holds device-level prefs only (#398). Per-PRISM actions live in build.html's PRISM menu (`#prism-overflow`, the page title); Rename happens in place and swaps in `#prism-name`
- Menu items with click listeners: wrap the dropdown in `clickItemsOnKeyboardSelect` (core/utils.js), or a keyboard choice fires only `wa-select` and the action never runs
- Stripe Positions reorder card removed from Decks tab — Move button (⊕) on each deck card opens slot-picker dialog; Export tab dropdown for bulk reorder

## Agent skills

### Issue tracker

Issues live in GitHub Issues (codwats/prism), via the `gh` CLI. See `docs/agents/issue-tracker.md`.

### Triage labels

Triage uses the five default canonical labels. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context layout — `CONTEXT.md` + `docs/adr/` at the repo root. See `docs/agents/domain.md`.
