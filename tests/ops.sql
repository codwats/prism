-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back.
-- Team ops page (#557): every ops table is team-only, anon holds no privilege,
-- comment and note authors edit (comments, body only) or delete only their own, a waits-on cycle is
-- refused, and done_at follows status. Sample data is made up.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('55700000-0000-0000-0000-000000000001', 'teammate-a@example.invalid', now()),
  ('55700000-0000-0000-0000-000000000002', 'teammate-b@example.invalid', now()),
  ('55700000-0000-0000-0000-000000000003', 'outsider@example.invalid', now());
INSERT INTO public.team_members (user_id, name) VALUES
  ('55700000-0000-0000-0000-000000000001', 'Ada'),
  ('55700000-0000-0000-0000-000000000002', 'Bo');
INSERT INTO public.contacts (id, kind, name, quote, created_by) VALUES
  ('55700000-0000-0000-0001-000000000001', 'vendor', 'Sample Sleeve Co', 'Sample quote', NULL);
INSERT INTO public.ops_items (id, kind, title, owner, due, created_by) VALUES
  ('55700000-0000-0000-0002-000000000001', 'task', 'Sample task A', '55700000-0000-0000-0000-000000000001', '2026-12-09', NULL),
  ('55700000-0000-0000-0002-000000000002', 'task', 'Sample task B', '55700000-0000-0000-0000-000000000002', '2026-12-10', NULL),
  ('55700000-0000-0000-0002-000000000003', 'task', 'Sample task C', '55700000-0000-0000-0000-000000000002', '2026-12-11', NULL);
INSERT INTO public.ops_comments (id, item, author, body) VALUES
  ('55700000-0000-0000-0003-000000000001', '55700000-0000-0000-0002-000000000001', '55700000-0000-0000-0000-000000000002', 'Sample comment by B');
INSERT INTO public.contact_notes (id, contact, author, body) VALUES
  ('55700000-0000-0000-0004-000000000001', '55700000-0000-0000-0001-000000000001', '55700000-0000-0000-0000-000000000002', 'Sample note by B');

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['team_members', 'ops_items', 'ops_comments', 'contacts', 'contact_notes'] LOOP
    ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = ('public.' || t)::regclass), t || ' must have RLS on';
    ASSERT NOT has_table_privilege('anon', 'public.' || t, 'SELECT'), 'anon must not read ' || t;
    ASSERT NOT has_table_privilege('anon', 'public.' || t, 'INSERT'), 'anon must not write ' || t;
  END LOOP;
  ASSERT NOT has_function_privilege('anon', 'public.is_team()', 'EXECUTE'), 'anon must not call is_team';
  ASSERT has_function_privilege('authenticated', 'public.is_team()', 'EXECUTE'), 'authenticated must call is_team';
END $$;

-- ---- Signed in, not on the team: reads nothing, writes nothing ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '55700000-0000-0000-0000-000000000003', true);
DO $$
DECLARE t TEXT; n INT;
BEGIN
  ASSERT NOT public.is_team(), 'the outsider must not be on the team';
  FOREACH t IN ARRAY ARRAY['team_members', 'ops_items', 'ops_comments', 'contacts', 'contact_notes'] LOOP
    EXECUTE format('SELECT count(*) FROM public.%I', t) INTO n;
    ASSERT n = 0, 'an outsider read ' || t;
  END LOOP;

  BEGIN
    INSERT INTO public.ops_items (kind, title) VALUES ('idea', 'Sneaky idea');
    RAISE EXCEPTION 'an outsider added an ops item';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.ops_comments (item, body) VALUES ('55700000-0000-0000-0002-000000000001', 'Sneaky comment');
    RAISE EXCEPTION 'an outsider added a comment';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.contacts (kind, name) VALUES ('creator', 'Sneaky creator');
    RAISE EXCEPTION 'an outsider added a contact';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.contact_notes (contact, body) VALUES ('55700000-0000-0000-0001-000000000001', 'Sneaky note');
    RAISE EXCEPTION 'an outsider added a contact note';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.team_members (user_id, name) VALUES ('55700000-0000-0000-0000-000000000003', 'Me');
    RAISE EXCEPTION 'an outsider added themselves to the team';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  UPDATE public.ops_items SET title = 'Changed' WHERE id = '55700000-0000-0000-0002-000000000001';
  UPDATE public.contacts SET quote = 'Changed' WHERE id = '55700000-0000-0000-0001-000000000001';
  DELETE FROM public.ops_comments;
  DELETE FROM public.contact_notes;
