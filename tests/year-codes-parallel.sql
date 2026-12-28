-- Two redemptions at once (#574). Run with `npm run test:sql`. Never on production:
-- a second session must see the fixtures, so they are committed, then deleted at the end.
-- The first session redeems and holds its transaction open; the second must
-- wait for it, then answer from what the first one committed.
CREATE EXTENSION dblink SCHEMA extensions;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('57410000-0000-0000-0000-000000000001', 'parallel-a@example.invalid', now()),
  ('57410000-0000-0000-0000-000000000002', 'parallel-b@example.invalid', now()),
  ('57410000-0000-0000-0000-000000000003', 'parallel-c@example.invalid', now());
INSERT INTO public.year_codes (code_hash, batch) VALUES
  (encode(sha256(convert_to('PARA00000001', 'UTF8')), 'hex'), 'parallel'),
  (encode(sha256(convert_to('PARA00000002', 'UTF8')), 'hex'), 'parallel'),
  (encode(sha256(convert_to('PARA00000003', 'UTF8')), 'hex'), 'parallel');
INSERT INTO public.backer_codes (code_hash, backer_number, seat) VALUES
  (encode(sha256(convert_to('PARAF0RE', 'UTF8')), 'hex'), 9575, 2);

-- Not localhost: that is trusted, and dblink makes a non-superuser prove a password.
\set host `hostname -i`
SELECT set_config('test.conn', 'dbname=postgres user=postgres password=postgres host=' || :'host', false);

-- Runs first and second (SQL calls) in two overlapping transactions. Returns both answers.
CREATE FUNCTION pg_temp.overlap(user_1 UUID, call_1 TEXT, user_2 UUID, call_2 TEXT) RETURNS TEXT[]
LANGUAGE plpgsql AS $$
DECLARE
  answer_1 TEXT;
  answer_2 TEXT;
  waiter INT;
  conn TEXT;
BEGIN
  FOREACH conn IN ARRAY ARRAY['one', 'two'] LOOP
    PERFORM extensions.dblink_connect(conn, current_setting('test.conn'));
    PERFORM extensions.dblink_exec(conn, 'BEGIN');
    PERFORM extensions.dblink_exec(conn, format('SET LOCAL request.jwt.claim.sub = %L', CASE conn WHEN 'one' THEN user_1 ELSE user_2 END));
  END LOOP;
  SELECT pid INTO waiter FROM extensions.dblink('two', 'SELECT pg_backend_pid()') AS t(pid INT);
  PERFORM extensions.dblink_exec('two', 'SET LOCAL ROLE authenticated');
  PERFORM extensions.dblink_exec('one', 'SET LOCAL ROLE authenticated');

  SELECT a INTO answer_1 FROM extensions.dblink('one', 'SELECT ' || call_1) AS t(a TEXT);
  PERFORM extensions.dblink_send_query('two', 'SELECT ' || call_2);
  FOR i IN 1..100 LOOP
    EXIT WHEN EXISTS (SELECT 1 FROM pg_locks WHERE pid = waiter AND NOT granted);
    PERFORM pg_sleep(0.05);
  END LOOP;
  ASSERT EXISTS (SELECT 1 FROM pg_locks WHERE pid = waiter AND NOT granted), 'the second redemption must wait for the first';
  PERFORM extensions.dblink_exec('one', 'COMMIT');
  SELECT a INTO answer_2 FROM extensions.dblink_get_result('two') AS t(a TEXT);
  PERFORM * FROM extensions.dblink_get_result('two') AS t(a TEXT); -- drains the connection
  PERFORM extensions.dblink_exec('two', 'COMMIT');
  PERFORM extensions.dblink_disconnect('one');
  PERFORM extensions.dblink_disconnect('two');
  RETURN ARRAY[answer_1, answer_2];
END $$;

DO $$
DECLARE
  a CONSTANT UUID := '57410000-0000-0000-0000-000000000001';
  b CONSTANT UUID := '57410000-0000-0000-0000-000000000002';
  c CONSTANT UUID := '57410000-0000-0000-0000-000000000003';
  got TEXT[];
BEGIN
  got := pg_temp.overlap(a, 'public.redeem_year_code(''PRISM-PARA-0000-0001'')', b, 'public.redeem_year_code(''PRISM-PARA-0000-0001'')');
  ASSERT got = ARRAY['claimed', 'used'], format('one code, two accounts: got %s', got);

  got := pg_temp.overlap(b, 'public.redeem_year_code(''PRISM-PARA-0000-0002'')', b, 'public.redeem_year_code(''PRISM-PARA-0000-0003'')');
  ASSERT got = ARRAY['claimed', 'already_running'], format('two codes, one account: got %s', got);

  -- The two kinds share the account lock: becoming a Founder first refuses the year.
  got := pg_temp.overlap(c, 'public.redeem_backer_code(''PRISM-PARA-F0RE'')', c, 'public.redeem_year_code(''PRISM-PARA-0000-0003'')');
  ASSERT got = ARRAY['claimed', 'already_founder'], format('lifetime then year, one account: got %s', got);

  ASSERT (SELECT count(*) FROM public.year_codes WHERE batch = 'parallel' AND redeemed_at IS NULL) = 1, 'the refused code stays unused';
END $$;

DELETE FROM public.year_codes WHERE batch = 'parallel';
DELETE FROM public.backer_codes WHERE backer_number = 9575;
DELETE FROM auth.users WHERE id::text LIKE '57410000-%';
DROP EXTENSION dblink;
