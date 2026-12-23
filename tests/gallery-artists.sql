-- Run with `npm run test:sql` (throwaway Docker database), or in a DISPOSABLE
-- Supabase project's SQL editor after supabase-schema.sql.
-- Never run on production. Fixtures roll back with everything else.
-- Run the whole file in one submission; any failed assertion aborts it.
-- Gallery artists, Alter Alley and commissions (#321). Each ticket's section
-- is self-contained: its own fixtures (distinct uuids), its own role switch.

-- A canonical image path from two readable names: <folder>/<uuid>.png, where a
-- folder that is not a uuid becomes one.
CREATE FUNCTION pg_temp.art_path(folder TEXT, name TEXT) RETURNS TEXT LANGUAGE sql AS $$
  SELECT CASE WHEN folder ~ '^[0-9a-f-]{36}$' THEN folder ELSE md5(folder)::uuid::text END
    || '/' || md5(name)::uuid || '.png';
$$;

BEGIN;

-- ---- Alter Alley (#322): 'alter' is an artwork type; unknown types are refused ----
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('32200000-0000-0000-0000-000000000001', 'alter-uploader@example.invalid', now());

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '32200000-0000-0000-0000-000000000001', true);
DO $$
BEGIN
  INSERT INTO public.gallery_artworks (title, type, original_card_name, artist_name, uploader_id, image_path)
  VALUES ('Painted Sol Ring', 'alter', 'Sol Ring', 'Alter Hand',
          '32200000-0000-0000-0000-000000000001', pg_temp.art_path('32200000-0000-0000-0000-000000000001', 'a'));
  ASSERT (SELECT type FROM public.gallery_artworks WHERE title = 'Painted Sol Ring') = 'alter',
    'an uploader must be able to submit an alter';

  BEGIN
    INSERT INTO public.gallery_artworks (title, type, artist_name, uploader_id, image_path)
    VALUES ('Mystery', 'sculpture', 'Alter Hand',
            '32200000-0000-0000-0000-000000000001', pg_temp.art_path('32200000-0000-0000-0000-000000000001', 'b'));
    RAISE EXCEPTION 'an unknown artwork type was accepted';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;
RESET ROLE;

ROLLBACK;

-- ============================================
-- Artist claims (#323): "Claim this profile", approve/reject, private contacts
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('32300000-0000-0000-0000-00000000000a', 'claimant@example.invalid', now()),
  ('32300000-0000-0000-0000-00000000000b', 'rival@example.invalid', now()),
  ('32300000-0000-0000-0000-00000000000c', 'owner@example.invalid', now()),
  ('32300000-0000-0000-0000-00000000000d', 'admin@example.invalid', now());
INSERT INTO public.gallery_admins (user_id) VALUES ('32300000-0000-0000-0000-00000000000d');
-- X and Z are unclaimed Attributions; Y is already an Artist owned by C.
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('32300000-0000-0000-0001-000000000001', 'Unclaimed X', NULL),
  ('32300000-0000-0000-0001-000000000003', 'Unclaimed Z', NULL),
  ('32300000-0000-0000-0001-000000000002', 'Claimed Y', '32300000-0000-0000-0000-00000000000c');
INSERT INTO public.gallery_artist_contacts (artist_id, commission_email) VALUES
  ('32300000-0000-0000-0001-000000000002', 'owner-business@example.invalid');

DO $$
DECLARE fn TEXT;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.approve_gallery_artist_claim(uuid)',
    'public.reject_gallery_artist_claim(uuid)',
    'public.list_gallery_artist_claims()'
  ] LOOP
    ASSERT has_function_privilege('authenticated', fn, 'EXECUTE'), fn || ' must be callable by authenticated';
    ASSERT NOT has_function_privilege('anon', fn, 'EXECUTE'), fn || ' must not be callable by anon';
  END LOOP;
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.gallery_artist_claims'::regclass);
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.gallery_artist_contacts'::regclass);
END $$;

-- ---- Claimant A ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '32300000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
    ('32300000-0000-0000-0001-000000000001', '32300000-0000-0000-0000-00000000000a');

  BEGIN
    INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
      ('32300000-0000-0000-0001-000000000001', '32300000-0000-0000-0000-00000000000b');
    RAISE EXCEPTION 'A filed a claim in B''s name';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
      ('32300000-0000-0000-0001-000000000002', '32300000-0000-0000-0000-00000000000a');
    RAISE EXCEPTION 'A claimed an already-claimed artist';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO public.gallery_artist_claims (artist_id, user_id, status) VALUES
      ('32300000-0000-0000-0001-000000000001', '32300000-0000-0000-0000-00000000000a', 'approved');
    RAISE EXCEPTION 'A filed a self-approved claim';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  BEGIN
    INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
      ('32300000-0000-0000-0001-000000000001', '32300000-0000-0000-0000-00000000000a');
    RAISE EXCEPTION 'A filed a duplicate pending claim';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;

  BEGIN
    PERFORM public.list_gallery_artist_claims();
    RAISE EXCEPTION 'non-admin listed claims';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.approve_gallery_artist_claim(
      (SELECT id FROM public.gallery_artist_claims LIMIT 1));
    RAISE EXCEPTION 'non-admin approved a claim';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.reject_gallery_artist_claim(
      (SELECT id FROM public.gallery_artist_claims LIMIT 1));
    RAISE EXCEPTION 'non-admin rejected a claim';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  ASSERT (SELECT count(*) FROM public.gallery_artist_contacts) = 0,
    'A must not read another Artist''s contacts';
END $$;

-- ---- Rival B files on the same artist ----
SELECT set_config('request.jwt.claim.sub', '32300000-0000-0000-0000-00000000000b', true);
DO $$
BEGIN
  INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
    ('32300000-0000-0000-0001-000000000001', '32300000-0000-0000-0000-00000000000b');
  ASSERT (SELECT count(*) FROM public.gallery_artist_claims) = 1, 'B must see only their own claim';
END $$;

-- ---- Owner C reads their own contacts row ----
SELECT set_config('request.jwt.claim.sub', '32300000-0000-0000-0000-00000000000c', true);
DO $$
BEGIN
  ASSERT (SELECT commission_email FROM public.gallery_artist_contacts) = 'owner-business@example.invalid',
    'the owning Artist must read their contacts row';
  ASSERT (SELECT count(*) FROM public.gallery_artist_contacts) = 1, 'owner sees only their own';
END $$;
RESET ROLE;

-- ---- Anonymous visitor ----
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claim.sub', '', true);
DO $$
BEGIN
  BEGIN
    ASSERT (SELECT count(*) FROM public.gallery_artist_contacts) = 0, 'anon read contacts';
  EXCEPTION WHEN insufficient_privilege THEN NULL; -- no grant at all is fine too
  END;
  BEGIN
    ASSERT (SELECT count(*) FROM public.gallery_artist_claims) = 0, 'anon read claims';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- A claim filed on Y before C's link was set by hand: approving it must fail.
INSERT INTO public.gallery_artist_claims (id, artist_id, user_id) VALUES
  ('32300000-0000-0000-0002-000000000001', '32300000-0000-0000-0001-000000000002', '32300000-0000-0000-0000-00000000000b'),
  ('32300000-0000-0000-0002-000000000002', '32300000-0000-0000-0001-000000000002', '32300000-0000-0000-0000-00000000000a'),
-- C already owns Y, so their claim on Z must not be approved.
  ('32300000-0000-0000-0002-000000000003', '32300000-0000-0000-0001-000000000003', '32300000-0000-0000-0000-00000000000c');

-- ---- Admin D ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '32300000-0000-0000-0000-00000000000d', true);
DO $$
DECLARE
  a_claim UUID;
  b_claim UUID;
BEGIN
  ASSERT (SELECT count(*) FROM public.list_gallery_artist_claims()) = 5, 'admin lists every pending claim';
  ASSERT (SELECT claimant_email FROM public.list_gallery_artist_claims()
          WHERE claimant_id = '32300000-0000-0000-0000-00000000000a'
            AND artist_id = '32300000-0000-0000-0001-000000000001') = 'claimant@example.invalid',
    'list must carry the claimant''s account email';
  ASSERT (SELECT artist_name FROM public.list_gallery_artist_claims()
          WHERE claimant_id = '32300000-0000-0000-0000-00000000000a'
            AND artist_id = '32300000-0000-0000-0001-000000000001') = 'Unclaimed X',
    'list must carry the artist name';

  SELECT id INTO a_claim FROM public.gallery_artist_claims
    WHERE user_id = '32300000-0000-0000-0000-00000000000a' AND artist_id = '32300000-0000-0000-0001-000000000001';
  SELECT id INTO b_claim FROM public.gallery_artist_claims
    WHERE user_id = '32300000-0000-0000-0000-00000000000b' AND artist_id = '32300000-0000-0000-0001-000000000001';

  PERFORM public.approve_gallery_artist_claim(a_claim);
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '32300000-0000-0000-0001-000000000001')
    = '32300000-0000-0000-0000-00000000000a', 'approve must link the account to the existing row';
  ASSERT (SELECT name FROM public.gallery_artists WHERE id = '32300000-0000-0000-0001-000000000001')
    = 'Unclaimed X', 'approve must not change the credit';
  ASSERT (SELECT status FROM public.gallery_artist_claims WHERE id = a_claim) = 'approved';
  ASSERT (SELECT reviewed_by FROM public.gallery_artist_claims WHERE id = a_claim)
    = '32300000-0000-0000-0000-00000000000d';
  ASSERT (SELECT status FROM public.gallery_artist_claims WHERE id = b_claim) = 'rejected',
    'approve must reject rival pending claims';
  ASSERT (SELECT commission_email FROM public.gallery_artist_contacts
          WHERE artist_id = '32300000-0000-0000-0001-000000000001') = 'claimant@example.invalid',
    'approve must seed the commission email from the claimant''s account';

  BEGIN
    PERFORM public.approve_gallery_artist_claim(b_claim);
    RAISE EXCEPTION 'approved a rejected claim';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;

  BEGIN
    PERFORM public.approve_gallery_artist_claim('32300000-0000-0000-0002-000000000001');
    RAISE EXCEPTION 'approved a claim on an already-claimed artist';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '32300000-0000-0000-0001-000000000002')
    = '32300000-0000-0000-0000-00000000000c', 'a failed approve must leave the owner in place';

  BEGIN
    PERFORM public.approve_gallery_artist_claim('32300000-0000-0000-0002-000000000003');
    RAISE EXCEPTION 'approved a claim for an account that already owns an artist';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '32300000-0000-0000-0001-000000000003') IS NULL,
    'a refused approve must leave the artist unclaimed';
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE id = '32300000-0000-0000-0002-000000000003') = 'pending', 'a refused approve must leave the claim pending';

  PERFORM public.reject_gallery_artist_claim('32300000-0000-0000-0002-000000000002');
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE id = '32300000-0000-0000-0002-000000000002') = 'rejected', 'reject must reject';
END $$;

-- ---- The new Artist A reads their seeded contacts; rival B still can't ----
SELECT set_config('request.jwt.claim.sub', '32300000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM public.gallery_artist_contacts
          WHERE artist_id = '32300000-0000-0000-0001-000000000001') = 1,
    'the new Artist must read their contacts row';
END $$;
SELECT set_config('request.jwt.claim.sub', '32300000-0000-0000-0000-00000000000b', true);
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM public.gallery_artist_contacts) = 0, 'B must not read contacts';
END $$;
RESET ROLE;

-- The index backs the RPC: no path may give one account a second artist.
DO $$
BEGIN
  BEGIN
    UPDATE public.gallery_artists SET user_id = '32300000-0000-0000-0000-00000000000c'
      WHERE id = '32300000-0000-0000-0001-000000000003';
    RAISE EXCEPTION 'one account was linked to two artists';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END $$;
ROLLBACK;

