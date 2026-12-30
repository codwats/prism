# Threat model: PRISM
<!-- threat-model-format: 1 -->

Read by the owner on 2026-12-22. `(assumed)` marks a statement the repository does not settle.

## System

PRISM is a public website (prismmtg.com) for marking shared Magic cards. It is a static vanilla-JS app on Netlify
that works from localStorage with no account. Signed-in browsers talk straight to Supabase (PostgREST, Auth, Storage)
with the public anon key, so row level security is the access control. Netlify edge functions hold the service role
key and the Stripe, Resend, Turnstile and Discord secrets. The site is internet-facing and holds the data of many
users, who must not reach each other's. The repository and the client source are public. `tests/`, `docs/` and
`scripts/` do not ship: Netlify answers 404 for them, and the operator runs the scripts by hand.
Supabase is configured by hand from `supabase-schema.sql`, and the live database matches that file (assumed).

## Principals

- P1 Anonymous visitor: anyone on the internet. Controls: every request to `/api/*` and to Supabase with the anon key, URLs and fragments they get others to open. Trusted for: nothing.
- P2 Content author: whoever wrote a decklist, deck page, card name or backup file that a user imports. Controls: that content. Trusted for: nothing.
- P3 Account holder: any self-registered user. Controls: their PRISM rows, gallery uploads, claims, codes they try, direct PostgREST, RPC and Storage calls. Trusted for: their own data only.
- P4 Member or Founder: an account holder with a paid, backer or 1-year Membership. Trusted for: cloud writes of their own data.
- P5 Artist: an account that owns a gallery artist page. Controls: its bio, links, avatar, commission settings. Trusted for: their own page only.
- P6 Discord user: anyone who can invoke the ops app. Controls: command options and message text. Trusted for: nothing until linked to a team account.
- P7 Gallery admin: a row in `gallery_admins`. Trusted for: gallery moderation, not other users' PRISMs or billing.
- P8 Team member: a row in `team_members`. Trusted for: ops data, not other users' PRISMs.
- P9 Operator: holds the Netlify, Supabase, Stripe and Discord dashboards and runs `scripts/`. Trusted for: everything.
- P10 Third-party services (Stripe, Supabase, Resend, Discord, Scryfall, CDNs). Trusted for: their own signed or TLS responses (assumed). Deck sites are trusted only as transport: their content is P2's.

## Assets

- A1 Accounts and sessions: a stolen Supabase token gives an attacker the user's data and account deletion.
- A2 User data: PRISMs, decks, history, Surplus lists. Loss destroys hand-marking work.
- A3 Membership and billing: free Memberships, someone else's billing portal, wrongful charges or cancellations.
- A4 Private addresses: account emails, backer emails, artist commission and invited emails.
- A5 Team ops data: vendor quotes, creator contacts, internal tasks.
- A6 Server secrets: service role key, Stripe, Resend, Turnstile and Discord secrets.
- A7 Site integrity: what visitors see, and mail sent from PRISM's domain.

## Wanted

- W1 One account reads, changes or deletes another account's PRISM data. Where: S1, S8. Why: core promise of cloud sync (assumed).
- W2 Script runs in another person's session, or in an admin's or team member's. Where: S5, S6, S7. Why: gives A1 (assumed).
- W3 A Membership without paying or without a valid unused code, one code used twice, or billing acted on for another user. Where: S2, S3. Why: revenue (assumed).
- W4 A private address or team ops data reaches someone not entitled to it. Where: S3, S4, S6, S7. Why: `privacy.html` promises (assumed).
- W5 A non-admin gains gallery admin or artist-page ownership, or publishes unreviewed art. Where: S6. Why: public page (assumed).
- W6 A server secret leaks, or an endpoint makes a service-role request the caller should not get. Where: S2, S4, S7. Why: bypasses RLS (assumed).
- W7 Account deletion removes another user's data, leaves the user billed, or can be triggered without the user. Where: S2. Why: cannot be undone (assumed).
- W8 PRISM's domain is used to send mail of an attacker's choosing or in volume. Where: S4. Why: sender reputation (assumed).

## Not wanted