END $$;
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT title FROM public.ops_items WHERE id = '55700000-0000-0000-0002-000000000001') = 'Sample task A', 'an outsider changed an ops item';
  ASSERT (SELECT quote FROM public.contacts WHERE id = '55700000-0000-0000-0001-000000000001') = 'Sample quote', 'an outsider changed a contact';
  ASSERT (SELECT count(*) FROM public.ops_comments) = 1, 'an outsider deleted a comment';
  ASSERT (SELECT count(*) FROM public.contact_notes) = 1, 'an outsider deleted a contact note';
END $$;

-- ---- On the team (A) ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '55700000-0000-0000-0000-000000000001', true);
DO $$
DECLARE n INT;
BEGIN
  ASSERT public.is_team(), 'A must be on the team';
  ASSERT (SELECT count(*) FROM public.team_members) = 2, 'the team reads its roster';
  ASSERT (SELECT count(*) FROM public.ops_items) = 3, 'the team reads every item';
  ASSERT (SELECT count(*) FROM public.contacts) = 1, 'the team reads contacts';

  INSERT INTO public.ops_items (id, kind, title) VALUES ('55700000-0000-0000-0002-000000000004', 'idea', 'Sample idea');
  ASSERT (SELECT created_by FROM public.ops_items WHERE id = '55700000-0000-0000-0002-000000000004') = '55700000-0000-0000-0000-000000000001',
    'created_by defaults to the caller';
  INSERT INTO public.contacts (kind, name, handle) VALUES ('creator', 'Sample Creator', '@sample');
  INSERT INTO public.contact_notes (contact, body) VALUES ('55700000-0000-0000-0001-000000000001', 'Sample note by A');
  INSERT INTO public.ops_comments (item, type, body) VALUES
    ('55700000-0000-0000-0002-000000000001', 'event', 'Moved the due date from Dec 9 to Dec 11.');

  -- A comment or note must be in the caller's own name.
  BEGIN
    INSERT INTO public.ops_comments (item, author, body) VALUES
      ('55700000-0000-0000-0002-000000000001', '55700000-0000-0000-0000-000000000002', 'Posing as B');
    RAISE EXCEPTION 'A posted a comment as B';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Someone else's comment and note can't be edited or deleted.
  UPDATE public.ops_comments SET body = 'Edited by A' WHERE id = '55700000-0000-0000-0003-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'A edited B''s comment';
  DELETE FROM public.ops_comments WHERE id = '55700000-0000-0000-0003-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'A deleted B''s comment';
  DELETE FROM public.contact_notes WHERE id = '55700000-0000-0000-0004-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'A deleted B''s note';

  UPDATE public.contact_notes SET body = 'Edited by A' WHERE id = '55700000-0000-0000-0004-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'A edited B''s note';
  BEGIN
    PERFORM public.edit_own_ops_comment('55700000-0000-0000-0003-000000000001', 'Edited by A');
    RAISE EXCEPTION 'A edited B''s comment through the RPC';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;

  -- A site comment can't claim to come from Discord.
  BEGIN
    INSERT INTO public.ops_comments (item, body, source) VALUES ('55700000-0000-0000-0002-000000000001', 'Fake Discord', 'discord');
    RAISE EXCEPTION 'a team member posted a comment as from Discord';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- Their own they can: the body only, through the RPC. A direct UPDATE changes nothing.
  UPDATE public.ops_comments SET type = 'comment', source = 'discord' WHERE author = '55700000-0000-0000-0000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 0, 'a direct UPDATE must change no comment';
  INSERT INTO public.ops_comments (id, item, body) VALUES
    ('55700000-0000-0000-0003-000000000002', '55700000-0000-0000-0002-000000000001', 'Typo by A');
  PERFORM public.edit_own_ops_comment('55700000-0000-0000-0003-000000000002', 'Fixed by A');
  ASSERT (SELECT body FROM public.ops_comments WHERE id = '55700000-0000-0000-0003-000000000002') = 'Fixed by A', 'A must edit their own comment';
  BEGIN
    PERFORM public.edit_own_ops_comment((SELECT id FROM public.ops_comments WHERE type = 'event'), 'Rewritten history');
    RAISE EXCEPTION 'A edited a date-move event';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
  DELETE FROM public.contact_notes WHERE author = '55700000-0000-0000-0000-000000000001';
  GET DIAGNOSTICS n = ROW_COUNT;
  ASSERT n = 1, 'A must delete their own note';

  -- Waits on: one or the other, and never a cycle, however long.
  UPDATE public.ops_items SET waits_on_item = '55700000-0000-0000-0002-000000000002' WHERE id = '55700000-0000-0000-0002-000000000001';
  UPDATE public.ops_items SET waits_on_item = '55700000-0000-0000-0002-000000000003' WHERE id = '55700000-0000-0000-0002-000000000002';
  BEGIN
    UPDATE public.ops_items SET waits_on_item = '55700000-0000-0000-0002-000000000001' WHERE id = '55700000-0000-0000-0002-000000000003';
    RAISE EXCEPTION 'a three-item waits-on cycle was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.ops_items SET waits_on_item = id WHERE id = '55700000-0000-0000-0002-000000000003';
    RAISE EXCEPTION 'an item waited on itself';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.ops_items SET waits_on = 'Sample payout' WHERE id = '55700000-0000-0000-0002-000000000001';
    RAISE EXCEPTION 'an item waited on another task and something outside at once';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- done_at follows status.
  UPDATE public.ops_items SET status = 'done' WHERE id = '55700000-0000-0000-0002-000000000002';
  ASSERT (SELECT done_at IS NOT NULL FROM public.ops_items WHERE id = '55700000-0000-0000-0002-000000000002'), 'marking done stamps done_at';
  UPDATE public.ops_items SET status = 'open' WHERE id = '55700000-0000-0000-0002-000000000002';
  ASSERT (SELECT done_at IS NULL FROM public.ops_items WHERE id = '55700000-0000-0000-0002-000000000002'), 'reopening clears done_at';

  -- A commitment needs an owner and a due date; an idea doesn't.
  BEGIN
    INSERT INTO public.ops_items (kind, title) VALUES ('task', 'No owner, no date');
    RAISE EXCEPTION 'a commitment with no owner or date was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  -- Promoting an idea keeps its id, so its comments stay with it.
  INSERT INTO public.ops_comments (item, body) VALUES ('55700000-0000-0000-0002-000000000004', 'On the idea');
  UPDATE public.ops_items SET kind = 'task', owner = '55700000-0000-0000-0000-000000000001', due = '2026-12-12'
    WHERE id = '55700000-0000-0000-0002-000000000004';
  ASSERT (SELECT (kind, owner, due) = ('task', '55700000-0000-0000-0000-000000000001'::uuid, '2026-12-12'::date)
          FROM public.ops_items WHERE id = '55700000-0000-0000-0002-000000000004'),
    'the idea became a task with its owner and due date';
  ASSERT (SELECT count(*) FROM public.ops_comments WHERE item = '55700000-0000-0000-0002-000000000004') = 1,
    'a promoted idea keeps its comments, and setting its first due date writes no event';

  -- Moving a due date writes the event in the same statement, from the date it replaces, and keeps no reason on the row.
  UPDATE public.ops_items SET due = '2026-12-12', due_reason = '  Sample reason ' WHERE id = '55700000-0000-0000-0002-000000000001';
  ASSERT (SELECT body FROM public.ops_comments WHERE item = '55700000-0000-0000-0002-000000000001' AND type = 'event' ORDER BY created_at DESC, body DESC LIMIT 1)
    = 'Moved the due date from Dec 9 to Dec 12. Reason: Sample reason', 'a date move writes its event line';
  ASSERT (SELECT author FROM public.ops_comments WHERE body LIKE '%to Dec 12.%') = '55700000-0000-0000-0000-000000000001', 'the event is in the mover''s name';
  ASSERT (SELECT due_reason IS NULL FROM public.ops_items WHERE id = '55700000-0000-0000-0002-000000000001'), 'the reason is not kept on the row';
  UPDATE public.ops_items SET due = '2026-12-14' WHERE id = '55700000-0000-0000-0002-000000000001';
  ASSERT EXISTS (SELECT 1 FROM public.ops_comments WHERE body = 'Moved the due date from Dec 12 to Dec 14.'), 'a move with no reason says so plainly';
  UPDATE public.ops_items SET title = 'Sample task A, renamed' WHERE id = '55700000-0000-0000-0002-000000000001';
  ASSERT (SELECT count(*) FROM public.ops_comments WHERE item = '55700000-0000-0000-0002-000000000001' AND type = 'event') = 3,
    'an edit that keeps the date writes no event';
