# Privacy and legal

Read before touching `privacy.html`, `terms.html`, analytics, account deletion, or adding any third-party service.

- **The pages must stay true.** A change to what is collected, who receives it or how long it is kept updates `privacy.html` and its date in the same PR.
- **No non-essential cookies** ([ADR 0006](../adr/0006-no-tracking-cookies-no-consent-banner.md)).
- **Analytics:** Umami tag in the head of the public pages (none on the Extras pages, `links.html`, `ops.html` or `rukarumel64*`); events go through `trackEvent` (`supabase-client.js`), which sends only the properties in `ANALYTICS_KEYS`. Keep `data-exclude-hash` (URL fragments carry login tokens and claim codes).
- **Operator:** DefCat Productions, based in Canada; business mailing address 8611 Concord Mills Blvd #252, Concord, NC 28027, USA. Data is in Supabase and Netlify in the US.
- **Rules aimed at:** PIPEDA, CASL, GDPR/UK GDPR, CAN-SPAM. Not reviewed by a lawyer.
- **Email:** service email only. Marketing needs Marketing consent (`CONTEXT.md`): unticked, timestamped, withdrawable, sender name and mailing address in every message.

## Third-party services

Supabase, Netlify, Stripe, Resend, Umami, Cloudflare Turnstile, Discord, Scryfall, Web Awesome CDN, Adobe Fonts, Bunny Fonts, jsDelivr, YouTube (nocookie). Moxfield, Archidekt, CubeCobra, CommanderTemplate and DeckCheck receive only the deck link or id being imported. `privacy.html` lists the ones that receive personal information.

## Deleting an account by hand (until self-serve ships)

1. Confirm the request comes from the account's email address.
2. Cancel the Stripe subscription immediately (no prorated refund).
3. Delete the user's pending and rejected gallery uploads, files included. Approved work and its artist page stay unless they ask.
4. Delete their `gallery_artist_contacts` row and close commissions.
5. If they ever reviewed gallery items (admins), set `reviewed_by` to NULL in `gallery_artworks` and `gallery_artist_claims`; those keys have no `ON DELETE` and block the delete.
6. Delete the auth user. PRISMs, billing rows, likes and Founder status cascade; `backer_allowlist` keeps the email on purpose. If Storage refuses because they own files (approved work), reassign the owner and retry (not yet tried on the live project).