-- ============================================
-- Artist profile (#324): update_own_gallery_artist and commission settings
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('32400000-0000-0000-0000-00000000000a', 'artist-a@example.invalid', now()),
  ('32400000-0000-0000-0000-00000000000b', 'artist-b@example.invalid', now()),
  ('32400000-0000-0000-0000-00000000000d', 'admin-324@example.invalid', now()),
  ('32400000-0000-0000-0000-00000000000e', 'visitor-324@example.invalid', now());
INSERT INTO public.gallery_admins (user_id) VALUES ('32400000-0000-0000-0000-00000000000d');
-- P is Artist A's profile (no contacts row yet); Q is Artist B's.
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('32400000-0000-0000-0001-000000000001', 'Artist P', '32400000-0000-0000-0000-00000000000a'),
  ('32400000-0000-0000-0001-000000000002', 'Artist Q', '32400000-0000-0000-0000-00000000000b');
INSERT INTO public.gallery_artist_contacts (artist_id, commission_email) VALUES
  ('32400000-0000-0000-0001-000000000002', 'q-business@example.invalid');

DO $$
DECLARE fn TEXT := 'public.update_own_gallery_artist(text, jsonb, text, boolean, text, text)';
BEGIN
  ASSERT has_function_privilege('authenticated', fn, 'EXECUTE'), 'update_own_gallery_artist must be callable by authenticated';
  ASSERT NOT has_function_privilege('anon', fn, 'EXECUTE'), 'update_own_gallery_artist must not be callable by anon';
  ASSERT (SELECT commissions_open FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001') = false,
    'commissions_open must default to false';
  ASSERT (SELECT commission_note FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001') = '',
    'commission_note must default to empty';
END $$;

-- ---- Artist A ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '32400000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  -- Open without an email (and no contacts row) is refused.
  BEGIN
    PERFORM public.update_own_gallery_artist('bio', '[]'::jsonb, NULL, true, 'note', '');
    RAISE EXCEPTION 'opened commissions without an email';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    PERFORM public.update_own_gallery_artist('bio', '[]'::jsonb, NULL, false, '', 'not-an-email');
    RAISE EXCEPTION 'accepted a malformed commission email';
  EXCEPTION WHEN check_violation THEN NULL;
  END;

  BEGIN
    PERFORM public.update_own_gallery_artist('bio', '[]'::jsonb, 'http://p.example/me.png', false, '', '');
    RAISE EXCEPTION 'accepted a non-https avatar';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM = 'Avatar must be an https:// address', 'avatar message changed: ' || SQLERRM;
  END;
  BEGIN
    PERFORM public.update_own_gallery_artist('bio', '[]'::jsonb, 'javascript:alert(1)', false, '', '');
    RAISE EXCEPTION 'accepted a javascript: avatar';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    PERFORM public.update_own_gallery_artist('bio',
      '[{"label":"Ok","href":"https://ok.example"},{"label":"Bad","href":"javascript:alert(1)"}]'::jsonb, NULL, false, '', '');
    RAISE EXCEPTION 'accepted a javascript: link';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    PERFORM public.update_own_gallery_artist('bio', '[{"label":"Plain","href":"http://p.example"}]'::jsonb, NULL, false, '', '');
    RAISE EXCEPTION 'accepted a non-https link';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM = 'Every link must be an https:// address', 'link message changed: ' || SQLERRM;
  END;
  BEGIN
    PERFORM public.update_own_gallery_artist('bio', '[{"label":"No href"}]'::jsonb, NULL, false, '', '');
    RAISE EXCEPTION 'accepted a link with no href';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    PERFORM public.update_own_gallery_artist('bio', '{"href":"https://p.example"}'::jsonb, NULL, false, '', '');
    RAISE EXCEPTION 'accepted links that are not an array';
  EXCEPTION WHEN check_violation THEN
    ASSERT SQLERRM = 'Every link must be an https:// address', 'non-array message changed: ' || SQLERRM;
  END;
  ASSERT (SELECT bio FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001') = '',
    'a refused update must change nothing';

  PERFORM public.update_own_gallery_artist(
    'Painter of alters', '[{"label":"Site","icon":"globe","href":"https://p.example"}]'::jsonb,
    'https://p.example/me.png', true, 'Sleeve art, ~2 weeks', 'p-studio@example.invalid');

  ASSERT (SELECT bio FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001') = 'Painter of alters';
  ASSERT (SELECT links->0->>'href' FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001') = 'https://p.example';
  ASSERT (SELECT avatar_url FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001') = 'https://p.example/me.png';
  ASSERT (SELECT commissions_open FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001') = true;
  ASSERT (SELECT commission_note FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001') = 'Sleeve art, ~2 weeks';
  ASSERT (SELECT commission_email FROM public.gallery_artist_contacts
          WHERE artist_id = '32400000-0000-0000-0001-000000000001') = 'p-studio@example.invalid',
    'the owner must set their commission email';
  ASSERT (SELECT is_partner FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001') = false;
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001')
    = '32400000-0000-0000-0000-00000000000a';

  -- A blank email keeps the stored one, so closing later doesn't need it retyped.
  PERFORM public.update_own_gallery_artist('Painter of alters', '[]'::jsonb, NULL, true, '', '');
  ASSERT (SELECT commission_email FROM public.gallery_artist_contacts
          WHERE artist_id = '32400000-0000-0000-0001-000000000001') = 'p-studio@example.invalid',
    'a blank email must keep the stored one';

  -- Direct writes stay closed: no owner UPDATE policy, so is_partner/user_id can't move.
  UPDATE public.gallery_artists SET is_partner = true, user_id = '32400000-0000-0000-0000-00000000000b'
    WHERE id = '32400000-0000-0000-0001-000000000001';
  ASSERT (SELECT is_partner FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001') = false,
    'an Artist must not give themselves the Partner badge';
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000001')
    = '32400000-0000-0000-0000-00000000000a', 'an Artist must not move their profile';

  -- Another Artist's row and contacts are untouched and unreadable.
  UPDATE public.gallery_artists SET bio = 'hijacked' WHERE id = '32400000-0000-0000-0001-000000000002';
  ASSERT (SELECT bio FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000002') = '',
    'A must not edit B''s profile';
  ASSERT (SELECT count(*) FROM public.gallery_artist_contacts
          WHERE artist_id = '32400000-0000-0000-0001-000000000002') = 0, 'A must not read B''s contacts';
  ASSERT (SELECT commission_email FROM public.gallery_artist_contacts
          WHERE artist_id = '32400000-0000-0000-0001-000000000001') = 'p-studio@example.invalid',
    'A reads their own contacts';
END $$;

-- ---- B is untouched by A's edits ----
SELECT set_config('request.jwt.claim.sub', '32400000-0000-0000-0000-00000000000b', true);
DO $$
BEGIN
  ASSERT (SELECT commission_email FROM public.gallery_artist_contacts) = 'q-business@example.invalid',
    'B sees only their own contacts, unchanged';
END $$;

-- ---- A signed-in user who is not an Artist ----
SELECT set_config('request.jwt.claim.sub', '32400000-0000-0000-0000-00000000000e', true);
DO $$
BEGIN
  BEGIN
    PERFORM public.update_own_gallery_artist('x', '[]'::jsonb, NULL, false, '', '');
    RAISE EXCEPTION 'a user with no artist row updated a profile';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
  ASSERT (SELECT count(*) FROM public.gallery_artist_contacts) = 0, 'a non-Artist reads no contacts';
END $$;
RESET ROLE;

-- ---- Admins still edit any artist through the existing policy ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '32400000-0000-0000-0000-00000000000d', true);
DO $$
BEGIN
  UPDATE public.gallery_artists SET bio = 'fixed by admin', is_partner = true
    WHERE id = '32400000-0000-0000-0001-000000000002';
  ASSERT (SELECT bio FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000002') = 'fixed by admin';
  ASSERT (SELECT is_partner FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000002') = true;

  -- ...but the https-only rule binds them too (#394): the table refuses it, not just the browser.
  BEGIN
    UPDATE public.gallery_artists SET avatar_url = 'http://q.example/me.png'
      WHERE id = '32400000-0000-0000-0001-000000000002';
    RAISE EXCEPTION 'an admin set a non-https avatar';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.gallery_artists SET links = '[{"label":"Plain","href":"http://q.example"}]'::jsonb
      WHERE id = '32400000-0000-0000-0001-000000000002';
    RAISE EXCEPTION 'an admin set a non-https link';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    UPDATE public.gallery_artists SET links = '{"href":"https://q.example"}'::jsonb
      WHERE id = '32400000-0000-0000-0001-000000000002';
    RAISE EXCEPTION 'an admin set links that are not an array';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.gallery_artists (name, avatar_url) VALUES ('Artist R', 'http://r.example/me.png');
    RAISE EXCEPTION 'an admin inserted a non-https avatar';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE public.gallery_artists SET avatar_url = '', links = '[{"label":"Site","href":"HTTPS://q.example"}]'::jsonb
    WHERE id = '32400000-0000-0000-0001-000000000002';
  ASSERT (SELECT avatar_url FROM public.gallery_artists WHERE id = '32400000-0000-0000-0001-000000000002') = '',
    'a blank avatar and an upper-case HTTPS link must be accepted';
END $$;
RESET ROLE;

-- ---- Anonymous visitor: contacts stay private ----
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claim.sub', '', true);
DO $$
BEGIN
  BEGIN
    ASSERT (SELECT count(*) FROM public.gallery_artist_contacts) = 0, 'anon read contacts';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK;

-- ============================================
-- Commission relay ledger (#325): service role only, no message bodies
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('32500000-0000-0000-0000-00000000000a', 'requester@example.invalid', now()),
  ('32500000-0000-0000-0000-00000000000c', 'artist@example.invalid', now());
INSERT INTO public.gallery_artists (id, name, user_id, commissions_open) VALUES
  ('32500000-0000-0000-0001-000000000001', 'Relay Artist', '32500000-0000-0000-0000-00000000000c', true);
-- As the edge function writes it (postgres here stands in for the service role).
INSERT INTO public.gallery_commission_sends (user_id, artist_id) VALUES
  ('32500000-0000-0000-0000-00000000000a', '32500000-0000-0000-0001-000000000001');

DO $$
BEGIN
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.gallery_commission_sends'::regclass),
    'gallery_commission_sends must have RLS enabled';
  ASSERT (SELECT count(*) FROM pg_policies
          WHERE schemaname = 'public' AND tablename = 'gallery_commission_sends') = 0,
    'gallery_commission_sends must have zero policies';
  ASSERT NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'gallery_commission_sends'
      AND column_name NOT IN ('id', 'user_id', 'artist_id', 'artwork_id', 'created_at')
  ), 'the ledger must keep no message body or address';
END $$;

-- ---- The requester can neither read nor write their own ledger rows ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '32500000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  BEGIN
    ASSERT (SELECT count(*) FROM public.gallery_commission_sends) = 0, 'a requester read the ledger';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.gallery_commission_sends (user_id, artist_id) VALUES
      ('32500000-0000-0000-0000-00000000000a', '32500000-0000-0000-0001-000000000001');
    RAISE EXCEPTION 'a requester wrote a ledger row';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.gallery_commission_sends;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- ---- Nor can the Artist ----
SELECT set_config('request.jwt.claim.sub', '32500000-0000-0000-0000-00000000000c', true);
DO $$
BEGIN
  BEGIN
    ASSERT (SELECT count(*) FROM public.gallery_commission_sends) = 0, 'an Artist read the ledger';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---- Nor an anonymous visitor ----
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claim.sub', '', true);
DO $$
BEGIN
  BEGIN
    ASSERT (SELECT count(*) FROM public.gallery_commission_sends) = 0, 'anon read the ledger';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- A requester's DELETE above must not have removed the row.
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM public.gallery_commission_sends
          WHERE user_id = '32500000-0000-0000-0000-00000000000a') = 1,
    'a requester must not clear their own rate-limit ledger';
END $$;
ROLLBACK;

-- ============================================
-- Commission claim RPC (#391): both limits, record before send, service role only
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('39100000-0000-0000-0000-00000000000a', 'claim-requester@example.invalid', now()),
  ('39100000-0000-0000-0000-00000000000b', 'claim-other@example.invalid', now());
INSERT INTO public.gallery_artists (id, name, commissions_open) VALUES
  ('39100000-0000-0000-0001-000000000001', 'Claim Artist 1', true),
  ('39100000-0000-0000-0001-000000000002', 'Claim Artist 2', true),
  ('39100000-0000-0000-0001-000000000003', 'Claim Artist 3', true),
  ('39100000-0000-0000-0001-000000000004', 'Claim Artist 4', true);

-- postgres stands in for the service role (the edge function).
DO $$
DECLARE
  u UUID := '39100000-0000-0000-0000-00000000000a';
  v_id UUID;
BEGIN
  v_id := public.claim_gallery_commission_send(u, '39100000-0000-0000-0001-000000000001', NULL);
  ASSERT v_id IS NOT NULL, 'a first send must be recorded';
  ASSERT EXISTS (SELECT 1 FROM public.gallery_commission_sends WHERE id = v_id AND user_id = u
                   AND artist_id = '39100000-0000-0000-0001-000000000001'),
    'the returned id must be the new ledger row';

  ASSERT public.claim_gallery_commission_send(u, '39100000-0000-0000-0001-000000000001', NULL) IS NULL,
    'a second send to the same Artist within 24 hours must be refused';

  ASSERT public.claim_gallery_commission_send(u, '39100000-0000-0000-0001-000000000002', NULL) IS NOT NULL,
    'a second Artist must be allowed';
  ASSERT public.claim_gallery_commission_send(u, '39100000-0000-0000-0001-000000000003', NULL) IS NOT NULL,
    'a third Artist must be allowed';
  ASSERT public.claim_gallery_commission_send(u, '39100000-0000-0000-0001-000000000004', NULL) IS NULL,
    'the fourth send in 24 hours (MAX_SENDS_PER_DAY + 1) must be refused';
  ASSERT (SELECT count(*) FROM public.gallery_commission_sends WHERE user_id = u) = 3,
    'a refused send must write no row';

  ASSERT public.claim_gallery_commission_send('39100000-0000-0000-0000-00000000000b',
           '39100000-0000-0000-0001-000000000001', NULL) IS NOT NULL,
    'another requester has their own limits';

  -- Sends older than 24 hours don't count, for either limit.
  UPDATE public.gallery_commission_sends SET created_at = now() - interval '25 hours' WHERE user_id = u;
  ASSERT public.claim_gallery_commission_send(u, '39100000-0000-0000-0001-000000000001', NULL) IS NOT NULL,
    'a send older than 24 hours must not count';
END $$;

-- ---- Only the server can call it ----
DO $$
BEGIN
  ASSERT NOT has_function_privilege('anon', 'public.claim_gallery_commission_send(uuid, uuid, uuid)', 'EXECUTE'),
    'anon must not execute claim_gallery_commission_send';
  ASSERT NOT has_function_privilege('authenticated', 'public.claim_gallery_commission_send(uuid, uuid, uuid)', 'EXECUTE'),
    'authenticated must not execute claim_gallery_commission_send';
  ASSERT has_function_privilege('service_role', 'public.claim_gallery_commission_send(uuid, uuid, uuid)', 'EXECUTE'),
    'the service role must execute claim_gallery_commission_send';
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '39100000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  BEGIN
    PERFORM public.claim_gallery_commission_send('39100000-0000-0000-0000-00000000000a',
      '39100000-0000-0000-0001-000000000002', NULL);
    RAISE EXCEPTION 'authenticated called claim_gallery_commission_send';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claim.sub', '', true);
DO $$
BEGIN
  BEGIN
    PERFORM public.claim_gallery_commission_send('39100000-0000-0000-0000-00000000000a',
      '39100000-0000-0000-0001-000000000002', NULL);
    RAISE EXCEPTION 'anon called claim_gallery_commission_send';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;
ROLLBACK;

-- ============================================
-- Review notification ledger (#333): service role only
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('33300000-0000-0000-0000-00000000000a', 'notify-uploader@example.invalid', now()),
  ('33300000-0000-0000-0000-00000000000d', 'notify-admin@example.invalid', now());
INSERT INTO public.gallery_admins (user_id) VALUES ('33300000-0000-0000-0000-00000000000d');
-- As the edge function writes it (postgres here stands in for the service role).
INSERT INTO public.gallery_review_notices (kind, item_id) VALUES
  ('upload', '33300000-0000-0000-0002-000000000001');

DO $$
BEGIN
  ASSERT (SELECT relrowsecurity FROM pg_class WHERE oid = 'public.gallery_review_notices'::regclass),
    'gallery_review_notices must have RLS enabled';
  ASSERT (SELECT count(*) FROM pg_policies
          WHERE schemaname = 'public' AND tablename = 'gallery_review_notices') = 0,
    'gallery_review_notices must have zero policies';
  BEGIN
    INSERT INTO public.gallery_review_notices (kind, item_id) VALUES
      ('upload', '33300000-0000-0000-0002-000000000001');
    RAISE EXCEPTION 'the ledger must hold one row per item';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    INSERT INTO public.gallery_review_notices (kind, item_id) VALUES
      ('like', '33300000-0000-0000-0002-000000000002');
    RAISE EXCEPTION 'the ledger must refuse an unknown kind';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
END $$;

-- ---- Neither the uploader nor an admin can read or write it ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '33300000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  BEGIN
    ASSERT (SELECT count(*) FROM public.gallery_review_notices) = 0, 'an uploader read the ledger';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.gallery_review_notices (kind, item_id) VALUES
      ('claim', '33300000-0000-0000-0003-000000000001');
    RAISE EXCEPTION 'an uploader wrote a ledger row';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    DELETE FROM public.gallery_review_notices;
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

SELECT set_config('request.jwt.claim.sub', '33300000-0000-0000-0000-00000000000d', true);
DO $$
BEGIN
  BEGIN
    ASSERT (SELECT count(*) FROM public.gallery_review_notices) = 0, 'an admin read the ledger';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.gallery_review_notices (kind, item_id) VALUES
      ('claim', '33300000-0000-0000-0003-000000000002');
    RAISE EXCEPTION 'an admin wrote a ledger row';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---- Nor an anonymous visitor ----
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claim.sub', '', true);
DO $$
BEGIN
  BEGIN
    ASSERT (SELECT count(*) FROM public.gallery_review_notices) = 0, 'anon read the ledger';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.gallery_review_notices (kind, item_id) VALUES
      ('upload', '33300000-0000-0000-0002-000000000003');
    RAISE EXCEPTION 'anon wrote a ledger row';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- The DELETE above must not have removed the row; nothing else was added.
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM public.gallery_review_notices
          WHERE item_id::text LIKE '33300000-%') = 1,
    'only the service role may change the notification ledger';
END $$;

-- ---- The claim: one per item, 10 per account in 24 hours, service role only ----
DO $$
DECLARE
  u CONSTANT UUID := '33300000-0000-0000-0000-00000000000a';
  other CONSTANT UUID := '33300000-0000-0000-0000-00000000000d';
  first CONSTANT UUID := gen_random_uuid();
BEGIN
  ASSERT public.claim_gallery_review_notice(u, 'upload', first), 'a first notice must be claimed';
  ASSERT NOT public.claim_gallery_review_notice(u, 'upload', first), 'an item is notified once';
  FOR i IN 2..10 LOOP
    ASSERT public.claim_gallery_review_notice(u, CASE WHEN i % 2 = 0 THEN 'claim' ELSE 'upload' END, gen_random_uuid());
  END LOOP;
  ASSERT NOT public.claim_gallery_review_notice(u, 'upload', gen_random_uuid()), 'uploads and claims share the limit of 10';
  ASSERT public.claim_gallery_review_notice(other, 'upload', gen_random_uuid()), 'another account has its own limit';

  UPDATE public.gallery_review_notices SET sent_at = now() - interval '25 hours' WHERE item_id = first;
  ASSERT public.claim_gallery_review_notice(u, 'upload', gen_random_uuid()), 'the window rolls';

  ASSERT NOT has_function_privilege('anon', 'public.claim_gallery_review_notice(uuid, text, uuid)', 'EXECUTE');
  ASSERT NOT has_function_privilege('authenticated', 'public.claim_gallery_review_notice(uuid, text, uuid)', 'EXECUTE');
  ASSERT has_function_privilege('service_role', 'public.claim_gallery_review_notice(uuid, text, uuid)', 'EXECUTE');

  DELETE FROM auth.users WHERE id = u;
  ASSERT EXISTS (SELECT 1 FROM public.gallery_review_notices WHERE item_id = first AND user_id IS NULL),
    'deleting the account keeps the notice without the account';
END $$;
ROLLBACK;

-- ============================================
-- Auto-link: approval attaches an upload to its uploader's artist page
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('32700000-0000-0000-0000-00000000000a', 'linked-artist@example.invalid', now()),
  ('32700000-0000-0000-0000-00000000000b', 'claimer@example.invalid', now()),
  ('32700000-0000-0000-0000-00000000000c', 'plain-uploader@example.invalid', now()),
  ('32700000-0000-0000-0000-00000000000d', 'link-admin@example.invalid', now());
INSERT INTO public.gallery_admins (user_id) VALUES ('32700000-0000-0000-0000-00000000000d');
-- K is an Artist owned by A; L is an unclaimed Attribution B will claim.
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('32700000-0000-0000-0001-000000000001', 'Kay Brush', '32700000-0000-0000-0000-00000000000a'),
  ('32700000-0000-0000-0001-000000000002', 'Lu Ink', NULL);
INSERT INTO public.gallery_artworks (id, title, type, artist_name, uploader_id, image_path, status) VALUES
  -- A's own work (credit matches, case/space-insensitive), blank credit, and someone else's work.
  ('32700000-0000-0000-0002-000000000001', 'Own', 'proxy', ' kay brush ', '32700000-0000-0000-0000-00000000000a', pg_temp.art_path('a', '1'), 'pending'),
  ('32700000-0000-0000-0002-000000000002', 'Blank', 'token', NULL, '32700000-0000-0000-0000-00000000000a', pg_temp.art_path('a', '2'), 'pending'),
  ('32700000-0000-0000-0002-000000000003', 'Friend', 'proxy', 'Someone Else', '32700000-0000-0000-0000-00000000000a', pg_temp.art_path('a', '3'), 'pending'),
  -- C owns no artist page.
  ('32700000-0000-0000-0002-000000000004', 'Plain', 'proxy', 'Cee', '32700000-0000-0000-0000-00000000000c', pg_temp.art_path('c', '1'), 'pending'),
  -- B uploaded before claiming L: one approved, one still pending, one credited elsewhere.
  ('32700000-0000-0000-0002-000000000005', 'Early', 'proxy', 'Lu Ink', '32700000-0000-0000-0000-00000000000b', pg_temp.art_path('b', '1'), 'approved'),
  ('32700000-0000-0000-0002-000000000006', 'Queued', 'alter', 'Lu Ink', '32700000-0000-0000-0000-00000000000b', pg_temp.art_path('b', '2'), 'pending'),
  ('32700000-0000-0000-0002-000000000007', 'Theirs', 'proxy', 'Other Hand', '32700000-0000-0000-0000-00000000000b', pg_temp.art_path('b', '3'), 'approved');
INSERT INTO public.gallery_artist_claims (id, artist_id, user_id) VALUES
  ('32700000-0000-0000-0003-000000000001', '32700000-0000-0000-0001-000000000002', '32700000-0000-0000-0000-00000000000b');

-- ---- Admin D approves uploads the way the admin view does ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '32700000-0000-0000-0000-00000000000d', true);
DO $$
BEGIN
  UPDATE public.gallery_artworks SET status = 'approved'
    WHERE id IN ('32700000-0000-0000-0002-000000000001', '32700000-0000-0000-0002-000000000002',
                 '32700000-0000-0000-0002-000000000003', '32700000-0000-0000-0002-000000000004');
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '32700000-0000-0000-0002-000000000001')
    = '32700000-0000-0000-0001-000000000001', 'own work must join the uploader''s artist page';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '32700000-0000-0000-0002-000000000002')
    = '32700000-0000-0000-0001-000000000001', 'blank credit must join the uploader''s artist page';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '32700000-0000-0000-0002-000000000003') IS NULL,
    'work credited to someone else must stay an Attribution';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '32700000-0000-0000-0002-000000000004') IS NULL,
    'an uploader with no artist page links to nothing';

  -- An admin clearing a link on an approved work is not undone by a later edit.
  UPDATE public.gallery_artworks SET artist_id = NULL WHERE id = '32700000-0000-0000-0002-000000000002';
  UPDATE public.gallery_artworks SET status = 'approved', highlighted = true WHERE id = '32700000-0000-0000-0002-000000000002';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '32700000-0000-0000-0002-000000000002') IS NULL,
    'only the move to approved links; an admin''s unlink must stick';

  -- Claim approval pulls in the claimant's earlier matching uploads, approved or pending.
  PERFORM public.approve_gallery_artist_claim('32700000-0000-0000-0003-000000000001');
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '32700000-0000-0000-0002-000000000005')
    = '32700000-0000-0000-0001-000000000002', 'an approved upload made before the claim must join the page';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '32700000-0000-0000-0002-000000000006')
    = '32700000-0000-0000-0001-000000000002', 'a pending upload made before the claim must join the page';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '32700000-0000-0000-0002-000000000007') IS NULL,
    'a pre-claim upload credited to someone else must stay an Attribution';
END $$;
RESET ROLE;
ROLLBACK;

-- ============================================
-- Automatic claim approval for invited artists (#331)
-- ============================================
BEGIN;

INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('33100000-0000-0000-0001-000000000001', 'Pia Paint', NULL),
  ('33100000-0000-0000-0001-000000000002', 'Una Confirmed', NULL),
  ('33100000-0000-0000-0001-000000000003', 'Mia Match', NULL),
  ('33100000-0000-0000-0001-000000000004', 'Nob Invite', NULL),
  ('33100000-0000-0000-0001-000000000006', 'Second Page', NULL),
  ('33100000-0000-0000-0001-000000000007', 'First Page', NULL); -- owned below, once its account exists
-- Invited emails as an admin would type them: spacing and case differ from the account.
INSERT INTO public.gallery_artist_contacts (artist_id, commission_email, invited_email) VALUES
  ('33100000-0000-0000-0001-000000000001', 'invited@example.invalid', ' invited@EXAMPLE.invalid '),
  ('33100000-0000-0000-0001-000000000002', 'unconfirmed@example.invalid', 'unconfirmed@example.invalid'),
  ('33100000-0000-0000-0001-000000000003', 'someone-else@example.invalid', 'someone-else@example.invalid'),
  ('33100000-0000-0000-0001-000000000006', 'owner-331@example.invalid', 'owner-331@example.invalid');
-- The accounts arrive after their invites. Saving an invited email for an
-- account that is already confirmed claims the page at once (#340), so creating
-- them first would skip the claim-on-click path this section tests.
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('33100000-0000-0000-0000-00000000000a', 'Invited@Example.invalid', now()),     -- matches P1
  ('33100000-0000-0000-0000-00000000000b', 'rival-331@example.invalid', now()),   -- rival on P1
  ('33100000-0000-0000-0000-00000000000c', 'unconfirmed@example.invalid', NULL),  -- matches P2, unconfirmed
  ('33100000-0000-0000-0000-00000000000e', 'mismatch@example.invalid', now()),    -- claims P3
  ('33100000-0000-0000-0000-00000000000f', 'no-invite@example.invalid', now()),   -- claims P4
  ('33100000-0000-0000-0000-000000000010', 'owner-331@example.invalid', now()),   -- owns P7, matches P6
  ('33100000-0000-0000-0000-000000000011', 'visitor-331@example.invalid', now()),
  ('33100000-0000-0000-0000-00000000000d', 'admin-331@example.invalid', now());
INSERT INTO public.gallery_admins (user_id) VALUES ('33100000-0000-0000-0000-00000000000d');
UPDATE public.gallery_artists SET user_id = '33100000-0000-0000-0000-000000000010'
  WHERE id = '33100000-0000-0000-0001-000000000007';
-- The invited artist uploaded before claiming: matching credit joins, someone else's work doesn't.
INSERT INTO public.gallery_artworks (id, title, type, artist_name, uploader_id, image_path, status) VALUES
  ('33100000-0000-0000-0002-000000000001', 'Early', 'proxy', 'Pia Paint', '33100000-0000-0000-0000-00000000000a', pg_temp.art_path('a', '1'), 'approved'),
  ('33100000-0000-0000-0002-000000000002', 'Theirs', 'proxy', 'Other Hand', '33100000-0000-0000-0000-00000000000a', pg_temp.art_path('a', '2'), 'pending');

DO $$
BEGIN
  ASSERT NOT has_function_privilege('authenticated',
    'public.approve_gallery_artist_claim_core(uuid, uuid)', 'EXECUTE'),
    'the approval core must not be callable by authenticated';
  ASSERT NOT has_function_privilege('anon',
    'public.approve_gallery_artist_claim_core(uuid, uuid)', 'EXECUTE'),
    'the approval core must not be callable by anon';
END $$;

SET LOCAL ROLE authenticated;

-- ---- A rival files on P1 first: their email doesn't match, so it waits ----
SELECT set_config('request.jwt.claim.sub', '33100000-0000-0000-0000-00000000000b', true);
INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
  ('33100000-0000-0000-0001-000000000001', '33100000-0000-0000-0000-00000000000b');

-- ---- The invited artist claims P1 and owns it at once ----
SELECT set_config('request.jwt.claim.sub', '33100000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
    ('33100000-0000-0000-0001-000000000001', '33100000-0000-0000-0000-00000000000a');
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE artist_id = '33100000-0000-0000-0001-000000000001') = 'approved',
    'a matching, confirmed claimant must be approved on insert (and can re-read it)';
  ASSERT (SELECT invited_email FROM public.gallery_artist_contacts
          WHERE artist_id = '33100000-0000-0000-0001-000000000001') IS NOT NULL,
    'the new Artist reads their own contacts row';
END $$;

-- ---- Unconfirmed, mismatched, and uninvited claims all wait ----
SELECT set_config('request.jwt.claim.sub', '33100000-0000-0000-0000-00000000000c', true);
INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
  ('33100000-0000-0000-0001-000000000002', '33100000-0000-0000-0000-00000000000c');
SELECT set_config('request.jwt.claim.sub', '33100000-0000-0000-0000-00000000000e', true);
INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
  ('33100000-0000-0000-0001-000000000003', '33100000-0000-0000-0000-00000000000e');
SELECT set_config('request.jwt.claim.sub', '33100000-0000-0000-0000-00000000000f', true);
INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
  ('33100000-0000-0000-0001-000000000004', '33100000-0000-0000-0000-00000000000f');

-- ---- An account that already owns an artist: the insert succeeds, the claim waits ----
SELECT set_config('request.jwt.claim.sub', '33100000-0000-0000-0000-000000000010', true);
INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
  ('33100000-0000-0000-0001-000000000006', '33100000-0000-0000-0000-000000000010');

-- ---- Another user never reads an invited email ----
SELECT set_config('request.jwt.claim.sub', '33100000-0000-0000-0000-000000000011', true);
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM public.gallery_artist_contacts WHERE invited_email IS NOT NULL) = 0,
    'another user must not read invited emails';
  BEGIN
    PERFORM public.approve_gallery_artist_claim_core(
      (SELECT id FROM public.gallery_artist_claims LIMIT 1), NULL);
    RAISE EXCEPTION 'authenticated ran the approval core';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.approve_gallery_artist_claim(gen_random_uuid());
    RAISE EXCEPTION 'non-admin reached the approval core through the RPC';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claim.sub', '', true);
DO $$
BEGIN
  BEGIN
    ASSERT (SELECT count(*) FROM public.gallery_artist_contacts WHERE invited_email IS NOT NULL) = 0,
      'anon read invited emails';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    PERFORM public.approve_gallery_artist_claim_core(gen_random_uuid(), NULL);
    RAISE EXCEPTION 'anon ran the approval core';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---- Outcomes, read as the table owner ----
DO $$
BEGIN
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '33100000-0000-0000-0001-000000000001')
    = '33100000-0000-0000-0000-00000000000a', 'auto-approval must link the artist';
  ASSERT (SELECT reviewed_by FROM public.gallery_artist_claims
          WHERE artist_id = '33100000-0000-0000-0001-000000000001'
            AND user_id = '33100000-0000-0000-0000-00000000000a') IS NULL,
    'an automatic approval has no reviewer';
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE artist_id = '33100000-0000-0000-0001-000000000001'
            AND user_id = '33100000-0000-0000-0000-00000000000b') = 'rejected',
    'auto-approval must reject rival pending claims';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '33100000-0000-0000-0002-000000000001')
    = '33100000-0000-0000-0001-000000000001', 'auto-approval must backfill matching uploads';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '33100000-0000-0000-0002-000000000002') IS NULL,
    'work credited to someone else must stay an Attribution';

  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE user_id = '33100000-0000-0000-0000-00000000000c') = 'pending', 'an unconfirmed account must wait';
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE user_id = '33100000-0000-0000-0000-00000000000e') = 'pending', 'a mismatched email must wait';
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE user_id = '33100000-0000-0000-0000-00000000000f') = 'pending', 'no invited email must wait';
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE user_id = '33100000-0000-0000-0000-000000000010') = 'pending',
    'a claimant who already owns an artist must wait';
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '33100000-0000-0000-0001-000000000006') IS NULL,
    'a conflicting auto-approval must leave the artist unclaimed';
