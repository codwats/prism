# A Cartridge's deck stores the full list, not only its own cards

A Base list and its Cartridges are entered as separate decklists, but each Cartridge's deck in storage holds the full deck, base included. The Base list (cards and source link) is saved on the split group, and a Cartridge's own cards are worked out by taking the Base list away from its deck.

Marks, Pool and Core, the Swap Planner, Compare PRISMs, tokens and exports all read a deck's cards and expect the whole deck. Storing it whole means none of them needs to know Cartridges exist, and split groups already sync as one JSON column, so no database change is needed.

## Consequences

- Every change to the Base list rewrites every deck in the group, in one save.
- A deck is only readable against the Base list it was built on. When one device edits the Base list and another edits a Cartridge, the merge must take each deck's own cards using the base from the side that deck came from, then add the merged base. Using the merged base for both steps would turn cut base cards into Cartridge cards.
- A Base list save rewrites every deck, so a deck's date no longer says when the player changed it. The Base list records, per deck, which version was only a rewrite and when the player last changed the deck, and the merge goes by that. Otherwise a Base list save would beat a Cartridge edit from another device.
- The cloud saves the group and its decks in one transaction (#597). The fallback without that function never saves a PRISM with a Base list, so only older open pages can show a new base with old decks. The same record tells those decks apart, and they are read with the base before.
- All of this lives in the group's JSON, so it needs no column. `docs/agents/sync.md` has the details.

## Considered options

- **Store only the Cartridge's own cards and build the full deck on read.** Rejected. Over 100 places read a deck's cards, and one that missed the step would paint wrong marks.
- **Flag base copies on each card row.** Rejected for now. Each deck would describe itself and merge more simply, but it needs a database column and a new version of the card-saving function. It is the fallback if the merge proves unreliable.
- **Store nothing and treat cards shared by every variant as the base.** Rejected. A card all the Cartridges happen to share would count as base, and refreshing the base from its link would then remove it from every deck.
