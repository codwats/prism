-- Re-running supabase-schema.sql, whole or one block at a time, never takes a
-- 1-year Member's entitlement away, not even between two blocks. Run with
-- `npm run test:sql`. Never on production; rolls back.
\set schema `cat /schema.sql`
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('57410000-0000-0000-0000-000000000001', 'year-member@example.invalid', now()),
  ('57410000-0000-0000-0000-000000000002', 'free@example.invalid', now());
INSERT INTO public.year_codes (code_hash, batch, redeemed_at, redeemed_by, ends_at)
  VALUES ('rerun', 'kit-1', now(), '57410000-0000-0000-0000-000000000001', now() + interval '1 year');
UPDATE public.app_config SET value = 'true'::jsonb WHERE key = 'payment_enforcement';

SELECT set_config('prism.schema', :'schema', true);
DO $$
DECLARE
  parts TEXT[] := regexp_split_to_array(current_setting('prism.schema'), E'\n(BEGIN|COMMIT);(\n|$)');
  part TEXT;
BEGIN
  ASSERT array_length(parts, 1) > 50, 'the schema splits into its blocks';
  FOREACH part IN ARRAY parts LOOP
    EXECUTE part;
    PERFORM set_config('request.jwt.claim.sub', '57410000-0000-0000-0000-000000000001', true);
    ASSERT public.is_entitled(), 'a 1-year Member lost entitlement after: ' || left(part, 300);
    PERFORM set_config('request.jwt.claim.sub', '57410000-0000-0000-0000-000000000002', true);
    ASSERT NOT public.is_entitled(), 'a free account became entitled after: ' || left(part, 300);
  END LOOP;
END $$;

ROLLBACK;
