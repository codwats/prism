-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back.
-- Land plans (#625): a row saved without the new columns reads no plan; the
-- owner's save writes one; both columns must be objects, each plan an array; and
-- the row merges plans per land on write.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('62500000-0000-0000-0000-000000000001', 'owner@example.invalid', now());
INSERT INTO public.prisms (id, user_id, name) VALUES
  ('62500000-0000-0000-0001-000000000001', '62500000-0000-0000-0000-000000000001', 'Mine');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '62500000-0000-0000-0000-000000000001', true);
DO $$
DECLARE
  p public.prisms;
BEGIN
  SELECT * INTO p FROM public.prisms WHERE id = '62500000-0000-0000-0001-000000000001';
  ASSERT p.land_plans = '{}'::jsonb AND p.land_plan_times = '{}'::jsonb, 'an old row must read no plan';

  UPDATE public.prisms SET
    land_plans = '{"island": [{"copies": 2, "decks": ["a"]}]}', land_plan_times = '{"island": "2026-12-02T10:00:00.000Z"}'
  WHERE id = p.id;

  BEGIN
    UPDATE public.prisms SET land_plans = '[]' WHERE id = p.id;
    RAISE EXCEPTION 'land_plans saved as an array';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.prisms SET land_plans = '{"swamp": "x"}' WHERE id = p.id;
    RAISE EXCEPTION 'a plan saved as a string';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.prisms SET land_plan_times = '"2026-12-02"' WHERE id = p.id;
    RAISE EXCEPTION 'land_plan_times saved as a string';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- The same land: an older time loses, an equal or newer one wins, plan and time together.
  UPDATE public.prisms SET land_plans = '{"island": [{"copies": 3, "decks": ["a"]}]}', land_plan_times = '{"island": "2026-12-02T09:00:00.000Z"}' WHERE id = p.id;
  SELECT * INTO p FROM public.prisms WHERE id = p.id;
  ASSERT p.land_plans = '{"island": [{"copies": 2, "decks": ["a"]}]}' AND p.land_plan_times = '{"island": "2026-12-02T10:00:00.000Z"}', 'an older plan must lose: ' || p.land_plans::text;
  UPDATE public.prisms SET land_plans = '{"island": [{"copies": 4, "decks": ["a"]}]}', land_plan_times = '{"island": "2026-12-02T10:00:00.000Z"}' WHERE id = p.id;
  SELECT * INTO p FROM public.prisms WHERE id = p.id;
  ASSERT p.land_plans = '{"island": [{"copies": 4, "decks": ["a"]}]}', 'a plan at the same time must win: ' || p.land_plans::text;
  UPDATE public.prisms SET land_plans = '{"island": [{"copies": 5, "decks": ["a"]}]}', land_plan_times = '{"island": "2026-12-02T10:01:00.000Z"}' WHERE id = p.id;
  SELECT * INTO p FROM public.prisms WHERE id = p.id;
  ASSERT p.land_plans = '{"island": [{"copies": 5, "decks": ["a"]}]}' AND p.land_plan_times = '{"island": "2026-12-02T10:01:00.000Z"}', 'a newer plan must win: ' || p.land_plans::text;

  -- A write without the land at all keeps the stored plan.
  UPDATE public.prisms SET
    land_plans = '{"forest": [{"copies": 1, "decks": ["a"]}]}', land_plan_times = '{"forest": "2026-12-02T10:05:00.000Z"}'
  WHERE id = p.id;
  SELECT * INTO p FROM public.prisms WHERE id = p.id;
  ASSERT p.land_plans ? 'island' AND p.land_plans ? 'forest', 'both lands must stay: ' || p.land_plans::text;

  -- A newer time with no plan is the suggested split.
  UPDATE public.prisms SET land_plans = '{}', land_plan_times = '{"island": "2026-12-02T11:00:00.000Z"}' WHERE id = p.id;
  SELECT * INTO p FROM public.prisms WHERE id = p.id;
  ASSERT NOT p.land_plans ? 'island' AND p.land_plans ? 'forest', 'the newer removal must win: ' || p.land_plans::text;
  ASSERT p.land_plan_times->>'island' = '2026-12-02T11:00:00.000Z', 'the removal must keep its time: ' || p.land_plan_times::text;
END $$;
RESET ROLE;

ROLLBACK;