END $$;
RESET ROLE;

-- ---- Membership panel (#580): aggregates only, team only ----
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('55700000-0000-0000-0000-000000000004', 'founder-only@example.invalid', now()),
  ('55700000-0000-0000-0000-000000000005', 'founder-renewing@example.invalid', now()),
  ('55700000-0000-0000-0000-000000000006', 'stale-yearly@example.invalid', now()),
  ('55700000-0000-0000-0000-000000000007', 'canceled@example.invalid', now()),
  ('55700000-0000-0000-0000-000000000008', 'past-due@example.invalid', now()),
  ('55700000-0000-0000-0000-000000000009', 'founder-ending@example.invalid', now()),
  ('55700000-0000-0000-0000-000000000010', 'trialing@example.invalid', now()),
  ('55700000-0000-0000-0000-000000000011', 'year-code@example.invalid', now()),
  ('55700000-0000-0000-0000-000000000012', 'year-code-over@example.invalid', now());
INSERT INTO public.founders (user_id) VALUES
  ('55700000-0000-0000-0000-000000000004'),
  ('55700000-0000-0000-0000-000000000005'),
  ('55700000-0000-0000-0000-000000000009');
INSERT INTO public.subscriptions (user_id, status, billing_interval, current_period_end, cancel_at_period_end) VALUES
  ('55700000-0000-0000-0000-000000000005', 'active',   'month', now() + interval '20 days', false),
  ('55700000-0000-0000-0000-000000000006', 'active',   'year',  now() - interval '2 days',  false),
  ('55700000-0000-0000-0000-000000000007', 'canceled', 'month', now() - interval '40 days', false),
  ('55700000-0000-0000-0000-000000000008', 'past_due', 'month', now() + interval '5 days',  true),
  ('55700000-0000-0000-0000-000000000009', 'active',   'year',  now() + interval '200 days', true),
  ('55700000-0000-0000-0000-000000000010', 'trialing', NULL,    now() + interval '7 days',  false);
INSERT INTO public.backer_allowlist (email, claimed_at) VALUES
  ('backer-a@example.invalid', now()), ('backer-b@example.invalid', NULL), ('backer-c@example.invalid', NULL);
INSERT INTO public.backer_codes (code_hash, backer_number, seat, email, claimed_at) VALUES
  ('sample-hash-1', 9001, 1, 'backer-a@example.invalid', now()),
  ('sample-hash-2', 9001, 2, NULL, now()),
  ('sample-hash-3', 9002, 1, 'backer-b@example.invalid', NULL),
  ('sample-hash-4', 9003, 1, 'backer-c@example.invalid', NULL);
-- 1-year codes (#574): one running on its own, one held by a Founder and one by a subscriber
-- (each counted once), one over, one unused.
INSERT INTO public.year_codes (code_hash, batch, redeemed_at, redeemed_by, ends_at) VALUES
  ('sample-year-1', 'kit', now(), '55700000-0000-0000-0000-000000000011', now() + interval '1 year'),
  ('sample-year-2', 'kit', now(), '55700000-0000-0000-0000-000000000004', now() + interval '1 year'),
  ('sample-year-3', 'kit', now(), '55700000-0000-0000-0000-000000000006', now() + interval '1 year'),
  ('sample-year-4', 'kit', now() - interval '1 year', '55700000-0000-0000-0000-000000000012', now()),
  ('sample-year-5', 'kit', NULL, NULL, NULL);

DO $$
BEGIN
  ASSERT NOT has_function_privilege('anon', 'public.ops_membership_counts()', 'EXECUTE'), 'anon must not call ops_membership_counts';
  ASSERT has_function_privilege('authenticated', 'public.ops_membership_counts()', 'EXECUTE'), 'authenticated must call ops_membership_counts';
END $$;

SET LOCAL ROLE anon;
DO $$
BEGIN
  PERFORM public.ops_membership_counts();
  RAISE EXCEPTION 'anon read the Membership counts';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
RESET ROLE;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '55700000-0000-0000-0000-000000000003', true);
DO $$
BEGIN
  PERFORM public.ops_membership_counts();
  RAISE EXCEPTION 'an outsider read the Membership counts';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;

SELECT set_config('request.jwt.claim.sub', '55700000-0000-0000-0000-000000000001', true);
DO $$
DECLARE got JSONB := public.ops_membership_counts();
BEGIN
  ASSERT got = '{
    "members": {"founders_only": 1, "subscription_only": 3, "both": 2, "year_code_only": 1, "total": 7},
    "subscriptions": [
      {"status": "active",   "monthly": 1, "yearly": 2, "other": 0},
      {"status": "canceled", "monthly": 1, "yearly": 0, "other": 0},
      {"status": "past_due", "monthly": 1, "yearly": 0, "other": 0},
      {"status": "trialing", "monthly": 0, "yearly": 0, "other": 1}
    ],
    "backer_seats": {"claimed": 2, "total": 4},
    "backer_emails": {"claimed": 1, "total": 3},
    "attention": {"founders_renewing": 1, "stale_periods": 1}
  }'::jsonb, 'the team reads the Membership counts, got ' || got;
END $$;
RESET ROLE;

ROLLBACK;
