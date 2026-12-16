# Privacy and legal

Read before touching `privacy.html`, `terms.html`, analytics, account deletion, or adding any third-party service.

- **The pages must stay true.** A change to what is collected, who receives it or how long it is kept updates `privacy.html` and its date in the same PR.
- **No non-essential cookies** ([ADR 0006](../adr/0006-no-tracking-cookies-no-consent-banner.md)).
- **Analytics:** Umami tag in the head of the public pages (none on the Extras pages, `links.html`, `ops.html` or `rukarumel64*`); events go through `trackEvent` (`supabase-client.js`), which sends only the properties in `ANALYTICS_KEYS`. Keep `data-exclude-hash` (URL fragments carry login tokens and claim codes).
- **Operator:** DefCat Productions, based in Canada; business mailing address 8611 Concord Mills Blvd #252, Concord, NC 28027, USA. Data is in Supabase and Netlify in the US.
- **Rules aimed at:** PIPEDA, CASL, GDPR/UK GDPR, CAN-SPAM. Not reviewed by a lawyer.
- **Email:** service email only. Marketing needs Marketing consent (`CONTEXT.md`): unticked, timestamped, withdrawable, sender name and mailing address in every message.

## Third-party services

Supabase, Netlify, Stripe, Resend, Umami, Cloudflare Turnstile, Discord, Scryfall, Web Awesome CDN, Adobe Fonts, Bunny Fonts, jsDelivr, YouTube (nocookie). Moxfield, Archidekt, CommanderTemplate and DeckCheck are reached through our proxies and receive only the deck link or id being imported. CubeCobra is called from the browser, so it also receives the IP address and browser details. `privacy.html` lists the ones that receive personal information.

## Account deletion

Self-serve from profile.html: `deleteAccount` (auth.js) posts to `/api/account-delete` (`account-delete-edge.ts`, tests `tests/account-delete.test.js`). The promises are in `privacy.html`; change both together. Order: Stripe (expire open sessions, cancel, no prorating), gallery, `reviewed_by` to NULL, `app_logs`, auth user, then contact and Stripe again. Every step repeats safely. An artist page stays only if it has approved work. The browser keeps its PRISMs: `forgetSyncHistory` drops the sync baselines, and `syncWithSupabase` checks the user still exists before trusting an empty cloud. Not covered: a second device that later signs in to a different new account.

**By hand** (email requests, and team accounts, which the endpoint refuses):

1. Confirm the request comes from the account's email address.
2. Team members: give their Ops tasks to someone else (a task must have an owner) and remove their `team_members` row. Then they can use the button, if they can still sign in.
3. Otherwise follow the order in `account-delete-edge.ts`.
