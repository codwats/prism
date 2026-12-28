-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back.
-- Proxies (#547): a PRISM row saved without the new columns (a client from
-- before #547) gets empty counts and the toggle off; the owner's save writes
-- them; counts and their times must be JSON objects, and each count whole
-- copies, or every client's read of the PRISM would break.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('54700000-0000-0000-0000-000000000001', 'owner@example.invalid', now());
INSERT INTO public.prisms (id, user_id, name) VALUES
  ('54700000-0000-0000-0001-000000000001', '54700000-0000-0000-0000-000000000001', 'Mine');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '54700000-0000-0000-0000-000000000001', true);
DO $$
DECLARE
  p public.prisms;
BEGIN
  SELECT * INTO p FROM public.prisms WHERE id = '54700000-0000-0000-0001-000000000001';
  ASSERT p.proxies = '{}'::jsonb AND p.proxy_times = '{}'::jsonb, 'an old row must read empty counts';
  ASSERT p.use_proxies = false AND p.use_proxies_updated_at IS NULL, 'an old row must read the toggle off, never set';

  UPDATE public.prisms SET
    proxies = '{"sol ring": 2}', proxy_times = '{"sol ring": "2026-12-02T10:00:00.000Z"}',
    use_proxies = true, use_proxies_updated_at = '2026-12-02T10:00:00Z'
  WHERE id = p.id;
  SELECT * INTO p FROM public.prisms WHERE id = p.id;
  ASSERT p.proxies->>'sol ring' = '2' AND p.use_proxies, 'the owner must save counts and the toggle';

  BEGIN
    UPDATE public.prisms SET proxies = '["sol ring"]' WHERE id = p.id;
    RAISE EXCEPTION 'proxies saved as an array';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  -- A count is whole copies, at least 1 (no entry is 0), as the backup import keeps them.
  BEGIN
    UPDATE public.prisms SET proxies = '{"sol ring": "2"}' WHERE id = p.id;
    RAISE EXCEPTION 'a count saved as a string';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.prisms SET proxies = '{"sol ring": 1.5}' WHERE id = p.id;
    RAISE EXCEPTION 'a fractional count saved';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.prisms SET proxies = '{"sol ring": 0}' WHERE id = p.id;
    RAISE EXCEPTION 'a zero count saved';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.prisms SET proxy_times = '"2026-12-02"' WHERE id = p.id;
    RAISE EXCEPTION 'proxy_times saved as a string';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- The row merges counts per name on write: a device whose merge read the row
  -- before another device saved it can't drop or roll back that device's counts.
  UPDATE public.prisms SET
    proxies = '{"sol ring": 1, "mind stone": 1}',
    proxy_times = '{"sol ring": "2026-12-02T09:00:00.000Z", "mind stone": "2026-12-02T10:05:00.000Z"}'
  WHERE id = p.id;
  SELECT * INTO p FROM public.prisms WHERE id = p.id;
  ASSERT p.proxies = '{"sol ring": 2, "mind stone": 1}', 'an older count must not replace a newer one: ' || p.proxies::text;
  ASSERT p.proxy_times->>'sol ring' = '2026-12-02T10:00:00.000Z', 'the newer time must stay: ' || p.proxy_times::text;

  UPDATE public.prisms SET proxies = '{}', proxy_times = '{"sol ring": "2026-12-02T11:00:00.000Z"}' WHERE id = p.id;
  SELECT * INTO p FROM public.prisms WHERE id = p.id;
  ASSERT p.proxies = '{"mind stone": 1}', 'a newer removal must win, a name the write lacks must stay: ' || p.proxies::text;
END $$;
RESET ROLE;

ROLLBACK;
