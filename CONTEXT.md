# PRISM

PRISM models Commander decks (and Constructed decks) and the physical sleeved cards shared between them, and hosts the community gallery of artwork for those cards.

## Language

**Commander**:
A card assigned to a deck's command zone. A deck may have one or more commanders.

**Multi-commander deck**:
A deck with more than one commander, regardless of the game mechanic that permits it.
_Avoid_: Partner deck, when referring to all multi-commander mechanics

**Constructed deck**:
A deck with no commander, such as a 60-card deck. It is not a separate kind of deck: a deck with no commander is a Constructed deck, and gets the same marks as any other deck.
_Avoid_: 60-card deck, when the deck size is not the point

**Sideboard**:
The cards a Constructed deck keeps outside its main deck. They live in the same deck box, so they get the deck's mark. A Commander deck has no sideboard.
_Avoid_: Maybeboard, which holds cards not in the deck at all

**Printing**:
The exact version of a card a player owns: its set, collector number and foil. A deck records one per card, so a player with three different Forests in a deck records the one they have most of. A Land plan can hold several, each with a number of copies. It changes the art and tags PRISM shows, never which cards are shared or how sleeves are marked. A card with none recorded shows its default art.
_Avoid_: edition, version
_In code_: `printing` on a deck's card rows (#624, `js/modules/printings.js`).

**Token type**:
One kind of token a card can create, told apart by its name, power and toughness, colors and rules text. Different printings of the same token are one Token type.

**Token pack**:
A PRISM's list of the Token types its decks need, so the player keeps one shared set of tokens instead of one per deck. Each physical token gets the marks of every deck that needs it. A double-sided token is two Token types the player has paired, and gets the marks of every deck that needs either side.
_Avoid_: token box, token list

**Decklist**:
The user-supplied list of cards and quantities for a deck. PRISM treats it as authoritative and does not adjudicate legality: deck size, format or Commander rules.

**Deck history**:
The dated card changes made to one deck, newest first, as `+` and `−` lines with quantities. Each save that changes its cards adds one entry, labelled Edit, Import or Swap; a new deck starts with one "Deck added" entry. Read-only, latest 100 entries per deck, free for everyone, synced for Members, deleted with the deck. It says nothing about marks, colors or slots, and it is not Compare PRISMs, which sets two PRISMs side by side.
_Avoid_: changelog, version history, undo

**Surplus list**:
The cards a player owns outside their decks, with how many of each. One list per player, beside their PRISMs and shared across them. The player keeps it by hand, by pasting or uploading a list; editing a deck never moves cards on or off it. Its search also covers the cards in every deck and says where each one is. Free for everyone, synced for Members, part of a full backup but not of a PRISM's export. A card on it is a surplus card.
_Avoid_: collection, binder, inventory, trade list

**PRISM**:
A named container of decks, split groups, and their marks. A user may keep several. The product and the container share the name, so reader-facing prose introduces the container sense on first use.

**Marking batch**:
A result line describing a quantity of interchangeable physical copies that receive the same set of deck marks.

**Marking pass**:
One deck mark applied to a quantity of copies, summed across marking batches. Distinct from a marking batch, which is copies sharing the same _set_ of marks — a pass is a single mark that may draw copies from several batches.
_Avoid_: marking group, basics by deck
_In code_: the filter value is `basics-by-deck`; the control reads "One Mark at a Time", an item in the Filters menu on the Mark sleeves tab (`build.html`). Both mismatches are deliberate, and the control label is the one to use in reader-facing prose.

**Quantity tier**:
A quantity of one card needed by the same set of decks. Tier boundaries occur where decklist quantities differ.

**Split group**:
A logical deck composed of child variants that share one physical card pool and a parent deck mark. Child marks distinguish copies needed by only some variants.

**Base list**:
The cards every Cartridge of a split group shares, commander included, kept as one decklist of their own. Changing it changes every deck in the group. A split group has one only when the player splits it that way.
_Avoid_: core (Core is a copy used by one logical deck), parent list, console

