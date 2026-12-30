# Privacy and legal

Read before touching `privacy.html`, `terms.html`, analytics, account deletion, or adding any third-party service.

- **The pages must stay true.** A change to what is collected, who receives it or how long it is kept updates `privacy.html` and its date in the same PR.
- **No non-essential cookies** ([ADR 0006](../adr/0006-no-tracking-cookies-no-consent-banner.md)).
- **Analytics:** Umami tag in the head of the public pages (none on the Extras pages, `links.html`, `ops.html`, `confirm.html` (its URL fragment is a token) or `rukarumel64*`); events go through `trackEvent` (`supabase-client.js`), which sends only the properties in `ANALYTICS_KEYS`. Keep `data-exclude-hash` (URL fragments carry login tokens and claim codes).
- **Operator:** DefCat Productions, based in the United States; business mailing address 8611 Concord Mills Blvd #252, Concord, NC 28027, USA. Data is in Supabase and Netlify in the US.
- **Rules aimed at:** PIPEDA, CASL, GDPR/UK GDPR, CAN-SPAM. Not reviewed by a lawyer.
- **Email:** PRISM sends service email only. Marketing needs Marketing consent (`CONTEXT.md`): unticked, timestamped, withdrawable, sender name and mailing address in every message.
- **Next batch signup (#601):** the home page form posts to `/api/next-batch` (`next-batch-edge.ts`, tests `tests/next-batch.test.js`), which stores address, consent wording and time in `next_batch_signups` (service role only). Each new address is emailed a link to `confirm.html#<token>` with Resend (`lib/next-batch-confirmation.js`); pressing Confirm there sets `confirmed_at`. At most 3 sends per address, 24 hours apart, and 100 a day in all, claimed by `claim_next_batch_confirmation` before the send. A repeat signup resends to an unconfirmed address. `scripts/send-next-batch-confirmations.mjs` sends to signups never sent a link. Unconfirmed rows stay until removal is asked. Only confirmed addresses go into Shopify's email tool, by hand, from this query:

  ```sql
  SELECT email, consented_at, confirmed_at FROM next_batch_signups
    WHERE confirmed_at IS NOT NULL ORDER BY confirmed_at;
  ```

  Removal is by email request: when it arrives, delete the row and the Shopify contact straight away, before any later send or import. Account deletion does not touch it, and `privacy.html` says so. The wording is `CONSENT_TEXT` in the function and beside the checkbox in `index.html`; change both together. The address never goes into logs or analytics.

## Third-party services

Supabase, Netlify, Stripe, Resend, Shopify, Umami, Cloudflare Turnstile, Discord, Scryfall, Web Awesome CDN, Adobe Fonts, Bunny Fonts, jsDelivr, YouTube (nocookie). Moxfield, Archidekt, CommanderTemplate and DeckCheck are reached through our proxies and receive only the deck link or id being imported. CubeCobra is called from the browser, so it also receives the IP address and browser details. `privacy.html` lists the ones that receive personal information.

## Account deletion

Self-serve from profile.html: `deleteAccount` (auth.js) posts to `/api/account-delete` (`account-delete-edge.ts`, tests `tests/account-delete.test.js`). The promises are in `privacy.html`; change both together. Order: Stripe (expire open sessions, cancel, no prorating), gallery, `reviewed_by` to NULL, `app_logs` (the foreign key cascades too, so a log written later goes with the user), Stripe again, auth user. The database does the rest with the auth user: PRISMs with their decks and `deck_history`, and `surplus_cards`, go by cascade; `year_codes.redeemed_by` is set to NULL, so a redeemed 1-year code stays spent with no account on it, and so is `gallery_review_notices.user_id`. Every step repeats safely. Once the user is gone nothing can be retried, so a last sweep of Stripe, commissions and uploads catches what another tab wrote meanwhile and logs `CHECK BY HAND` for what fails. A checkout paid during or after the deletion is cancelled and refunded by the Stripe webhook (`docs/agents/billing.md`). An artist page stays only if it has approved work. The browser keeps its PRISMs and Surplus list for the next account to sign in: `forgetSyncHistory` drops the deleted account's sync baselines (and stamps `resetAt`, so a sync still running can't write them back), `releaseSurplus` takes the account's id off its list, and `syncWithSupabase` checks the user still exists before trusting an empty cloud. Not covered: a second device that later signs in to a different new account.

**By hand** (email requests, and team accounts, which the endpoint refuses):

1. Confirm the request comes from the account's email address.
2. Team members: give their Ops tasks to someone else (a task must have an owner) and remove their `team_members` row. Then they can use the button, if they can still sign in.
3. Otherwise follow the order in `account-delete-edge.ts`.
4. Check before you confirm to them: the auth user is gone; a kept artist page has commissions closed and no `gallery_artist_contacts` row; Stripe shows no active subscription for the customer (cancel and refund any).

**If the auth delete fails** for someone with approved artwork, Storage may be refusing because they own its files: reassign the owner and retry. Supabase dropped that foreign key upstream, but deleting such a user is not yet tried on the live project. By then billing and uploads are already cleared, and the button fails the same way every time.
