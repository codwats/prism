-- Backer claim codes. Run with `npm run test:sql`. Never on production; rolls back.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('25000000-0000-0000-0000-000000000001', 'gift-recipient@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000002', 'second-try@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000003', 'founder@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000004', 'guesser@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000005', 'ks-email@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000006', 'friend@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000007', 'late@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000008', 'backer-a@example.invalid', now()),
  ('25000000-0000-0000-0000-000000000009', 'founders-friend@example.invalid', now());
INSERT INTO public.founders (user_id) VALUES ('25000000-0000-0000-0000-000000000003');
INSERT INTO public.backer_allowlist (email) VALUES
  ('backer-a@example.invalid'), ('backer-b@example.invalid'), ('ks-email@example.invalid'),
  ('founder@example.invalid');
-- Backer 9001 has a playgroup bundle: seat 1 is theirs, seats 2 and 3 are for friends.
INSERT INTO public.backer_codes (code_hash, backer_number, seat, email) VALUES
  (encode(sha256(convert_to('ABCD2345', 'UTF8')), 'hex'), 9001, 1, 'backer-a@example.invalid'),
  (encode(sha256(convert_to('BUND0002', 'UTF8')), 'hex'), 9001, 2, NULL),
  (encode(sha256(convert_to('BUND0003', 'UTF8')), 'hex'), 9001, 3, NULL),
  (encode(sha256(convert_to('WXYZ6789', 'UTF8')), 'hex'), 9002, 1, 'backer-b@example.invalid'),
  (encode(sha256(convert_to('MNPQ0123', 'UTF8')), 'hex'), 9003, 1, 'ks-email@example.invalid'),
  (encode(sha256(convert_to('FNDR4567', 'UTF8')), 'hex'), 9004, 1, 'founder@example.invalid');
UPDATE public.app_config SET value = 'true'::jsonb WHERE key = 'payment_enforcement';

DO $$ BEGIN
  ASSERT has_function_privilege('authenticated', 'public.redeem_backer_code(text)', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.redeem_backer_code(text)', 'EXECUTE');
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.backer_code_attempts'::regclass);
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.backer_codes'::regclass);
  ASSERT NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename IN ('backer_code_attempts', 'backer_codes'));
END $$;

SET LOCAL ROLE authenticated;

-- A different email (a gift) redeems, typed loosely.
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000001', true);
DO $$ BEGIN
  ASSERT NOT public.is_entitled();
  ASSERT public.redeem_backer_code(' prism-abcd-2345 ') = 'claimed', 'lowercase, dashes and prefix must redeem';
  ASSERT public.is_entitled(), 'redeeming must grant Founder';
  ASSERT NOT EXISTS (SELECT 1 FROM public.backer_code_attempts), 'RLS must hide attempts';
  ASSERT NOT EXISTS (SELECT 1 FROM public.backer_codes), 'RLS must hide codes';
END $$;

-- A code is single use.
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000002', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-ABCD-2345') = 'used';
  ASSERT NOT public.is_entitled();
END $$;

-- Bundle seats each grant one more account, once.
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000002', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-BUND-0002') = 'claimed', 'a second seat must grant a second account';
  ASSERT public.is_entitled();
END $$;
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000006', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-BUND-0002') = 'used';
  ASSERT public.redeem_backer_code('PRISM-BUND-0003') = 'claimed';
END $$;

-- A Founder keeps the code unused, so it can still be gifted.
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000003', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-WXYZ-6789') = 'already_founder';
  ASSERT public.redeem_backer_code('PRISM-0000-0000') = 'invalid', 'a Founder''s wrong code is invalid, not already_founder';
  ASSERT public.redeem_backer_code('PRISM-ABCD-2345') = 'used', 'a Founder''s used code is used, not giftable';
  ASSERT NOT public.claim_backer_membership(), 'a Founder signing in must not use up their own seat 1';
END $$;
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000009', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-FNDR-4567') = 'claimed', 'a Founder''s seat 1 code must stay giftable';
END $$;

-- The email match and the code consume the same row.
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000005', true);
DO $$ BEGIN
  ASSERT public.claim_backer_membership(), 'the Kickstarter email still claims';
  ASSERT public.redeem_backer_code('PRISM-MNPQ-0123') = 'yours', 'the account the email match granted holds the seat 1 code';
END $$;
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000007', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-MNPQ-O123') = 'used', 'a row claimed by email must not grant again (O reads as 0)';
END $$;

-- Seat 1 went to a gift, so the backer's own Kickstarter email no longer claims.
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000008', true);
DO $$ BEGIN
  ASSERT NOT public.claim_backer_membership(), 'a redeemed seat 1 must use up the email match';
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
  ASSERT (SELECT claimed_at IS NULL FROM public.backer_codes WHERE backer_number = 9002),
    'already_founder and rate_limited must not consume the code';
  ASSERT (SELECT claimed_by = '25000000-0000-0000-0000-000000000001'::uuid
          FROM public.backer_allowlist WHERE email = 'backer-a@example.invalid'),
    'redeeming seat 1 must also consume the email entry';
  ASSERT (SELECT claimed_by = '25000000-0000-0000-0000-000000000005'::uuid
          FROM public.backer_codes WHERE backer_number = 9003),
    'the email claim must also consume seat 1';
END $$;
UPDATE public.backer_code_attempts SET attempted_at = now() - interval '2 hours';
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000004', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-WXYZ-6789') = 'claimed', 'the limit lifts after an hour';
END $$;

-- A load that raced an email claim: allowlist spent, seat 1 code row left unmarked.
RESET ROLE;
INSERT INTO public.backer_allowlist (email, claimed_at, claimed_by)
  VALUES ('raced@example.invalid', now(), '25000000-0000-0000-0000-000000000001');
INSERT INTO public.backer_codes (code_hash, backer_number, seat, email)
  VALUES (encode(sha256(convert_to('RACE0001', 'UTF8')), 'hex'), 9100, 1, 'raced@example.invalid');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '25000000-0000-0000-0000-000000000003', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-RACE-0001') = 'used', 'a spent allowlist row must not read as giftable to a Founder';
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