END $$;

-- ---- The admin RPC keeps its error codes ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '33100000-0000-0000-0000-00000000000d', true);
DO $$
BEGIN
  BEGIN
    PERFORM public.approve_gallery_artist_claim(
      (SELECT id FROM public.gallery_artist_claims WHERE user_id = '33100000-0000-0000-0000-000000000010'));
    RAISE EXCEPTION 'approved a claim for an account that already owns an artist';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
  BEGIN
    PERFORM public.approve_gallery_artist_claim(
      (SELECT id FROM public.gallery_artist_claims WHERE user_id = '33100000-0000-0000-0000-00000000000a'));
    RAISE EXCEPTION 'approved an already-approved claim';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;

  PERFORM public.approve_gallery_artist_claim(
    (SELECT id FROM public.gallery_artist_claims WHERE user_id = '33100000-0000-0000-0000-00000000000e'));
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '33100000-0000-0000-0001-000000000003')
    = '33100000-0000-0000-0000-00000000000e', 'an admin still approves a waiting claim';
  ASSERT (SELECT reviewed_by FROM public.gallery_artist_claims
          WHERE user_id = '33100000-0000-0000-0000-00000000000e') = '33100000-0000-0000-0000-00000000000d',
    'an admin approval records the admin as reviewer';
END $$;
RESET ROLE;
ROLLBACK;