**Cartridge**:
A variant whose own decklist holds only the cards it adds to the Base list. Its deck is the two added together, a card in both counting twice, except a commander, which counts once. Everywhere but its own list it is that full deck.
_Avoid_: module, package, partial deck

**Pool**:
A physical copy in a marking batch used by two or more logical decks. Always capitalized — a term of art, not the ordinary word.
_Avoid_: shared card, POOL, pool

**Core**:
A physical copy in a marking batch used by exactly one logical deck. Always capitalized.
_Avoid_: unshared card, CORE, core

**Dedicated**:
A qualifier on a Core batch that exists because the PRISM gives a commander its own copy instead of sharing one. Written `Core (dedicated)`, lowercase in the parentheses. Never a third category beside Pool and Core.

**Physical total**:
The number of physical copies of a card needed across a PRISM. It equals the sum of that card's marking-batch quantities.

**Proxy**:
A printed stand-in for a card. A PRISM counts its proxies per card, across every deck, never per deck or per batch: "2 of 3" means two of the three copies the PRISM needs are proxies. The count is kept when the card leaves every deck, shown at most the Physical total, and a new copy counts as real. Counted only while the PRISM's **Proxies** toggle is on, when "This PRISM saved" leaves the proxy share out.
_Avoid_: fake, counterfeit, printout
_In code_: `prism.proxies` (normalized card name → copies) with `proxyTimes`, the toggle `useProxies` (#547).

**Proxy mark**:
A navy dot painted through a jig hole on the sleeve of each Proxy, so the proxies in a deck are found at a glance. It sits on the Side B edge, in from the stripes, at the end nearest Slot 1, and follows the stripe starting corner. It belongs to the card, not to a marking batch: nothing says which of the card's sleeves holds the proxy, so the guide says "proxy mark on N sleeves". Painted only while **Proxies** and its nested **Also paint the proxy mark** are both on. It has its own Done tick per card, counting the marks painted, apart from the stripe Done. A count lowered below the marks ticked lists the extra marks to clear, until the count is back up.
_Avoid_: proxy dot, proxy hole (the hole is in the jig, the mark is on the sleeve), proxy stripe
_In code_: the toggle `useProxyMarks` (#549, read through `paintsProxyMarks`); the Done tick is a `markedCards` key, `proxy:` + the card name + `|` + the marks painted (`proxyMarkKey`, the highest one counts, `js/modules/proxy-mark.js`); its Marks to Clear row has `proxyMark: true` and `deckId` `proxy` (`trackStaleProxyMarks`, swap.js). A Sleeve swap moves the marks with the sleeves, so a row it opens or grows records the incoming card in `sleeveNowHolds` (copies per card, adding up over swaps): the stale marks are on sleeves those cards hold, and any copies past them on the card's own.

**Pool mark**:
A white dot painted through a jig hole on every sleeve of a Pool batch, so a deck can be broken up quickly: a sleeve with the dot is Pool and goes back to the shared box, one without stays with its deck. It sits on the Side B edge, in from the stripes, at the end away from Slot 1, and follows the stripe starting corner. Painted only while the PRISM's **Pool marks** toggle is on. It has its own Done tick per marking batch, apart from the stripe Done, so turning the toggle on lists the Pool marks to add and never un-marks a card. A Pool batch that becomes Core keeps a Pool mark to clear until it is Pool again.
_Avoid_: pool dot, shared mark, pool hole (the hole is in the jig, the mark is on the sleeve)
_In code_: the toggle `usePoolMarks` (#548); the Done tick is a `markedCards` key, `pool:` + the card name while it has one batch, else the batch key (`poolMarkKey`, `js/modules/pool-mark.js`); its Marks to Clear row has `poolMark: true` and `deckId` `pool`. The hole positions are `MARK_HOLES` in `card-preview.js`.

**Swap**:
One card replacing another in a deck: a pair of an outgoing card and an incoming card, never two unrelated edits. What a Swap costs is counted in marks: the marks to clear and the marks that must be added.
_Avoid_: replacement (as a term), substitution, paint cost

**Sleeve swap**:
A Swap applied in every deck of one marking batch, so the incoming card moves into the outgoing card's sleeve with its marks already painted. It needs no new marks. It follows the marking batch, not the card name: another batch of the same card is a separate sleeve and a separate decision. A marking batch that holds a deck's commander has no Sleeve swap. When the incoming card is already in the PRISM, the Sleeve swap still applies and gives it a Separate sleeve: the player buys a copy instead of adding marks to the sleeve they already have. The Swap Planner offers both, the Sleeve swap first.

**Separate sleeve**:
A qualifier on a Pool or Core batch that exists because a copy was given its own sleeve, instead of sharing the sleeve the same card already has for other decks. Written `Core (separate sleeve)` or `Pool (separate sleeve)`, lowercase in the parentheses. Never a third category beside Pool and Core. It lasts until the card leaves the deck.
_In code_: the `sleeve` id on a deck's card row (`deck_cards.sleeve`); rows sharing an id get their own quantity tiers, each batch with `isSeparateSleeve` (one batch when every row runs the same quantity).

**Land plan**:
The player's own choice of which decks share each copy of a basic land, used instead of the split PRISM suggests. Every deck still gets the number its decklist asks for, so a plan can need more copies than the suggestion. It covers basic lands only, including snow basics and Wastes.
_Avoid_: land split, manual split (split means a split group and its variants)

**Comparable card**:
A card already in a deck the incoming card fits, which could be the outgoing card of a Swap because it does a similar job. By default it shares the incoming card's main type. Looking beyond the type, it must do every job the incoming card does. Lands are compared by the colors they fit.
_Avoid_: replacement, alternative

**Swap Queue**:
A PRISM's list of Planned swaps, grouped by target deck so the player can work through one deck per session. An Extra. It is planning, not the member's data, so a Lapse takes it away like any other Extra.
_Avoid_: wishlist, backlog

**Planned swap**:
A Swap in the Swap Queue that has not been applied yet: an incoming card, one target deck, a number of copies and, when the player has chosen one, an outgoing card. Whether it goes in as a Sleeve swap is decided when it is applied, not when it is queued. A Planned swap with no outgoing card holds an idea and blocks its deck from being applied until a cut is chosen. Applying a deck applies the Planned swaps the player keeps ticked; the rest stay queued.
_Avoid_: queue entry, addition

**Pull list**:
The outgoing cards of the Planned swaps just applied that are in no other deck of the PRISM, so they leave the PRISM entirely and are candidates to trade or sell. Shown with the applied deck's result and never kept.
_Avoid_: buylist, trade pile

**Mark**:
A painted indicator on a sleeve edge. Every mark is either a stripe or a dot.

**Mark sleeves**:
The build page tab where the player marks sleeves: the card table with its Marks column, the view switch, totals, legend and export, and the Start marking button that opens SCRY-Mode.
_Avoid_: Results, Results tab
_In code_: the tab panel is still `results` (`#results` deep link, `results.js`, `renderResults`). The mismatch is deliberate; the tab label is the one to use in reader-facing prose.

**Audit**:
A second pass over the rows the player ticked Done, checking each painted sleeve against its marks: Matches or Wrong per row, then a list of the wrong rows with their legend so the player can fix the paint. It walks the done rows shown, never unticks a Done mark, and lives on this device only, never in the PRISM or its sync.
_Avoid_: review, verify, check pass
_In code_: `js/features/audit.js`, stored under the `prism_audit_<prismId>` localStorage key.

**Main type**:
The one card type a card is sorted and filtered under, out of Creature, Planeswalker, Battle, Instant, Sorcery, Artifact, Enchantment and Land: the pile a player puts it in. A card with several types takes one (Artifact Creature is a Creature, Artifact Land is a Land); a double-faced card goes by its front face. Tokens have no main type; they have their own view.
_Avoid_: card type (a card can have several), category
_In code_: `mainType()` in `comparables.js`, shared with the Swap Planner's comparable search.

**Mark to clear**:
A mark on a sleeve for a deck that no longer needs the card. Arises when a card leaves a decklist or its quantity drops, or when a split variant's child mark stops being needed while the variant keeps the card (another variant gained it, so the card is shared by every variant). A card leaving a variant whose child mark was never painted leaves nothing to clear. The list shows only marks no current deck needs: a mark on the slot and in the color of a deck that runs the card is not listed, and is again once that deck stops needing it. Lowercase in prose; the Mark sleeves view switch reads **Marks to Clear**. Named for the job, not the state: "stale mark" left players and partners asking what it meant.
_Avoid_: stale mark, removed card, pending removal
_In code_: `removedCards`, and the filter value is `removed`.

**Freed sleeve**:
A marked sleeve whose copy has left the PRISM, so it is empty and keeps its marks. Per card, the number freed is the old copy count minus the new copy count: a card cut from every deck frees its sleeve, a card cut from one of five decks frees nothing, because the sleeve is still in use for the other four and that deck's mark is just a mark to clear. A freed copy that was never marked is a **spare blank sleeve**, not a Freed sleeve.
_Avoid_: empty sleeve, old sleeve, recycled sleeve
_In code_: `planSleeveReuse(prism).freedSleeves` (`js/modules/sleeve-reuse.js`); spare blank sleeves are `spareSleeves`.

**Sleeve reuse**:
Putting a card that needs a sleeve into a Freed sleeve, after clearing at most 2 of its marks and adding the rest. Matched by the sleeve's marks alone, never by which card replaced which. Worked out from current state every time it is shown, never at deck-edit time and never stored ([ADR 0004](docs/adr/0004-sleeve-reuse-is-reconciled-from-state.md)). Distinct from a Sleeve swap, which is a Swap applied in the Swap Planner and needs no clearing at all.
_Avoid_: sleeve recycling, auto-swap, replacement
_In code_: a match from `planSleeveReuse`, completed by `completeReuse`; the cleared copies are `clearedQuantity` on the `removedCards` rows.

**Sleeve up**:
The Extra in the Swap Planner for a sleeving session: every Sleeve reuse as an out → in row, the cards that need a fresh sleeve, and a prep card with sleeves to gather (blank sleeves from the box or the store), pens to grab, marks to clear and the Pull list. Two words in prose, capitalized as a section name.
_Avoid_: sleeving session (as a name), reuse table
_In code_: `#sleeve-up` and `renderSleeveUp` (`js/swap-planner.js`), built on `planSleeveReuse`.

**Straight swap**:
A Sleeve reuse with no marks to clear: the Freed sleeve already carries every mark the incoming card needs and nothing else. Only a label in Sleeve up, so the easy ones can go first. Not a Sleeve swap.
_Avoid_: exact match, perfect match

**Needs a fresh sleeve**:
A copy that needs a sleeve and marks, with no Freed sleeve to take it. When a marked card gains a deck or copies, the copies it already had keep their sleeves and need only marks added; each copy it gained needs a fresh sleeve and marks. Counted per copy: fresh-sleeve copies minus spare blank sleeves is **Sleeves to gather** on the Sleeve up prep card.
_Avoid_: new sleeve, unmatched card
_In code_: `planSleeveReuse(prism).needsFreshSleeve`.

**Slot**:
One of the 48 places on a sleeve edge where a deck's mark goes. Lowercase in prose; capitalized only before a number, as in `Side A - Slot 3`.
_Avoid_: stripe position, position
_In code_: `stripePosition` and `sideAPosition`. The mismatch is deliberate — do not align either direction.

**Perfect Fit inner**:
The inner sleeve of a double-sleeved card, and the only sleeve that is ever marked. Its partner is the outer sleeve, which protects the mark.
_Avoid_: perfect-fit inner sleeve, inner Perfect Fit sleeve, Perfect Fit inner sleeve

**Lapse**:
The moment a Membership stops entitling its holder — the billing rail has
given up retrying a failed payment, a cancelled subscription has reached the
end of the period already paid for, or a 1-year code's year is over. A Founder never lapses and a free account
has nothing to lapse from. Verb and noun; the person is a *lapsed member*, never
a churned or expired one.
_Avoid_: churn, expiry, downgrade, cancellation (which is the request, not the state)
_In code_: no field of its own — a lapse is `is_entitled()` turning false, read from `subscriptions.status` or `year_codes.ends_at`.

**Paused sync**:
The state of a lapsed member's cloud copy: retained forever and still readable
on any device, but never written again until they become a member again. The word
shown to the reader is *paused*, always with the date of the last sync — never
*frozen*, *locked*, *disabled* or *lost*, all of which suggest the collection
itself is at risk when only the uploading has stopped.
_Avoid_: frozen, locked, suspended, sync disabled

**Failed cloud load**:
The player's PRISMs did not load from the cloud, so this device writes nothing to
it until a load works. Every page says so as *Sync failed*, says changes stay on
this device for now (not until a load works: an account that is not a Member
uploads nothing after it either), and offers **Retry**: build.html in its sync indicator, every other
page in one message above the content. Not **Paused sync**, which is a lapse.

**Membership**:
The paid tier: cloud sync, up to 25 cloud PRISMs, the Extras and the paid Discord role, for $3 a month or $30 a year on either billing rail. A **Member** is anyone entitled to it, a Founder included. The verb is **join** on buttons, always with the price attached so it does not collide with the open Discord, and **become a member** in prose. The unpaid state has no name — the profile tag reads Member or shows nothing at all.
_Avoid_: subscribe, subscription, subscriber (reader-facing prose only), upgrade, downgrade, plan, tier, premium, pro, plus, free trial. *Unlock* is fine: it names a perk gained, not data walled.
_In code_: `subscriptions`, `getSubscription()`, `#btn-subscribe`. The mismatch is deliberate — the table is webhook-owned and mirrors Stripe's own object — so do not align either direction. Stripe's hosted Checkout says "Subscribe" and we do not control it. Unrelated: `markType: 'membership'` (`processor.js`) is a card's membership in a split-group variant, and is never rendered.

**1-year code**:
A code printed on a card (extra Spirit Guides, store kits) that gives one account one year of Membership from the moment it is redeemed. No card needed, no renewal: the year ends in an ordinary Lapse. It makes a Member, never a Founder. Unused codes don't expire; a print batch's unused ones can be cancelled. Founders, paying Members and anyone with a year still running are refused and keep the code to give away ([#574](https://github.com/codwats/prism/issues/574)).
_Avoid_: gift card, voucher, free trial, promo code
_In code_: `year_codes`, `redeem_year_code()`. A backer's code for a lifetime seat is a **lifetime code** to the reader and a claim code in code; both kinds go in the same box on Profile.

**Extras**:
The bundled perks a Membership includes beyond sync. Today that is the MPC Stripe Compositor (`mpc-stripes.html`), the Swap Planner with its Swap Queue (`swap-planner.html`) and Compare PRISMs (`compare-prisms.html`, #446). Only Members can use Extras: a free account does not unlock them, and a Lapse takes them away. An Extra is a perk, not the member's data, so "gate adding, never access" does not cover it. Members reach Extras from the main nav (Swap Planner has its own link, the rest sit under Tools, or More on a phone), from build.html and from the Membership drawer. Nobody else's nav shows them, not even locked. Non-Members see Extras only as one line of the Membership pitch. Always capitalized. The modest register is deliberate — Extras is not the sell.
_Avoid_: premium features, bonus content, perks (as a proper noun)

**Founder**:
A person entitled to PRISM permanently and without paying: every account that existed when payment enforcement was switched on, every Kickstarter backer, and anyone a backer gives a lifetime seat to (a Founder need not be a backer). A Founder **is** a Member — it is *how* someone holds a Membership, not an alternative to holding one. One word in prose and in code — never founding member or founding supporter.
_Avoid_: grandfathered user, founding member, founding supporter, early adopter
_In code_: the `founders` table. Every intake writes the same row: the unfiltered stamp at the flip (`docs/runbooks/enforcement-cutover.md`), the backer email match (`claim_backer_membership()`, [#204](https://github.com/codwats/prism/issues/204), [#240](https://github.com/codwats/prism/issues/240)), and a backer claim code redeemed on any account (`redeem_backer_code()`, one code per lifetime seat; `docs/agents/billing.md`). Entitlement is read through `is_entitled()`, which hides whether it came from a Founder row, a subscription or a 1-year code. The grant is app-only: a Founder gets no Patreon content library, and pays like anyone else for that.

### Gallery

**Artist**:
A person whose artist page is claimed by their PRISM account. The artist asks to claim the page; an admin approves it — unless the page was set up with an invite and the claim comes from that invited, confirmed email, which is approved automatically ([#331](https://github.com/codwats/prism/issues/331)). An invited artist does not even ask: accepting the invite files and approves the claim ([#338](https://github.com/codwats/prism/issues/338)).
_Avoid_: creator, contributor, and uploader when the maker is meant
_In code_: a `gallery_artists` row with `user_id` set.

**Attribution**:
The credit naming who made a work, carried whether or not that person has an account. Most makers never sign up, and their work is credited all the same.
_Avoid_: unclaimed artist, artist name
_In code_: `gallery_artworks.artist_name`, and `gallery_artists` rows with `user_id` null. A claim sets `user_id` on the same row, so an Attribution becomes an Artist in place and the credit never changes.

**Artist page**:
The public gallery page for one maker: name, bio, links, avatar, commission settings, and their credited work. It belongs to an Attribution until claimed, then to the Artist. **Profile** means only the private account page (email, password, Membership, PRISMs); the two link to each other but are never merged ([#345](https://github.com/codwats/prism/issues/345)).
_Avoid_: profile, artist profile, gallery profile
_In code_: a `gallery_artists` row, shown at `gallery.html?artist=<id>` and edited by its Artist at `?view=edit-artist`.

**Uploader**:
The account that submitted a work. Often not the Artist — the two are only the same person when an Artist uploads their own work.
_Avoid_: submitter, poster
_In code_: `gallery_artworks.uploader_id`.

**Alter**:
A real card painted over by hand. The gallery shows a photograph of one, display-only by default, so an Alter is commissioned rather than downloaded. Its uploader can allow downloads, for artists who want prints and proxies of their work out in the world ([#342](https://github.com/codwats/prism/issues/342)).
_Avoid_: altered art, custom card, proxy
_In code_: `type = 'alter'`. The view filtered to Alters is called Alter Alley in reader-facing prose.

**Highlight**:
An admin's mark that a work is editorially featured. It says nothing about whether the work can be bought — the store link alone decides that.
_Avoid_: featured, promoted, and any sense of "merch exists"
_In code_: `gallery_artworks.highlighted`, deliberately independent of `store_url`.

**Commission**:
A request from a signed-in visitor to an Artist who has commissions open. PRISM relays it once and keeps both addresses private; the conversation continues by reply, away from PRISM.
_Avoid_: contact request, inquiry, order

**Service email**:
An email needed to do what someone asked, sent because of something they or the service did: password reset, backer claim code, Commission relay, the link that confirms a next batch signup (no account). It needs no Marketing consent and never promotes anything.
_Avoid_: notification, system email

**Marketing consent**:
A person's separate, optional yes to news about PRISM and its store. It is off until they give it, they can withdraw it at any time, and having an account does not imply it.
_Avoid_: subscription (that is billing), opt-in, newsletter signup

**Premier set**:
A main Magic expansion, Universes Beyond included, as opposed to Commander products, Masters sets and other supplemental releases. Lorwyn Eclipsed, Reality Fracture and Star Trek are Premier sets.
_Avoid_: main set, Standard set, expansion
_In code_: a Scryfall set with `set_type` `expansion` or `core`.

**Spotlight**:
The span from a Premier set's release to the next Premier set's release: the time it is the newest Premier set. It is a fact read off release dates, never a judgment of how good or popular the set was. Spotlights never overlap.
_Avoid_: zeitgeist, lifespan, relevance
