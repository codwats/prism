-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back.
-- save_prism_decks (#597): writes split groups, deck rows, cards and deletes
-- together, or nothing when another device saved the split groups or one of the
-- decks since the save read them. RLS keeps it to the caller's own rows.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('59700000-0000-0000-0000-000000000001', 'owner@example.invalid', now()),
  ('59700000-0000-0000-0000-000000000002', 'other@example.invalid', now());
INSERT INTO public.prisms (id, user_id, name, split_groups) VALUES
  ('59700000-0000-0000-0001-000000000001', '59700000-0000-0000-0000-000000000001', 'Mine', NULL),
  ('59700000-0000-0000-0001-000000000002', '59700000-0000-0000-0000-000000000002', 'Theirs', '[]'),
  ('59700000-0000-0000-0001-000000000003', '59700000-0000-0000-0000-000000000001', 'My other', '[]');
INSERT INTO public.decks (id, prism_id, name, stripe_position, updated_at) VALUES
  ('59700000-0000-0000-0002-000000000001', '59700000-0000-0000-0001-000000000001', 'Alpha', 1, '2026-01-01T00:00:00.123456Z'),
  ('59700000-0000-0000-0002-000000000002', '59700000-0000-0000-0001-000000000001', 'Beta', 2, '2026-01-01T00:00:00Z'),
  ('59700000-0000-0000-0002-000000000003', '59700000-0000-0000-0001-000000000002', 'Theirs', 1, 'epoch'),
  ('59700000-0000-0000-0002-000000000004', '59700000-0000-0000-0001-000000000003', 'Shared id', 1, '2026-01-01T00:00:00Z');
INSERT INTO public.deck_cards (deck_id, card_name) VALUES
  ('59700000-0000-0000-0002-000000000001', 'Alpha card'),
  ('59700000-0000-0000-0002-000000000002', 'Beta card'),
  ('59700000-0000-0000-0002-000000000003', 'Their card');

-- One deck as the client sends it.
CREATE FUNCTION pg_temp.deck(n INT, name TEXT, slot INT, group_id TEXT, updated_at TEXT, expected TEXT, card TEXT)
RETURNS JSONB LANGUAGE sql AS $$
  SELECT jsonb_build_object('id', '59700000-0000-0000-0002-00000000000' || n, 'name', name, 'color', '#FF0000', 'bracket', 3,
    'stripe_position', slot, 'sort_order', slot, 'split_group_id', group_id, 'created_at', '2025-12-01T00:00:00Z',
    'updated_at', updated_at, 'cards_updated_at', NULL, 'source_url', 'https://example.invalid/' || n,
    'expected_updated_at', expected, 'cards', jsonb_build_array(jsonb_build_object('card_name', card)))
$$;
-- Every deck of the caller: name|slot|group|updated_at|cards, and the PRISM's groups.
CREATE FUNCTION pg_temp.cloud() RETURNS TEXT LANGUAGE sql AS $$
  SELECT coalesce((SELECT string_agg(g->>'id', ',') FROM public.prisms p, jsonb_array_elements(p.split_groups) g
                   WHERE p.id = '59700000-0000-0000-0001-000000000001'), 'no groups')
    || ';' || coalesce(string_agg(concat_ws('|', d.name, d.stripe_position, right(d.split_group_id::text, 1), to_char(d.updated_at AT TIME ZONE 'UTC', 'MM-DD'),
      (SELECT string_agg(card_name, ',') FROM public.deck_cards c WHERE c.deck_id = d.id)), ';' ORDER BY d.name), '')
  FROM public.decks d WHERE d.prism_id = '59700000-0000-0000-0001-000000000001'
$$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '59700000-0000-0000-0000-000000000001', true);
DO $$
DECLARE
  mine CONSTANT UUID := '59700000-0000-0000-0001-000000000001';
  g CONSTANT TEXT := '59700000-0000-0000-0003-000000000001';
  groups CONSTANT JSONB := jsonb_build_array(jsonb_build_object('id', g, 'sideAPosition', 1));
  split CONSTANT TEXT := g || ';Alpha (1)|48|1|02-01|New card;Alpha (2)|47|1|02-01|Copy;Beta|2|01-01|Beta card';
