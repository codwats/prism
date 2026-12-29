# A Land plan is stored, though batches are otherwise worked out from the decklists

Every other marking batch is derived by `processCards` from the decks each time, so it can never disagree with them. A Land plan (#625) is stored on the PRISM instead. Which decks share a copy of a basic land, and which printing is in which sleeve, is the player's choice: any split that gives each deck its count is valid, and nothing in the decklists says which one is in the sleeves.

So the stored plan is only a preference over the derivation, never a second source of truth for counts. `processCards` cuts it to what the decks run before using it, and splits whatever it leaves out the suggested way. A plan that is out of date (two devices, an old backup) costs the player a changed split, not a wrong deck.

It is stored per land with its own change time, like Proxies, so two devices editing different lands keep both. It lives on the PRISM, not on deck rows, because a group spans decks.

## Considered options

- **Extend Separate sleeve** (an id on each deck's card row). Rejected. It moves all of a deck's copies at once, and the point is to move some of them.
- **Store each physical sleeve.** Rejected. Marking is by interchangeable copies, and tracking individuals would need an identity PRISM has no way to check.
- **Keep it on this device.** Rejected. The batches decide what gets painted, so every device must agree.