-- ============================================
-- Invited artists own their page on accepting the invite (#338)
-- ============================================
-- Accepting a Supabase invite sets email_confirmed_at; the auth.users trigger
-- files the claim and #331's trigger approves it. Accounts start unconfirmed,
-- as an invite creates them.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('33800000-0000-0000-0000-00000000000a', 'Invitee-338@Example.invalid', NULL), -- matches P1
  ('33800000-0000-0000-0000-00000000000b', 'rival-338@example.invalid', now()),  -- rival on P1
  ('33800000-0000-0000-0000-00000000000c', 'owner-338@example.invalid', NULL),   -- owns P3, matches P2
  ('33800000-0000-0000-0000-00000000000e', 'stranger-338@example.invalid', NULL),-- no invite
  ('33800000-0000-0000-0000-00000000000f', 'late-338@example.invalid', NULL),    -- matches P4, already claimed
  ('33800000-0000-0000-0000-000000000010', 'holder-338@example.invalid', now()); -- owns P4
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('33800000-0000-0000-0001-000000000001', 'Ivy Invite', NULL),
  ('33800000-0000-0000-0001-000000000002', 'Second Invite', NULL),
  ('33800000-0000-0000-0001-000000000003', 'Owned Already', '33800000-0000-0000-0000-00000000000c'),
  ('33800000-0000-0000-0001-000000000004', 'Taken Page', '33800000-0000-0000-0000-000000000010');
INSERT INTO public.gallery_artist_contacts (artist_id, commission_email, invited_email) VALUES
  ('33800000-0000-0000-0001-000000000001', 'invitee-338@example.invalid', ' invitee-338@EXAMPLE.invalid '),
  ('33800000-0000-0000-0001-000000000002', 'owner-338@example.invalid', 'owner-338@example.invalid'),
  ('33800000-0000-0000-0001-000000000004', 'holder-338@example.invalid', 'late-338@example.invalid');
INSERT INTO public.gallery_artworks (id, title, type, artist_name, uploader_id, image_path, status) VALUES
  ('33800000-0000-0000-0002-000000000001', 'Early', 'proxy', 'Ivy Invite', '33800000-0000-0000-0000-00000000000a', pg_temp.art_path('a', '1'), 'approved'),
  ('33800000-0000-0000-0002-000000000002', 'Theirs', 'proxy', 'Other Hand', '33800000-0000-0000-0000-00000000000a', pg_temp.art_path('a', '2'), 'approved');
-- A rival's pending claim on P1, filed before the invite is accepted.
INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
  ('33800000-0000-0000-0001-000000000001', '33800000-0000-0000-0000-00000000000b');

DO $$
BEGIN
  ASSERT NOT has_function_privilege('authenticated',
    'public.gallery_claim_invited_artist_on_confirm()', 'EXECUTE'),
    'the confirmation trigger function must not be callable by authenticated';
  ASSERT NOT has_function_privilege('anon',
    'public.gallery_claim_invited_artist_on_confirm()', 'EXECUTE'),
    'the confirmation trigger function must not be callable by anon';

  -- An update that isn't a confirmation files nothing.
  UPDATE auth.users SET email = email WHERE id = '33800000-0000-0000-0000-00000000000a';
  ASSERT NOT EXISTS (SELECT 1 FROM public.gallery_artist_claims
                     WHERE user_id = '33800000-0000-0000-0000-00000000000a'),
    'only a confirmation may file a claim';

  -- Each confirmation succeeds, as GoTrue makes it on accepting an invite.
  UPDATE auth.users SET email_confirmed_at = now() WHERE id IN (
    '33800000-0000-0000-0000-00000000000a', '33800000-0000-0000-0000-00000000000c',
    '33800000-0000-0000-0000-00000000000e', '33800000-0000-0000-0000-00000000000f');
  ASSERT (SELECT count(*) FROM auth.users WHERE email_confirmed_at IS NOT NULL
            AND id::text LIKE '33800000-%') = 6, 'every confirmation must succeed';

  -- The invitee owns P1, through the #331 approval core.
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '33800000-0000-0000-0001-000000000001')
    = '33800000-0000-0000-0000-00000000000a', 'confirming must make the invitee the Artist';
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE user_id = '33800000-0000-0000-0000-00000000000a') = 'approved',
    'the filed claim must be approved, so nothing waits for review';
  ASSERT (SELECT reviewed_by FROM public.gallery_artist_claims
          WHERE user_id = '33800000-0000-0000-0000-00000000000a') IS NULL,
    'an automatic approval has no reviewer';
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE user_id = '33800000-0000-0000-0000-00000000000b') = 'rejected',
    'the rival claim must be rejected';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '33800000-0000-0000-0002-000000000001')
    = '33800000-0000-0000-0001-000000000001', 'matching uploads must join the page';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '33800000-0000-0000-0002-000000000002') IS NULL,
    'work credited to someone else must stay an Attribution';
  ASSERT (SELECT commission_email FROM public.gallery_artist_contacts
          WHERE artist_id = '33800000-0000-0000-0001-000000000001') = 'Invitee-338@Example.invalid',
    'approval must seed the commission email from the account';

  -- An account that already owns an artist: the claim waits, the page stays unclaimed.
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE user_id = '33800000-0000-0000-0000-00000000000c') = 'pending',
    'a claimant who already owns an artist must wait for an admin';
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '33800000-0000-0000-0001-000000000002') IS NULL,
    'the second page must stay unclaimed';

  -- No invited email: nothing changes.
  ASSERT NOT EXISTS (SELECT 1 FROM public.gallery_artist_claims
                     WHERE user_id = '33800000-0000-0000-0000-00000000000e'),
    'an uninvited confirmation must file no claim';

  -- An already-claimed page is left alone.
  ASSERT NOT EXISTS (SELECT 1 FROM public.gallery_artist_claims
                     WHERE user_id = '33800000-0000-0000-0000-00000000000f'),
    'a claimed page must not get a claim';
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '33800000-0000-0000-0001-000000000004')
    = '33800000-0000-0000-0000-000000000010', 'a claimed page keeps its owner';
