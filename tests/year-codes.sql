-- Printed 1-year Membership codes (#574). Run with `npm run test:sql`. Never on production; rolls back.
-- Two redemptions at once: tests/year-codes-parallel.sql.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('57400000-0000-0000-0000-000000000001', 'redeemer@example.invalid', now()),
  ('57400000-0000-0000-0000-000000000002', 'second-try@example.invalid', now()),
  ('57400000-0000-0000-0000-000000000003', 'founder@example.invalid', now()),
  ('57400000-0000-0000-0000-000000000004', 'paying@example.invalid', now()),
  ('57400000-0000-0000-0000-000000000005', 'lapsed@example.invalid', now()),
  ('57400000-0000-0000-0000-000000000006', 'guesser@example.invalid', now()),
  ('57400000-0000-0000-0000-000000000007', 'later-founder@example.invalid', now()),
  ('57400000-0000-0000-0000-000000000008', 'leaver@example.invalid', now());
INSERT INTO public.founders (user_id) VALUES ('57400000-0000-0000-0000-000000000003');
INSERT INTO public.subscriptions (user_id, status, current_period_end) VALUES
  ('57400000-0000-0000-0000-000000000004', 'active', now() + interval '10 days'),
  ('57400000-0000-0000-0000-000000000005', 'canceled', now() - interval '10 days');
INSERT INTO public.year_codes (code_hash, batch) VALUES
  (encode(sha256(convert_to('YEAR00000001', 'UTF8')), 'hex'), 'kit-1'),
  (encode(sha256(convert_to('YEAR00000002', 'UTF8')), 'hex'), 'kit-1'),
  (encode(sha256(convert_to('YEAR00000003', 'UTF8')), 'hex'), 'kit-1'),
  (encode(sha256(convert_to('YEAR00000004', 'UTF8')), 'hex'), 'kit-1'),
  (encode(sha256(convert_to('YEAR00000005', 'UTF8')), 'hex'), 'kit-1'),
  (encode(sha256(convert_to('YEAR00000006', 'UTF8')), 'hex'), 'kit-1'),
  (encode(sha256(convert_to('YEAR0000000B', 'UTF8')), 'hex'), 'kit-2');
-- Lifetime codes in the same box: a bundle seat, which needs no allowlist email.
INSERT INTO public.backer_codes (code_hash, backer_number, seat) VALUES
  (encode(sha256(convert_to('F0REVER2', 'UTF8')), 'hex'), 9574, 2),
  (encode(sha256(convert_to('F0REVER3', 'UTF8')), 'hex'), 9574, 3);
UPDATE public.app_config SET value = 'true'::jsonb WHERE key = 'payment_enforcement';

DO $$ BEGIN
  ASSERT has_function_privilege('authenticated', 'public.redeem_year_code(text)', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.redeem_year_code(text)', 'EXECUTE');
  ASSERT has_function_privilege('authenticated', 'public.year_membership_ends_at()', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.year_membership_ends_at()', 'EXECUTE');
  ASSERT has_function_privilege('authenticated', 'public.is_entitled()', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.is_entitled()', 'EXECUTE');
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.year_codes'::regclass);
  ASSERT NOT EXISTS (SELECT 1 FROM pg_policies WHERE tablename = 'year_codes'), 'year_codes has zero policies';
  ASSERT has_table_privilege('service_role', 'public.year_codes', 'SELECT'), 'the checkout function reads running years';
END $$;

SET LOCAL ROLE authenticated;

-- One year from redemption, typed loosely (O reads as 0).
SELECT set_config('request.jwt.claim.sub', '57400000-0000-0000-0000-000000000001', true);
DO $$ BEGIN
  ASSERT NOT public.is_entitled();
  ASSERT public.year_membership_ends_at() IS NULL;
  ASSERT public.redeem_year_code(' prism yearoooo-0001 ') = 'claimed';
  ASSERT public.is_entitled(), 'a redeemed year entitles';
  ASSERT public.year_membership_ends_at() = now() + interval '1 year', 'the year starts at redemption';
  ASSERT NOT EXISTS (SELECT 1 FROM public.year_codes), 'RLS must hide codes';
  -- A year is running, so a second code stays unused. The first one names itself.
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-0002') = 'already_running';
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-0001') = 'yours';
  -- The entitlement is the real one: it passes the INSERT policy.
  INSERT INTO public.prisms (id, user_id, name)
    VALUES ('57400000-0000-0000-0001-000000000001', '57400000-0000-0000-0000-000000000001', 'Sample');
END $$;

-- Single use.
SELECT set_config('request.jwt.claim.sub', '57400000-0000-0000-0000-000000000002', true);
DO $$ BEGIN
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-0001') = 'used';
  ASSERT NOT public.is_entitled();
  ASSERT public.year_membership_ends_at() IS NULL, 'another account''s year is not readable';
END $$;

-- Founders and paying Members are refused and the code stays unused.
SELECT set_config('request.jwt.claim.sub', '57400000-0000-0000-0000-000000000003', true);
DO $$ BEGIN
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-0002') = 'already_founder';
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-0001') = 'used', 'a used code is not offered as a gift';
END $$;
RESET ROLE;
DO $$
DECLARE st TEXT;
BEGIN
  FOREACH st IN ARRAY ARRAY['active', 'trialing', 'past_due', 'unpaid'] LOOP
    UPDATE public.subscriptions SET status = st WHERE user_id = '57400000-0000-0000-0000-000000000004';
    PERFORM set_config('request.jwt.claim.sub', '57400000-0000-0000-0000-000000000004', true);
    ASSERT public.redeem_year_code('PRISM-YEAR-0000-0002') = 'already_member', st || ' must be refused';
  END LOOP;
  ASSERT (SELECT redeemed_at IS NULL AND redeemed_by IS NULL AND ends_at IS NULL FROM public.year_codes
          WHERE code_hash = encode(sha256(convert_to('YEAR00000002', 'UTF8')), 'hex')), 'a refused code stays unused';
END $$;
SET LOCAL ROLE authenticated;

-- The refused code still works for someone else. A lapsed member may redeem.
SELECT set_config('request.jwt.claim.sub', '57400000-0000-0000-0000-000000000005', true);
DO $$ BEGIN
  ASSERT NOT public.is_entitled();
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-0002') = 'claimed';
  ASSERT public.is_entitled();
END $$;

-- The two kinds never answer for each other, and both count toward one limit.
SELECT set_config('request.jwt.claim.sub', '57400000-0000-0000-0000-000000000006', true);
DO $$ BEGIN
  ASSERT public.redeem_backer_code('PRISM-YEAR-0000-0003') = 'invalid', 'a 1-year code must never grant a Founder';
  ASSERT public.redeem_year_code('PRISM-F0RE-VER2') = 'invalid', 'a lifetime code must never be spent on a year';
  FOR i IN 1..4 LOOP
    ASSERT public.redeem_year_code('PRISM-0000-0000-000' || i) = 'invalid';
    ASSERT public.redeem_backer_code('PRISM-0000-000' || i) = 'invalid';
  END LOOP;
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-0003') = 'rate_limited';
  ASSERT public.redeem_backer_code('PRISM-F0RE-VER2') = 'rate_limited';
  ASSERT NOT public.is_entitled();
END $$;

-- Becoming a Founder while a year runs: the lifetime code works, and no end date is shown.
SELECT set_config('request.jwt.claim.sub', '57400000-0000-0000-0000-000000000007', true);
DO $$ BEGIN
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-0003') = 'claimed';
  ASSERT public.redeem_backer_code('PRISM-F0RE-VER2') = 'claimed', 'a lifetime code still works in the same box';
  ASSERT public.year_membership_ends_at() IS NULL, 'a Founder has no end date';
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-0004') = 'already_founder';
END $$;

-- Cancelling a batch, as the runbook does it, spares its redeemed codes and other batches.
RESET ROLE;
UPDATE public.year_codes SET cancelled_at = now()
WHERE batch = 'kit-1' AND redeemed_at IS NULL AND cancelled_at IS NULL;
DO $$ BEGIN
  ASSERT (SELECT count(*) FROM public.year_codes WHERE cancelled_at IS NOT NULL) = 3, 'unused kit-1 codes 4, 5 and 6';
  BEGIN
    UPDATE public.year_codes SET cancelled_at = now() WHERE batch = 'kit-1';
    RAISE EXCEPTION 'a redeemed code was cancelled';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '57400000-0000-0000-0000-000000000001', true);
DO $$ BEGIN
  ASSERT public.is_entitled(), 'cancelling a batch must not end a redeemed year';
END $$;
SELECT set_config('request.jwt.claim.sub', '57400000-0000-0000-0000-000000000008', true);
DO $$ BEGIN
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-0004') = 'cancelled';
  ASSERT NOT public.is_entitled();
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-000B') = 'claimed', 'another batch still redeems';
END $$;

-- Deleting the account keeps the code spent, with no link to the person.
RESET ROLE;
DELETE FROM auth.users WHERE id = '57400000-0000-0000-0000-000000000008';
DO $$ BEGIN
  ASSERT (SELECT redeemed_at IS NOT NULL AND redeemed_by IS NULL FROM public.year_codes WHERE batch = 'kit-2');
END $$;
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '57400000-0000-0000-0000-000000000002', true);
DO $$ BEGIN
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-000B') = 'used', 'a deleted account''s code cannot be reused';
END $$;

-- The year ends: not entitled, no new cloud PRISM, the old one still editable. Then a new code works.
RESET ROLE;
UPDATE public.year_codes SET redeemed_at = now() - interval '1 year', ends_at = now()
WHERE redeemed_by = '57400000-0000-0000-0000-000000000001';
INSERT INTO public.year_codes (code_hash, batch) VALUES
  (encode(sha256(convert_to('YEAR00000007', 'UTF8')), 'hex'), 'kit-3');
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '57400000-0000-0000-0000-000000000001', true);
DO $$
DECLARE renamed INT;
BEGIN
  ASSERT NOT public.is_entitled(), 'a finished year must not entitle';
  ASSERT public.year_membership_ends_at() IS NULL;
  UPDATE public.prisms SET name = 'Renamed' WHERE id = '57400000-0000-0000-0001-000000000001';
  GET DIAGNOSTICS renamed = ROW_COUNT;
  ASSERT renamed = 1, 'a lapse gates adding, never access';
  BEGIN
    INSERT INTO public.prisms (user_id, name) VALUES ('57400000-0000-0000-0000-000000000001', 'After the lapse');
    RAISE EXCEPTION 'a lapsed member added a cloud PRISM';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  ASSERT public.redeem_year_code('PRISM-YEAR-0000-0007') = 'claimed', 'a finished year does not block the next';
  ASSERT public.is_entitled();
END $$;

SET LOCAL ROLE anon;
DO $$ BEGIN
  BEGIN
    PERFORM public.redeem_year_code('PRISM-YEAR-0000-0005');
    RAISE EXCEPTION 'anon executed redeem_year_code';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK;
