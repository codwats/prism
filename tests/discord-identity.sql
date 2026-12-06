-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back.
-- Discord sign-in (#556): the ops bot finds the PRISM account a Discord user
-- belongs to with user_for_discord, through the service role only. No client
-- may call it: it would map any Discord user to an account id.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('55600000-0000-0000-0000-000000000001', 'linked@example.invalid', now()),
  ('55600000-0000-0000-0000-000000000002', 'other@example.invalid', now());
INSERT INTO auth.identities (provider_id, user_id, identity_data, provider) VALUES
  ('111111111111111111', '55600000-0000-0000-0000-000000000001',
   '{"sub": "111111111111111111", "full_name": "linked"}', 'discord'),
  ('55600000-0000-0000-0000-000000000001', '55600000-0000-0000-0000-000000000001',
   '{"sub": "55600000-0000-0000-0000-000000000001", "email": "linked@example.invalid"}', 'email'),
  -- Same id under another provider: never a Discord match.
  ('222222222222222222', '55600000-0000-0000-0000-000000000002',
   '{"sub": "222222222222222222"}', 'github');

DO $$
BEGIN
  ASSERT NOT has_function_privilege('anon', 'public.user_for_discord(text)', 'EXECUTE'),
    'user_for_discord must not be callable by anon';
  ASSERT NOT has_function_privilege('authenticated', 'public.user_for_discord(text)', 'EXECUTE'),
    'user_for_discord must not be callable by authenticated';
  ASSERT has_function_privilege('service_role', 'public.user_for_discord(text)', 'EXECUTE'),
    'the bot calls user_for_discord with the service role';

  ASSERT public.user_for_discord('111111111111111111') = '55600000-0000-0000-0000-000000000001',
    'a linked Discord id must find its account';
  ASSERT public.user_for_discord('222222222222222222') IS NULL,
    'another provider''s identity must not match';
  ASSERT public.user_for_discord('333333333333333333') IS NULL,
    'an unlinked Discord id must find no account';
END $$;

-- The service role reads it although it has no grant on auth.identities.
SET LOCAL ROLE service_role;
DO $$
BEGIN
  ASSERT public.user_for_discord('111111111111111111') = '55600000-0000-0000-0000-000000000001',
    'the service role must get the account id';
END $$;

ROLLBACK;