END $$;

-- ---- A failing claim never fails the confirmation ----
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('33800000-0000-0000-0000-000000000011', 'broken-338@example.invalid', NULL);
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('33800000-0000-0000-0001-000000000005', 'Broken Invite', NULL);
INSERT INTO public.gallery_artist_contacts (artist_id, commission_email, invited_email) VALUES
  ('33800000-0000-0000-0001-000000000005', 'broken-338@example.invalid', 'broken-338@example.invalid');
-- Rolled back with the fixtures: every new claim row now violates a check.
ALTER TABLE public.gallery_artist_claims ADD CONSTRAINT t338_refuse_claims CHECK (false) NOT VALID;
DO $$
BEGIN
  UPDATE auth.users SET email_confirmed_at = now() WHERE id = '33800000-0000-0000-0000-000000000011';
  ASSERT (SELECT email_confirmed_at FROM auth.users WHERE id = '33800000-0000-0000-0000-000000000011') IS NOT NULL,
    'a failing claim must not fail the confirmation';
  ASSERT NOT EXISTS (SELECT 1 FROM public.gallery_artist_claims
                     WHERE user_id = '33800000-0000-0000-0000-000000000011'),
    'the failed claim must leave nothing behind';
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '33800000-0000-0000-0001-000000000005') IS NULL,
    'the page must stay unclaimed';
END $$;

ROLLBACK;

-- ============================================
-- Admin Artists tab (#330): admins edit any artist page; non-admins can't
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('33000000-0000-0000-0000-00000000000a', 'tab-admin@example.invalid', now()),
  ('33000000-0000-0000-0000-00000000000b', 'tab-owner@example.invalid', now()),
  ('33000000-0000-0000-0000-00000000000c', 'tab-stranger@example.invalid', now());
INSERT INTO public.gallery_admins (user_id) VALUES ('33000000-0000-0000-0000-00000000000a');
-- M is an Artist owned by B; N is an unclaimed Attribution.
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('33000000-0000-0000-0001-000000000001', 'Mo Owned', '33000000-0000-0000-0000-00000000000b'),
  ('33000000-0000-0000-0001-000000000002', 'Nu Unclaimed', NULL);

-- ---- Stranger C and owner B: a direct UPDATE changes nothing ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '33000000-0000-0000-0000-00000000000c', true);
DO $$
BEGIN
  UPDATE public.gallery_artists SET name = 'Hijacked', is_partner = true
    WHERE id IN ('33000000-0000-0000-0001-000000000001', '33000000-0000-0000-0001-000000000002');
  ASSERT NOT FOUND, 'a non-admin updated an artist page';
END $$;
SELECT set_config('request.jwt.claim.sub', '33000000-0000-0000-0000-00000000000b', true);
DO $$
BEGIN
  UPDATE public.gallery_artists SET is_partner = true WHERE id = '33000000-0000-0000-0001-000000000001';
  ASSERT NOT FOUND, 'an Artist set their own partner flag by direct UPDATE';
END $$;
RESET ROLE;

-- ---- Anonymous visitor ----
SET LOCAL ROLE anon;
SELECT set_config('request.jwt.claim.sub', '', true);
DO $$
BEGIN
  BEGIN
    UPDATE public.gallery_artists SET name = 'Hijacked' WHERE id = '33000000-0000-0000-0001-000000000002';
    ASSERT NOT FOUND, 'anon updated an artist page';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---- Admin A edits both, claimed and unclaimed, the way the Artists tab does ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '33000000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  UPDATE public.gallery_artists SET name = 'Mo Renamed', bio = 'Fixed.', is_partner = true,
    avatar_url = 'https://img.example/m.png',
    links = '[{"label":"mo.example","icon":"globe","href":"https://mo.example"}]'::jsonb
    WHERE id = '33000000-0000-0000-0001-000000000001';
  ASSERT FOUND, 'an admin must be able to edit a claimed artist';
  UPDATE public.gallery_artists SET name = 'Nu Renamed' WHERE id = '33000000-0000-0000-0001-000000000002';
  ASSERT FOUND, 'an admin must be able to edit an unclaimed artist';
END $$;
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT name FROM public.gallery_artists WHERE id = '33000000-0000-0000-0001-000000000001') = 'Mo Renamed';
  ASSERT (SELECT is_partner FROM public.gallery_artists WHERE id = '33000000-0000-0000-0001-000000000001');
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '33000000-0000-0000-0001-000000000001')
    = '33000000-0000-0000-0000-00000000000b', 'an admin edit must keep the owner';
  ASSERT (SELECT name FROM public.gallery_artists WHERE id = '33000000-0000-0000-0001-000000000002') = 'Nu Renamed';
END $$;
ROLLBACK;

-- ============================================
-- Inviting an existing account's email claims the page at once (#340)
-- ============================================
-- Saving invited_email (as the Add artist edge function does, service role)
-- files the claim for a confirmed account; #331's trigger approves it.
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('34000000-0000-0000-0000-00000000000a', 'existing-340@example.invalid', now()), -- confirmed, no page
  ('34000000-0000-0000-0000-00000000000b', 'unconfirmed-340@example.invalid', NULL),
  ('34000000-0000-0000-0000-00000000000c', 'holder-340@example.invalid', now());    -- owns P3
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('34000000-0000-0000-0001-000000000001', 'Existing Hand', NULL),
  ('34000000-0000-0000-0001-000000000002', 'Waiting Hand', NULL),
  ('34000000-0000-0000-0001-000000000003', 'Holder Page', '34000000-0000-0000-0000-00000000000c'),
  ('34000000-0000-0000-0001-000000000004', 'Second Holder', NULL);
INSERT INTO public.gallery_artworks (id, title, type, artist_name, uploader_id, image_path, status) VALUES
  ('34000000-0000-0000-0002-000000000001', 'Earlier', 'proxy', 'existing hand', '34000000-0000-0000-0000-00000000000a', pg_temp.art_path('a', '1'), 'approved');

DO $$
BEGIN
  ASSERT NOT has_function_privilege('authenticated', 'public.gallery_claim_invited_artist_on_save()', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.gallery_claim_invited_artist_on_save()', 'EXECUTE');

  INSERT INTO public.gallery_artist_contacts (artist_id, commission_email, invited_email) VALUES
    ('34000000-0000-0000-0001-000000000001', 'existing-340@example.invalid', ' Existing-340@Example.invalid '),
    ('34000000-0000-0000-0001-000000000002', 'unconfirmed-340@example.invalid', 'unconfirmed-340@example.invalid'),
    ('34000000-0000-0000-0001-000000000004', 'holder-340@example.invalid', 'holder-340@example.invalid');

  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '34000000-0000-0000-0001-000000000001')
    = '34000000-0000-0000-0000-00000000000a', 'a confirmed account at the invited email must own the page at once';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '34000000-0000-0000-0002-000000000001')
    = '34000000-0000-0000-0001-000000000001', 'matching earlier uploads must join the page';

  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '34000000-0000-0000-0001-000000000002') IS NULL,
    'an unconfirmed account must not be linked';
  ASSERT NOT EXISTS (SELECT 1 FROM public.gallery_artist_claims WHERE user_id = '34000000-0000-0000-0000-00000000000b'),
    'an unconfirmed account must get no claim (#338 files it on confirmation)';

  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '34000000-0000-0000-0001-000000000004') IS NULL,
    'an account that already owns a page must not get a second';
  ASSERT (SELECT status FROM public.gallery_artist_claims WHERE user_id = '34000000-0000-0000-0000-00000000000c') = 'pending',
    'its claim must wait (the edge function reads this as owns_another)';

  -- Setting the email later, by UPDATE, links too; confirming afterwards changes nothing more.
  UPDATE public.gallery_artist_contacts SET invited_email = NULL WHERE artist_id = '34000000-0000-0000-0001-000000000002';
  UPDATE auth.users SET email_confirmed_at = now() WHERE id = '34000000-0000-0000-0000-00000000000b';
  UPDATE public.gallery_artist_contacts SET invited_email = 'unconfirmed-340@example.invalid'
    WHERE artist_id = '34000000-0000-0000-0001-000000000002';
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '34000000-0000-0000-0001-000000000002')
    = '34000000-0000-0000-0000-00000000000b', 'an UPDATE of invited_email must link a confirmed account';
END $$;

-- ---- A claim already filed by hand is approved when its email is invited ----
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('34000000-0000-0000-0000-00000000000f', 'handclaim-340@example.invalid', now());
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('34000000-0000-0000-0001-000000000007', 'Hand Claimed', NULL);
-- Filed before any contacts row exists, so #331 has nothing to match and it waits.
INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
  ('34000000-0000-0000-0001-000000000007', '34000000-0000-0000-0000-00000000000f');
DO $$
BEGIN
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '34000000-0000-0000-0001-000000000007') IS NULL;
  INSERT INTO public.gallery_artist_contacts (artist_id, commission_email, invited_email) VALUES
    ('34000000-0000-0000-0001-000000000007', 'handclaim-340@example.invalid', 'handclaim-340@example.invalid');
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '34000000-0000-0000-0001-000000000007')
    = '34000000-0000-0000-0000-00000000000f', 'an existing pending claim by the invitee must be approved';
  ASSERT (SELECT count(*) FROM public.gallery_artist_claims
          WHERE artist_id = '34000000-0000-0000-0001-000000000007') = 1, 'no second claim is filed';
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE artist_id = '34000000-0000-0000-0001-000000000007') = 'approved';
  ASSERT public.gallery_invited_claim_outcome('34000000-0000-0000-0001-000000000007') = 'linked';
END $$;

-- The holder's hand-filed claim on another invited page still waits (owns P3).
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('34000000-0000-0000-0001-000000000008', 'Holder Again', NULL);
INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
  ('34000000-0000-0000-0001-000000000008', '34000000-0000-0000-0000-00000000000c');
DO $$
BEGIN
  INSERT INTO public.gallery_artist_contacts (artist_id, commission_email, invited_email) VALUES
    ('34000000-0000-0000-0001-000000000008', 'holder-340@example.invalid', 'holder-340@example.invalid');
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '34000000-0000-0000-0001-000000000008') IS NULL,
    'a retried approval for an account that owns a page must leave it unclaimed, not fail the save';
  ASSERT (SELECT status FROM public.gallery_artist_claims
          WHERE artist_id = '34000000-0000-0000-0001-000000000008') = 'pending';
  ASSERT public.gallery_invited_claim_outcome('34000000-0000-0000-0001-000000000008') = 'owns_another';
END $$;

-- ---- What the edge function reports: only the invitee's claim counts ----
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('34000000-0000-0000-0000-00000000000e', 'stranger-340@example.invalid', now());
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('34000000-0000-0000-0001-000000000006', 'Not Yet Here', NULL);
INSERT INTO public.gallery_artist_contacts (artist_id, commission_email, invited_email) VALUES
  ('34000000-0000-0000-0001-000000000006', 'nobody-340@example.invalid', 'nobody-340@example.invalid');
INSERT INTO public.gallery_artist_claims (artist_id, user_id) VALUES
  ('34000000-0000-0000-0001-000000000006', '34000000-0000-0000-0000-00000000000e');
