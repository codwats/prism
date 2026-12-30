-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back.
-- Next batch signups (#601): only the service role reads or writes them, and one
-- address is one row whatever its letter case.
BEGIN;

SET LOCAL ROLE service_role;
INSERT INTO public.next_batch_signups (email, consent_text) VALUES ('Someone@Example.invalid', 'wording');
DO $$
BEGIN
  ASSERT (SELECT consented_at IS NOT NULL FROM public.next_batch_signups), 'the time of consent must be stored';
  BEGIN
    INSERT INTO public.next_batch_signups (email, consent_text) VALUES ('someone@example.invalid', 'wording');
    RAISE EXCEPTION 'one address stored twice';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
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
