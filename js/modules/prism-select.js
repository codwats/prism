// The columns the cloud read selects. Imports nothing, so scripts/check-schema.mjs can load it in Node.
export const PRISM_SELECT = `
  id,
  name,
  split_groups,
  marked_cards,
  marked_cards_updated_at,
  mark_times,
  use_dedicated_commander_copies,
  use_dedicated_commander_copies_updated_at,
  use_proxies,
  use_proxies_updated_at,
  use_pool_marks,
  use_pool_marks_updated_at,
  use_proxy_marks,
  use_proxy_marks_updated_at,
  proxies,
  proxy_times,
  name_updated_at,
  removed_cards,
  created_at,
  updated_at,
  planned_swaps (
    id,
    deck_id,
    incoming,
    outgoing,
    copies,
    note,
    created_at,
    updated_at
  ),
  token_choices (
    kind,
    oracle_id,
    deck_id,
    name,
    included,
    paired_with,
    hidden,
    updated_at
  ),
  decks (
    id,
    name,
    color,
    bracket,
    stripe_position,
    sort_order,
    split_group_id,
    created_at,
    updated_at,
    cards_updated_at,
    source_url,
    deck_cards (
      id,
      card_name,
      quantity,
      is_commander,
      is_basic_land,
      sleeve,
      is_sideboard
    ),
    deck_history (
      id,
      changed_at,
      kind,
      changes
    )
  )
`;
