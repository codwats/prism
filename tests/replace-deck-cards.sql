-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back.
-- replace_deck_cards (#395): writes exactly the given rows, sleeve (#309)
-- is_sideboard (#29) and printing (#624) included; an empty array clears the deck; SECURITY INVOKER plus RLS means a
-- caller who doesn't own the deck changes nothing. With p_updated_at (#513) it stamps the deck in the
-- same transaction, and writes nothing unless the deck still holds p_expected_updated_at.
-- A stored printing survives a write with an older one or none (#624).
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('39500000-0000-0000-0000-000000000001', 'owner@example.invalid', now()),
  ('39500000-0000-0000-0000-000000000002', 'other@example.invalid', now());
INSERT INTO public.prisms (id, user_id, name) VALUES
  ('39500000-0000-0000-0001-000000000001', '39500000-0000-0000-0000-000000000001', 'Mine'),
  ('39500000-0000-0000-0001-000000000002', '39500000-0000-0000-0000-000000000002', 'Theirs');
INSERT INTO public.decks (id, prism_id, name, updated_at) VALUES
  ('39500000-0000-0000-0002-000000000001', '39500000-0000-0000-0001-000000000001', 'A', '2026-01-01T00:00:00Z'),
  ('39500000-0000-0000-0002-000000000002', '39500000-0000-0000-0001-000000000001', 'B', '2026-01-01T00:00:00Z'),
  ('39500000-0000-0000-0002-000000000003', '39500000-0000-0000-0001-000000000002', 'C', '2026-01-01T00:00:00Z');
INSERT INTO public.deck_cards (deck_id, card_name) VALUES
  ('39500000-0000-0000-0002-000000000001', 'Old card'),
  ('39500000-0000-0000-0002-000000000002', 'Kept card'),
  ('39500000-0000-0000-0002-000000000003', 'Their card');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '39500000-0000-0000-0000-000000000001', true);
DO $$
DECLARE
  got TEXT;
BEGIN
  PERFORM public.replace_deck_cards('39500000-0000-0000-0002-000000000001', '[
    {"card_name": "Sol Ring", "quantity": 2, "sleeve": "s1", "printing": {"key": "c21/263/foil"}},
    {"card_name": "Atraxa, Praetors'' Voice", "is_commander": true},
    {"card_name": "Forest", "quantity": 30, "is_basic_land": true, "printing": null},
    {"card_name": "Sol Ring", "quantity": 1, "is_sideboard": true}
  ]'::jsonb, '2026-01-02T03:04:05Z');

  SELECT string_agg(format('%s|%s|%s|%s|%s|%s|%s|%s', card_name, quantity, is_commander,
                           is_basic_land, coalesce(sleeve, '-'), is_sideboard, created_at = '2026-01-02T03:04:05Z', coalesce(printing->>'key', CASE WHEN printing IS NULL THEN '-' ELSE 'json null' END)),
                    ';' ORDER BY card_name, is_sideboard)
    INTO got FROM public.deck_cards WHERE deck_id = '39500000-0000-0000-0002-000000000001';
  ASSERT got = 'Atraxa, Praetors'' Voice|1|t|f|-|f|t|-;Forest|30|f|t|-|f|t|-;Sol Ring|2|f|f|s1|f|t|c21/263/foil;Sol Ring|1|f|f|-|t|t|-',
    'replace must write exactly the given rows, got ' || coalesce(got, 'nothing');
  ASSERT (SELECT card_name FROM public.deck_cards WHERE deck_id = '39500000-0000-0000-0002-000000000002') = 'Kept card',
    'replacing one deck must not touch another deck''s cards';

  -- #624: a pick leaves updated_at alone, so an upload can carry an older printing, or
  -- (a client from before #624) none. Pick and import each keep their newer value.
  PERFORM public.replace_deck_cards('39500000-0000-0000-0002-000000000001', '[
    {"card_name": "Sol Ring", "printing": {"key": "ltc/284", "updatedAt": "2026-01-03T00:00:00.000Z", "imported": "c21/263", "importedAt": "2026-01-01T00:00:00.000Z"}},
    {"card_name": "Opt", "printing": {"key": "sta/19", "updatedAt": "2026-01-03T00:00:00.000Z"}},
    {"card_name": "Shock", "printing": {"key": "sta/44", "updatedAt": "2026-01-03T00:00:00.000Z"}}
  ]'::jsonb);
  PERFORM public.replace_deck_cards('39500000-0000-0000-0002-000000000001', '[
    {"card_name": "Sol Ring", "printing": {"key": "cmm/703", "updatedAt": "2026-01-02T00:00:00.000Z", "imported": "cmm/703", "importedAt": "2026-01-02T00:00:00.000Z"}},
    {"card_name": "Opt"},
    {"card_name": "Shock", "printing": {"key": "sta/107", "updatedAt": "2026-01-04T00:00:00.000Z"}},
    {"card_name": "Ponder", "printing": null}
  ]'::jsonb);
  SELECT string_agg(concat_ws('|', card_name, printing->>'key', printing->>'updatedAt', printing->>'imported', printing->>'importedAt'), ';' ORDER BY card_name)
    INTO got FROM public.deck_cards WHERE deck_id = '39500000-0000-0000-0002-000000000001';
  ASSERT got = 'Opt|sta/19|2026-01-03T00:00:00.000Z;Ponder;Shock|sta/107|2026-01-04T00:00:00.000Z;Sol Ring|ltc/284|2026-01-03T00:00:00.000Z|cmm/703|2026-01-02T00:00:00.000Z',
    'the newer pick and the newer import must stay, got ' || coalesce(got, 'nothing');

  PERFORM public.replace_deck_cards('39500000-0000-0000-0002-000000000001', '[]'::jsonb);
  ASSERT NOT EXISTS (SELECT 1 FROM public.deck_cards WHERE deck_id = '39500000-0000-0000-0002-000000000001'),
    'an empty array must clear the deck';

  -- Another account's deck: the DELETE sees no rows, the INSERT fails RLS.
  BEGIN
    PERFORM public.replace_deck_cards('39500000-0000-0000-0002-000000000003',
      '[{"card_name": "Sneaky"}]'::jsonb);
    RAISE EXCEPTION 'wrote cards into another account''s deck';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  PERFORM public.replace_deck_cards('39500000-0000-0000-0002-000000000003', '[]'::jsonb);

  -- #513: the staged updated_at still holds, so the cards and the stamp save together.
  ASSERT public.replace_deck_cards('39500000-0000-0000-0002-000000000002', '[{"card_name": "Mine"}]'::jsonb,
           '2026-02-01T00:00:00Z', '2026-02-01T00:00:00Z', '2026-01-01T00:00:00Z'),
    'a write at the staged updated_at must report saved';
  ASSERT (SELECT updated_at FROM public.decks WHERE id = '39500000-0000-0000-0002-000000000002') = '2026-02-01T00:00:00Z',
    'a saved write must stamp the deck';
  ASSERT (SELECT string_agg(card_name, ';') FROM public.deck_cards
          WHERE deck_id = '39500000-0000-0000-0002-000000000002') = 'Mine',
    'a saved write must replace the cards';

  -- Another device saved the deck since it was staged: nothing is written.
  ASSERT NOT public.replace_deck_cards('39500000-0000-0000-0002-000000000002', '[{"card_name": "Stale"}]'::jsonb,
           '2026-03-01T00:00:00Z', '2026-03-01T00:00:00Z', '2026-01-01T00:00:00Z'),
    'a write over a deck saved elsewhere must report not saved';
  ASSERT (SELECT updated_at FROM public.decks WHERE id = '39500000-0000-0000-0002-000000000002') = '2026-02-01T00:00:00Z',
    'a refused write must not stamp the deck';
  ASSERT (SELECT string_agg(card_name, ';') FROM public.deck_cards
          WHERE deck_id = '39500000-0000-0000-0002-000000000002') = 'Mine',
    'a refused write must keep the other device''s cards';

  -- Another account's deck: RLS hides it, so the stamp finds no row.
  ASSERT NOT public.replace_deck_cards('39500000-0000-0000-0002-000000000003', '[{"card_name": "Sneaky"}]'::jsonb,
           now(), '2026-02-01T00:00:00Z', '2026-01-01T00:00:00Z'),
    'a stamped write into another account''s deck must report not saved';
END $$;
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT string_agg(card_name, ';') FROM public.deck_cards
          WHERE deck_id = '39500000-0000-0000-0002-000000000003') = 'Their card',
    'another account''s deck must keep its cards';
  ASSERT (SELECT updated_at FROM public.decks WHERE id = '39500000-0000-0000-0002-000000000003') = '2026-01-01T00:00:00Z',
    'another account''s deck must keep its updated_at';

  -- #594: a save's upsert without updated_at, on a deck just deleted elsewhere.
  INSERT INTO public.decks (id, prism_id, name)
    VALUES ('39500000-0000-0000-0002-000000000004', '39500000-0000-0000-0001-000000000001', 'Deleted')
    ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name;
  ASSERT (SELECT updated_at FROM public.decks WHERE id = '39500000-0000-0000-0002-000000000004') = 'epoch',
    'a deck inserted without updated_at must not read as newer than its delete';
END $$;
ROLLBACK;
