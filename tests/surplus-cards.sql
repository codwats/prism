-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back.
-- Surplus list (#514): owner-only, adding needs Membership while reading never
-- does, an older change never replaces a newer one, nothing a client could not
-- read back is stored, and anon holds no privilege on the table.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('51400000-0000-0000-0000-000000000001', 'member@example.invalid', now()),
  ('51400000-0000-0000-0000-000000000002', 'other@example.invalid', now());
UPDATE public.app_config SET value = 'true'::jsonb WHERE key = 'payment_enforcement';
INSERT INTO public.founders (user_id) VALUES ('51400000-0000-0000-0000-000000000001');
INSERT INTO public.surplus_cards (user_id, card_key, name, quantity, updated_at) VALUES
  ('51400000-0000-0000-0000-000000000002', 'opt', 'Opt', 1, '2026-12-01T00:00:00Z');

DO $$
BEGIN
  ASSERT NOT has_table_privilege('anon', 'public.surplus_cards', 'SELECT'), 'anon must not read surplus_cards';
  ASSERT NOT has_table_privilege('anon', 'public.surplus_cards', 'INSERT'), 'anon must not write surplus_cards';
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '51400000-0000-0000-0000-000000000001', true);
DO $$
DECLARE
  bad RECORD;
BEGIN
  ASSERT public.is_entitled(), 'fixture member must be entitled';
  INSERT INTO public.surplus_cards (user_id, card_key, name, quantity, updated_at) VALUES
    ('51400000-0000-0000-0000-000000000001', 'opt', 'Opt', 2, '2026-12-02T00:00:00Z'),
    ('51400000-0000-0000-0000-000000000001', 'sol ring', 'Sol Ring', 2, '2026-12-02T00:00:00Z');
  ASSERT (SELECT count(*) FROM public.surplus_cards) = 2, 'a user sees only their own list';

  -- The client's upsert: one card changed later on another device, one changed earlier.
  INSERT INTO public.surplus_cards (user_id, card_key, name, quantity, updated_at) VALUES
    ('51400000-0000-0000-0000-000000000001', 'opt', 'Opt', 9, '2026-12-01T00:00:00Z'),
    ('51400000-0000-0000-0000-000000000001', 'sol ring', 'Sol Ring', 0, '2026-12-03T00:00:00Z')
    ON CONFLICT (user_id, card_key) DO UPDATE
      SET name = excluded.name, quantity = excluded.quantity, updated_at = excluded.updated_at;
  ASSERT (SELECT jsonb_object_agg(card_key, quantity) FROM public.surplus_cards) = '{"opt": 2, "sol ring": 0}',
    'the newest change of each card wins, a removal included';

  FOR bad IN SELECT * FROM (VALUES ('', 1), (repeat('x', 201), 1), ('Shock', -1), ('Shock', 10000)) AS v(name, quantity) LOOP
    BEGIN
      INSERT INTO public.surplus_cards (user_id, card_key, name, quantity, updated_at) VALUES
        ('51400000-0000-0000-0000-000000000001', 'bad', bad.name, bad.quantity, now());
      RAISE EXCEPTION 'stored % of "%"', bad.quantity, bad.name;
    EXCEPTION WHEN check_violation THEN NULL;
    END;
  END LOOP;

  BEGIN
    INSERT INTO public.surplus_cards (user_id, card_key, name, quantity, updated_at) VALUES
      ('51400000-0000-0000-0000-000000000002', 'shock', 'Shock', 1, now());
    RAISE EXCEPTION 'added a card to another account''s list';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    UPDATE public.surplus_cards SET user_id = '51400000-0000-0000-0000-000000000002' WHERE card_key = 'sol ring';
    RAISE EXCEPTION 'moved a card to another account''s list';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- Lapsed: the list stays readable, and the client's upsert is refused.
DELETE FROM public.founders WHERE user_id = '51400000-0000-0000-0000-000000000001';
SET LOCAL ROLE authenticated;
DO $$
BEGIN
  ASSERT NOT public.is_entitled(), 'fixture member must have lapsed';
  ASSERT (SELECT count(*) FROM public.surplus_cards) = 2, 'a Lapse keeps the list readable';
  BEGIN
    INSERT INTO public.surplus_cards (user_id, card_key, name, quantity, updated_at) VALUES
      ('51400000-0000-0000-0000-000000000001', 'shock', 'Shock', 1, now());
    RAISE EXCEPTION 'added a card without Membership';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT quantity FROM public.surplus_cards WHERE user_id = '51400000-0000-0000-0000-000000000002') = 1,
    'another account''s list must be untouched';
  DELETE FROM auth.users WHERE id = '51400000-0000-0000-0000-000000000001';
  ASSERT (SELECT count(*) FROM public.surplus_cards) = 1, 'the list goes with its account';
END $$;
ROLLBACK;