- N1 Extras (stripe art, Swap Planner, Compare) opened by a non-Member who bypasses the browser gate. Reason: accepted. Source: `docs/adr/0003-extras-are-gated-in-the-browser.md`.
- N2 A lapsed or non-Member reading, editing or deleting data already in the cloud, and entitlement reads failing open in the client. Reason: policy, only adding is gated. Source: `PRODUCT.md`, `docs/agents/billing.md`.
- N3 Concurrent inserts passing the 25 cloud PRISM cap by a few. Reason: it is a cost ceiling. Source: comment in `supabase-schema.sql`.
- N4 The Supabase anon key, client source and `app_config` being readable. Reason: public by design. Source: `netlify.toml`, `supabase-schema.sql`.
- N5 A deleted user's token uploading an unlinked file until it expires. Reason: recorded limit. Source: `netlify/edge-functions/account-delete-edge.ts`.

## Validation

- V1 A finding names the principal, the request or content they send, and the path in code to the effect (assumed).
- V2 A database finding names the role, the policy, grant or function that allows it, and checks later migration blocks in the same file: a later block can replace an earlier definition.
- V3 A script-injection finding shows the source of the value and the unescaped sink.
- V4 Tests: `npm test` for JavaScript, `npm run test:sql` (needs Docker) for database rules.

## Surfaces

### S1 Database API
- paths: `supabase-schema.sql`, `js/modules/supabase-client.js`
- reached by: P1, P3, P4, P5, P7, P8
- input: any table, column, filter and RPC argument
- invariants:
  - I1 `prisms`, `decks`, `deck_cards`, `deck_history`, `planned_swaps`, `token_choices` and `surplus_cards` are reached only by the owner. Enforced: `supabase-schema.sql` RLS policies.
  - I2 `founders`, `year_codes`, `backer_codes`, `backer_allowlist`, `subscriptions` and `stripe_customers` have no client write policy. Enforced: `supabase-schema.sql` RLS.
  - I3 Every SECURITY DEFINER function pins `search_path`, and EXECUTE is revoked from `public` and `anon`. Enforced: `supabase-schema.sql`.
  - I4 `replace_deck_cards` and `save_prism_decks` run as the caller. Enforced: `supabase-schema.sql` `SECURITY INVOKER`.
- sinks: SECURITY DEFINER writes, cascading deletes

### S2 Billing and account deletion
- paths: `netlify/edge-functions/stripe-*.ts`, `netlify/edge-functions/account-delete-edge.ts`, `netlify/edge-functions/lib/**`, `js/modules/billing.js`
- reached by: P1, P3, P10
- input: request body, Authorization header, Stripe webhook body
- invariants:
  - I5 The webhook acts only on a body whose Stripe signature verifies. Enforced: `netlify/edge-functions/stripe-webhook-edge.ts` `constructEventAsync`.
  - I6 The user id for checkout, portal and deletion comes from Supabase Auth, never from the body. Enforced: each handler's `/auth/v1/user` call.
  - I7 A checkout return target is a same-site path. Enforced: `netlify/edge-functions/lib/stripe-helpers.js` `safeReturnPath`.
  - I8 Deletion needs `confirm: 'DELETE'` and refuses team accounts. Enforced: `netlify/edge-functions/account-delete-edge.ts` `handler`.
- sinks: Stripe API, service-role deletes, Auth admin API

### S3 Entitlement and claim codes
- paths: `supabase-schema.sql`, `js/profile.js`, `js/modules/auth.js`, `js/modules/membership.js`, `scripts/*codes.mjs`
- reached by: P1, P3
- input: claim codes, email address, `#claim=` fragment
- invariants:
  - I9 Adding a PRISM or deck to the cloud needs `is_entitled()`, and so does `save_prism_decks`. Enforced: `supabase-schema.sql` INSERT policies, the check in `save_prism_decks`.
  - I10 A code or allowlist email grants once, also after the account is deleted. Enforced: `redeem_backer_code`, `redeem_year_code`, `claim_backer_membership`.
  - I11 An email claim needs a confirmed address. Enforced: `claim_backer_membership` `email_confirmed_at`.
  - I12 Ten wrong codes an hour per account. Enforced: `backer_code_attempts`.
- sinks: `founders`, `year_codes`

