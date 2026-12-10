-- Backer claim codes. Run with `npm run test:sql`. Never on production; rolls back.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('25000000-0000-0000-0000-000000000001', 'gift-recipient@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000002', 'second-try@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000003', 'founder@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000004', 'guesser@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000005', 'ks-email@example.invalid', now());
INSERT INTO public.founders (user_id) VALUES ('25000000-0000-0000-0000-000000000003');
INSERT INTO public.backer_allowlist (email, backer_number, code_hash) VALUES
  ('backer-a@example.invalid', 9001, encode(sha256(convert_to('ABCD2345', 'UTF8')), 'hex')),
  ('backer-b@example.invalid', 9002, encode(sha256(convert_to('WXYZ6789', 'UTF8')), 'hex')),
  ('ks-email@example.invalid', 9003, encode(sha256(convert_to('MNPQ0123', 'UTF8')), 'hex'));
UPDATE public.app_config SET value = 'true'::jsonb WHERE key = 'payment_enforcement';

DO $$ BEGIN
  ASSERT has_function_privilege('authenticated', 'public.redeem_backer_code(text)', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.redeem_backer_code(text)', 'EXECUTE');
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.backer_code_attempts'::regclass);
  ASSERT NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'backer_code_attempts');
END $$;

SET LOCAL ROLE authenticated;

-- A different email (a gift) redeems, typed loosely.
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000001', true);
DO $$ BEGIN
  ASSERT NOT public.is_entitled();
  ASSERT public.redeem_backer_code(' prism-abcd-2345 ') = 'claimed', 'lowercase, dashes and prefix must redeem';
  ASSERT public.is_entitled(), 'redeeming must grant Founder';
  ASSERT NOT EXISTS (SELECT 1 FROM public.backer_code_attempts), 'RLS must hide attempts';
END $$;

-- A code is single use.
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000002', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-ABCD-2345') = 'used';
  ASSERT NOT public.is_entitled();
END $$;

-- A Founder keeps the code unused, so it can still be gifted.
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000003', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-WXYZ-6789') = 'already_founder';
END $$;

-- The email match and the code consume the same row.
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000005', true);
DO $$ BEGIN
  ASSERT public.claim_backer_membership(), 'the Kickstarter email still claims';
END $$;
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000002', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-MNPQ-O123') = 'used', 'a row claimed by email must not grant again (O reads as 0)';
END $$;

-- Ten wrong codes an hour, then the right one is refused too.
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000004', true);
DO $$ BEGIN
  FOR i IN 1..10 LOOP
    ASSERT public.redeem_backer_code('PRISM-0000-000' || (i % 10)) = 'invalid';
  END LOOP;
  ASSERT public.redeem_backer_code('PRISM-WXYZ-6789') = 'rate_limited';
  ASSERT NOT public.is_entitled();
END $$;

RESET ROLE;
DO $$ BEGIN
  ASSERT (SELECT claimed_at IS NULL FROM public.backer_allowlist WHERE backer_number = 9002),
    'already_founder and rate_limited must not consume the row';
  ASSERT (SELECT claimed_by = '25000000-0000-0000-0000-000000000001'::uuid
          FROM public.backer_allowlist WHERE backer_number = 9001);
END $$;
UPDATE public.backer_code_attempts SET attempted_at = now() - interval '2 hours';
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000004', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-WXYZ-6789') = 'claimed', 'the limit lifts after an hour';
END $$;

SET LOCAL ROLE anon;
DO $$ BEGIN
  BEGIN
    PERFORM public.redeem_backer_code('PRISM-ABCD-2345');
    RAISE EXCEPTION 'anon executed redeem_backer_code';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK;