BEGIN
  -- A split: the kept deck's row, a new deck and the group, all in one go. The
  -- expected time goes back as PostgREST printed it, microseconds included.
  PERFORM public.save_prism_decks(mine, jsonb_build_array(
    pg_temp.deck(1, 'Alpha (1)', 48, g, '2026-02-01T00:00:00Z', '2026-01-01T00:00:00.123456+00:00', 'New card'),
    pg_temp.deck(5, 'Alpha (2)', 47, g, '2026-02-01T00:00:00Z', '1970-01-01T00:00:00.000Z', 'Copy'),
    pg_temp.deck(2, 'Beta', 2, NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z', 'Beta card')
  ), groups, '[]', '{}');
  ASSERT pg_temp.cloud() = split, 'a save must write the groups, decks and cards: ' || pg_temp.cloud();
  ASSERT (SELECT source_url || created_at::date FROM public.decks WHERE id = '59700000-0000-0000-0002-000000000005')
    = 'https://example.invalid/52025-12-01', 'a new deck must get every field';

  -- A save that read the PRISM before the split changes nothing.
  BEGIN
    PERFORM public.save_prism_decks(mine, jsonb_build_array(
      pg_temp.deck(2, 'Beta', 2, NULL, '2026-02-02T00:00:00Z', '2026-01-01T00:00:00Z', 'Beta new')), '[]', '[]', '{}');
    RAISE EXCEPTION 'older split groups written over newer ones' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;
  ASSERT pg_temp.cloud() = split, 'a refused save must change nothing: ' || pg_temp.cloud();

  -- Nor does one whose groups are current (key order aside) and one deck is not:
  -- the deck before it and the delete are undone too.
  BEGIN
    PERFORM public.save_prism_decks(mine, jsonb_build_array(
      pg_temp.deck(2, 'Beta', 2, NULL, '2026-02-02T00:00:00Z', '2026-01-01T00:00:00Z', 'Beta new'),
      pg_temp.deck(1, 'Alpha', 1, NULL, '2026-02-02T00:00:00Z', '2026-01-01T00:00:00.123456Z', 'Stale')
    ), '[]', jsonb_build_array(jsonb_build_object('sideAPosition', 1, 'id', g)), '{"59700000-0000-0000-0002-000000000005": "2026-03-01T00:00:00Z"}');
    RAISE EXCEPTION 'an older deck written over a newer one' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN raise_exception THEN
    ASSERT SQLERRM LIKE 'deck %', 'refused for another reason: ' || SQLERRM;
  END;
  ASSERT pg_temp.cloud() = split, 'a refused save must change nothing: ' || pg_temp.cloud();

  -- A deck another device deleted is not put back.
  BEGIN
    PERFORM public.save_prism_decks(mine, jsonb_build_array(
      pg_temp.deck(6, 'Gone', 3, NULL, '2026-02-02T00:00:00Z', '2026-01-01T00:00:00Z', 'Gone')), groups, groups, '{}');
    RAISE EXCEPTION 'a deleted deck came back' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;

  -- Deletes: a deck edited since stays, and an id the cloud never took (not a UUID) stops nothing.
  PERFORM public.save_prism_decks(mine, '[]', groups, groups, '{"old-id": "2026-03-01T00:00:00Z",
    "59700000-0000-0000-0002-000000000001": "2026-01-15T00:00:00Z", "59700000-0000-0000-0002-000000000002": "2026-01-01T00:00:00Z"}');
  ASSERT pg_temp.cloud() = g || ';Alpha (1)|48|1|02-01|New card;Alpha (2)|47|1|02-01|Copy',
    'only a deck not edited since its delete must go: ' || pg_temp.cloud();

  -- A deck id the account's other PRISM holds moves here, as it always did (#595).
  PERFORM public.save_prism_decks(mine, jsonb_build_array(
    pg_temp.deck(4, 'Shared id', 3, NULL, '2026-02-03T00:00:00Z', '1970-01-01T00:00:00Z', 'Moved')), groups, groups, '{}');
  ASSERT pg_temp.cloud() LIKE '%;Shared id|3|02-03|Moved', 'a shared id must not fail every save: ' || pg_temp.cloud();

  -- Another account's PRISM, and another account's deck.
  BEGIN
    PERFORM public.save_prism_decks('59700000-0000-0000-0001-000000000002', '[]', groups, '[]',
      '{"59700000-0000-0000-0002-000000000003": "2027-01-01T00:00:00Z"}');
    RAISE EXCEPTION 'wrote another account''s PRISM' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN raise_exception THEN NULL;
  END;
  BEGIN
    PERFORM public.save_prism_decks(mine, jsonb_build_array(
      pg_temp.deck(3, 'Taken', 4, NULL, '2026-02-03T00:00:00Z', '1970-01-01T00:00:00Z', 'Sneaky')), groups, groups, '{}');
    RAISE EXCEPTION 'took another account''s deck' USING ERRCODE = 'assert_failure';
  EXCEPTION WHEN raise_exception OR insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- A lapsed account: refused as the upserts of prisms and decks are (their INSERT
-- policies), whatever it sends, an edit, split groups or a delete.
UPDATE public.app_config SET value = 'true'::jsonb WHERE key = 'payment_enforcement';
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  mine CONSTANT UUID := '59700000-0000-0000-0001-000000000001';
  before CONSTANT TEXT := pg_temp.cloud();
  held CONSTANT JSONB := (SELECT split_groups FROM public.prisms WHERE id = '59700000-0000-0000-0001-000000000001');
  sent JSONB[];
BEGIN
  FOREACH sent SLICE 1 IN ARRAY ARRAY[
    [jsonb_build_array(pg_temp.deck(4, 'Lapsed edit', 3, NULL, '2026-03-01T00:00:00Z', '2026-02-03T00:00:00Z', 'Edited')), held, '{}'::jsonb],
    ['[]'::jsonb, '[]'::jsonb, '{}'::jsonb],
    ['[]'::jsonb, held, '{"59700000-0000-0000-0002-000000000004": "2027-01-01T00:00:00Z"}'::jsonb]
  ] LOOP
    BEGIN
      PERFORM public.save_prism_decks(mine, sent[1], sent[2], held, sent[3]);
      RAISE EXCEPTION 'a lapsed account saved %', sent USING ERRCODE = 'assert_failure';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
  END LOOP;
  ASSERT pg_temp.cloud() = before, 'a lapsed save must change nothing: ' || pg_temp.cloud();
END $$;
RESET ROLE;
INSERT INTO public.founders (user_id) VALUES ('59700000-0000-0000-0000-000000000001');
SET LOCAL ROLE authenticated;
SELECT public.save_prism_decks('59700000-0000-0000-0001-000000000001', '[]', split_groups, split_groups,
  '{"59700000-0000-0000-0002-000000000004": "2027-01-01T00:00:00Z"}')
  FROM public.prisms WHERE id = '59700000-0000-0000-0001-000000000001';
DO $$ BEGIN ASSERT pg_temp.cloud() NOT LIKE '%Shared id%', 'a Member saves again: ' || pg_temp.cloud(); END $$;
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT split_groups FROM public.prisms WHERE id = '59700000-0000-0000-0001-000000000002') = '[]',
    'another account''s split groups must stay';
  ASSERT (SELECT concat_ws('|', d.prism_id, d.name, d.updated_at = 'epoch', c.card_name)
          FROM public.decks d JOIN public.deck_cards c ON c.deck_id = d.id WHERE d.id = '59700000-0000-0000-0002-000000000003')
    = '59700000-0000-0000-0001-000000000002|Theirs|t|Their card', 'another account''s deck must stay as it was';
END $$;
ROLLBACK;
