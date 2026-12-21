-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back.
-- Deck history (#495): owner-only through the deck, free (no Membership needed
-- to add an entry), never rewritten, gone with its deck, and anon holds no
-- privilege on the table.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('49500000-0000-0000-0000-000000000001', 'free@example.invalid', now()),
  ('49500000-0000-0000-0000-000000000002', 'other@example.invalid', now());
-- Enforcement on and no founders/subscriptions rows: neither user is entitled.
UPDATE public.app_config SET value = 'true'::jsonb WHERE key = 'payment_enforcement';
INSERT INTO public.prisms (id, user_id, name) VALUES
  ('49500000-0000-0000-0001-000000000001', '49500000-0000-0000-0000-000000000001', 'Mine'),
  ('49500000-0000-0000-0001-000000000002', '49500000-0000-0000-0000-000000000002', 'Theirs');
INSERT INTO public.decks (id, prism_id, name) VALUES
  ('49500000-0000-0000-0002-000000000001', '49500000-0000-0000-0001-000000000001', 'A'),
  ('49500000-0000-0000-0002-000000000002', '49500000-0000-0000-0001-000000000002', 'B');
INSERT INTO public.deck_history (deck_id, id, changed_at, kind, changes) VALUES
  ('49500000-0000-0000-0002-000000000002', '49500000-0000-0000-0003-000000000009', now(), 'edit', '["+1 Their card"]');

DO $$
BEGIN
  ASSERT NOT has_table_privilege('anon', 'public.deck_history', 'SELECT'), 'anon must not read deck_history';
  ASSERT NOT has_table_privilege('anon', 'public.deck_history', 'INSERT'), 'anon must not write deck_history';
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '49500000-0000-0000-0000-000000000001', true);
DO $$
DECLARE
  touched INTEGER;
BEGIN
  ASSERT NOT public.is_entitled(), 'fixture user must not be entitled';
  INSERT INTO public.deck_history (deck_id, id, changed_at, kind, changes) VALUES
    ('49500000-0000-0000-0002-000000000001', '49500000-0000-0000-0003-000000000001', '2026-12-01T00:00:00Z', 'added', '[]'),
    ('49500000-0000-0000-0002-000000000001', '49500000-0000-0000-0003-000000000002', '2026-12-02T00:00:00Z', 'swap', '["+1 Farseek", "-1 Cultivate"]');
  ASSERT (SELECT count(*) FROM public.deck_history) = 2, 'a user sees only their own history, and needs no Membership to add to it';

  -- The client's upsert (ignoreDuplicates): an entry already there stays, the new one lands.
  INSERT INTO public.deck_history (deck_id, id, changed_at, kind, changes) VALUES
    ('49500000-0000-0000-0002-000000000001', '49500000-0000-0000-0003-000000000002', '2026-12-09T00:00:00Z', 'edit', '["+9 Rewritten"]'),
    ('49500000-0000-0000-0002-000000000001', '49500000-0000-0000-0003-000000000003', '2026-12-03T00:00:00Z', 'import', '["+1 Opt"]')
    ON CONFLICT (deck_id, id) DO NOTHING;
  ASSERT (SELECT array_agg(kind ORDER BY changed_at) FROM public.deck_history) = ARRAY['added', 'swap', 'import'],
    'an upload adds what is missing and rewrites nothing';

  UPDATE public.deck_history SET kind = 'edit';
  GET DIAGNOSTICS touched = ROW_COUNT;
  ASSERT touched = 0, 'history entries must not be editable';

  -- The client's trim past the latest 100.
  DELETE FROM public.deck_history WHERE id = '49500000-0000-0000-0003-000000000001';
  ASSERT (SELECT count(*) FROM public.deck_history) = 2, 'the owner can trim';

  BEGIN
    INSERT INTO public.deck_history (deck_id, id, changed_at, kind, changes) VALUES
      ('49500000-0000-0000-0002-000000000002', '49500000-0000-0000-0003-000000000004', now(), 'edit', '["+1 Sneaky"]');
    RAISE EXCEPTION 'added history to another account''s deck';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO public.deck_history (deck_id, id, changed_at, kind, changes) VALUES
      ('49500000-0000-0000-0002-000000000001', '49500000-0000-0000-0003-000000000005', now(), 'undo', '[]');
    RAISE EXCEPTION 'stored an entry of an unknown kind';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  DELETE FROM public.deck_history WHERE id = '49500000-0000-0000-0003-000000000009';

  DELETE FROM public.decks WHERE id = '49500000-0000-0000-0002-000000000001';
  ASSERT (SELECT count(*) FROM public.deck_history) = 0, 'deleting the deck removes its history';
END $$;
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT count(*) FROM public.deck_history WHERE deck_id = '49500000-0000-0000-0002-000000000002') = 1,
    'another account''s history must be untouched';
END $$;
ROLLBACK;
