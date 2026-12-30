-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back.
-- Next batch signups (#601): only the service role reads or writes them, and one
-- address is one row whatever its letter case.
BEGIN;

SET LOCAL ROLE service_role;
DO $$
BEGIN
  ASSERT public.add_next_batch_signup('Someone@Example.invalid', 'wording'), 'a new address must be stored';
  ASSERT NOT public.add_next_batch_signup('someone@example.invalid', 'other'), 'a repeat must do nothing, without an error';
  ASSERT (SELECT count(*) = 1 AND min(consent_text) = 'wording' FROM public.next_batch_signups), 'the first row must stay as it was';
  ASSERT (SELECT consented_at IS NOT NULL FROM public.next_batch_signups), 'the time of consent must be stored';
  BEGIN
    INSERT INTO public.next_batch_signups (email, consent_text) VALUES ('someone@example.invalid', 'wording');
    RAISE EXCEPTION 'one address stored twice';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END $$;
RESET ROLE;

-- Confirmation (#638): the send limits and the confirm press.
SET LOCAL ROLE service_role;
DO $$
DECLARE
  c JSONB;
  t UUID;
  first_time TIMESTAMPTZ;
BEGIN
  c := public.claim_next_batch_confirmation('SOMEONE@example.invalid');
  ASSERT c->>'email' = 'Someone@Example.invalid', 'the stored address is the one to email';
  t := (c->>'token')::uuid;
  ASSERT public.claim_next_batch_confirmation('someone@example.invalid') IS NULL, 'one send per 24 hours';
  ASSERT public.claim_next_batch_confirmation('nobody@example.invalid') IS NULL, 'an unknown address is sent nothing';

  ASSERT public.release_next_batch_confirmation(t), 'a failed send must release';
  ASSERT (SELECT send_count = 0 AND last_sent_at IS NULL FROM public.next_batch_signups), 'release must undo the claim';

  FOR i IN 1..3 LOOP
    ASSERT public.claim_next_batch_confirmation('someone@example.invalid') IS NOT NULL, 'three sends are allowed';
    UPDATE public.next_batch_signups SET last_sent_at = last_sent_at - interval '25 hours';
  END LOOP;
  ASSERT public.claim_next_batch_confirmation('someone@example.invalid') IS NULL, 'never a fourth send';

  ASSERT (SELECT confirmed_at IS NULL FROM public.next_batch_signups), 'sending must not confirm';
  ASSERT public.confirm_next_batch_signup(t), 'the token must confirm';
  UPDATE public.next_batch_signups SET confirmed_at = confirmed_at - interval '1 day';
  SELECT confirmed_at INTO first_time FROM public.next_batch_signups;
  ASSERT public.confirm_next_batch_signup(t), 'a second press succeeds';
  ASSERT (SELECT confirmed_at = first_time FROM public.next_batch_signups), 'the first time is kept';
  ASSERT NOT public.confirm_next_batch_signup(gen_random_uuid()), 'an unknown token fails';

  UPDATE public.next_batch_signups SET send_count = 0, last_sent_at = NULL;
  ASSERT public.claim_next_batch_confirmation('someone@example.invalid') IS NULL, 'a confirmed address is sent nothing';

  INSERT INTO public.next_batch_signups (email, consent_text, send_count, last_sent_at)
    SELECT 'cap' || i || '@example.invalid', 'wording', 1, now() FROM generate_series(1, 99) i;
  PERFORM public.add_next_batch_signup('hundredth@example.invalid', 'wording');
  PERFORM public.add_next_batch_signup('over@example.invalid', 'wording');
  ASSERT public.claim_next_batch_confirmation('hundredth@example.invalid') IS NOT NULL, 'the 100th send of the day is allowed';
  ASSERT public.claim_next_batch_confirmation('over@example.invalid') IS NULL, 'the 101st is not';
END $$;
RESET ROLE;

DO $$
DECLARE
  r TEXT;
  n INT;
BEGIN
  FOREACH r IN ARRAY ARRAY['anon', 'authenticated'] LOOP
    EXECUTE format('SET LOCAL ROLE %I', r);
    BEGIN
      SELECT count(*) INTO n FROM public.next_batch_signups;
      ASSERT n = 0, r || ' read the signups';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      INSERT INTO public.next_batch_signups (email, consent_text) VALUES (r || '@example.invalid', 'wording');
      RAISE EXCEPTION '% wrote a signup', r;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      PERFORM public.add_next_batch_signup(r || '@example.invalid', 'wording');
      RAISE EXCEPTION '% called add_next_batch_signup', r;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      PERFORM public.claim_next_batch_confirmation('someone@example.invalid');
      RAISE EXCEPTION '% called claim_next_batch_confirmation', r;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      PERFORM public.release_next_batch_confirmation(gen_random_uuid());
      RAISE EXCEPTION '% called release_next_batch_confirmation', r;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      PERFORM public.confirm_next_batch_signup(gen_random_uuid());
      RAISE EXCEPTION '% called confirm_next_batch_signup', r;
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    BEGIN
      UPDATE public.next_batch_signups SET consent_text = 'x';
      GET DIAGNOSTICS n = ROW_COUNT;
      ASSERT n = 0, r || ' changed a signup';
      DELETE FROM public.next_batch_signups;
      GET DIAGNOSTICS n = ROW_COUNT;
      ASSERT n = 0, r || ' deleted a signup';
    EXCEPTION WHEN insufficient_privilege THEN NULL;
    END;
    RESET ROLE;
  END LOOP;
END $$;

ROLLBACK;
