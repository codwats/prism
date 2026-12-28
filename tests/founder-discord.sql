-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back.
-- Founder role (#207): founder_discord_ids lists the Discord ids of Founders
-- with Discord linked, for the scheduled founder-roles function, through the
-- service role only. No client may call it: it would say who is a Founder.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('20700000-0000-0000-0000-000000000001', 'founder-linked@example.invalid', now()),
  ('20700000-0000-0000-0000-000000000002', 'founder-unlinked@example.invalid', now()),
  ('20700000-0000-0000-0000-000000000003', 'member-linked@example.invalid', now()),
  ('20700000-0000-0000-0000-000000000004', 'founder-github@example.invalid', now());
INSERT INTO founders (user_id) VALUES
  ('20700000-0000-0000-0000-000000000001'),
  ('20700000-0000-0000-0000-000000000002'),
  ('20700000-0000-0000-0000-000000000004');
-- A 1-year code makes a Member, not a Founder (#574).
INSERT INTO year_codes (code_hash, batch, redeemed_at, redeemed_by, ends_at) VALUES
  ('sample-year', 'kit', now(), '20700000-0000-0000-0000-000000000003', now() + interval '1 year');
INSERT INTO auth.identities (provider_id, user_id, identity_data, provider) VALUES
  ('207000000000000001', '20700000-0000-0000-0000-000000000001', '{"sub": "207000000000000001"}', 'discord'),
  ('20700000-0000-0000-0000-000000000002', '20700000-0000-0000-0000-000000000002',
   '{"sub": "20700000-0000-0000-0000-000000000002"}', 'email'),
  -- Linked, but not a Founder.
  ('207000000000000003', '20700000-0000-0000-0000-000000000003', '{"sub": "207000000000000003"}', 'discord'),
  -- A Founder whose only other identity is not Discord.
  ('207000000000000004', '20700000-0000-0000-0000-000000000004', '{"sub": "207000000000000004"}', 'github');

DO $$
BEGIN
  ASSERT NOT has_function_privilege('anon', 'public.founder_discord_ids()', 'EXECUTE'),
    'founder_discord_ids must not be callable by anon';
  ASSERT NOT has_function_privilege('authenticated', 'public.founder_discord_ids()', 'EXECUTE'),
    'founder_discord_ids must not be callable by authenticated';
  ASSERT has_function_privilege('service_role', 'public.founder_discord_ids()', 'EXECUTE'),
    'the scheduled function calls founder_discord_ids with the service role';
END $$;

-- The service role reads it although it has no grant on auth.identities.
SET LOCAL ROLE service_role;
DO $$
DECLARE ids TEXT[];
BEGIN
  SELECT array_agg(discord_id ORDER BY discord_id) INTO ids FROM public.founder_discord_ids()
  WHERE discord_id LIKE '207%';
  ASSERT ids = ARRAY['207000000000000001'],
    format('only Founders with Discord linked, got %s', ids);
END $$;

ROLLBACK;