DO $$
BEGIN
  ASSERT NOT has_function_privilege('authenticated', 'public.gallery_invited_claim_outcome(uuid)', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.gallery_invited_claim_outcome(uuid)', 'EXECUTE');
  ASSERT has_function_privilege('service_role', 'public.gallery_invited_claim_outcome(uuid)', 'EXECUTE');
  ASSERT public.gallery_invited_claim_outcome('34000000-0000-0000-0001-000000000001') = 'linked';
  ASSERT public.gallery_invited_claim_outcome('34000000-0000-0000-0001-000000000004') = 'owns_another';
  ASSERT public.gallery_invited_claim_outcome('34000000-0000-0000-0001-000000000006') IS NULL,
    'a stranger''s pending claim must not read as the invitee owning another page';
END $$;

-- ---- A failing claim never fails saving the page ----
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('34000000-0000-0000-0000-00000000000d', 'broken-340@example.invalid', now());
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('34000000-0000-0000-0001-000000000005', 'Broken Save', NULL);
ALTER TABLE public.gallery_artist_claims ADD CONSTRAINT t340_refuse_claims CHECK (false) NOT VALID;
DO $$
BEGIN
  INSERT INTO public.gallery_artist_contacts (artist_id, commission_email, invited_email) VALUES
    ('34000000-0000-0000-0001-000000000005', 'broken-340@example.invalid', 'broken-340@example.invalid');
  ASSERT EXISTS (SELECT 1 FROM public.gallery_artist_contacts WHERE artist_id = '34000000-0000-0000-0001-000000000005'),
    'a failing claim must not fail the contacts insert';
  ASSERT (SELECT user_id FROM public.gallery_artists WHERE id = '34000000-0000-0000-0001-000000000005') IS NULL;
END $$;

ROLLBACK;

-- ============================================
-- Add to my page for an Artist's own unlinked uploads (#339)
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('33900000-0000-0000-0000-00000000000a', 'artist-339@example.invalid', now()),   -- owns page K
  ('33900000-0000-0000-0000-00000000000b', 'other-339@example.invalid', now()),    -- owns page L
  ('33900000-0000-0000-0000-00000000000c', 'nopage-339@example.invalid', now());   -- no page
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('33900000-0000-0000-0001-000000000001', 'Jay Smith', '33900000-0000-0000-0000-00000000000a'),
  ('33900000-0000-0000-0001-000000000002', 'Other Page', '33900000-0000-0000-0000-00000000000b');
INSERT INTO public.gallery_artworks (id, title, type, artist_name, uploader_id, image_path, status) VALUES
  ('33900000-0000-0000-0002-000000000001', 'Near miss', 'proxy', 'J. Smith', '33900000-0000-0000-0000-00000000000a', pg_temp.art_path('a', '1'), 'approved'),
  ('33900000-0000-0000-0002-000000000002', 'Pending one', 'token', 'J Smith', '33900000-0000-0000-0000-00000000000a', pg_temp.art_path('a', '2'), 'pending'),
  ('33900000-0000-0000-0002-000000000003', 'B''s work', 'proxy', 'Jay Smith', '33900000-0000-0000-0000-00000000000b', pg_temp.art_path('b', '1'), 'approved'),
  ('33900000-0000-0000-0002-000000000004', 'C''s work', 'proxy', 'Cee', '33900000-0000-0000-0000-00000000000c', pg_temp.art_path('c', '1'), 'approved');

DO $$
BEGIN
  ASSERT has_function_privilege('authenticated', 'public.add_own_artwork_to_artist_page(uuid)', 'EXECUTE');
  ASSERT NOT has_function_privilege('anon', 'public.add_own_artwork_to_artist_page(uuid)', 'EXECUTE');
END $$;

-- ---- The Artist attaches their own uploads, any status ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '33900000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  PERFORM public.add_own_artwork_to_artist_page('33900000-0000-0000-0002-000000000001');
  PERFORM public.add_own_artwork_to_artist_page('33900000-0000-0000-0002-000000000002');

  BEGIN
    PERFORM public.add_own_artwork_to_artist_page('33900000-0000-0000-0002-000000000003');
    RAISE EXCEPTION 'an Artist moved someone else''s upload onto their page';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---- No artist page: refused, even for their own upload ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '33900000-0000-0000-0000-00000000000c', true);
DO $$
BEGIN
  BEGIN
    PERFORM public.add_own_artwork_to_artist_page('33900000-0000-0000-0002-000000000004');
    RAISE EXCEPTION 'an account with no artist page linked an upload';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---- Outcomes, read as the table owner ----
DO $$
BEGIN
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '33900000-0000-0000-0002-000000000001')
    = '33900000-0000-0000-0001-000000000001', 'the near miss must join the page';
  ASSERT (SELECT artist_name FROM public.gallery_artworks WHERE id = '33900000-0000-0000-0002-000000000001')
    = 'Jay Smith', 'the credit must become the page name';
  ASSERT (SELECT status FROM public.gallery_artworks WHERE id = '33900000-0000-0000-0002-000000000001')
    = 'approved', 'adding to a page must not change review status';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '33900000-0000-0000-0002-000000000002')
    = '33900000-0000-0000-0001-000000000001', 'a pending upload may join too';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '33900000-0000-0000-0002-000000000003') IS NULL,
    'someone else''s upload must stay where it was';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '33900000-0000-0000-0002-000000000004') IS NULL;
END $$;

ROLLBACK;


-- ============================================
-- Alter downloads, off by default (#342)
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('34200000-0000-0000-0000-00000000000a', 'alterist-342@example.invalid', now()),
  ('34200000-0000-0000-0000-00000000000b', 'other-342@example.invalid', now()),
  ('34200000-0000-0000-0000-00000000000d', 'admin-342@example.invalid', now());
INSERT INTO public.gallery_admins (user_id) VALUES ('34200000-0000-0000-0000-00000000000d');
INSERT INTO public.gallery_artworks (id, title, type, artist_name, uploader_id, image_path, status) VALUES
  ('34200000-0000-0000-0002-000000000001', 'Painted', 'alter', 'Alterist', '34200000-0000-0000-0000-00000000000a', pg_temp.art_path('a', '1'), 'approved');

DO $$
BEGIN
  ASSERT NOT (SELECT downloads_enabled FROM public.gallery_artworks WHERE id = '34200000-0000-0000-0002-000000000001'),
    'an Alter must default to downloads off';
  ASSERT has_function_privilege('authenticated',
    'public.update_own_gallery_artwork(uuid, text, text, text, text, text, boolean, text, boolean)', 'EXECUTE');
  -- Kept until the #342 client is live, so a schema-first rollout doesn't break owner edits.
  ASSERT has_function_privilege('authenticated',
    'public.update_own_gallery_artwork(uuid, text, text, text, text, text, boolean, text)', 'EXECUTE'),
    'the 8-argument signature must still work for the old client';
END $$;

-- ---- Downloads off: the counter refuses it ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '34200000-0000-0000-0000-00000000000b', true);
SELECT public.increment_gallery_download('34200000-0000-0000-0002-000000000001');
-- ---- Someone else can't turn it on ----
DO $$
BEGIN
  ASSERT (SELECT public.update_own_gallery_artwork('34200000-0000-0000-0002-000000000001',
    'Painted', 'alter', NULL, NULL, '', false, 'Alterist', true)) IS NULL,
    'a non-uploader must not edit the flag';
  UPDATE public.gallery_artworks SET downloads_enabled = true WHERE id = '34200000-0000-0000-0002-000000000001';
  ASSERT NOT FOUND, 'a non-uploader updated the flag directly';
END $$;
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT downloads_count FROM public.gallery_artworks WHERE id = '34200000-0000-0000-0002-000000000001') = 0,
    'a display-only Alter must not count a download';
  ASSERT NOT (SELECT downloads_enabled FROM public.gallery_artworks WHERE id = '34200000-0000-0000-0002-000000000001');
END $$;

-- ---- The uploader turns it on, live without review; then it counts ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '34200000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  ASSERT (SELECT public.update_own_gallery_artwork('34200000-0000-0000-0002-000000000001',
    'Painted', 'alter', NULL, NULL, '', false, 'Alterist', true)),
    'the uploader must be able to turn downloads on';
  -- And upload a new Alter with downloads on: their own row, still pending.
  INSERT INTO public.gallery_artworks (title, type, artist_name, uploader_id, image_path, downloads_enabled)
  VALUES ('Second', 'alter', 'Alterist', '34200000-0000-0000-0000-00000000000a', pg_temp.art_path('34200000-0000-0000-0000-00000000000a', '2'), true);
  BEGIN
    INSERT INTO public.gallery_artworks (title, type, artist_name, uploader_id, image_path, downloads_enabled)
    VALUES ('Forged', 'alter', 'Other', '34200000-0000-0000-0000-00000000000b', pg_temp.art_path('b', '1'), true);
    RAISE EXCEPTION 'an upload was filed under someone else''s id';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
SELECT public.increment_gallery_download('34200000-0000-0000-0002-000000000001');
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT downloads_enabled FROM public.gallery_artworks WHERE id = '34200000-0000-0000-0002-000000000001');
  ASSERT (SELECT status FROM public.gallery_artworks WHERE id = '34200000-0000-0000-0002-000000000001') = 'approved',
    'an owner edit must stay live';
  ASSERT (SELECT downloads_count FROM public.gallery_artworks WHERE id = '34200000-0000-0000-0002-000000000001') = 1,
    'a download-enabled Alter must count downloads';
END $$;

-- ---- The old 8-argument edit (pre-#342 client) leaves the flag alone ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '34200000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  ASSERT (SELECT public.update_own_gallery_artwork('34200000-0000-0000-0002-000000000001',
    'Painted again', 'alter', NULL, NULL, '', false, 'Alterist'));
END $$;
RESET ROLE;
DO $$
BEGIN
  ASSERT (SELECT downloads_enabled FROM public.gallery_artworks WHERE id = '34200000-0000-0000-0002-000000000001'),
    'an old-client edit must not reset downloads';
END $$;

-- ---- An admin can turn it back off ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '34200000-0000-0000-0000-00000000000d', true);
UPDATE public.gallery_artworks SET downloads_enabled = false WHERE id = '34200000-0000-0000-0002-000000000001';
RESET ROLE;
DO $$
BEGIN
  ASSERT NOT (SELECT downloads_enabled FROM public.gallery_artworks WHERE id = '34200000-0000-0000-0002-000000000001'),
    'an admin must be able to change the flag';
END $$;

ROLLBACK;

-- ============================================
-- Likes (#357): the counter trigger still fires for a signed-in liker after
-- EXECUTE on gallery_likes_counter() is revoked from every client role
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('35700000-0000-0000-0000-00000000000a', 'liker@example.invalid', now());
INSERT INTO public.gallery_artworks (id, title, type, artist_name, image_path, status) VALUES
  ('35700000-0000-0000-0001-000000000001', 'Liked Piece', 'proxy', 'Some Artist', pg_temp.art_path('x', 'liked'), 'approved');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '35700000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  INSERT INTO public.gallery_likes (artwork_id, user_id)
  VALUES ('35700000-0000-0000-0001-000000000001', '35700000-0000-0000-0000-00000000000a');
  ASSERT (SELECT likes_count FROM public.gallery_artworks WHERE id = '35700000-0000-0000-0001-000000000001') = 1,
    'a like must bump likes_count';

  DELETE FROM public.gallery_likes WHERE artwork_id = '35700000-0000-0000-0001-000000000001';
  ASSERT (SELECT likes_count FROM public.gallery_artworks WHERE id = '35700000-0000-0000-0001-000000000001') = 0,
    'an unlike must drop likes_count';

  BEGIN
    PERFORM public.gallery_likes_counter();
    RAISE EXCEPTION 'a client called gallery_likes_counter() directly';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;
RESET ROLE;

-- ---- image_path must sit in the uploader's own folder ----
-- An admin delete removes the row's image, so a borrowed path would delete
-- another uploader's file.
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('38600000-0000-0000-0000-000000000001', 'path-owner@example.invalid', now());
INSERT INTO public.gallery_artworks (id, title, type, artist_name, uploader_id, image_path, status) VALUES
  ('38600000-0000-0000-0001-000000000001', 'Rejected', 'proxy', 'Path Owner',
   '38600000-0000-0000-0000-000000000001', pg_temp.art_path('38600000-0000-0000-0000-000000000001', 'r'), 'rejected');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '38600000-0000-0000-0000-000000000001', true);