### S4 Email and import proxies
- paths: `netlify/edge-functions/commission-edge.ts`, `netlify/edge-functions/gallery-*.ts`, `netlify/edge-functions/moxfield-edge.ts`, `netlify/edge-functions/archidekt-edge.ts`, `netlify/edge-functions/deckcheck-edge.ts`, `netlify/edge-functions/commandertemplate-edge.ts`, `netlify/edge-functions/prism-savings-edge.ts`
- reached by: P1, P3, P7
- input: deck ids and URLs, commission text, artist details
- invariants:
  - I13 A deck proxy fetches only its own site, from an id or URL matched by an anchored pattern. Enforced: each proxy's `handler`.
  - I14 A commission needs a Turnstile pass, a confirmed email and a free slot in the send ledger. Enforced: `commission-edge.ts`, `claim_gallery_commission_send`.
  - I15 No response echoes a private address. Enforced: `commission-edge.ts`, `gallery-artist-edge.ts`, `gallery-notify-edge.ts`.
  - I16 Creating or inviting an artist needs `is_gallery_admin()` as the caller. Enforced: `gallery-artist-edge.ts` `handler`.
- sinks: outbound fetch, Resend, Supabase invites

### S5 Decklist and backup import
- paths: `js/features/**`, `js/core/**`, `js/app.js`, `js/modules/parser.js`, `js/modules/prism-import.js`, `js/modules/*import*.js`, `js/modules/deck-*.js`, `js/modules/export.js`, `build.html`
- reached by: P2
- input: card, deck and PRISM names, ids, colors, JSON backups
- invariants:
  - I17 Imported text is escaped before it reaches markup. Enforced: `js/core/utils.js` `escapeHtml`.
  - I18 Imported colors are strict hex and ids are safe characters. Enforced: `js/modules/prism-import.js` `clampHex`, `safeId`.
- sinks: `innerHTML`, `style` and `data-*` attributes, the exported HTML guide

### S6 Gallery
- paths: `js/gallery.js`, `js/modules/gallery-*.js`, `gallery.html`, `artist-guide.html`, `supabase-schema.sql`
- reached by: P1, P3, P5, P7
- input: artwork text and images, artist bio, links and avatar, claims
- invariants:
  - I19 An upload starts pending in the uploader's own folder, and only an admin approves it. Enforced: `supabase-schema.sql` `gallery_artworks` policies.
  - I20 Artist links and avatars are https. Enforced: `gallery_artist_urls_https` CHECK.
  - I21 An artist page changes owner only by admin approval or a confirmed account at the invited email. Enforced: `approve_gallery_artist_claim_core`, `gallery_auto_approve_invited_claim`.
  - I22 The image of an approved artwork cannot be deleted by its uploader. Enforced: `storage.objects` policy.
- sinks: `innerHTML`, link targets, public storage bucket

### S7 Team ops and Discord
- paths: `ops.html`, `js/ops.js`, `js/modules/ops.js`, `netlify/edge-functions/discord-interactions-edge.ts`, `netlify/functions/*.mts`
- reached by: P1, P3, P6, P8
- input: Discord interactions, task, contact and comment text
- invariants:
  - I23 A Discord request with a bad Ed25519 signature is refused. Enforced: `discord-interactions-edge.ts` `verified`.
  - I24 A Discord user writes only when linked to a team account. Enforced: `discord-interactions-edge.ts` `teamMember`.
  - I25 Ops tables are read and written only when `is_team()`. Enforced: `supabase-schema.sql` RLS.
- sinks: service-role inserts, `innerHTML`

### S8 Sessions and cloud sync
- paths: `js/layout.js`, `js/modules/auth.js`, `js/modules/storage.js`, `js/modules/surplus.js`, `js/surplus.js`, `profile.html`
- reached by: P1, P3
- input: auth redirects, cloud rows, localStorage left by another account
- invariants:
  - I26 The user is checked with Auth before an empty cloud is trusted. Enforced: `js/modules/storage.js` `syncWithSupabase`.
- sinks: cloud deletes and overwrites, session storage

## Global invariants

- G1 The service role key and other secrets are read only from the server environment. Enforced: `netlify/edge-functions/**`, `netlify/functions/**`.
- G2 Repository internals are not served. Enforced: `netlify.toml` forced 404 redirects.
- G3 `app_logs` holds no email address or claim code (assumed). Netlify function logs may hold addresses echoed in provider errors.