DO $$
BEGIN
  BEGIN
    INSERT INTO public.gallery_artworks (title, type, artist_name, uploader_id, image_path)
    VALUES ('Borrowed', 'proxy', 'Path Owner',
            '38600000-0000-0000-0000-000000000001', 'someone-else/victim.png');
    RAISE EXCEPTION 'an upload pointing at another folder was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;

  -- #393: no owner UPDATE policy, so a direct resubmit matches no row.
  UPDATE public.gallery_artworks SET status = 'pending', image_path = 'someone-else/victim.png'
  WHERE id = '38600000-0000-0000-0001-000000000001';
  ASSERT (SELECT status FROM public.gallery_artworks WHERE id = '38600000-0000-0000-0001-000000000001') = 'rejected',
    'an owner''s direct UPDATE of a rejected upload must be refused';

  -- The RPC moves only review fields, so the path can't be borrowed on the way back.
  PERFORM public.resubmit_own_gallery_artwork('38600000-0000-0000-0001-000000000001');
  ASSERT (SELECT image_path FROM public.gallery_artworks WHERE id = '38600000-0000-0000-0001-000000000001')
    = pg_temp.art_path('38600000-0000-0000-0000-000000000001', 'r'), 'a resubmit must keep its own path';
END $$;
RESET ROLE;

-- ---- The server dates an upload: approval matches on it, and Newest sorts by it ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '38600000-0000-0000-0000-000000000001', true);
INSERT INTO public.gallery_artworks (id, title, type, artist_name, uploader_id, image_path, created_at) VALUES
  ('38600000-0000-0000-0001-000000000002', 'Dated', 'proxy', 'Path Owner', '38600000-0000-0000-0000-000000000001',
   pg_temp.art_path('38600000-0000-0000-0000-000000000001', 'dated'), '2099-01-01');
RESET ROLE;
DO $$
BEGIN
  ASSERT (SELECT created_at FROM public.gallery_artworks WHERE id = '38600000-0000-0000-0001-000000000002') = now(),
    'an uploader must not choose created_at';
END $$;

-- ---- Deleting the account keeps an artist page that has approved work ----
INSERT INTO public.gallery_artists (id, name, user_id) VALUES
  ('38600000-0000-0000-0002-000000000001', 'Leaving Artist', '38600000-0000-0000-0000-000000000001');
UPDATE public.gallery_artworks SET status = 'approved', artist_id = '38600000-0000-0000-0002-000000000001'
  WHERE id = '38600000-0000-0000-0001-000000000002';
SAVEPOINT before_delete;
DELETE FROM auth.users WHERE id = '38600000-0000-0000-0000-000000000001';
DO $$
BEGIN
  ASSERT (SELECT user_id IS NULL FROM public.gallery_artists WHERE id = '38600000-0000-0000-0002-000000000001'),
    'the page must stay, without the account';
  ASSERT (SELECT artist_id FROM public.gallery_artworks WHERE id = '38600000-0000-0000-0001-000000000002')
    = '38600000-0000-0000-0002-000000000001', 'and keep its artwork';
END $$;
ROLLBACK TO before_delete;

-- ---- and have the one canonical form, used by one artwork ----
-- Another form, or a second row on the same path, breaks the link between the
-- approved artwork and the file the storage policy protects.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '38600000-0000-0000-0000-000000000001', true);
DO $$
DECLARE
  own CONSTANT TEXT := pg_temp.art_path('38600000-0000-0000-0000-000000000001', 'new');
  bad TEXT;
BEGIN
  FOREACH bad IN ARRAY ARRAY[own || '?a', own || '#a', own || E'\n', replace(own, '/', '/./'), replace(own, '/', '//'),
                             upper(own), replace(own, '.png', '.svg'), '38600000-0000-0000-0000-000000000001/x.png'] LOOP
    BEGIN
      INSERT INTO public.gallery_artworks (title, type, artist_name, uploader_id, image_path)
      VALUES ('Odd path', 'proxy', 'Path Owner', '38600000-0000-0000-0000-000000000001', bad);
      RAISE EXCEPTION 'accepted image_path %', bad;
    EXCEPTION WHEN check_violation OR insufficient_privilege THEN NULL;
    END;
  END LOOP;

  INSERT INTO public.gallery_artworks (title, type, artist_name, uploader_id, image_path)
  VALUES ('First', 'proxy', 'Path Owner', '38600000-0000-0000-0000-000000000001', own);
  BEGIN
    INSERT INTO public.gallery_artworks (title, type, artist_name, uploader_id, image_path)
    VALUES ('Second', 'proxy', 'Path Owner', '38600000-0000-0000-0000-000000000001', own);
    RAISE EXCEPTION 'two artworks share one image';
  EXCEPTION WHEN unique_violation THEN NULL;
  END;
END $$;
RESET ROLE;

ROLLBACK;

-- ============================================
-- Resubmit RPC (#392): resubmit_own_gallery_artwork changes only the review
-- fields, only on the caller's own rejected upload
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('39200000-0000-0000-0000-00000000000a', 'resubmitter@example.invalid', now()),
  ('39200000-0000-0000-0000-00000000000b', 'stranger@example.invalid', now()),
  ('39200000-0000-0000-0000-00000000000d', 'reviewer@example.invalid', now());
-- Admin-set fields are non-default so "nothing else changed" is observable.
INSERT INTO public.gallery_artworks
  (id, title, type, artist_name, uploader_id, image_path, status, reject_reason,
   highlighted, store_url, likes_count, downloads_count, created_at, reviewed_at, reviewed_by) VALUES
  ('39200000-0000-0000-0001-000000000001', 'Rejected Piece', 'proxy', 'Resub Artist',
   '39200000-0000-0000-0000-00000000000a', pg_temp.art_path('39200000-0000-0000-0000-00000000000a', 'r'),
   'rejected', 'blurry', true, 'https://store.example.invalid/r', 7, 3,
   '2020-01-01T00:00:00Z', '2020-02-01T00:00:00Z', '39200000-0000-0000-0000-00000000000d'),
  ('39200000-0000-0000-0001-000000000002', 'Approved Piece', 'proxy', 'Resub Artist',
   '39200000-0000-0000-0000-00000000000a', pg_temp.art_path('39200000-0000-0000-0000-00000000000a', 'a'),
   'approved', NULL, false, NULL, 0, 0, now(), now(), '39200000-0000-0000-0000-00000000000d');

CREATE TEMP TABLE resubmit_before ON COMMIT DROP AS
  SELECT to_jsonb(a) - ARRAY['status', 'reject_reason', 'reviewed_at', 'reviewed_by'] AS row
  FROM public.gallery_artworks a WHERE id = '39200000-0000-0000-0001-000000000001';
GRANT SELECT ON resubmit_before TO authenticated;

DO $$
BEGIN
  ASSERT has_function_privilege('authenticated', 'public.resubmit_own_gallery_artwork(uuid)', 'EXECUTE'),
    'authenticated must be able to resubmit';
  ASSERT NOT has_function_privilege('anon', 'public.resubmit_own_gallery_artwork(uuid)', 'EXECUTE'),
    'anon must not be able to resubmit';
END $$;

SET LOCAL ROLE anon;
DO $$
BEGIN
  PERFORM public.resubmit_own_gallery_artwork('39200000-0000-0000-0001-000000000001');
  RAISE EXCEPTION 'anon resubmitted an artwork';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
RESET ROLE;

-- ---- A stranger can't resubmit someone else's rejected upload ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '39200000-0000-0000-0000-00000000000b', true);
DO $$
BEGIN
  BEGIN
    PERFORM public.resubmit_own_gallery_artwork('39200000-0000-0000-0001-000000000001');
    RAISE EXCEPTION 'a non-owner resubmitted an artwork';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
END $$;
RESET ROLE;
DO $$
BEGIN
  ASSERT (SELECT status FROM public.gallery_artworks WHERE id = '39200000-0000-0000-0001-000000000001') = 'rejected',
    'a refused resubmit must leave the row rejected';
END $$;

-- ---- The owner resubmits: back to pending, review fields cleared, nothing else ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '39200000-0000-0000-0000-00000000000a', true);
DO $$
DECLARE r public.gallery_artworks;
BEGIN
  BEGIN
    PERFORM public.resubmit_own_gallery_artwork('39200000-0000-0000-0001-000000000002');
    RAISE EXCEPTION 'an approved artwork was resubmitted';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;

  PERFORM public.resubmit_own_gallery_artwork('39200000-0000-0000-0001-000000000001');
  SELECT * INTO r FROM public.gallery_artworks WHERE id = '39200000-0000-0000-0001-000000000001';
  ASSERT r.status = 'pending', 'a resubmit must set pending';
  ASSERT r.reject_reason IS NULL AND r.reviewed_at IS NULL AND r.reviewed_by IS NULL,
    'a resubmit must clear the review fields';
  ASSERT to_jsonb(r) - ARRAY['status', 'reject_reason', 'reviewed_at', 'reviewed_by']
         = (SELECT row FROM resubmit_before),
    'a resubmit must change nothing but the review fields';

  BEGIN
    PERFORM public.resubmit_own_gallery_artwork('39200000-0000-0000-0001-000000000001');
    RAISE EXCEPTION 'a pending artwork was resubmitted';
  EXCEPTION WHEN no_data_found THEN NULL;
  END;
END $$;
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT status FROM public.gallery_artworks WHERE id = '39200000-0000-0000-0001-000000000002') = 'approved',
    'a refused resubmit must leave an approved row approved';
END $$;

ROLLBACK;

-- ============================================
-- Gallery art delete (#433): an uploader can't delete the image behind an
-- artwork (and re-upload different art at the same path); admins can.
-- DELETE without WHERE so only the DELETE policy applies (the WHERE shape is #443's section below).
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('43300000-0000-0000-0000-00000000000a', 'art-uploader@example.invalid', now()),
  ('43300000-0000-0000-0000-00000000000d', 'art-admin@example.invalid', now());
INSERT INTO public.gallery_admins (user_id) VALUES ('43300000-0000-0000-0000-00000000000d');
INSERT INTO public.gallery_artworks (title, type, artist_name, uploader_id, image_path, status) VALUES
  ('Approved', 'proxy', 'Up', '43300000-0000-0000-0000-00000000000a', pg_temp.art_path('43300000-0000-0000-0000-00000000000a', 'approved'), 'approved'),
  ('Pending', 'proxy', 'Up', '43300000-0000-0000-0000-00000000000a', pg_temp.art_path('43300000-0000-0000-0000-00000000000a', 'pending'), 'pending'),
  ('Rejected', 'proxy', 'Up', '43300000-0000-0000-0000-00000000000a', pg_temp.art_path('43300000-0000-0000-0000-00000000000a', 'rejected'), 'rejected');
INSERT INTO storage.objects (bucket_id, name) VALUES
  ('gallery-art', pg_temp.art_path('43300000-0000-0000-0000-00000000000a', 'approved')),
  ('gallery-art', pg_temp.art_path('43300000-0000-0000-0000-00000000000a', 'pending')),
  ('gallery-art', pg_temp.art_path('43300000-0000-0000-0000-00000000000a', 'rejected')),
  ('gallery-art', pg_temp.art_path('43300000-0000-0000-0000-00000000000a', 'orphan'));

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '43300000-0000-0000-0000-00000000000a', true);
DELETE FROM storage.objects;
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT array_agg(name ORDER BY name) FROM storage.objects WHERE bucket_id = 'gallery-art')
         = (SELECT array_agg(image_path ORDER BY image_path) FROM public.gallery_artworks
            WHERE uploader_id = '43300000-0000-0000-0000-00000000000a'),
    'an uploader must delete an unreferenced file but not one an artwork uses, whatever its status';
END $$;

-- Withdrawing deletes the row, which frees the file.
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '43300000-0000-0000-0000-00000000000a', true);
DELETE FROM public.gallery_artworks WHERE title = 'Pending';
DELETE FROM storage.objects;
RESET ROLE;
DO $$
BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM storage.objects WHERE name = pg_temp.art_path('43300000-0000-0000-0000-00000000000a', 'pending')),
    'a withdrawn upload''s file can be deleted';
  ASSERT (SELECT count(*) FROM storage.objects WHERE bucket_id = 'gallery-art') = 2, 'the other files stay';
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '43300000-0000-0000-0000-00000000000d', true);
DELETE FROM storage.objects;
RESET ROLE;

DO $$
BEGIN
  ASSERT NOT EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'gallery-art'),
    'an admin must delete any gallery file, an approved artwork''s included';
END $$;

ROLLBACK;

-- ============================================
-- Storage API delete shape (#443): remove() is DELETE ... WHERE, which needs a
-- SELECT policy on the rows it reads. Owners see only their own folder.
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('44300000-0000-0000-0000-00000000000a', 'sel-owner@example.invalid', now()),
  ('44300000-0000-0000-0000-00000000000b', 'sel-other@example.invalid', now()),
  ('44300000-0000-0000-0000-00000000000d', 'sel-admin@example.invalid', now());
INSERT INTO public.gallery_admins (user_id) VALUES ('44300000-0000-0000-0000-00000000000d');
INSERT INTO storage.objects (bucket_id, name) VALUES
  ('gallery-art', pg_temp.art_path('44300000-0000-0000-0000-00000000000a', 'mine')),
  ('gallery-art', pg_temp.art_path('44300000-0000-0000-0000-00000000000b', 'theirs')),
  ('gallery-art', pg_temp.art_path('44300000-0000-0000-0000-00000000000b', 'theirs2'));

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '44300000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  ASSERT (SELECT count(*) FROM storage.objects WHERE bucket_id = 'gallery-art') = 1,
    'an owner must see only their own folder, never another user''s files';
END $$;
DELETE FROM storage.objects
  WHERE bucket_id = 'gallery-art'
    AND name = ANY (ARRAY[pg_temp.art_path('44300000-0000-0000-0000-00000000000a', 'mine'),
                          pg_temp.art_path('44300000-0000-0000-0000-00000000000b', 'theirs')]);
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT array_agg(name ORDER BY name) FROM storage.objects WHERE bucket_id = 'gallery-art')
         = ARRAY[pg_temp.art_path('44300000-0000-0000-0000-00000000000b', 'theirs2'),
                 pg_temp.art_path('44300000-0000-0000-0000-00000000000b', 'theirs')],
    'a WHERE delete must remove the owner''s file and nobody else''s';
END $$;

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '44300000-0000-0000-0000-00000000000d', true);
DELETE FROM storage.objects WHERE bucket_id = 'gallery-art' AND name = pg_temp.art_path('44300000-0000-0000-0000-00000000000b', 'theirs');
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT array_agg(name) FROM storage.objects WHERE bucket_id = 'gallery-art')
         = ARRAY[pg_temp.art_path('44300000-0000-0000-0000-00000000000b', 'theirs2')],
    'an admin must be able to delete any file with a WHERE delete';
END $$;

ROLLBACK;

-- ============================================
-- Upload limits (#437): at most 10 pending uploads per account; title,
-- description, artist_name and original_card_name are length-bounded on new
-- writes only, so older long rows stay valid and keep taking likes.
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('43700000-0000-0000-0000-00000000000a', 'cap-a@example.invalid', now()),
  ('43700000-0000-0000-0000-00000000000b', 'cap-b@example.invalid', now()),
  ('43700000-0000-0000-0000-00000000000d', 'cap-admin@example.invalid', now());
INSERT INTO public.gallery_admins (user_id) VALUES ('43700000-0000-0000-0000-00000000000d');

-- A legacy over-length row, written before the limits existed (trigger off).
ALTER TABLE public.gallery_artworks DISABLE TRIGGER gallery_artworks_text_lengths;
INSERT INTO public.gallery_artworks (id, title, type, description, uploader_id, image_path, status)
VALUES ('43700000-0000-0000-0002-000000000001', 'Legacy', 'proxy', repeat('d', 2500),
        '43700000-0000-0000-0000-00000000000b', pg_temp.art_path('43700000-0000-0000-0000-00000000000b', 'legacy'), 'approved');
ALTER TABLE public.gallery_artworks ENABLE TRIGGER gallery_artworks_text_lengths;

-- ---- A fills the queue ----
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '43700000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  FOR i IN 1..10 LOOP
    INSERT INTO public.gallery_artworks (title, type, uploader_id, image_path)
    VALUES ('cap ' || i, 'proxy', '43700000-0000-0000-0000-00000000000a',
            pg_temp.art_path('43700000-0000-0000-0000-00000000000a', i::text));
  END LOOP;

  BEGIN
    INSERT INTO public.gallery_artworks (title, type, uploader_id, image_path)
    VALUES ('cap 11', 'proxy', '43700000-0000-0000-0000-00000000000a', pg_temp.art_path('43700000-0000-0000-0000-00000000000a', '11'));
    RAISE EXCEPTION 'an 11th pending upload was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

-- ---- B is unaffected, and likes the legacy long row ----
SELECT set_config('request.jwt.claim.sub', '43700000-0000-0000-0000-00000000000b', true);
DO $$
BEGIN
  INSERT INTO public.gallery_artworks (title, type, uploader_id, image_path)
  VALUES ('other account', 'proxy', '43700000-0000-0000-0000-00000000000b', pg_temp.art_path('43700000-0000-0000-0000-00000000000b', '1'));
  INSERT INTO public.gallery_likes (artwork_id, user_id)
  VALUES ('43700000-0000-0000-0002-000000000001', '43700000-0000-0000-0000-00000000000b');
END $$;

-- ---- Admin approves cap 1 and rejects cap 2: two slots free ----
SELECT set_config('request.jwt.claim.sub', '43700000-0000-0000-0000-00000000000d', true);
UPDATE public.gallery_artworks SET status = 'approved'
  WHERE uploader_id = '43700000-0000-0000-0000-00000000000a' AND title = 'cap 1';
UPDATE public.gallery_artworks SET status = 'rejected'
  WHERE uploader_id = '43700000-0000-0000-0000-00000000000a' AND title = 'cap 2';

SELECT set_config('request.jwt.claim.sub', '43700000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  INSERT INTO public.gallery_artworks (title, type, uploader_id, image_path)
  VALUES ('cap 11', 'proxy', '43700000-0000-0000-0000-00000000000a', pg_temp.art_path('43700000-0000-0000-0000-00000000000a', '11'));
  -- Title limit: 121 refused, 120 accepted (this fills the 10th slot again).
  BEGIN
    INSERT INTO public.gallery_artworks (title, type, uploader_id, image_path)
    VALUES (repeat('t', 121), 'proxy', '43700000-0000-0000-0000-00000000000a', pg_temp.art_path('43700000-0000-0000-0000-00000000000a', 'long'));
    RAISE EXCEPTION 'a 121-character title was accepted on insert';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  INSERT INTO public.gallery_artworks (title, type, uploader_id, image_path)
  VALUES (repeat('t', 120), 'proxy', '43700000-0000-0000-0000-00000000000a', pg_temp.art_path('43700000-0000-0000-0000-00000000000a', '12'));

  -- 10 pending again: resubmitting the rejected cap 2 is refused.
  BEGIN
    PERFORM public.resubmit_own_gallery_artwork(
      (SELECT id FROM public.gallery_artworks WHERE uploader_id = auth.uid() AND title = 'cap 2'));
    RAISE EXCEPTION 'a resubmit past 10 pending was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  ASSERT (SELECT status FROM public.gallery_artworks WHERE uploader_id = auth.uid() AND title = 'cap 2') = 'rejected',
    'a refused resubmit must leave the upload rejected';

  -- Owner edit RPC: 121 refused, 120 accepted.
  BEGIN
    PERFORM public.update_own_gallery_artwork(
      (SELECT id FROM public.gallery_artworks WHERE uploader_id = auth.uid() AND title = 'cap 3'),
      repeat('e', 121), 'proxy', NULL, NULL, '', false, NULL, false);
    RAISE EXCEPTION 'a 121-character title was accepted by the owner edit RPC';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  PERFORM public.update_own_gallery_artwork(
    (SELECT id FROM public.gallery_artworks WHERE uploader_id = auth.uid() AND title = 'cap 3'),
    repeat('e', 120), 'proxy', NULL, NULL, '', false, NULL, false);
END $$;

-- ---- Admin edits are bound too; rejecting frees the slot for the resubmit ----
SELECT set_config('request.jwt.claim.sub', '43700000-0000-0000-0000-00000000000d', true);
DO $$
BEGIN
  BEGIN
    UPDATE public.gallery_artworks SET title = repeat('a', 121)
      WHERE uploader_id = '43700000-0000-0000-0000-00000000000a' AND title = 'cap 4';
    RAISE EXCEPTION 'a 121-character title was accepted from an admin edit';
  EXCEPTION WHEN check_violation THEN NULL;
  END;
  UPDATE public.gallery_artworks SET status = 'rejected'
    WHERE uploader_id = '43700000-0000-0000-0000-00000000000a' AND title = 'cap 4';
  -- Other fields of a legacy long row still change: only written text is checked.
  UPDATE public.gallery_artworks SET highlighted = true WHERE id = '43700000-0000-0000-0002-000000000001';
END $$;

SELECT set_config('request.jwt.claim.sub', '43700000-0000-0000-0000-00000000000a', true);
DO $$
BEGIN
  PERFORM public.resubmit_own_gallery_artwork(
    (SELECT id FROM public.gallery_artworks WHERE uploader_id = auth.uid() AND title = 'cap 2'));
  ASSERT (SELECT count(*) FROM public.gallery_artworks WHERE uploader_id = auth.uid() AND status = 'pending') = 10,
    'with a slot free, a rejected upload must resubmit';
END $$;
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT likes_count FROM public.gallery_artworks WHERE id = '43700000-0000-0000-0002-000000000001') = 1,
    'a legacy over-length row must still take likes';
END $$;

-- ---- One multi-row INSERT: 10 fit, 11 roll back whole ----
INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('43700000-0000-0000-0000-00000000000c', 'cap-c@example.invalid', now()),
  ('43700000-0000-0000-0000-00000000000e', 'cap-e@example.invalid', now());
SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '43700000-0000-0000-0000-00000000000c', true);
DO $$
BEGIN
  INSERT INTO public.gallery_artworks (title, type, uploader_id, image_path)
  SELECT 'bulk ' || i, 'proxy', auth.uid(), pg_temp.art_path(auth.uid()::text, 'bulk' || i)
  FROM generate_series(1, 10) AS i;
  ASSERT (SELECT count(*) FROM public.gallery_artworks WHERE uploader_id = auth.uid() AND status = 'pending') = 10,
    'one statement of 10 uploads must fit an empty queue';
END $$;

SELECT set_config('request.jwt.claim.sub', '43700000-0000-0000-0000-00000000000e', true);
DO $$
BEGIN
  BEGIN
    INSERT INTO public.gallery_artworks (title, type, uploader_id, image_path)
    SELECT 'bulk ' || i, 'proxy', auth.uid(), pg_temp.art_path(auth.uid()::text, 'bulk' || i)
    FROM generate_series(1, 11) AS i;
    RAISE EXCEPTION 'one statement of 11 uploads was accepted';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  ASSERT (SELECT count(*) FROM public.gallery_artworks WHERE uploader_id = auth.uid()) = 0,
    'a refused multi-row upload must insert nothing';
END $$;
RESET ROLE;

ROLLBACK;

-- ============================================
-- Downloads (#441): one counted download per account per artwork; the record
-- is private (gallery_downloads: RLS on, no policies)
-- ============================================
BEGIN;

INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
  ('44100000-0000-0000-0000-00000000000a', 'dl-a@example.invalid', now()),
  ('44100000-0000-0000-0000-00000000000b', 'dl-b@example.invalid', now());
INSERT INTO public.gallery_artworks (id, title, type, artist_name, image_path, status) VALUES
  ('44100000-0000-0000-0001-000000000001', 'Downloaded Piece', 'proxy', 'Some Artist', pg_temp.art_path('x', 'dl'), 'approved');

SET LOCAL ROLE authenticated;
SELECT set_config('request.jwt.claim.sub', '44100000-0000-0000-0000-00000000000a', true);
SELECT public.increment_gallery_download('44100000-0000-0000-0001-000000000001');
SELECT public.increment_gallery_download('44100000-0000-0000-0001-000000000001');
DO $$
BEGIN
  ASSERT (SELECT downloads_count FROM public.gallery_artworks WHERE id = '44100000-0000-0000-0001-000000000001') = 1,
    'two calls by one account must raise downloads_count by exactly one';

  -- The record is private: no select, no insert.
  BEGIN
    -- RLS with no policy hides rows rather than raising; a revoked grant raises.
    ASSERT (SELECT count(*) FROM public.gallery_downloads) = 0, 'a client read gallery_downloads';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
  BEGIN
    INSERT INTO public.gallery_downloads (user_id, artwork_id)
    VALUES ('44100000-0000-0000-0000-00000000000a', '44100000-0000-0000-0001-000000000001');
    RAISE EXCEPTION 'a client wrote gallery_downloads';
  EXCEPTION WHEN insufficient_privilege THEN NULL;
  END;
END $$;

SELECT set_config('request.jwt.claim.sub', '44100000-0000-0000-0000-00000000000b', true);
SELECT public.increment_gallery_download('44100000-0000-0000-0001-000000000001');
RESET ROLE;

DO $$
BEGIN
  ASSERT (SELECT downloads_count FROM public.gallery_artworks WHERE id = '44100000-0000-0000-0001-000000000001') = 2,
    'a second account must raise downloads_count to two';
END $$;

-- anon still cannot call the RPC.
SET LOCAL ROLE anon;
DO $$
BEGIN
  PERFORM public.increment_gallery_download('44100000-0000-0000-0001-000000000001');
  RAISE EXCEPTION 'anon called increment_gallery_download';
EXCEPTION WHEN insufficient_privilege THEN NULL;
END $$;
RESET ROLE;

ROLLBACK;
