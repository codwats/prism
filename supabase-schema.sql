-- Prism MTG Database Schema
-- Run this in Supabase SQL Editor (SQL Editor > New Query)
-- This script is fully idempotent — safe to re-run on an existing database.

-- ============================================
-- PRISMS TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS prisms (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  split_groups JSONB DEFAULT '[]'::jsonb,
  marked_cards JSONB DEFAULT '[]'::jsonb,
  removed_cards JSONB DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- ============================================
-- DECKS TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS decks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  prism_id UUID REFERENCES prisms(id) ON DELETE CASCADE NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT '#888888',
  bracket INTEGER CHECK (bracket >= 1 AND bracket <= 5),
  stripe_position INTEGER CHECK (stripe_position >= 1 AND stripe_position <= 48),
  sort_order INTEGER DEFAULT 0,
  split_group_id UUID,
  created_at TIMESTAMPTZ DEFAULT now(),
  updated_at TIMESTAMPTZ DEFAULT now(),
  cards_updated_at TIMESTAMPTZ,
  source_url TEXT DEFAULT NULL
);

-- Migration for existing deployments: tracks when a deck's card list last changed
-- (distinct from updated_at, which bumps on any deck edit). Nullable; client supplies it.
ALTER TABLE decks ADD COLUMN IF NOT EXISTS cards_updated_at TIMESTAMPTZ;

-- #594: a page from before #597 sends an existing deck's row without updated_at. If another device
-- deleted the deck just before, that upsert inserts it: dated now() it would be
-- newer than the delete and come back, with no cards, on every device. The epoch
-- is what the client gives a deck whose cards are not saved yet.
ALTER TABLE decks ALTER COLUMN updated_at SET DEFAULT 'epoch';

-- ============================================
-- DECK_CARDS TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS deck_cards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  deck_id UUID REFERENCES decks(id) ON DELETE CASCADE NOT NULL,
  card_name TEXT NOT NULL,
  quantity INTEGER DEFAULT 1,
  is_commander BOOLEAN DEFAULT false,
  is_basic_land BOOLEAN DEFAULT false,
  sleeve TEXT DEFAULT NULL,
  is_sideboard BOOLEAN DEFAULT false,
  printing JSONB DEFAULT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_deck_cards_name ON deck_cards(card_name);
CREATE INDEX IF NOT EXISTS idx_deck_cards_deck ON deck_cards(deck_id);

-- Every RLS predicate on decks/deck_cards runs
--   ... IN (SELECT id FROM prisms WHERE user_id = auth.uid())
-- (and a decks JOIN prisms for deck_cards), so these two columns must be
-- indexed or every read/write seq-scans as data grows.
CREATE INDEX IF NOT EXISTS idx_prisms_user ON prisms(user_id);
CREATE INDEX IF NOT EXISTS idx_decks_prism ON decks(prism_id);

-- ============================================
-- APP_LOGS TABLE
-- ============================================
CREATE TABLE IF NOT EXISTS app_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  level TEXT NOT NULL DEFAULT 'info',
  message TEXT NOT NULL,
  metadata JSONB,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_app_logs_level ON app_logs(level);
CREATE INDEX IF NOT EXISTS idx_app_logs_created ON app_logs(created_at DESC);

-- ============================================
-- ROW LEVEL SECURITY
-- ============================================

ALTER TABLE prisms ENABLE ROW LEVEL SECURITY;
ALTER TABLE decks ENABLE ROW LEVEL SECURITY;
ALTER TABLE deck_cards ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_logs ENABLE ROW LEVEL SECURITY;

-- PRISMS
DROP POLICY IF EXISTS "Users can view own prisms" ON prisms;
CREATE POLICY "Users can view own prisms"
  ON prisms FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can create own prisms" ON prisms;
CREATE POLICY "Users can create own prisms"
  ON prisms FOR INSERT
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can update own prisms" ON prisms;
CREATE POLICY "Users can update own prisms"
  ON prisms FOR UPDATE
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can delete own prisms" ON prisms;
CREATE POLICY "Users can delete own prisms"
  ON prisms FOR DELETE
  USING (auth.uid() = user_id);

-- DECKS
DROP POLICY IF EXISTS "Users can view decks in own prisms" ON decks;
CREATE POLICY "Users can view decks in own prisms"
  ON decks FOR SELECT
  USING (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can create decks in own prisms" ON decks;
CREATE POLICY "Users can create decks in own prisms"
  ON decks FOR INSERT
  WITH CHECK (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can update decks in own prisms" ON decks;
CREATE POLICY "Users can update decks in own prisms"
  ON decks FOR UPDATE
  USING (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()));

DROP POLICY IF EXISTS "Users can delete decks in own prisms" ON decks;
CREATE POLICY "Users can delete decks in own prisms"
  ON decks FOR DELETE
  USING (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()));

-- DECK_CARDS
DROP POLICY IF EXISTS "Users can view cards in own decks" ON deck_cards;
CREATE POLICY "Users can view cards in own decks"
  ON deck_cards FOR SELECT
  USING (deck_id IN (
    SELECT d.id FROM decks d
    JOIN prisms p ON d.prism_id = p.id
    WHERE p.user_id = auth.uid()
  ));

DROP POLICY IF EXISTS "Users can create cards in own decks" ON deck_cards;
CREATE POLICY "Users can create cards in own decks"
  ON deck_cards FOR INSERT
  WITH CHECK (deck_id IN (
    SELECT d.id FROM decks d
    JOIN prisms p ON d.prism_id = p.id
    WHERE p.user_id = auth.uid()
  ));

DROP POLICY IF EXISTS "Users can update cards in own decks" ON deck_cards;
CREATE POLICY "Users can update cards in own decks"
  ON deck_cards FOR UPDATE
  USING (deck_id IN (
    SELECT d.id FROM decks d
    JOIN prisms p ON d.prism_id = p.id
    WHERE p.user_id = auth.uid()
  ));

DROP POLICY IF EXISTS "Users can delete cards in own decks" ON deck_cards;
CREATE POLICY "Users can delete cards in own decks"
  ON deck_cards FOR DELETE
  USING (deck_id IN (
    SELECT d.id FROM decks d
    JOIN prisms p ON d.prism_id = p.id
    WHERE p.user_id = auth.uid()
  ));

-- APP_LOGS
DROP POLICY IF EXISTS "Users can view own logs" ON app_logs;
CREATE POLICY "Users can view own logs"
  ON app_logs FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can create logs" ON app_logs;
CREATE POLICY "Users can create logs"
  ON app_logs FOR INSERT
  WITH CHECK (user_id IS NULL OR auth.uid() = user_id);

-- ============================================
-- RPC: Atomically replace all cards for a deck
-- Accepts an empty array to clear cards safely.
-- ============================================
-- With p_updated_at (#513) it also stamps decks.updated_at in the same
-- transaction, and writes nothing (returns false) unless the deck still holds
-- p_expected_updated_at, the value the client staged: another device saved
-- the deck in between, so the client reports the save failed and retries.
-- Without it (a client from before #513) it replaces the cards as before.
-- The 3-argument original is dropped in the same transaction: an old call
-- (3 named arguments) resolves to this one through the defaults, and two
-- overloads would make that call ambiguous. Schema-first: run before the client.
BEGIN;
DROP FUNCTION IF EXISTS replace_deck_cards(UUID, JSONB, TIMESTAMPTZ);
CREATE OR REPLACE FUNCTION replace_deck_cards(
  p_deck_id UUID,
  p_cards JSONB,
  p_created_at TIMESTAMPTZ DEFAULT now(),
  p_updated_at TIMESTAMPTZ DEFAULT NULL,
  p_expected_updated_at TIMESTAMPTZ DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY INVOKER
AS $$
BEGIN
  IF p_updated_at IS NOT NULL THEN
    UPDATE decks SET updated_at = p_updated_at
      WHERE id = p_deck_id AND updated_at IS NOT DISTINCT FROM p_expected_updated_at;
    IF NOT FOUND THEN
      RETURN false;
    END IF;
  END IF;

  -- A pick leaves updated_at alone (#624), so the check above can pass with an
  -- older printing in p_cards, or none (a client from before #624). The newer of
  -- the stored and the given pick stays, and the newer import, as in
  -- mergePrintings (printings.js). The times are ISO text, compared as text.
  WITH removed AS (
    DELETE FROM deck_cards WHERE deck_id = p_deck_id
    RETURNING lower(split_part(card_name, ' // ', 1)) AS card, printing
  ), stored AS (
    SELECT DISTINCT ON (card) card, printing FROM removed
    WHERE printing IS NOT NULL
    ORDER BY card, printing->>'updatedAt' COLLATE "C" DESC NULLS LAST
  ), given AS (
    SELECT c, NULLIF(c->'printing', 'null'::jsonb) AS printing FROM jsonb_array_elements(p_cards) AS c
  )
  INSERT INTO deck_cards (deck_id, card_name, quantity, is_commander, is_basic_land, sleeve, is_sideboard, printing, created_at)
  SELECT
    p_deck_id,
    (c->>'card_name')::TEXT,
    COALESCE((c->>'quantity')::INTEGER, 1),
    COALESCE((c->>'is_commander')::BOOLEAN, false),
    COALESCE((c->>'is_basic_land')::BOOLEAN, false),
    c->>'sleeve',
    COALESCE((c->>'is_sideboard')::BOOLEAN, false),
    CASE
      WHEN stored.printing IS NULL THEN given.printing
      WHEN given.printing IS NULL THEN stored.printing
      ELSE
        (CASE WHEN COALESCE(stored.printing->>'updatedAt', '') COLLATE "C" > COALESCE(given.printing->>'updatedAt', '')
          THEN stored.printing ELSE given.printing END - ARRAY['imported', 'importedAt'])
        || (CASE WHEN COALESCE(stored.printing->>'importedAt', '') COLLATE "C" > COALESCE(given.printing->>'importedAt', '')
          THEN stored.printing ELSE given.printing END - ARRAY['key', 'updatedAt'])
    END,
    p_created_at
  FROM given
  LEFT JOIN stored ON stored.card = lower(split_part(c->>'card_name', ' // ', 1));

  RETURN true;
END;
$$;

-- SECURITY INVOKER: function runs as the calling user so existing RLS policies
-- on decks and deck_cards apply — users can only replace cards in their own decks.
GRANT EXECUTE ON FUNCTION replace_deck_cards(UUID, JSONB, TIMESTAMPTZ, TIMESTAMPTZ, TIMESTAMPTZ) TO authenticated;
COMMIT;

-- ============================================
-- MIGRATION: Widen decks.stripe_position from 1..32 to 1..48
-- ============================================
-- Stripe positions span 1..48 (Side A: 1..24, Side B: 25..48). An older
-- version of this schema constrained positions to 1..32, which rejects any
-- Side-B deck (typically split-group variants) with a 23514 error on upsert.
-- This block drops the old constraint and re-adds the correct one. Idempotent.
BEGIN;
  ALTER TABLE decks DROP CONSTRAINT IF EXISTS decks_stripe_position_check;
  ALTER TABLE decks ADD CONSTRAINT decks_stripe_position_check
    CHECK (stripe_position >= 1 AND stripe_position <= 48);
COMMIT;

-- ============================================
-- MIGRATION: Add marked_cards_updated_at column
-- ============================================
-- Tracks when markedCards was last modified; stored on the prism row for
-- potential future use. Safe to re-run (IF NOT EXISTS).
BEGIN;
  ALTER TABLE prisms
    ADD COLUMN IF NOT EXISTS marked_cards_updated_at TIMESTAMPTZ DEFAULT NULL;
COMMIT;

-- ============================================
-- MIGRATION: Add dedicated commander-copy setting (#145)
-- ============================================
-- Synced per-PRISM boolean with its own merge timestamp so the setting is
-- merged independently rather than riding whole-prism last-write-wins.
-- NOT NULL DEFAULT false backfills existing rows. Safe to re-run (IF NOT EXISTS).
BEGIN;
  ALTER TABLE prisms
    ADD COLUMN IF NOT EXISTS use_dedicated_commander_copies BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS use_dedicated_commander_copies_updated_at TIMESTAMPTZ DEFAULT NULL;
COMMIT;

-- ============================================
-- MIGRATION: Add deck_cards.sleeve (#309)
-- ============================================
-- A Separate sleeve: rows of one card sharing a sleeve id are one marking
-- batch of their own. Rides the deck row, so it merges with the deck.
-- replace_deck_cards writes it. Safe to re-run (IF NOT EXISTS).
BEGIN;
  ALTER TABLE deck_cards
    ADD COLUMN IF NOT EXISTS sleeve TEXT DEFAULT NULL;
COMMIT;

-- ============================================
-- MIGRATION: Add decks.source_url (#377)
-- ============================================
-- The Moxfield/Archidekt URL a deck was imported from, so "Copy for
-- Moxfield/Archidekt" can diff against the live site deck. Rides the deck
-- row's updated_at like the other deck fields. Schema-first: PRISM_SELECT
-- reads the column, so run this before deploying the client.
-- Safe to re-run (IF NOT EXISTS).
BEGIN;
  ALTER TABLE decks
    ADD COLUMN IF NOT EXISTS source_url TEXT DEFAULT NULL;
COMMIT;

-- ============================================
-- MIGRATION: Remove server-side updated_at triggers
-- ============================================
-- The client always supplies updated_at on upsert. A trigger that overwrites
-- it with now() (server time) causes clock-skew bugs: cloud.updated_at ends up
-- ahead of local.updated_at, so merge-before-write silently picks the stale
-- cloud deck and reverts user edits on next page load.
-- Safe to re-run (IF EXISTS). Wrapped in a transaction so partial failure rolls back.
BEGIN;
  DROP TRIGGER IF EXISTS update_decks_updated_at ON decks;
  DROP TRIGGER IF EXISTS update_prisms_updated_at ON prisms;
  DROP FUNCTION IF EXISTS update_updated_at();
COMMIT;

-- ============================================
-- STRIPE BILLING TABLES
-- ============================================
-- Written only by edge functions using the service role key (which bypasses
-- RLS). Clients get read-only access to their own rows — no INSERT/UPDATE/
-- DELETE policies exist on purpose.

CREATE TABLE IF NOT EXISTS stripe_customers (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  stripe_customer_id TEXT UNIQUE NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- One row per user, single price tier. updated_at comes from the Stripe
-- event's created timestamp so out-of-order webhook deliveries can be
-- rejected (older event never overwrites newer state).
CREATE TABLE IF NOT EXISTS subscriptions (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  stripe_subscription_id TEXT UNIQUE,
  status TEXT,
  price_id TEXT,
  current_period_end TIMESTAMPTZ,
  cancel_at_period_end BOOLEAN NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ DEFAULT now()
);

-- Stripe redelivers webhook events; this table makes processing idempotent.
CREATE TABLE IF NOT EXISTS processed_stripe_events (
  event_id TEXT PRIMARY KEY,
  processed_at TIMESTAMPTZ DEFAULT now()
);

-- Publicly readable app configuration. Holds the payment-enforcement launch
-- flag: flipping it to true in the SQL editor is the only step needed to
-- start gating at launch.
CREATE TABLE IF NOT EXISTS app_config (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL
);

INSERT INTO app_config (key, value)
  VALUES ('payment_enforcement', 'false'::jsonb)
  ON CONFLICT (key) DO NOTHING;

ALTER TABLE stripe_customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE processed_stripe_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE app_config ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own stripe customer" ON stripe_customers;
CREATE POLICY "Users can view own stripe customer"
  ON stripe_customers FOR SELECT
  USING (auth.uid() = user_id);

DROP POLICY IF EXISTS "Users can view own subscription" ON subscriptions;
CREATE POLICY "Users can view own subscription"
  ON subscriptions FOR SELECT
  USING (auth.uid() = user_id);

-- processed_stripe_events: RLS enabled, zero policies — service role only.

DROP POLICY IF EXISTS "Anyone can read app config" ON app_config;
CREATE POLICY "Anyone can read app config"
  ON app_config FOR SELECT
  USING (true);

-- ============================================
-- MIGRATION: Add subscriptions.cancel_at_period_end (#252)
-- ============================================
-- Mirrors Stripe's cancel_at_period_end so the profile can say the Membership
-- ends at current_period_end rather than renews there. NOT NULL DEFAULT false
-- backfills existing rows. The CREATE TABLE above already declares the column
-- for a fresh database; this block is for deployments created before #252.
-- Safe to re-run (IF NOT EXISTS).
--
-- APPLY THIS BEFORE DEPLOYING the webhook mapper that writes the column
-- (subscriptionRow in netlify/edge-functions/lib/stripe-helpers.js). That
-- mapper is shared by checkout.session.completed and
-- customer.subscription.updated/deleted, so against a database without the
-- column every one of those writes fails on the unknown column, handleEvent
-- throws, the webhook returns 500, and Stripe retries: subscription state
-- stops updating for every user, not only the ones cancelling.
--
-- The column is additive and defaulted, so applying it early costs nothing —
-- an older mapper simply never writes it. There is no safe reverse order.
BEGIN;
  ALTER TABLE subscriptions
    ADD COLUMN IF NOT EXISTS cancel_at_period_end BOOLEAN NOT NULL DEFAULT false;
COMMIT;

-- ============================================
-- MIGRATION: Restrict app_logs INSERT to authenticated users
-- ============================================
-- Rejects inserts where caller is unauthenticated or supplies a mismatched
-- user_id. Unauthenticated analytics are covered by existing GA (gtag) setup.
-- Does not touch the SELECT policy or any other table's policies.
BEGIN;
  DROP POLICY IF EXISTS "Users can create logs" ON app_logs;
  CREATE POLICY "Users can create logs"
    ON app_logs FOR INSERT
    WITH CHECK (auth.uid() = user_id);
COMMIT;

-- ============================================
-- GALLERY — artists, artworks, likes, admins
-- ============================================
-- Community gallery (gallery.html). Pre-moderated uploads: everything inserts
-- as 'pending'; only gallery admins can approve/reject, set Highlight, or a
-- store URL. Approved art is publicly readable (incl. anonymous users).

-- Admins: one row per admin user. Add an admin with
--   INSERT INTO gallery_admins (user_id) VALUES ('<auth.users uuid>');
CREATE TABLE IF NOT EXISTS gallery_admins (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT now()
);

-- Locked down: no policies. Only the SECURITY DEFINER helper below reads it.
ALTER TABLE gallery_admins ENABLE ROW LEVEL SECURITY;

-- Helper used by RLS policies and by the client (via /rpc) to toggle admin UI.
CREATE OR REPLACE FUNCTION is_gallery_admin()
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM gallery_admins WHERE user_id = auth.uid());
$$;

GRANT EXECUTE ON FUNCTION is_gallery_admin() TO authenticated;

-- Artists (admin-managed; partners). Community uploads don't get a row —
-- they carry artist_name text on the artwork instead.
CREATE TABLE IF NOT EXISTS gallery_artists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  bio TEXT DEFAULT '',
  avatar_url TEXT,
  links JSONB DEFAULT '[]'::jsonb,      -- [{label, icon, family?, href}]
  is_partner BOOLEAN NOT NULL DEFAULT false,
  user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL, -- a page with approved work outlives its account (privacy.html)
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS gallery_artworks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('proxy', 'token', 'showcase', 'alter')),
  original_card_name TEXT,
  original_card_set TEXT,
  scryfall_url TEXT,
  description TEXT DEFAULT '',
  is_ai BOOLEAN NOT NULL DEFAULT false,
  artist_id UUID REFERENCES gallery_artists(id) ON DELETE SET NULL,
  artist_name TEXT,                     -- community attribution when artist_id is null
  uploader_id UUID REFERENCES auth.users(id) ON DELETE SET NULL,
  image_path TEXT NOT NULL,             -- path within the gallery-art bucket
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  reject_reason TEXT,
  highlighted BOOLEAN NOT NULL DEFAULT false,
  store_url TEXT,
  likes_count INTEGER NOT NULL DEFAULT 0,
  downloads_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT now(),
  reviewed_at TIMESTAMPTZ,
  reviewed_by UUID REFERENCES auth.users(id)
);

-- Alter Alley (#322): 'alter' joins the types. Idempotent: the inline CHECK
-- above is Postgres-named gallery_artworks_type_check on older deployments too.
ALTER TABLE gallery_artworks DROP CONSTRAINT IF EXISTS gallery_artworks_type_check;
ALTER TABLE gallery_artworks ADD CONSTRAINT gallery_artworks_type_check
  CHECK (type IN ('proxy', 'token', 'showcase', 'alter'));

-- Alter downloads (#342): an Alter is display-only unless its uploader turns
-- this on. Ignored for other types, which are always downloadable.
ALTER TABLE gallery_artworks ADD COLUMN IF NOT EXISTS downloads_enabled BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_gallery_artworks_status_likes ON gallery_artworks(status, likes_count DESC);
CREATE INDEX IF NOT EXISTS idx_gallery_artworks_uploader ON gallery_artworks(uploader_id);
CREATE INDEX IF NOT EXISTS idx_gallery_artworks_artist ON gallery_artworks(artist_id);

CREATE TABLE IF NOT EXISTS gallery_likes (
  artwork_id UUID REFERENCES gallery_artworks(id) ON DELETE CASCADE,
  user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (artwork_id, user_id)
);

CREATE INDEX IF NOT EXISTS idx_gallery_likes_user ON gallery_likes(user_id);

-- Denormalized likes_count so "Most liked" sorting never aggregates.
-- SECURITY DEFINER because the liking user has no UPDATE right on artworks.
CREATE OR REPLACE FUNCTION gallery_likes_counter()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE gallery_artworks SET likes_count = likes_count + 1 WHERE id = NEW.artwork_id;
    RETURN NEW;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE gallery_artworks SET likes_count = GREATEST(likes_count - 1, 0) WHERE id = OLD.artwork_id;
    RETURN OLD;
  END IF;
  RETURN NULL;
END;
$$;

-- Trigger-only: no role calls it directly (#357, as the #331 triggers).
REVOKE EXECUTE ON FUNCTION gallery_likes_counter() FROM public;
REVOKE EXECUTE ON FUNCTION gallery_likes_counter() FROM anon;
REVOKE EXECUTE ON FUNCTION gallery_likes_counter() FROM authenticated;

DROP TRIGGER IF EXISTS trg_gallery_likes_counter ON gallery_likes;
CREATE TRIGGER trg_gallery_likes_counter
  AFTER INSERT OR DELETE ON gallery_likes
  FOR EACH ROW EXECUTE FUNCTION gallery_likes_counter();

-- Download counter: see MIGRATION: one counted download per account (#441), near the end of this file.

-- Owner metadata edits. A plain owner-UPDATE policy can't work here: RLS
-- WITH CHECK can't compare OLD vs NEW, so any policy permissive enough to
-- keep an approved row approved would also let an owner flip their own
-- pending row to approved. This RPC only touches the safe columns —
-- status, highlighted, store_url, artist_id, counters, reviewed_* and
-- image_path stay admin-only. Returns true when a row was updated, NULL
-- when the caller doesn't own the artwork (or it doesn't exist).
--
-- #342 added p_downloads_enabled as a 9-argument overload. PostgREST matches
-- an RPC by its argument names, and neither overload has defaults, so the
-- two never collide. The 8-argument original stays so the live client keeps
-- working between this schema run and the deploy (it leaves the flag alone).
-- shortcut: two copies of the edit; drop the 8-argument one once the #342
-- client is live: DROP FUNCTION update_own_gallery_artwork(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT);
CREATE OR REPLACE FUNCTION update_own_gallery_artwork(
  p_id UUID,
  p_title TEXT,
  p_type TEXT,
  p_original_card_name TEXT,
  p_scryfall_url TEXT,
  p_description TEXT,
  p_is_ai BOOLEAN,
  p_artist_name TEXT
)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE gallery_artworks SET
    title = p_title,
    type = p_type,
    original_card_name = p_original_card_name,
    scryfall_url = p_scryfall_url,
    description = p_description,
    is_ai = p_is_ai,
    artist_name = p_artist_name
  WHERE id = p_id AND uploader_id = auth.uid()
  RETURNING true;
$$;

REVOKE EXECUTE ON FUNCTION update_own_gallery_artwork(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT) FROM public;
REVOKE EXECUTE ON FUNCTION update_own_gallery_artwork(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT) FROM anon;
GRANT EXECUTE ON FUNCTION update_own_gallery_artwork(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT) TO authenticated;

CREATE OR REPLACE FUNCTION update_own_gallery_artwork(
  p_id UUID,
  p_title TEXT,
  p_type TEXT,
  p_original_card_name TEXT,
  p_scryfall_url TEXT,
  p_description TEXT,
  p_is_ai BOOLEAN,
  p_artist_name TEXT,
  p_downloads_enabled BOOLEAN
)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE gallery_artworks SET
    title = p_title,
    type = p_type,
    original_card_name = p_original_card_name,
    scryfall_url = p_scryfall_url,
    description = p_description,
    is_ai = p_is_ai,
    artist_name = p_artist_name,
    downloads_enabled = coalesce(p_downloads_enabled, false)
  WHERE id = p_id AND uploader_id = auth.uid()
  RETURNING true;
$$;

REVOKE EXECUTE ON FUNCTION update_own_gallery_artwork(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN) FROM public;
REVOKE EXECUTE ON FUNCTION update_own_gallery_artwork(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN) FROM anon;
GRANT EXECUTE ON FUNCTION update_own_gallery_artwork(UUID, TEXT, TEXT, TEXT, TEXT, TEXT, BOOLEAN, TEXT, BOOLEAN) TO authenticated;

-- One-time cleanup: early uploads stored the uploader's email as the public
-- attribution. Truncate anything email-shaped at the @ so addresses never
-- render on the site. Idempotent — masked values no longer contain '@'.
UPDATE gallery_artworks
SET artist_name = split_part(artist_name, '@', 1)
WHERE artist_name LIKE '%@%';

-- Server-side guard mirroring the client rule: attribution must not be
-- email-shaped (bare handles like '@mreyes' stay legal). Added after the
-- masking UPDATE so legacy rows validate. Idempotent via DROP IF EXISTS.
ALTER TABLE gallery_artworks DROP CONSTRAINT IF EXISTS gallery_artworks_artist_name_not_email;
ALTER TABLE gallery_artworks ADD CONSTRAINT gallery_artworks_artist_name_not_email
  CHECK (artist_name IS NULL OR artist_name !~ '\S+@\S+\.\S+');

-- ---- RLS ----
ALTER TABLE gallery_artists ENABLE ROW LEVEL SECURITY;
ALTER TABLE gallery_artworks ENABLE ROW LEVEL SECURITY;
ALTER TABLE gallery_likes ENABLE ROW LEVEL SECURITY;

-- Artists: public read, admin write.
DROP POLICY IF EXISTS "Anyone can view gallery artists" ON gallery_artists;
CREATE POLICY "Anyone can view gallery artists"
  ON gallery_artists FOR SELECT
  USING (true);

DROP POLICY IF EXISTS "Admins manage gallery artists" ON gallery_artists;
CREATE POLICY "Admins manage gallery artists"
  ON gallery_artists FOR ALL
  USING (is_gallery_admin())
  WITH CHECK (is_gallery_admin());

-- Artworks: approved is public; owners see their own any-status; admins see all.
DROP POLICY IF EXISTS "Approved artworks are public" ON gallery_artworks;
CREATE POLICY "Approved artworks are public"
  ON gallery_artworks FOR SELECT
  USING (status = 'approved' OR uploader_id = auth.uid() OR is_gallery_admin());

-- Uploads always enter the queue: pending, unhighlighted, no store URL, and
-- no claiming a partner artist row (admins attach artist_id on approval).
DROP POLICY IF EXISTS "Users submit artworks for review" ON gallery_artworks;
CREATE POLICY "Users submit artworks for review"
  ON gallery_artworks FOR INSERT
  WITH CHECK (
    uploader_id = auth.uid()
    AND status = 'pending'
    AND highlighted = false
    AND store_url IS NULL
    AND artist_id IS NULL
    AND likes_count = 0
    AND downloads_count = 0
    AND reviewed_at IS NULL
    AND reviewed_by IS NULL
    -- The image must sit in the caller's own folder: an admin deleting the row
    -- also removes its image, so a borrowed path would delete someone else's.
    AND (storage.foldername(image_path))[1] = auth.uid()::text
    -- The 10-pending cap (#437) is the gallery_artworks_pending_cap trigger: a
    -- count here sees the statement-start snapshot, so one multi-row INSERT
    -- would pass it whole.
  );

DROP POLICY IF EXISTS "Admins moderate artworks" ON gallery_artworks;
CREATE POLICY "Admins moderate artworks"
  ON gallery_artworks FOR UPDATE
  USING (is_gallery_admin())
  WITH CHECK (is_gallery_admin());

-- Owners resubmit a rejected upload through resubmit_own_gallery_artwork
-- (#392); the owner-UPDATE policy that used to allow it is gone (#393).
DROP POLICY IF EXISTS "Owners resubmit rejected artworks" ON gallery_artworks;

DROP POLICY IF EXISTS "Owners withdraw own artworks" ON gallery_artworks;
CREATE POLICY "Owners withdraw own artworks"
  ON gallery_artworks FOR DELETE
  USING ((uploader_id = auth.uid() AND status IN ('pending', 'rejected')) OR is_gallery_admin());

-- Likes: users manage their own; counts are read from likes_count.
DROP POLICY IF EXISTS "Users view own likes" ON gallery_likes;
CREATE POLICY "Users view own likes"
  ON gallery_likes FOR SELECT
  USING (user_id = auth.uid());

DROP POLICY IF EXISTS "Users like approved artworks" ON gallery_likes;
CREATE POLICY "Users like approved artworks"
  ON gallery_likes FOR INSERT
  WITH CHECK (
    user_id = auth.uid()
    AND artwork_id IN (SELECT id FROM gallery_artworks WHERE status = 'approved')
  );

DROP POLICY IF EXISTS "Users unlike artworks" ON gallery_likes;
CREATE POLICY "Users unlike artworks"
  ON gallery_likes FOR DELETE
  USING (user_id = auth.uid());

-- ---- Storage: public bucket, uuid paths ----
-- Public-read display bucket. Discovery is controlled by table RLS (pending
-- art is never listed and paths are unguessable uuids). The only SELECT policy
-- on storage.objects is own-folder (or admin), below: a bucket-wide one would let
-- anyone list the bucket via API.
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES ('gallery-art', 'gallery-art', true, 10485760, ARRAY['image/png', 'image/jpeg', 'image/webp'])
ON CONFLICT (id) DO UPDATE
  SET public = true,
      file_size_limit = 10485760,
      allowed_mime_types = ARRAY['image/png', 'image/jpeg', 'image/webp'];

-- Uploads go to gallery-art/<auth.uid()>/<uuid>.<ext>
DROP POLICY IF EXISTS "Users upload gallery art to own folder" ON storage.objects;
CREATE POLICY "Users upload gallery art to own folder"
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'gallery-art'
    AND (storage.foldername(name))[1] = auth.uid()::text
  );

-- An uploader can't delete an image while an artwork uses it (#433): with the
-- own-folder INSERT they could swap other art in behind a row that is approved,
-- or that an admin is looking at. Withdrawing deletes the row first, then the file.
DROP POLICY IF EXISTS "Users or admins delete gallery art" ON storage.objects;
CREATE POLICY "Users or admins delete gallery art"
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'gallery-art'
    AND (
      is_gallery_admin()
      OR ((storage.foldername(name))[1] = auth.uid()::text
          AND NOT EXISTS (SELECT 1 FROM gallery_artworks a
                          WHERE a.image_path = storage.objects.name))
    )
  );

-- The Storage API removes files with DELETE ... WHERE, and Postgres needs a
-- SELECT policy on the rows that WHERE reads: without one an owner's remove()
-- deleted nothing (#443). Own folder only, so other users' files stay unlisted.
DROP POLICY IF EXISTS "Users or admins read own gallery art rows" ON storage.objects;
CREATE POLICY "Users or admins read own gallery art rows"
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'gallery-art'
    AND (is_gallery_admin() OR (storage.foldername(name))[1] = auth.uid()::text)
  );

-- ============================================
-- MIGRATION: Artist claims and private contacts (#323)
-- ============================================
-- A signed-in maker claims an Attribution ("Claim this profile"); an admin approves,
-- which sets gallery_artists.user_id on the same row, so URL and credit are
-- unchanged. The commission email lives in its own table because
-- gallery_artists is publicly readable. Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE TABLE IF NOT EXISTS gallery_artist_claims (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    artist_id UUID NOT NULL REFERENCES gallery_artists(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    reviewed_at TIMESTAMPTZ,
    reviewed_by UUID REFERENCES auth.users(id)
  );

  -- One account owns at most one Artist.
  CREATE UNIQUE INDEX IF NOT EXISTS gallery_artists_one_per_user
    ON gallery_artists (user_id) WHERE user_id IS NOT NULL;

  -- One pending claim per user per artist; a rejected maker may file again.
  CREATE UNIQUE INDEX IF NOT EXISTS gallery_artist_claims_one_pending
    ON gallery_artist_claims (user_id, artist_id) WHERE status = 'pending';

  ALTER TABLE gallery_artist_claims ENABLE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS "Users claim unclaimed artists" ON gallery_artist_claims;
  CREATE POLICY "Users claim unclaimed artists"
    ON gallery_artist_claims FOR INSERT
    WITH CHECK (
      user_id = auth.uid()
      AND status = 'pending'
      AND reviewed_at IS NULL
      AND reviewed_by IS NULL
      AND artist_id IN (SELECT id FROM gallery_artists WHERE user_id IS NULL)
    );

  DROP POLICY IF EXISTS "Users view own claims" ON gallery_artist_claims;
  CREATE POLICY "Users view own claims"
    ON gallery_artist_claims FOR SELECT
    USING (user_id = auth.uid() OR is_gallery_admin());

  CREATE TABLE IF NOT EXISTS gallery_artist_contacts (
    artist_id UUID PRIMARY KEY REFERENCES gallery_artists(id) ON DELETE CASCADE,
    commission_email TEXT NOT NULL
  );

  -- Readable by the owning Artist and admins only; writes go through
  -- SECURITY DEFINER RPCs, and the commission relay uses the service role.
  ALTER TABLE gallery_artist_contacts ENABLE ROW LEVEL SECURITY;

  DROP POLICY IF EXISTS "Owners and admins view artist contacts" ON gallery_artist_contacts;
  CREATE POLICY "Owners and admins view artist contacts"
    ON gallery_artist_contacts FOR SELECT
    USING (
      is_gallery_admin()
      OR artist_id IN (SELECT id FROM gallery_artists WHERE user_id = auth.uid())
    );

  -- The approval itself, shared by the admin RPC and automatic approval (#331).
  -- p_reviewer is the approving admin, or NULL for an automatic approval.
  -- Errors: P0002 claim not pending,
  -- 23505 artist already claimed or claimant already owns an artist.
  CREATE OR REPLACE FUNCTION approve_gallery_artist_claim_core(p_claim_id UUID, p_reviewer UUID)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    v_claim gallery_artist_claims;
  BEGIN
    SELECT * INTO v_claim FROM gallery_artist_claims
      WHERE id = p_claim_id AND status = 'pending' FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Claim is not pending' USING ERRCODE = 'no_data_found';
    END IF;

    IF EXISTS (SELECT 1 FROM gallery_artists WHERE user_id = v_claim.user_id) THEN
      RAISE EXCEPTION 'Claimant already owns an artist' USING ERRCODE = 'unique_violation';
    END IF;

    UPDATE gallery_artists SET user_id = v_claim.user_id
      WHERE id = v_claim.artist_id AND user_id IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Artist is already claimed' USING ERRCODE = 'unique_violation';
    END IF;

    UPDATE gallery_artist_claims SET status = 'approved', reviewed_at = now(), reviewed_by = p_reviewer
      WHERE id = p_claim_id;
    UPDATE gallery_artist_claims SET status = 'rejected', reviewed_at = now(), reviewed_by = p_reviewer
      WHERE artist_id = v_claim.artist_id AND status = 'pending';

    INSERT INTO gallery_artist_contacts (artist_id, commission_email)
      SELECT v_claim.artist_id, u.email FROM auth.users u
      WHERE u.id = v_claim.user_id AND u.email IS NOT NULL
    ON CONFLICT (artist_id) DO UPDATE SET commission_email = EXCLUDED.commission_email;

    -- Works the claimant uploaded before the claim join the page (#321 follow-up).
    UPDATE gallery_artworks w SET artist_id = a.id
      FROM gallery_artists a
      WHERE a.id = v_claim.artist_id AND w.uploader_id = v_claim.user_id
        AND w.artist_id IS NULL AND gallery_credit_matches(w.artist_name, a.name);
  END;
  $$;

  -- Errors: 42501 not an admin, then the core's P0002 / 23505.
  CREATE OR REPLACE FUNCTION approve_gallery_artist_claim(p_claim_id UUID)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    IF NOT is_gallery_admin() THEN
      RAISE EXCEPTION 'Only gallery admins can approve claims' USING ERRCODE = 'insufficient_privilege';
    END IF;
    PERFORM approve_gallery_artist_claim_core(p_claim_id, auth.uid());
  END;
  $$;

  CREATE OR REPLACE FUNCTION reject_gallery_artist_claim(p_claim_id UUID)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    IF NOT is_gallery_admin() THEN
      RAISE EXCEPTION 'Only gallery admins can reject claims' USING ERRCODE = 'insufficient_privilege';
    END IF;
    UPDATE gallery_artist_claims SET status = 'rejected', reviewed_at = now(), reviewed_by = auth.uid()
      WHERE id = p_claim_id AND status = 'pending';
  END;
  $$;

  -- PostgREST doesn't expose auth.users, so the claimant email comes from here.
  CREATE OR REPLACE FUNCTION list_gallery_artist_claims()
    RETURNS TABLE (
      claim_id UUID,
      artist_id UUID,
      artist_name TEXT,
      claimant_id UUID,
      claimant_email TEXT,
      created_at TIMESTAMPTZ
    )
    LANGUAGE plpgsql
    STABLE
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  #variable_conflict use_column
  BEGIN
    IF NOT is_gallery_admin() THEN
      RAISE EXCEPTION 'Only gallery admins can list claims' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN QUERY
      SELECT c.id, c.artist_id, a.name, c.user_id, u.email::TEXT, c.created_at
      FROM gallery_artist_claims c
      JOIN gallery_artists a ON a.id = c.artist_id
      JOIN auth.users u ON u.id = c.user_id
      WHERE c.status = 'pending'
      ORDER BY c.created_at;
  END;
  $$;

  -- Both revokes are needed: Supabase grants anon EXECUTE directly (#231).
  -- Internal only: callable by the SECURITY DEFINER RPC and trigger, never a client.
  REVOKE EXECUTE ON FUNCTION approve_gallery_artist_claim_core(UUID, UUID) FROM public;
  REVOKE EXECUTE ON FUNCTION approve_gallery_artist_claim_core(UUID, UUID) FROM anon;
  REVOKE EXECUTE ON FUNCTION approve_gallery_artist_claim_core(UUID, UUID) FROM authenticated;
  REVOKE EXECUTE ON FUNCTION approve_gallery_artist_claim(UUID) FROM public;
  REVOKE EXECUTE ON FUNCTION approve_gallery_artist_claim(UUID) FROM anon;
  GRANT EXECUTE ON FUNCTION approve_gallery_artist_claim(UUID) TO authenticated;
  REVOKE EXECUTE ON FUNCTION reject_gallery_artist_claim(UUID) FROM public;
  REVOKE EXECUTE ON FUNCTION reject_gallery_artist_claim(UUID) FROM anon;
  GRANT EXECUTE ON FUNCTION reject_gallery_artist_claim(UUID) TO authenticated;
  REVOKE EXECUTE ON FUNCTION list_gallery_artist_claims() FROM public;
  REVOKE EXECUTE ON FUNCTION list_gallery_artist_claims() FROM anon;
  GRANT EXECUTE ON FUNCTION list_gallery_artist_claims() TO authenticated;
COMMIT;

-- ============================================
-- MIGRATION: Artist profile and commission settings (#324)
-- ============================================
-- The owning Artist edits bio/links/avatar and commission settings through an
-- RPC, not an owner-UPDATE policy: WITH CHECK can't stop a write to is_partner
-- or user_id. Edits go live without review. The commission email stays in
-- gallery_artist_contacts, never on the public row. Tests: tests/gallery-artists.sql.
BEGIN;
  ALTER TABLE gallery_artists ADD COLUMN IF NOT EXISTS commissions_open BOOLEAN NOT NULL DEFAULT false;
  ALTER TABLE gallery_artists ADD COLUMN IF NOT EXISTS commission_note TEXT DEFAULT '';

  -- Errors: P0002 caller owns no artist row, 23514 bad email, open without one,
  -- or an avatar/link href that isn't https://.
  -- A blank p_commission_email keeps the stored address.
  CREATE OR REPLACE FUNCTION update_own_gallery_artist(
    p_bio TEXT,
    p_links JSONB,
    p_avatar_url TEXT,
    p_commissions_open BOOLEAN,
    p_commission_note TEXT,
    p_commission_email TEXT
  )
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    v_artist_id UUID;
    v_email TEXT := nullif(btrim(coalesce(p_commission_email, '')), '');
  BEGIN
    SELECT id INTO v_artist_id FROM gallery_artists WHERE user_id = auth.uid() LIMIT 1;
    IF v_artist_id IS NULL THEN
      RAISE EXCEPTION 'You do not own an artist profile' USING ERRCODE = 'no_data_found';
    END IF;

    IF v_email IS NOT NULL AND v_email !~ '^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$' THEN
      RAISE EXCEPTION 'Commission email is not a valid address' USING ERRCODE = 'check_violation';
    END IF;
    -- Checked one field at a time for the message; the table CHECK (#394) is the backstop.
    IF NOT gallery_artist_urls_https(p_avatar_url, '[]'::jsonb) THEN
      RAISE EXCEPTION 'Avatar must be an https:// address' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT gallery_artist_urls_https(NULL, p_links) THEN
      RAISE EXCEPTION 'Every link must be an https:// address' USING ERRCODE = 'check_violation';
    END IF;
    IF coalesce(p_commissions_open, false) AND v_email IS NULL
       AND NOT EXISTS (SELECT 1 FROM gallery_artist_contacts WHERE artist_id = v_artist_id) THEN
      RAISE EXCEPTION 'Commissions need an email to open' USING ERRCODE = 'check_violation';
    END IF;

    UPDATE gallery_artists SET
      bio = coalesce(p_bio, ''),
      links = coalesce(p_links, '[]'::jsonb),
      avatar_url = nullif(btrim(coalesce(p_avatar_url, '')), ''),
      commissions_open = coalesce(p_commissions_open, false),
      commission_note = coalesce(p_commission_note, '')
    WHERE id = v_artist_id;

    IF v_email IS NOT NULL THEN
      INSERT INTO gallery_artist_contacts (artist_id, commission_email) VALUES (v_artist_id, v_email)
      ON CONFLICT (artist_id) DO UPDATE SET commission_email = EXCLUDED.commission_email;
    END IF;
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION update_own_gallery_artist(TEXT, JSONB, TEXT, BOOLEAN, TEXT, TEXT) FROM public;
  REVOKE EXECUTE ON FUNCTION update_own_gallery_artist(TEXT, JSONB, TEXT, BOOLEAN, TEXT, TEXT) FROM anon;
  GRANT EXECUTE ON FUNCTION update_own_gallery_artist(TEXT, JSONB, TEXT, BOOLEAN, TEXT, TEXT) TO authenticated;
COMMIT;

-- ============================================
-- MIGRATION: Commission relay ledger (#325)
-- ============================================
-- One row per relayed Commission, claimed by the /api/commission edge function
-- through claim_gallery_commission_send (#391) before it emails. It is the rate-limit
-- ledger (3 per requester per 24 h, 1 per requester per artist per 24 h) and
-- deliberately keeps no message body or address. Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE TABLE IF NOT EXISTS gallery_commission_sends (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    artist_id UUID NOT NULL REFERENCES gallery_artists(id) ON DELETE CASCADE,
    artwork_id UUID REFERENCES gallery_artworks(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE INDEX IF NOT EXISTS gallery_commission_sends_user_recent
    ON gallery_commission_sends (user_id, created_at DESC);

  ALTER TABLE gallery_commission_sends ENABLE ROW LEVEL SECURITY;
  -- gallery_commission_sends: RLS enabled, zero policies — service role only.
COMMIT;

-- ============================================
-- MIGRATION: Review notification ledger (#333)
-- ============================================
-- One row per upload or claim the admins were emailed about, written by the
-- /api/gallery-notify edge function with the service role before the email is
-- sent, and deleted again if Resend refuses it.
-- The primary key is the dedupe: at most one email per item, even when racing.
-- Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE TABLE IF NOT EXISTS gallery_review_notices (
    kind TEXT NOT NULL CHECK (kind IN ('upload', 'claim')),
    item_id UUID NOT NULL,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (kind, item_id)
  );

  ALTER TABLE gallery_review_notices ENABLE ROW LEVEL SECURITY;
  -- gallery_review_notices: RLS enabled, zero policies — service role only.
COMMIT;

-- ============================================
-- MIGRATION: Link approved uploads to their uploader's artist page
-- ============================================
-- Uploads can't set artist_id (RLS), so approval attaches it: an upload joins
-- the artist page its uploader owns when the credit on it is blank or that
-- artist's name. Work credited to someone else stays an Attribution.
-- approve_gallery_artist_claim applies the same rule to earlier uploads.
-- Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION gallery_credit_matches(p_credit TEXT, p_artist_name TEXT)
    RETURNS boolean
    LANGUAGE sql
    IMMUTABLE
    SET search_path = public, pg_temp
  AS $$
    SELECT nullif(btrim(coalesce(p_credit, '')), '') IS NULL
        OR lower(btrim(p_credit)) = lower(btrim(p_artist_name));
  $$;

  CREATE OR REPLACE FUNCTION gallery_link_approved_artwork()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    IF NEW.status = 'approved' AND OLD.status IS DISTINCT FROM 'approved'
       AND NEW.artist_id IS NULL AND NEW.uploader_id IS NOT NULL THEN
      SELECT a.id INTO NEW.artist_id FROM gallery_artists a
        WHERE a.user_id = NEW.uploader_id AND gallery_credit_matches(NEW.artist_name, a.name);
    END IF;
    RETURN NEW;
  END;
  $$;

  DROP TRIGGER IF EXISTS gallery_artworks_link_on_approve ON gallery_artworks;
  CREATE TRIGGER gallery_artworks_link_on_approve
    BEFORE UPDATE OF status ON gallery_artworks
    FOR EACH ROW EXECUTE FUNCTION gallery_link_approved_artwork();
COMMIT;

-- ============================================
-- MIGRATION: Automatic claim approval for invited artists (#331)
-- ============================================
-- An artist page created with an invited email is owned the moment that
-- account files "Claim this profile", if its email matches and is confirmed. Every
-- other claim waits for an admin. Tests: tests/gallery-artists.sql.
BEGIN;
  -- Private like commission_email: the table's RLS lets only the owning
  -- Artist and admins read it.
  ALTER TABLE gallery_artist_contacts ADD COLUMN IF NOT EXISTS invited_email TEXT;

  CREATE OR REPLACE FUNCTION gallery_auto_approve_invited_claim()
    RETURNS trigger
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    IF NEW.status = 'pending' AND EXISTS (
      SELECT 1 FROM gallery_artist_contacts c, auth.users u
        WHERE c.artist_id = NEW.artist_id AND u.id = NEW.user_id
          AND u.email_confirmed_at IS NOT NULL
          AND lower(btrim(c.invited_email)) = lower(btrim(u.email))
    ) THEN
      BEGIN
        PERFORM approve_gallery_artist_claim_core(NEW.id, NULL);
      EXCEPTION WHEN unique_violation THEN
        NULL; -- claimant already owns an artist: the claim waits for an admin
      END;
    END IF;
    RETURN NULL;
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION gallery_auto_approve_invited_claim() FROM public;
  REVOKE EXECUTE ON FUNCTION gallery_auto_approve_invited_claim() FROM anon;
  REVOKE EXECUTE ON FUNCTION gallery_auto_approve_invited_claim() FROM authenticated;

  DROP TRIGGER IF EXISTS gallery_artist_claims_auto_approve ON gallery_artist_claims;
  CREATE TRIGGER gallery_artist_claims_auto_approve
    AFTER INSERT ON gallery_artist_claims
    FOR EACH ROW EXECUTE FUNCTION gallery_auto_approve_invited_claim();
COMMIT;

-- ============================================
-- MIGRATION: Invited artists own their page on accepting the invite (#338)
-- ============================================
-- Accepting a Supabase invite confirms the account's email (as does any first
-- confirmation, e.g. a signup at an invited address). This trigger then
-- files a claim on each unclaimed page invited at that email, and the #331
-- trigger above approves it through the approval core. Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION gallery_claim_invited_artist_on_confirm()
    RETURNS trigger
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    INSERT INTO gallery_artist_claims (artist_id, user_id)
      SELECT a.id, NEW.id FROM gallery_artists a
        JOIN gallery_artist_contacts c ON c.artist_id = a.id
        WHERE a.user_id IS NULL
          AND lower(btrim(c.invited_email)) = lower(btrim(NEW.email))
    ON CONFLICT DO NOTHING;
    RETURN NULL;
  EXCEPTION WHEN OTHERS THEN
    -- Never fail the confirmation: the artist can still use "Claim this profile".
    RAISE WARNING 'invited artist claim failed for %: %', NEW.id, SQLERRM;
    RETURN NULL;
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION gallery_claim_invited_artist_on_confirm() FROM public;
  REVOKE EXECUTE ON FUNCTION gallery_claim_invited_artist_on_confirm() FROM anon;
  REVOKE EXECUTE ON FUNCTION gallery_claim_invited_artist_on_confirm() FROM authenticated;

  DROP TRIGGER IF EXISTS gallery_claim_invited_artist_on_confirm ON auth.users;
  CREATE TRIGGER gallery_claim_invited_artist_on_confirm
    -- No column list: the WHEN clause alone gates it, however GoTrue words its UPDATE.
    AFTER UPDATE ON auth.users
    FOR EACH ROW
    WHEN (OLD.email_confirmed_at IS NULL AND NEW.email_confirmed_at IS NOT NULL)
    EXECUTE FUNCTION gallery_claim_invited_artist_on_confirm();
COMMIT;

-- ============================================
-- MIGRATION: Inviting an existing account's email claims the page at once (#340)
-- ============================================
-- An account that is already confirmed never confirms again, so the #338
-- trigger never fires for it. Saving the page's invited_email files the same
-- claim instead, and the #331 trigger approves it (or leaves it pending when
-- that account already owns an artist page). An unconfirmed account is left
-- to #338. Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION gallery_claim_invited_artist_on_save()
    RETURNS trigger
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    v_user UUID;
    v_claim UUID;
  BEGIN
    SELECT u.id INTO v_user FROM gallery_artists a, auth.users u
      WHERE a.id = NEW.artist_id AND a.user_id IS NULL
        AND u.email_confirmed_at IS NOT NULL
        AND lower(btrim(NEW.invited_email)) = lower(btrim(u.email));
    IF v_user IS NULL THEN
      RETURN NULL; -- no confirmed account at that email, or the page is already claimed
    END IF;

    INSERT INTO gallery_artist_claims (artist_id, user_id) VALUES (NEW.artist_id, v_user)
    ON CONFLICT DO NOTHING
    RETURNING id INTO v_claim;
    IF v_claim IS NULL THEN
      -- They already filed "Claim this artist page" by hand, so no new claim and
      -- no #331 trigger: approve that pending claim the same way.
      SELECT id INTO v_claim FROM gallery_artist_claims
        WHERE artist_id = NEW.artist_id AND user_id = v_user AND status = 'pending';
      BEGIN
        PERFORM approve_gallery_artist_claim_core(v_claim, NULL);
      EXCEPTION WHEN unique_violation THEN
        NULL; -- claimant already owns an artist: the claim waits for an admin
      END;
    END IF;
    RETURN NULL;
  EXCEPTION WHEN OTHERS THEN
    -- Never fail saving the page: the artist can still use "Claim this artist page".
    RAISE WARNING 'invited artist claim failed for artist %: %', NEW.artist_id, SQLERRM;
    RETURN NULL;
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION gallery_claim_invited_artist_on_save() FROM public;
  REVOKE EXECUTE ON FUNCTION gallery_claim_invited_artist_on_save() FROM anon;
  REVOKE EXECUTE ON FUNCTION gallery_claim_invited_artist_on_save() FROM authenticated;

  DROP TRIGGER IF EXISTS gallery_claim_invited_artist_on_save ON gallery_artist_contacts;
  CREATE TRIGGER gallery_claim_invited_artist_on_save
    AFTER INSERT OR UPDATE OF invited_email ON gallery_artist_contacts
    FOR EACH ROW
    WHEN (NEW.invited_email IS NOT NULL)
    EXECUTE FUNCTION gallery_claim_invited_artist_on_save();

  -- What the Add artist edge function tells the admin: 'linked' once the page
  -- is claimed, 'owns_another' when the invited account's own claim waits
  -- because it already owns a page, else NULL. Only the invitee's claim counts: a
  -- stranger's pending claim on the page says nothing about the invite.
  CREATE OR REPLACE FUNCTION gallery_invited_claim_outcome(p_artist_id UUID)
    RETURNS text
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
    SELECT CASE
      WHEN a.user_id IS NOT NULL THEN 'linked'
      WHEN EXISTS (
        SELECT 1 FROM gallery_artist_claims cl JOIN auth.users u ON u.id = cl.user_id
          WHERE cl.artist_id = a.id AND cl.status = 'pending'
            AND lower(btrim(u.email)) = lower(btrim(c.invited_email))
            AND EXISTS (SELECT 1 FROM gallery_artists o WHERE o.user_id = cl.user_id)
      ) THEN 'owns_another'
    END
    FROM gallery_artists a LEFT JOIN gallery_artist_contacts c ON c.artist_id = a.id
    WHERE a.id = p_artist_id;
  $$;

  -- Service role only (the edge function); it reads auth.users.
  REVOKE EXECUTE ON FUNCTION gallery_invited_claim_outcome(UUID) FROM public;
  REVOKE EXECUTE ON FUNCTION gallery_invited_claim_outcome(UUID) FROM anon;
  REVOKE EXECUTE ON FUNCTION gallery_invited_claim_outcome(UUID) FROM authenticated;
  GRANT EXECUTE ON FUNCTION gallery_invited_claim_outcome(UUID) TO service_role;
COMMIT;

-- ============================================
-- MIGRATION: Add to my page for an Artist's own unlinked uploads (#339)
-- ============================================
-- Credit matching leaves near-misses as Attributions. The Artist can attach
-- their own upload explicitly; the credit becomes the page name. Only the
-- uploader who owns an artist page can, enforced here rather than in the UI.
-- Errors: 42501 no artist page, or not the caller's upload.
-- Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION add_own_artwork_to_artist_page(p_artwork_id UUID)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    v_artist gallery_artists;
  BEGIN
    SELECT * INTO v_artist FROM gallery_artists WHERE user_id = auth.uid();
    IF NOT FOUND THEN
      RAISE EXCEPTION 'You have no artist page' USING ERRCODE = 'insufficient_privilege';
    END IF;
    UPDATE gallery_artworks SET artist_id = v_artist.id, artist_name = v_artist.name
      WHERE id = p_artwork_id AND uploader_id = auth.uid();
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Not your upload' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION add_own_artwork_to_artist_page(UUID) FROM public;
  REVOKE EXECUTE ON FUNCTION add_own_artwork_to_artist_page(UUID) FROM anon;
  GRANT EXECUTE ON FUNCTION add_own_artwork_to_artist_page(UUID) TO authenticated;
COMMIT;

-- ============================================
-- MIGRATION: Resubmit a rejected artwork through an RPC (#392)
-- ============================================
-- Replaces the "Owners resubmit rejected artworks" UPDATE policy, whose WITH
-- CHECK can't stop other fields (created_at) changing too. Only the review
-- fields move. The policy was dropped once this client was live (#393).
-- Errors: P0002 not the caller's rejected upload; 42501 already 10 pending (#437).
-- Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION resubmit_own_gallery_artwork(p_artwork_id UUID)
    RETURNS void
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    -- Same 10-pending cap as the upload INSERT policy (#437).
    IF (SELECT count(*) FROM gallery_artworks
          WHERE uploader_id = auth.uid() AND status = 'pending') >= 10 THEN
      RAISE EXCEPTION 'You already have 10 uploads waiting for review' USING ERRCODE = 'insufficient_privilege';
    END IF;
    UPDATE gallery_artworks
      SET status = 'pending', reject_reason = NULL, reviewed_at = NULL, reviewed_by = NULL
      WHERE id = p_artwork_id AND uploader_id = auth.uid() AND status = 'rejected';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'No rejected upload of yours to resubmit' USING ERRCODE = 'no_data_found';
    END IF;
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION resubmit_own_gallery_artwork(UUID) FROM public;
  REVOKE EXECUTE ON FUNCTION resubmit_own_gallery_artwork(UUID) FROM anon;
  GRANT EXECUTE ON FUNCTION resubmit_own_gallery_artwork(UUID) TO authenticated;
COMMIT;

-- ============================================
-- MIGRATION: Founders and the entitlement predicate
-- ============================================
-- Safe to deploy before the cutover: while app_config.payment_enforcement is
-- false, is_entitled() returns true for everyone and the policies are inert.
-- See docs/runbooks/enforcement-cutover.md.
BEGIN;
  CREATE TABLE IF NOT EXISTS founders (
    user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  ALTER TABLE founders ENABLE ROW LEVEL SECURITY;
  -- founders: RLS enabled, zero policies — service role and SECURITY DEFINER only.

  -- Printed 1-year codes (#574), here because is_entitled() reads them: its one
  -- definition is below, so no re-run can take a source of Membership out of it
  -- (tests/schema-rerun-entitlement.sql). Redeeming is in the #574 block.
  CREATE TABLE IF NOT EXISTS year_codes (
    code_hash TEXT PRIMARY KEY,
    batch TEXT NOT NULL,
    cancelled_at TIMESTAMPTZ,
    redeemed_at TIMESTAMPTZ,
    -- redeemed_at stays when the account is deleted, so a code cannot grant twice.
    redeemed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    ends_at TIMESTAMPTZ,
    CHECK ((redeemed_at IS NULL) = (ends_at IS NULL)),
    CHECK (redeemed_at IS NOT NULL OR redeemed_by IS NULL),
    CHECK (cancelled_at IS NULL OR redeemed_at IS NULL)
  );
  CREATE INDEX IF NOT EXISTS year_codes_redeemed_by ON year_codes (redeemed_by);
  ALTER TABLE year_codes ENABLE ROW LEVEL SECURITY;
  -- Zero policies, like backer_codes. The checkout function reads running years.
  GRANT SELECT ON year_codes TO service_role;

  CREATE OR REPLACE FUNCTION is_entitled()
    RETURNS BOOLEAN
    LANGUAGE SQL
    STABLE
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
    SELECT
      -- The enforcement flag is folded in, which is what makes the dark deploy safe.
      NOT COALESCE(
        (SELECT value = 'true'::jsonb FROM app_config WHERE key = 'payment_enforcement'),
        false)
      OR EXISTS (SELECT 1 FROM founders WHERE user_id = auth.uid())
      OR EXISTS (SELECT 1 FROM subscriptions
                  WHERE user_id = auth.uid()
                    AND status IN ('active', 'trialing', 'past_due', 'unpaid'))
      OR EXISTS (SELECT 1 FROM year_codes
                  WHERE redeemed_by = auth.uid() AND ends_at > now());
  $$;

  -- Both revokes are needed. Supabase's stock setup grants EXECUTE on public-
  -- schema functions to anon/authenticated/service_role DIRECTLY (and via ALTER
  -- DEFAULT PRIVILEGES, so new functions inherit it). REVOKE ... FROM public
  -- drops only the PUBLIC pseudo-role grant and leaves anon's direct grant
  -- intact, which left is_entitled() callable unauthenticated. Found in #225,
  -- fixed in #231.
  REVOKE EXECUTE ON FUNCTION is_entitled() FROM public;
  REVOKE EXECUTE ON FUNCTION is_entitled() FROM anon;
  GRANT EXECUTE ON FUNCTION is_entitled() TO authenticated;
COMMIT;

-- ============================================
-- MIGRATION: Gate INSERT on prisms and decks behind entitlement
-- ============================================
-- Gate adding, never access. INSERT only — not deck_cards (replace_deck_cards
-- is DELETE + INSERT, so gating it would block editing a deck you already
-- have), and not UPDATE, SELECT or DELETE on anything.
BEGIN;
  -- 25 cloud PRISMs: a runaway-cost ceiling, not an anti-sharing measure (#209).
  -- Counts the owner's OTHER prisms because an upsert of an existing prism is
  -- checked against this policy too; at the cap, saving a PRISM already in the
  -- cloud must still pass. ponytail: concurrent inserts can overshoot by a few,
  -- fine for a cost ceiling.
  DROP POLICY IF EXISTS "Users can create own prisms" ON prisms;
  CREATE POLICY "Users can create own prisms"
    ON prisms FOR INSERT
    WITH CHECK (
      auth.uid() = user_id
      AND is_entitled()
      AND (SELECT count(*) FROM prisms p
            WHERE p.user_id = auth.uid() AND p.id <> prisms.id) < 25
    );

  DROP POLICY IF EXISTS "Users can create decks in own prisms" ON decks;
  CREATE POLICY "Users can create decks in own prisms"
    ON decks FOR INSERT
    WITH CHECK (
      prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid())
      AND is_entitled()
    );
COMMIT;

-- ============================================
-- MIGRATION: Backer Membership claims (#240)
-- ============================================
-- Deploy before the auth client and before signups reopen. The allowlist is
-- consumed only at claim time; is_entitled() continues to read founders.
BEGIN;
  CREATE TABLE IF NOT EXISTS backer_allowlist (
    email TEXT PRIMARY KEY CHECK (email = lower(btrim(email)) AND email <> ''),
    claimed_at TIMESTAMPTZ,
    claimed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL
  );
  ALTER TABLE backer_allowlist ENABLE ROW LEVEL SECURITY;
  -- Zero policies: only service role and SECURITY DEFINER can access survey emails.
  -- Keep claimed_at when an account is deleted so an email cannot grant twice.

  CREATE OR REPLACE FUNCTION claim_backer_membership()
    RETURNS BOOLEAN
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    caller_id UUID := auth.uid();
  BEGIN
    -- UPDATE locks the matching row and rechecks claimed_at after any competing
    -- claim commits. Consuming the entry and granting Founder are one transaction.
    UPDATE backer_allowlist
    SET claimed_at = now(), claimed_by = caller_id
    WHERE email = (
      SELECT lower(btrim(u.email)) FROM auth.users u
      WHERE u.id = caller_id AND u.email_confirmed_at IS NOT NULL
    ) AND claimed_at IS NULL;

    IF NOT FOUND THEN RETURN false; END IF;

    INSERT INTO founders (user_id) VALUES (caller_id)
    ON CONFLICT (user_id) DO NOTHING;
    RETURN true;
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION claim_backer_membership() FROM public;
  REVOKE EXECUTE ON FUNCTION claim_backer_membership() FROM anon;
  GRANT EXECUTE ON FUNCTION claim_backer_membership() TO authenticated;
COMMIT;

-- ============================================
-- MIGRATION: app_logs retention (#214)
-- ============================================
-- app_logs had no retention policy and no cap. Unlike PRISM data it grows with
-- usage rather than with the number of accounts, which makes it the table most
-- likely to reach the plan's storage limit first.
--
-- Thirty days. Its rows are funnel events and unhandled-error reports whose
-- debugging value decays within days; thirty still covers a bug reported a few
-- weeks after the fact, and nothing in here is a business record that has to be
-- kept. Subscription and entitlement history live in `subscriptions`,
-- `processed_stripe_events` and `founders`, none of which this touches.
--
-- Deleting is safe in both directions. Nothing in the client reads app_logs
-- back — `logToSupabase` in js/modules/supabase-client.js only ever writes — and
-- the "Users can view own logs" SELECT policy showed a user their own rows and
-- nothing else, so a pruned row is not missing from anyone's screen.
BEGIN;
  CREATE OR REPLACE FUNCTION prune_app_logs(p_retain_days INTEGER DEFAULT 30)
    RETURNS INTEGER
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    v_deleted INTEGER;
  BEGIN
    IF p_retain_days IS NULL OR p_retain_days < 1 THEN
      RAISE EXCEPTION 'p_retain_days must be at least 1, got %', p_retain_days;
    END IF;

    DELETE FROM app_logs
      WHERE created_at < now() - make_interval(days => p_retain_days);
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN v_deleted;
  END;
  $$;

  -- SECURITY DEFINER with a mass DELETE in it. No client ever calls this: the
  -- scheduler below runs as the owner, and both revokes are needed for the
  -- reason recorded on is_entitled() — Supabase grants public-schema functions
  -- to anon and authenticated directly, so revoking from public alone leaves
  -- those grants intact (#231).
  REVOKE EXECUTE ON FUNCTION prune_app_logs(INTEGER) FROM public;
  REVOKE EXECUTE ON FUNCTION prune_app_logs(INTEGER) FROM anon;
  REVOKE EXECUTE ON FUNCTION prune_app_logs(INTEGER) FROM authenticated;
COMMIT;

-- Schedule it nightly. Guarded rather than assumed: pg_cron is available on
-- Supabase but not on a bare Postgres, and this file must stay runnable on a
-- disposable project. If the extension is missing the prune function is still
-- created and the notice says what is left to do, so the deploy does not fail.
-- Idempotent: an existing job is unscheduled before rescheduling, so re-running
-- this file cannot leave two jobs pruning the same table.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'pg_cron') THEN
    RAISE NOTICE 'pg_cron unavailable: prune_app_logs() was created but is not scheduled. Run it daily by other means.';
    RETURN;
  END IF;

  EXECUTE 'CREATE EXTENSION IF NOT EXISTS pg_cron';

  IF EXISTS (SELECT 1 FROM cron.job WHERE jobname = 'prune-app-logs') THEN
    PERFORM cron.unschedule('prune-app-logs');
  END IF;

  -- 04:17 UTC: off the hour, so it does not pile onto every other cron job in
  -- the world that runs at midnight or on the hour.
  PERFORM cron.schedule('prune-app-logs', '17 4 * * *', 'SELECT public.prune_app_logs();');
END $$;

-- ============================================
-- MIGRATION: Swap Queue (#364)
-- ============================================
-- One row per Planned swap. Deploy before the client that selects it: the
-- PRISM load embeds planned_swaps, so a missing table fails every cloud read.
-- Merged by id on updated_at in the client, never with the prism row; the
-- client supplies updated_at (no trigger, see the trigger migration above).
-- Owner-only through the prism, like decks. INSERT gated on entitlement (the
-- queue is an Extra); UPDATE/DELETE/SELECT are not, so a Lapse leaves the rows
-- where they are and they come back on rejoining.
BEGIN;
  CREATE TABLE IF NOT EXISTS planned_swaps (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    prism_id UUID REFERENCES prisms(id) ON DELETE CASCADE NOT NULL,
    deck_id UUID REFERENCES decks(id) ON DELETE CASCADE NOT NULL,
    incoming TEXT NOT NULL,
    outgoing TEXT,
    copies INTEGER NOT NULL DEFAULT 1 CHECK (copies >= 1),
    note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE INDEX IF NOT EXISTS idx_planned_swaps_prism ON planned_swaps(prism_id);
  CREATE INDEX IF NOT EXISTS idx_planned_swaps_deck ON planned_swaps(deck_id);

  ALTER TABLE planned_swaps ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON planned_swaps FROM anon;

  DROP POLICY IF EXISTS "Users can view planned swaps in own prisms" ON planned_swaps;
  CREATE POLICY "Users can view planned swaps in own prisms"
    ON planned_swaps FOR SELECT
    USING (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()));

  DROP POLICY IF EXISTS "Users can create planned swaps in own prisms" ON planned_swaps;
  CREATE POLICY "Users can create planned swaps in own prisms"
    ON planned_swaps FOR INSERT
    WITH CHECK (
      prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid())
      AND deck_id IN (SELECT id FROM decks WHERE prism_id = planned_swaps.prism_id)
      AND is_entitled()
    );

  DROP POLICY IF EXISTS "Users can update planned swaps in own prisms" ON planned_swaps;
  CREATE POLICY "Users can update planned swaps in own prisms"
    ON planned_swaps FOR UPDATE
    USING (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()))
    WITH CHECK (
      prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid())
      AND deck_id IN (SELECT id FROM decks WHERE prism_id = planned_swaps.prism_id)
    );

  DROP POLICY IF EXISTS "Users can delete planned swaps in own prisms" ON planned_swaps;
  CREATE POLICY "Users can delete planned swaps in own prisms"
    ON planned_swaps FOR DELETE
    USING (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()));
COMMIT;

-- ============================================
-- MIGRATION: Commission relay claims the send before emailing (#391)
-- ============================================
-- The /api/commission edge function calls this with the service role before it
-- emails. It holds a per-requester lock so two racing sends run one at a time,
-- checks both limits (3 per requester, 1 per requester per Artist, rolling
-- 24 hours), then records the send. Returns the new ledger row's id, or null
-- when a limit is hit. On a Resend failure the edge function deletes the row.
-- The limits live here and nowhere else. Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION claim_gallery_commission_send(p_user_id UUID, p_artist_id UUID, p_artwork_id UUID DEFAULT NULL)
    RETURNS uuid
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    v_id UUID;
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('gallery_commission_send:' || p_user_id::text, 0));
    IF EXISTS (
      SELECT 1 FROM gallery_commission_sends
        WHERE user_id = p_user_id AND created_at >= now() - interval '24 hours'
        HAVING count(*) >= 3 OR bool_or(artist_id = p_artist_id)
    ) THEN
      RETURN NULL;
    END IF;
    INSERT INTO gallery_commission_sends (user_id, artist_id, artwork_id)
      VALUES (p_user_id, p_artist_id, p_artwork_id)
      RETURNING id INTO v_id;
    RETURN v_id;
  END;
  $$;

  -- Service role only (the edge function): the caller names the requester.
  REVOKE EXECUTE ON FUNCTION claim_gallery_commission_send(UUID, UUID, UUID) FROM public;
  REVOKE EXECUTE ON FUNCTION claim_gallery_commission_send(UUID, UUID, UUID) FROM anon;
  REVOKE EXECUTE ON FUNCTION claim_gallery_commission_send(UUID, UUID, UUID) FROM authenticated;
  GRANT EXECUTE ON FUNCTION claim_gallery_commission_send(UUID, UUID, UUID) TO service_role;
COMMIT;

-- ============================================
-- MIGRATION: https-only artist links on every write (#394)
-- ============================================
-- update_own_gallery_artist and the admin-create edge function already refuse
-- non-https URLs, but an admin Edit is a direct UPDATE under the admin policy.
-- The CHECK binds every path (23514); the RPC calls the same helper for its messages.
-- Before the first run on a live database, list the rows that would fail it and fix them:
--   SELECT id, name, avatar_url, links FROM gallery_artists
--   WHERE NOT gallery_artist_urls_https(avatar_url, links);
-- (Create the function below first.) Tests: tests/gallery-artists.sql.
BEGIN;
  -- A blank or null avatar is allowed; links must be an array and every href https://.
  CREATE OR REPLACE FUNCTION gallery_artist_urls_https(p_avatar_url TEXT, p_links JSONB)
    RETURNS boolean
    LANGUAGE sql
    IMMUTABLE
    SET search_path = public, pg_temp
  AS $$
    SELECT coalesce(nullif(btrim(coalesce(p_avatar_url, '')), '') ~* '^https://', true)
      -- CASE, not AND: jsonb_array_elements raises on a non-array, and AND has no evaluation order.
      AND CASE WHEN jsonb_typeof(coalesce(p_links, '[]'::jsonb)) <> 'array' THEN false
               ELSE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(p_links, '[]'::jsonb)) l
                                WHERE coalesce(l->>'href', '') !~* '^https://') END
  $$;

  ALTER TABLE gallery_artists DROP CONSTRAINT IF EXISTS gallery_artists_urls_https;
  ALTER TABLE gallery_artists ADD CONSTRAINT gallery_artists_urls_https
    CHECK (gallery_artist_urls_https(avatar_url, links));
COMMIT;

-- ============================================
-- MIGRATION: site-wide duplicates saved (home page counter)
-- ============================================
-- Per card name, the copies every synced PRISM no longer needs: a card in N
-- logical decks needs its largest deck's copies, not the sum. A split group is
-- one logical deck (its variants share copies), so it counts its largest
-- variant. Basic lands are left out. Only synced PRISMs are in the database,
-- so local-only collections are not counted. Aggregates only; no user, PRISM
-- or deck is named. Service role only: /api/prism-savings prices the result.
-- The page is public and members write their own rows, so a deck counts at most
-- 100 copies of a card and a PRISM saves at most 1,000: one account can't set the
-- totals with a few huge or negative rows.
-- Tests: tests/site-card-savings.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION site_card_savings()
    RETURNS TABLE (card_name TEXT, saved_copies BIGINT)
    LANGUAGE sql
    STABLE
    SET search_path = public, pg_temp
  AS $$
    WITH per_deck AS (  -- separate-sleeve rows of one card are summed first
      SELECT d.prism_id, coalesce(d.split_group_id, d.id) AS logical_id, c.card_name, least(sum(greatest(c.quantity, 0)), 100) AS qty
      FROM deck_cards c JOIN decks d ON d.id = c.deck_id
      WHERE NOT c.is_basic_land
      GROUP BY d.prism_id, d.id, c.card_name
    ), per_logical AS (
      SELECT prism_id, logical_id, card_name, max(qty) AS qty
      FROM per_deck GROUP BY prism_id, logical_id, card_name
    ), per_prism AS (
      SELECT card_name, least(sum(qty) - max(qty), 1000) AS saved
      FROM per_logical GROUP BY prism_id, card_name
    )
    SELECT card_name, sum(saved)::bigint
    FROM per_prism GROUP BY card_name HAVING sum(saved) > 0
  $$;

  REVOKE EXECUTE ON FUNCTION site_card_savings() FROM public;
  REVOKE EXECUTE ON FUNCTION site_card_savings() FROM anon;
  REVOKE EXECUTE ON FUNCTION site_card_savings() FROM authenticated;
  GRANT EXECUTE ON FUNCTION site_card_savings() TO service_role;
COMMIT;

-- ============================================
-- MIGRATION: deck counts for the public stats page (#515)
-- ============================================
-- One row of totals across every synced PRISM. A split group is one logical
-- deck. The multi_deck_* pair covers only PRISMs with two or more logical
-- decks: the page's averages skip the rest. Service role only.
-- Tests: tests/site-card-savings.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION site_deck_stats()
    RETURNS TABLE (total_decks BIGINT, multi_deck_prisms BIGINT, multi_deck_decks BIGINT)
    LANGUAGE sql
    STABLE
    SET search_path = public, pg_temp
  AS $$
    WITH per_prism AS (
      SELECT count(DISTINCT coalesce(split_group_id, id)) AS n FROM decks GROUP BY prism_id
    )
    SELECT coalesce(sum(n), 0)::bigint,
           count(*) FILTER (WHERE n >= 2),
           coalesce(sum(n) FILTER (WHERE n >= 2), 0)::bigint
    FROM per_prism
  $$;

  REVOKE EXECUTE ON FUNCTION site_deck_stats() FROM public;
  REVOKE EXECUTE ON FUNCTION site_deck_stats() FROM anon;
  REVOKE EXECUTE ON FUNCTION site_deck_stats() FROM authenticated;
  GRANT EXECUTE ON FUNCTION site_deck_stats() TO service_role;
COMMIT;

-- ============================================
-- MIGRATION: Gallery artwork text length limits (#437)
-- ============================================
-- title 120, description 2000, artist_name 80, original_card_name 200 on every
-- new write (upload, owner-edit RPC, admin edit). A trigger, not a CHECK: a
-- CHECK re-tests the whole row on every UPDATE, so an older over-length row
-- would refuse likes and download counts. Only text a write changes is checked.
-- Errors: 23514. Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION gallery_artworks_check_text_lengths()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    -- On INSERT, OLD is NULL, so every non-null field counts as changed.
    IF (char_length(NEW.title) > 120 AND NEW.title IS DISTINCT FROM OLD.title)
       OR (char_length(NEW.description) > 2000 AND NEW.description IS DISTINCT FROM OLD.description)
       OR (char_length(NEW.artist_name) > 80 AND NEW.artist_name IS DISTINCT FROM OLD.artist_name)
       OR (char_length(NEW.original_card_name) > 200 AND NEW.original_card_name IS DISTINCT FROM OLD.original_card_name) THEN
      RAISE EXCEPTION 'Gallery artwork text is too long' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END;
  $$;

  DROP TRIGGER IF EXISTS gallery_artworks_text_lengths ON gallery_artworks;
  CREATE TRIGGER gallery_artworks_text_lengths
    BEFORE INSERT OR UPDATE OF title, description, artist_name, original_card_name ON gallery_artworks
    FOR EACH ROW EXECUTE FUNCTION gallery_artworks_check_text_lengths();
COMMIT;

-- ============================================
-- MIGRATION: Gallery pending-upload cap (#437)
-- ============================================
-- At most 10 pending artworks per uploader; each one emails every admin.
-- Approved and rejected rows don't count. A row-level BEFORE trigger, not the
-- INSERT policy: it sees the rows the same statement already inserted, so a
-- multi-row INSERT past the cap fails and rolls back whole. The resubmit RPC
-- checks the same cap. shortcut: two concurrent transactions can still
-- overshoot by a few; fine for a review-email ceiling, add a lock if it matters.
-- Errors: 42501 (the client shows the cap message). Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION gallery_artworks_check_pending_cap()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    IF NEW.status = 'pending' AND (
      SELECT count(*) FROM gallery_artworks a
      WHERE a.uploader_id = NEW.uploader_id AND a.status = 'pending'
    ) >= 10 THEN
      RAISE EXCEPTION 'Already 10 uploads waiting for review' USING ERRCODE = 'insufficient_privilege';
    END IF;
    RETURN NEW;
  END;
  $$;

  DROP TRIGGER IF EXISTS gallery_artworks_pending_cap ON gallery_artworks;
  CREATE TRIGGER gallery_artworks_pending_cap
    BEFORE INSERT ON gallery_artworks
    FOR EACH ROW EXECUTE FUNCTION gallery_artworks_check_pending_cap();
COMMIT;

-- ============================================
-- MIGRATION: Add deck_cards.is_sideboard (#29)
-- ============================================
-- A Constructed deck's Sideboard card: it shares the deck box, so it gets the
-- deck's mark; the flag only keeps the main/side split for the decklist text
-- and export. Rides the deck row, so it merges with the deck, like sleeve.
-- replace_deck_cards writes it. Schema-first: PRISM_SELECT reads the column.
-- Safe to re-run (IF NOT EXISTS).
BEGIN;
  ALTER TABLE deck_cards
    ADD COLUMN IF NOT EXISTS is_sideboard BOOLEAN DEFAULT false;
COMMIT;

-- ============================================
-- MIGRATION: one counted download per account per artwork (#441)
-- ============================================
-- increment_gallery_download used to add one on every call, so any signed-in
-- user could inflate downloads_count (the downloads sort). The first call by an
-- account records (user, artwork) here and counts; repeats succeed and change
-- nothing. Private: RLS on, no policies; only the SECURITY DEFINER RPC touches
-- it. Existing counts are left as they are. Tests: tests/gallery-artists.sql.
BEGIN;
  CREATE TABLE IF NOT EXISTS gallery_downloads (
    user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE,
    artwork_id UUID REFERENCES gallery_artworks(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ DEFAULT now(),
    PRIMARY KEY (user_id, artwork_id)
  );
  CREATE INDEX IF NOT EXISTS idx_gallery_downloads_artwork ON gallery_downloads(artwork_id);
  ALTER TABLE gallery_downloads ENABLE ROW LEVEL SECURITY;

  -- Login-gated (authenticated only).
  CREATE OR REPLACE FUNCTION increment_gallery_download(p_artwork_id UUID)
  RETURNS void
  LANGUAGE sql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    WITH first_time AS (
      INSERT INTO gallery_downloads (user_id, artwork_id)
      SELECT auth.uid(), id FROM gallery_artworks
      WHERE id = p_artwork_id AND status = 'approved'
        AND (type <> 'alter' OR downloads_enabled) -- display-only Alters never count (#342)
      ON CONFLICT DO NOTHING
      RETURNING artwork_id
    )
    UPDATE gallery_artworks SET downloads_count = downloads_count + 1
    WHERE id IN (SELECT artwork_id FROM first_time);
  $$;

  -- Supabase grants anon directly, so revoking from public alone leaves it callable (#231, #357).
  REVOKE EXECUTE ON FUNCTION increment_gallery_download(UUID) FROM public;
  REVOKE EXECUTE ON FUNCTION increment_gallery_download(UUID) FROM anon;
  GRANT EXECUTE ON FUNCTION increment_gallery_download(UUID) TO authenticated;
COMMIT;

-- ============================================
-- MIGRATION: Token pack choices (#412)
-- ============================================
-- One row per (prism, kind, Token type, deck): a hand-added token for one
-- deck ('added', included false = unticked), one side of a double-sided
-- pairing ('paired'), or a hide ('hidden'); deck_id is '' off 'added'.
-- oracle_id is Scryfall's. Deploy before the client that selects it: the
-- PRISM load embeds token_choices, so a missing table fails every cloud read.
-- The client merges rows by (kind, oracle_id, deck_id) on updated_at, newer
-- wins, and only upserts: undoing a choice writes a newer row (included false,
-- NULL paired_with, hidden false), so no row is deleted except by the PRISM's
-- cascade. deck_id is TEXT with no foreign key on purpose: a row for a deck
-- deleted elsewhere must still save, and the client ignores it. The client
-- supplies updated_at (no trigger, see above). Owner-only through the prism,
-- like planned_swaps. The Token pack is free, so INSERT has no is_entitled()
-- gate. Tests: tests/token-choices.sql.
BEGIN;
  CREATE TABLE IF NOT EXISTS token_choices (
    prism_id UUID REFERENCES prisms(id) ON DELETE CASCADE NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('added', 'paired', 'hidden')),
    oracle_id TEXT NOT NULL CHECK (length(oracle_id) BETWEEN 1 AND 64),
    deck_id TEXT NOT NULL DEFAULT '' CHECK (length(deck_id) <= 64 AND (kind = 'added') = (deck_id <> '')),
    name TEXT CHECK (length(name) <= 200),
    included BOOLEAN,
    paired_with TEXT CHECK (length(paired_with) <= 64),
    hidden BOOLEAN,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (prism_id, kind, oracle_id, deck_id)
  );

  ALTER TABLE token_choices ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON token_choices FROM anon;

  DROP POLICY IF EXISTS "Users can view token choices in own prisms" ON token_choices;
  CREATE POLICY "Users can view token choices in own prisms"
    ON token_choices FOR SELECT
    USING (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()));

  DROP POLICY IF EXISTS "Users can create token choices in own prisms" ON token_choices;
  CREATE POLICY "Users can create token choices in own prisms"
    ON token_choices FOR INSERT
    WITH CHECK (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()));

  DROP POLICY IF EXISTS "Users can update token choices in own prisms" ON token_choices;
  CREATE POLICY "Users can update token choices in own prisms"
    ON token_choices FOR UPDATE
    USING (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()))
    WITH CHECK (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()));

  DROP POLICY IF EXISTS "Users can delete token choices in own prisms" ON token_choices;
  CREATE POLICY "Users can delete token choices in own prisms"
    ON token_choices FOR DELETE
    USING (prism_id IN (SELECT id FROM prisms WHERE user_id = auth.uid()));
COMMIT;

-- ============================================
-- MIGRATION: Add prisms.mark_times (#500)
-- ============================================
-- When each marked_cards key was last marked or un-marked, as { key: ISO time }:
-- a key in marked_cards was marked then, a key not in it was un-marked then.
-- The client merges marks per key, newer time wins, so an un-mark reaches a
-- device that still holds the mark and a re-mark beats an older un-mark. Not
-- pruned: an un-mark must outlive every stale copy that still holds the mark.
-- Deploy before the client that selects it: PRISM_SELECT reads the column, so
-- a missing column fails every cloud read. Safe to re-run (IF NOT EXISTS).
BEGIN;
  ALTER TABLE prisms
    ADD COLUMN IF NOT EXISTS mark_times JSONB NOT NULL DEFAULT '{}'::jsonb;
COMMIT;

-- ============================================
-- MIGRATION: Add prisms.name_updated_at (#506)
-- ============================================
-- When the PRISM was last renamed. The client merges the name on this time,
-- not on whole-PRISM updated_at, which every mark bumps, so a later mark on
-- another device no longer reverts a rename. NULL on existing rows: the merge
-- keeps the old whole-PRISM rule until one side renames.
-- Deploy before the client that selects it: PRISM_SELECT reads the column, so
-- a missing column fails every cloud read. Safe to re-run (IF NOT EXISTS).
BEGIN;
  ALTER TABLE prisms
    ADD COLUMN IF NOT EXISTS name_updated_at TIMESTAMPTZ DEFAULT NULL;
COMMIT;

-- ============================================
-- MIGRATION: Add prisms proxy columns (#547)
-- ============================================
-- proxies: { normalized card name: proxy copies } across the PRISM, never on
-- deck rows. proxy_times: { name: ISO time } of each count's last change; the
-- client merges counts per name, newer time wins, like mark_times. The raw
-- count is kept; the client caps it at the copies the PRISM needs. Both must be
-- objects, and each count whole copies, at least 1 (no entry is 0), or every
-- client's read of the PRISM breaks (the backup import keeps the same).
-- use_proxies: the PRISM menu's Proxies toggle, merged on its own
-- use_proxies_updated_at, not updated_at, which every mark bumps (like
-- use_dedicated_commander_copies). Off and NULL on existing rows.
-- Deploy before the client that selects them: PRISM_SELECT reads the columns,
-- so a missing column fails every cloud read. Safe to re-run (IF NOT EXISTS).
-- prisms_merge_proxies runs the client's per-name merge again on every write
-- of the counts, against the row as it is then: a device whose merge read the
-- row before another device saved it can't drop or roll back that device's
-- counts. Ties go to the write, like the client's ties to local.
BEGIN;
  ALTER TABLE prisms
    ADD COLUMN IF NOT EXISTS proxies JSONB NOT NULL DEFAULT '{}'::jsonb
      CHECK (jsonb_typeof(proxies) = 'object'
        AND NOT jsonb_path_exists(proxies, 'strict $.* ? (@.type() != "number" || @ < 1 || @.floor() != @)')),
    ADD COLUMN IF NOT EXISTS proxy_times JSONB NOT NULL DEFAULT '{}'::jsonb
      CHECK (jsonb_typeof(proxy_times) = 'object'),
    ADD COLUMN IF NOT EXISTS use_proxies BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS use_proxies_updated_at TIMESTAMPTZ DEFAULT NULL;

  CREATE OR REPLACE FUNCTION prisms_merge_proxies()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    -- Not objects: leave the row for the CHECKs to refuse.
    IF jsonb_typeof(NEW.proxies) <> 'object' OR jsonb_typeof(NEW.proxy_times) <> 'object' THEN
      RETURN NEW;
    END IF;
    -- Per name, the stored side wins only with a newer time (no time is oldest).
    WITH names AS (
      SELECT name, COALESCE((OLD.proxy_times->>name)::timestamptz, '-infinity')
                 > COALESCE((NEW.proxy_times->>name)::timestamptz, '-infinity') AS stored_wins
      FROM jsonb_object_keys(OLD.proxies || NEW.proxies || OLD.proxy_times || NEW.proxy_times) AS name
    ), kept AS (
      SELECT name,
        CASE WHEN stored_wins THEN OLD.proxies->name ELSE NEW.proxies->name END AS copies,
        CASE WHEN stored_wins THEN OLD.proxy_times->name ELSE NEW.proxy_times->name END AS changed_at
      FROM names
    )
    SELECT COALESCE(jsonb_object_agg(name, copies) FILTER (WHERE copies IS NOT NULL), '{}'),
           COALESCE(jsonb_object_agg(name, changed_at) FILTER (WHERE changed_at IS NOT NULL), '{}')
    INTO NEW.proxies, NEW.proxy_times
    FROM kept;
    RETURN NEW;
  END;
  $$;

  DROP TRIGGER IF EXISTS prisms_merge_proxies ON prisms;
  CREATE TRIGGER prisms_merge_proxies
    BEFORE UPDATE OF proxies, proxy_times ON prisms
    FOR EACH ROW EXECUTE FUNCTION prisms_merge_proxies();
COMMIT;

-- ============================================
-- MIGRATION: Add prisms Land plan columns (#625)
-- ============================================
-- land_plans: { normalized basic land name: [groups] }, the player's own split
-- of that land; no entry is the suggested split. land_plan_times:
-- { name: ISO time } of each plan's last change, going back to the suggested
-- split included; the client merges plans per land, newer time wins, like
-- proxies. The client cleans each group on read (cleanLandPlans).
-- Deploy before the client that selects them: PRISM_SELECT reads the columns,
-- so a missing column fails every cloud read. Safe to re-run (IF NOT EXISTS).
-- prisms_merge_land_plans runs the client's per-land merge again on every write,
-- as prisms_merge_proxies does for proxy counts.
BEGIN;
  ALTER TABLE prisms
    ADD COLUMN IF NOT EXISTS land_plans JSONB NOT NULL DEFAULT '{}'::jsonb
      CHECK (jsonb_typeof(land_plans) = 'object'
        AND NOT jsonb_path_exists(land_plans, 'strict $.* ? (@.type() != "array")')),
    ADD COLUMN IF NOT EXISTS land_plan_times JSONB NOT NULL DEFAULT '{}'::jsonb
      CHECK (jsonb_typeof(land_plan_times) = 'object');

  CREATE OR REPLACE FUNCTION prisms_merge_land_plans()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    -- Not objects: leave the row for the CHECKs to refuse.
    IF jsonb_typeof(NEW.land_plans) <> 'object' OR jsonb_typeof(NEW.land_plan_times) <> 'object' THEN
      RETURN NEW;
    END IF;
    -- Per land, the stored side wins only with a newer time (no time is oldest).
    WITH names AS (
      SELECT name, COALESCE((OLD.land_plan_times->>name)::timestamptz, '-infinity')
                 > COALESCE((NEW.land_plan_times->>name)::timestamptz, '-infinity') AS stored_wins
      FROM jsonb_object_keys(OLD.land_plans || NEW.land_plans || OLD.land_plan_times || NEW.land_plan_times) AS name
    ), kept AS (
      SELECT name,
        CASE WHEN stored_wins THEN OLD.land_plans->name ELSE NEW.land_plans->name END AS plan,
        CASE WHEN stored_wins THEN OLD.land_plan_times->name ELSE NEW.land_plan_times->name END AS changed_at
      FROM names
    )
    SELECT COALESCE(jsonb_object_agg(name, plan) FILTER (WHERE plan IS NOT NULL), '{}'),
           COALESCE(jsonb_object_agg(name, changed_at) FILTER (WHERE changed_at IS NOT NULL), '{}')
    INTO NEW.land_plans, NEW.land_plan_times
    FROM kept;
    RETURN NEW;
  END;
  $$;

  DROP TRIGGER IF EXISTS prisms_merge_land_plans ON prisms;
  CREATE TRIGGER prisms_merge_land_plans
    BEFORE UPDATE OF land_plans, land_plan_times ON prisms
    FOR EACH ROW EXECUTE FUNCTION prisms_merge_land_plans();
COMMIT;

-- ============================================
-- MIGRATION: Add prisms Pool marks toggle (#548)
-- ============================================
-- use_pool_marks: the PRISM menu's Pool marks toggle, merged on its own
-- use_pool_marks_updated_at, not updated_at, which every mark bumps (like
-- use_proxies). Off and NULL on existing rows. The Pool mark's Done ticks are
-- marked_cards keys (`pool:` + card name or batch key) and its Marks to Clear rows ride
-- removed_cards, so they need no column.
-- Deploy before the client that selects them: PRISM_SELECT reads the columns,
-- so a missing column fails every cloud read. Safe to re-run (IF NOT EXISTS).
BEGIN;
  ALTER TABLE prisms
    ADD COLUMN IF NOT EXISTS use_pool_marks BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS use_pool_marks_updated_at TIMESTAMPTZ DEFAULT NULL;
COMMIT;

-- ============================================
-- MIGRATION: Add prisms proxy mark option (#549)
-- ============================================
-- use_proxy_marks: "Also paint the proxy mark", nested under Proxies in the
-- PRISM menu, merged on its own use_proxy_marks_updated_at like use_pool_marks.
-- Off and NULL on existing rows. Its Done ticks are marked_cards keys
-- (`proxy:` + card name + `|` + marks painted) and its Marks to Clear rows
-- ride removed_cards, so they need no column.
-- Deploy before the client that selects them: PRISM_SELECT reads the columns,
-- so a missing column fails every cloud read. Safe to re-run (IF NOT EXISTS).
BEGIN;
  ALTER TABLE prisms
    ADD COLUMN IF NOT EXISTS use_proxy_marks BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS use_proxy_marks_updated_at TIMESTAMPTZ DEFAULT NULL;
COMMIT;

-- ============================================
-- MIGRATION: Discord account lookup for the ops bot (#556)
-- ============================================
-- Discord sign-in and Connect Discord keep the Discord user id in
-- auth.identities (provider 'discord', provider_id), so no column of ours holds
-- it. The ops bot asks which PRISM account a Discord user belongs to; NULL
-- when none is linked. Service role only: a client could map any Discord user
-- to an account id. Safe to re-run (CREATE OR REPLACE).
BEGIN;
  CREATE OR REPLACE FUNCTION user_for_discord(discord_id TEXT)
    RETURNS UUID
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
    SELECT user_id FROM auth.identities
    WHERE provider = 'discord' AND provider_id = discord_id;
  $$;

  REVOKE EXECUTE ON FUNCTION user_for_discord(TEXT) FROM public;
  REVOKE EXECUTE ON FUNCTION user_for_discord(TEXT) FROM anon;
  REVOKE EXECUTE ON FUNCTION user_for_discord(TEXT) FROM authenticated;
  GRANT EXECUTE ON FUNCTION user_for_discord(TEXT) TO service_role;
COMMIT;

-- ============================================
-- MIGRATION: Team ops page (#557)
-- ============================================
-- ops.html, team-only: commitments and ideas (ops_items), their comments and
-- date-move events (ops_comments), vendor and creator records (contacts) and
-- their communication log (contact_notes). Private business data: every table
-- is readable and writable only when is_team() is true, and anon holds no
-- privilege. Add a member with
--   INSERT INTO team_members (user_id, name) VALUES ('<auth.users uuid>', '<first name>');
-- The Discord bot (#558) writes as the service role, which bypasses RLS.
-- "Waits on" for a task that waits on another task is worked out when reading,
-- never stored; ops_items_guard refuses a cycle. Tests: tests/ops.sql.
-- Safe to re-run.
BEGIN;
  CREATE TABLE IF NOT EXISTS team_members (
    user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE OR REPLACE FUNCTION is_team()
  RETURNS BOOLEAN
  LANGUAGE sql
  STABLE
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
    SELECT EXISTS (SELECT 1 FROM team_members WHERE user_id = auth.uid());
  $$;
  REVOKE EXECUTE ON FUNCTION is_team() FROM public;
  REVOKE EXECUTE ON FUNCTION is_team() FROM anon;
  GRANT EXECUTE ON FUNCTION is_team() TO authenticated;

  -- The team reads its own roster (names for owners and authors); rows are added by hand.
  ALTER TABLE team_members ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON team_members FROM anon;
  DROP POLICY IF EXISTS "Team reads the team" ON team_members;
  CREATE POLICY "Team reads the team" ON team_members FOR SELECT USING (is_team());

  CREATE TABLE IF NOT EXISTS contacts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    kind TEXT NOT NULL CHECK (kind IN ('vendor', 'creator')),
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 200),
    contact_person TEXT CHECK (length(contact_person) <= 200),
    email TEXT CHECK (length(email) <= 320),
    phone TEXT CHECK (length(phone) <= 60),
    website TEXT CHECK (length(website) <= 2000),
    product_links TEXT CHECK (length(product_links) <= 4000),
    -- vendor
    quote TEXT CHECK (length(quote) <= 2000),
    moq TEXT CHECK (length(moq) <= 200),
    lead_time TEXT CHECK (length(lead_time) <= 200),
    payment_terms TEXT CHECK (length(payment_terms) <= 2000),
    -- creator
    handle TEXT CHECK (length(handle) <= 200),
    platform TEXT CHECK (length(platform) <= 200),
    affiliate TEXT CHECK (length(affiliate) <= 2000),
    kit_sent DATE,
    content_links TEXT CHECK (length(content_links) <= 4000),
    payout_owed NUMERIC(10, 2) CHECK (payout_owed >= 0),
    payout_paid NUMERIC(10, 2) CHECK (payout_paid >= 0),
    created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL DEFAULT auth.uid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  CREATE TABLE IF NOT EXISTS ops_items (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    kind TEXT NOT NULL CHECK (kind IN ('task', 'idea')),
    -- An idea's tag: Merch, Cons or Other.
    topic TEXT NOT NULL DEFAULT 'other' CHECK (topic IN ('merch', 'cons', 'other')),
    title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
    notes TEXT CHECK (length(notes) <= 8000),
    owner UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    due DATE,
    -- One or the other: something outside the team, or another task.
    waits_on TEXT CHECK (length(waits_on) <= 200),
    waits_on_item UUID REFERENCES ops_items(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'done', 'dropped')),
    done_at TIMESTAMPTZ,
    contact UUID REFERENCES contacts(id) ON DELETE SET NULL,
    source TEXT NOT NULL DEFAULT 'site' CHECK (source IN ('site', 'discord')),
    source_link TEXT CHECK (length(source_link) <= 2000),
    created_by UUID REFERENCES auth.users(id) ON DELETE SET NULL DEFAULT auth.uid(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (waits_on IS NULL OR waits_on_item IS NULL),
    CHECK (waits_on_item IS DISTINCT FROM id)
  );
  CREATE INDEX IF NOT EXISTS ops_items_waits_on_item ON ops_items (waits_on_item);
  -- Why the due date moved: set with the update that moves it, turned into an
  -- event comment by ops_items_guard and never kept on the row.
  ALTER TABLE ops_items ADD COLUMN IF NOT EXISTS due_reason TEXT CHECK (length(due_reason) <= 200);
  -- A commitment has an owner and a due date; an idea needs neither.
  ALTER TABLE ops_items DROP CONSTRAINT IF EXISTS ops_items_task_has_owner_and_due;
  ALTER TABLE ops_items ADD CONSTRAINT ops_items_task_has_owner_and_due
    CHECK (kind <> 'task' OR (owner IS NOT NULL AND due IS NOT NULL));

  CREATE TABLE IF NOT EXISTS ops_comments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    item UUID NOT NULL REFERENCES ops_items(id) ON DELETE CASCADE,
    author UUID REFERENCES auth.users(id) ON DELETE SET NULL DEFAULT auth.uid(),
    type TEXT NOT NULL DEFAULT 'comment' CHECK (type IN ('comment', 'event')),
    body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
    link TEXT CHECK (length(link) <= 2000),
    source TEXT NOT NULL DEFAULT 'site' CHECK (source IN ('site', 'discord')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS ops_comments_item ON ops_comments (item);

  CREATE TABLE IF NOT EXISTS contact_notes (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    contact UUID NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
    author UUID REFERENCES auth.users(id) ON DELETE SET NULL DEFAULT auth.uid(),
    body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
    link TEXT CHECK (length(link) <= 2000),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS contact_notes_contact ON contact_notes (contact);

  -- Stamps updated_at and done_at (the board's Done this week), writes the
  -- event line when a commitment's due date moves (in the same statement, from
  -- the date the update replaces), and refuses a waits-on cycle (A waits on B,
  -- B waits on A) however long. Invoker: the caller already reads every item.
  CREATE OR REPLACE FUNCTION ops_items_guard()
  RETURNS TRIGGER
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
  AS $$
  BEGIN
    NEW.updated_at := now();
    IF NEW.status = 'done' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'done') THEN
      NEW.done_at := now();
    ELSIF NEW.status <> 'done' THEN
      NEW.done_at := NULL;
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.kind = 'task' AND NEW.kind = 'task' AND NEW.due IS DISTINCT FROM OLD.due THEN
      INSERT INTO ops_comments (item, type, body) VALUES (NEW.id, 'event',
        'Moved the due date from ' || to_char(OLD.due, 'Mon FMDD') || ' to ' || to_char(NEW.due, 'Mon FMDD') || '.'
        || coalesce(' Reason: ' || nullif(btrim(NEW.due_reason), ''), ''));
    END IF;
    NEW.due_reason := NULL;
    IF NEW.waits_on_item IS NOT NULL AND (TG_OP = 'INSERT' OR NEW.waits_on_item IS DISTINCT FROM OLD.waits_on_item) THEN
      -- One waits-on write at a time, so two concurrent edits can't each pass the check and close a cycle.
      PERFORM pg_advisory_xact_lock(hashtext('ops_items_waits_on'));
    END IF;
    IF NEW.waits_on_item IS NOT NULL AND EXISTS (
      WITH RECURSIVE chain(id) AS (
        SELECT NEW.waits_on_item
        UNION
        SELECT i.waits_on_item FROM ops_items i JOIN chain c ON i.id = c.id
        WHERE i.waits_on_item IS NOT NULL
      )
      SELECT 1 FROM chain WHERE id = NEW.id
    ) THEN
      RAISE EXCEPTION 'ops item % would wait on itself', NEW.id USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END;
  $$;
  DROP TRIGGER IF EXISTS ops_items_guard ON ops_items;
  CREATE TRIGGER ops_items_guard BEFORE INSERT OR UPDATE ON ops_items
    FOR EACH ROW EXECUTE FUNCTION ops_items_guard();

  CREATE OR REPLACE FUNCTION ops_touch_updated_at()
  RETURNS TRIGGER
  LANGUAGE plpgsql
  SET search_path = public, pg_temp
  AS $$
  BEGIN
    NEW.updated_at := now();
    RETURN NEW;
  END;
  $$;
  DROP TRIGGER IF EXISTS contacts_touch ON contacts;
  CREATE TRIGGER contacts_touch BEFORE UPDATE ON contacts
    FOR EACH ROW EXECUTE FUNCTION ops_touch_updated_at();
  DROP TRIGGER IF EXISTS ops_comments_touch ON ops_comments;
  CREATE TRIGGER ops_comments_touch BEFORE UPDATE ON ops_comments
    FOR EACH ROW EXECUTE FUNCTION ops_touch_updated_at();

  ALTER TABLE contacts ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ops_items ENABLE ROW LEVEL SECURITY;
  ALTER TABLE ops_comments ENABLE ROW LEVEL SECURITY;
  ALTER TABLE contact_notes ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON contacts, ops_items, ops_comments, contact_notes FROM anon;

  DROP POLICY IF EXISTS "Team only" ON contacts;
  CREATE POLICY "Team only" ON contacts FOR ALL USING (is_team()) WITH CHECK (is_team());
  DROP POLICY IF EXISTS "Team only" ON ops_items;
  CREATE POLICY "Team only" ON ops_items FOR ALL USING (is_team()) WITH CHECK (is_team());

  -- Comments and notes: the team reads and adds; each author edits or deletes only their own.
  DROP POLICY IF EXISTS "Team reads comments" ON ops_comments;
  CREATE POLICY "Team reads comments" ON ops_comments FOR SELECT USING (is_team());
  DROP POLICY IF EXISTS "Team adds own comments" ON ops_comments;
  CREATE POLICY "Team adds own comments" ON ops_comments FOR INSERT
    WITH CHECK (is_team() AND author = auth.uid() AND source = 'site');
  -- No UPDATE policy: WITH CHECK can't compare OLD with NEW, so it would let
  -- an author change type, source or item. Edits go through edit_own_ops_comment.
  DROP POLICY IF EXISTS "Authors edit own comments" ON ops_comments;
  DROP POLICY IF EXISTS "Authors delete own comments" ON ops_comments;
  CREATE POLICY "Authors delete own comments" ON ops_comments FOR DELETE
    USING (is_team() AND author = auth.uid());

  DROP POLICY IF EXISTS "Team reads notes" ON contact_notes;
  CREATE POLICY "Team reads notes" ON contact_notes FOR SELECT USING (is_team());
  DROP POLICY IF EXISTS "Team adds own notes" ON contact_notes;
  CREATE POLICY "Team adds own notes" ON contact_notes FOR INSERT
    WITH CHECK (is_team() AND author = auth.uid());
  DROP POLICY IF EXISTS "Authors edit own notes" ON contact_notes;
  DROP POLICY IF EXISTS "Authors delete own notes" ON contact_notes;
  CREATE POLICY "Authors delete own notes" ON contact_notes FOR DELETE
    USING (is_team() AND author = auth.uid());

  -- An author rewrites the body of their own comment, nothing else. Events
  -- (date moves) are history and can't be edited. P0002 when no such comment.
  CREATE OR REPLACE FUNCTION edit_own_ops_comment(p_id UUID, p_body TEXT)
  RETURNS VOID
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
  BEGIN
    UPDATE ops_comments SET body = p_body
    WHERE id = p_id AND author = auth.uid() AND type = 'comment' AND is_team();
    IF NOT FOUND THEN
      RAISE EXCEPTION 'no comment of yours to edit' USING ERRCODE = 'P0002';
    END IF;
  END;
  $$;
  REVOKE EXECUTE ON FUNCTION edit_own_ops_comment(UUID, TEXT) FROM public;
  REVOKE EXECUTE ON FUNCTION edit_own_ops_comment(UUID, TEXT) FROM anon;
  GRANT EXECUTE ON FUNCTION edit_own_ops_comment(UUID, TEXT) TO authenticated;
COMMIT;
-- ============================================
-- MIGRATION: Backer claim codes
-- ============================================
-- The backer survey never asked for a PRISM email, so the email match above
-- only works for a backer who signs up with their Kickstarter email. Claim
-- codes are the other way in, redeemed on any signed-in account (a different
-- email, or a gift). A backer can hold several codes (seats), one Founder grant
-- each, for tiers that include more than one lifetime Membership. Seat 1 is the
-- backer's own and is tied to their allowlist email: the email match and the
-- seat 1 code consume each other, so it grants once either way. Only the
-- SHA-256 of a code is stored. Rows are loaded with scripts/backer-codes.mjs
-- (runbook: enforcement-cutover.md). Safe to re-run.
BEGIN;
  CREATE TABLE IF NOT EXISTS backer_codes (
    code_hash TEXT PRIMARY KEY,
    backer_number INTEGER NOT NULL,
    seat INTEGER NOT NULL CHECK (seat >= 1),
    email TEXT REFERENCES backer_allowlist(email),
    claimed_at TIMESTAMPTZ,
    claimed_by UUID REFERENCES auth.users(id) ON DELETE SET NULL,
    UNIQUE (backer_number, seat),
    CHECK ((seat = 1) = (email IS NOT NULL))
  );
  ALTER TABLE backer_codes ENABLE ROW LEVEL SECURITY;
  -- Zero policies, like backer_allowlist.

  -- Failed redemptions per account, for the rate limit. Zero policies.
  CREATE TABLE IF NOT EXISTS backer_code_attempts (
    user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
    attempted_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS backer_code_attempts_user_time
    ON backer_code_attempts (user_id, attempted_at);
  ALTER TABLE backer_code_attempts ENABLE ROW LEVEL SECURITY;

  -- Same as #240, plus: an email claim also uses up that backer's seat 1 code,
  -- and an existing Founder leaves both unused so the seat can be gifted (as
  -- redeem_backer_code's already_founder does). Lock order everywhere is
  -- allowlist row, then code row.
  CREATE OR REPLACE FUNCTION claim_backer_membership()
    RETURNS BOOLEAN
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    caller_id UUID := auth.uid();
    claimed_email TEXT;
  BEGIN
    -- Same per-account lock as redeem_backer_code, so the two paths can't each
    -- pass the Founder check and spend two seats on one account.
    PERFORM pg_advisory_xact_lock(hashtextextended('backer_claim:' || caller_id::text, 0));
    IF EXISTS (SELECT 1 FROM founders WHERE user_id = caller_id) THEN RETURN false; END IF;

    UPDATE backer_allowlist
    SET claimed_at = now(), claimed_by = caller_id
    WHERE email = (
      SELECT lower(btrim(u.email)) FROM auth.users u
      WHERE u.id = caller_id AND u.email_confirmed_at IS NOT NULL
    ) AND claimed_at IS NULL
    RETURNING email INTO claimed_email;

    IF NOT FOUND THEN RETURN false; END IF;

    UPDATE backer_codes SET claimed_at = now(), claimed_by = caller_id
    WHERE email = claimed_email AND claimed_at IS NULL;
    INSERT INTO founders (user_id) VALUES (caller_id)
    ON CONFLICT (user_id) DO NOTHING;
    RETURN true;
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION claim_backer_membership() FROM public;
  REVOKE EXECUTE ON FUNCTION claim_backer_membership() FROM anon;
  GRANT EXECUTE ON FUNCTION claim_backer_membership() TO authenticated;

  -- Returns 'claimed', 'yours' (this account already holds the seat),
  -- 'already_founder' (code left unused, so it can be gifted), 'used',
  -- 'invalid' or 'rate_limited'. Must match normalizeClaimCode in
  -- scripts/backer-codes.mjs: drop separators and the PRISM prefix, read O as 0
  -- and I or L as 1.
  CREATE OR REPLACE FUNCTION redeem_backer_code(p_code TEXT)
    RETURNS TEXT
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    caller_id UUID := auth.uid();
    body TEXT := regexp_replace(upper(coalesce(p_code, '')), '[^0-9A-Z]', '', 'g');
    hashed TEXT;
    seat_email TEXT;
    seat_claimed TIMESTAMPTZ;
    seat_holder UUID;
  BEGIN
    IF caller_id IS NULL THEN RAISE EXCEPTION 'sign in first' USING ERRCODE = '42501'; END IF;
    IF body LIKE 'PRISM%' THEN body := substr(body, 6); END IF;
    body := translate(body, 'OIL', '011');

    -- 10 wrong codes an hour per account. A code is 40 random bits, so this
    -- only has to stop a script, not a patient guesser. The lock (shared with
    -- claim_backer_membership) stops parallel calls from all reading the count
    -- before any of them inserts, and from both paths granting one account.
    PERFORM pg_advisory_xact_lock(hashtextextended('backer_claim:' || caller_id::text, 0));
    IF (SELECT count(*) FROM backer_code_attempts
        WHERE user_id = caller_id AND attempted_at > now() - interval '1 hour') >= 10 THEN
      RETURN 'rate_limited';
    END IF;

    hashed := encode(sha256(convert_to(body, 'UTF8')), 'hex');
    -- Seat 1 also counts as spent when its allowlist row is, in case a load
    -- raced an email claim and left the code row unmarked.
    SELECT c.email, coalesce(c.claimed_at, a.claimed_at), coalesce(c.claimed_by, a.claimed_by)
      INTO seat_email, seat_claimed, seat_holder
    FROM backer_codes c LEFT JOIN backer_allowlist a ON a.email = c.email
    WHERE c.code_hash = hashed;
    IF NOT FOUND THEN
      DELETE FROM backer_code_attempts
      WHERE user_id = caller_id AND attempted_at < now() - interval '1 day';
      INSERT INTO backer_code_attempts (user_id) VALUES (caller_id);
      RETURN 'invalid';
    END IF;

    -- After the lookup, so already_founder only ever names a real, unused code.
    -- 'yours': the email match already put this seat on this account.
    IF seat_claimed IS NOT NULL THEN
      RETURN CASE WHEN seat_holder = caller_id THEN 'yours' ELSE 'used' END;
    END IF;
    IF EXISTS (SELECT 1 FROM founders WHERE user_id = caller_id) THEN
      RETURN 'already_founder';
    END IF;

    -- Seat 1: take the allowlist row first (same lock order as the email claim).
    IF seat_email IS NOT NULL THEN
      UPDATE backer_allowlist SET claimed_at = now(), claimed_by = caller_id
      WHERE email = seat_email AND claimed_at IS NULL;
      IF NOT FOUND THEN RETURN 'used'; END IF;
    END IF;

    UPDATE backer_codes SET claimed_at = now(), claimed_by = caller_id
    WHERE code_hash = hashed AND claimed_at IS NULL;
    IF NOT FOUND THEN
      -- Only reachable for seats 2+; seat 1 was settled by the allowlist lock.
      IF seat_email IS NOT NULL THEN RAISE EXCEPTION 'seat 1 code and allowlist disagree'; END IF;
      RETURN 'used';
    END IF;

    INSERT INTO founders (user_id) VALUES (caller_id) ON CONFLICT (user_id) DO NOTHING;
    RETURN 'claimed';
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION redeem_backer_code(TEXT) FROM public;
  REVOKE EXECUTE ON FUNCTION redeem_backer_code(TEXT) FROM anon;
  GRANT EXECUTE ON FUNCTION redeem_backer_code(TEXT) TO authenticated;
COMMIT;

-- ============================================
-- MIGRATION: Delete a user's app_logs with the account
-- ============================================
-- Account deletion promises the logs go (privacy.html), and some carry the
-- email. The edge function deletes them before the auth user, but a tab still
-- signed in could write one after that; SET NULL kept it, unlinked. Cascade
-- takes it with the user. Undo: re-add with ON DELETE SET NULL.
BEGIN;
  ALTER TABLE app_logs
    DROP CONSTRAINT IF EXISTS app_logs_user_id_fkey,
    ADD CONSTRAINT app_logs_user_id_fkey
      FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;
COMMIT;

-- ============================================
-- MIGRATION: Membership panel on the ops page (#580)
-- ============================================
-- billing_interval ('month' or 'year', Stripe's price.recurring.interval) is
-- written by the webhook, so the panel can split monthly from yearly: the
-- price ids live only in Netlify env. Rows written before this column fill in
-- at their next subscription event, or by hand from the two price ids.
-- The panel's counts, ops_membership_counts(), are in the #574 block below.
-- Safe to re-run.
BEGIN;
  ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS billing_interval TEXT;
COMMIT;

-- ============================================
-- MIGRATION: Discord Founder role (#207)
-- ============================================
-- The Discord ids of Founders who linked Discord, for the scheduled
-- founder-roles function (netlify/functions/founder-roles.mts), which gives
-- each the Founder role on the server. Ids only, no emails. Service role only:
-- a client could list who is a Founder. Test: tests/founder-discord.sql.
-- Safe to re-run (CREATE OR REPLACE).
BEGIN;
  CREATE OR REPLACE FUNCTION founder_discord_ids()
    RETURNS TABLE (discord_id TEXT)
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
    SELECT i.provider_id FROM founders f
    JOIN auth.identities i ON i.user_id = f.user_id AND i.provider = 'discord';
  $$;

  REVOKE EXECUTE ON FUNCTION founder_discord_ids() FROM public;
  REVOKE EXECUTE ON FUNCTION founder_discord_ids() FROM anon;
  REVOKE EXECUTE ON FUNCTION founder_discord_ids() FROM authenticated;
  GRANT EXECUTE ON FUNCTION founder_discord_ids() TO service_role;
COMMIT;

-- ============================================
-- MIGRATION: Printed 1-year Membership codes (#574)
-- ============================================
-- One year of Membership from redemption, on any signed-in account. Nothing is
-- billed, so Stripe has no part in it and subscriptions, which the webhook owns,
-- is never written here. The grant is the code's own row: redeemed_by and
-- ends_at. When it ends, is_entitled() turns false: an ordinary Lapse. Unused
-- codes never expire; a batch's unused codes are cancelled by hand (runbook:
-- enforcement-cutover.md). Only the SHA-256 of a code is stored, loaded with
-- scripts/year-codes.mjs. A code has 12 characters after PRISM and a lifetime
-- code 8, so the two can never be the same.
-- The year_codes table and is_entitled() are in the "Founders and the
-- entitlement predicate" block above: run that one first, or this one fails.
-- Tests: tests/year-codes.sql, tests/year-codes-parallel.sql. Safe to re-run.
BEGIN;
  -- When the caller's running year ends, for the profile. NULL without one, and
  -- for a Founder, whose Membership does not end.
  CREATE OR REPLACE FUNCTION year_membership_ends_at()
    RETURNS TIMESTAMPTZ
    LANGUAGE sql
    STABLE
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
    SELECT max(ends_at) FROM year_codes
    WHERE redeemed_by = auth.uid() AND ends_at > now()
      AND NOT EXISTS (SELECT 1 FROM founders WHERE user_id = auth.uid());
  $$;
  REVOKE EXECUTE ON FUNCTION year_membership_ends_at() FROM public;
  REVOKE EXECUTE ON FUNCTION year_membership_ends_at() FROM anon;
  GRANT EXECUTE ON FUNCTION year_membership_ends_at() TO authenticated;

  -- Returns 'claimed', 'yours' (this account redeemed it before), 'used',
  -- 'cancelled', 'invalid', 'rate_limited', or a refusal that leaves the code
  -- unused: 'already_founder', 'already_member' (paying) or 'already_running'
  -- (another 1-year code). Reads a code, locks the account and limits wrong
  -- tries exactly as redeem_backer_code does; the two share the lock and the
  -- attempts, so change them together.
  CREATE OR REPLACE FUNCTION redeem_year_code(p_code TEXT)
    RETURNS TEXT
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    caller_id UUID := auth.uid();
    body TEXT := regexp_replace(upper(coalesce(p_code, '')), '[^0-9A-Z]', '', 'g');
    code year_codes%ROWTYPE;
  BEGIN
    IF caller_id IS NULL THEN RAISE EXCEPTION 'sign in first' USING ERRCODE = '42501'; END IF;
    IF body LIKE 'PRISM%' THEN body := substr(body, 6); END IF;
    body := translate(body, 'OIL', '011');

    PERFORM pg_advisory_xact_lock(hashtextextended('backer_claim:' || caller_id::text, 0));
    IF (SELECT count(*) FROM backer_code_attempts
        WHERE user_id = caller_id AND attempted_at > now() - interval '1 hour') >= 10 THEN
      RETURN 'rate_limited';
    END IF;

    -- The row lock makes a second account, or a batch being cancelled, wait and
    -- then see what this call wrote.
    SELECT * INTO code FROM year_codes
    WHERE code_hash = encode(sha256(convert_to(body, 'UTF8')), 'hex') FOR UPDATE;
    IF NOT FOUND THEN
      DELETE FROM backer_code_attempts
      WHERE user_id = caller_id AND attempted_at < now() - interval '1 day';
      INSERT INTO backer_code_attempts (user_id) VALUES (caller_id);
      RETURN 'invalid';
    END IF;

    -- Spent and cancelled first, so a refusal only ever names a code that can be given away.
    IF code.redeemed_at IS NOT NULL THEN
      RETURN CASE WHEN code.redeemed_by = caller_id THEN 'yours' ELSE 'used' END;
    END IF;
    IF code.cancelled_at IS NOT NULL THEN RETURN 'cancelled'; END IF;
    IF EXISTS (SELECT 1 FROM founders WHERE user_id = caller_id) THEN
      RETURN 'already_founder';
    END IF;
    IF EXISTS (SELECT 1 FROM subscriptions WHERE user_id = caller_id
                AND status IN ('active', 'trialing', 'past_due', 'unpaid')) THEN
      RETURN 'already_member';
    END IF;
    IF EXISTS (SELECT 1 FROM year_codes WHERE redeemed_by = caller_id AND ends_at > now()) THEN
      RETURN 'already_running';
    END IF;

    UPDATE year_codes
    SET redeemed_at = now(), redeemed_by = caller_id, ends_at = now() + interval '1 year'
    WHERE code_hash = code.code_hash;
    RETURN 'claimed';
  END;
  $$;
  REVOKE EXECUTE ON FUNCTION redeem_year_code(TEXT) FROM public;
  REVOKE EXECUTE ON FUNCTION redeem_year_code(TEXT) FROM anon;
  GRANT EXECUTE ON FUNCTION redeem_year_code(TEXT) TO authenticated;

  -- The ops page's Membership panel (#580): counts only, never an email or a
  -- per-account row, and raises unless is_team(). Tests: tests/ops.sql.
  CREATE OR REPLACE FUNCTION ops_membership_counts()
  RETURNS JSONB
  LANGUAGE plpgsql
  STABLE
  SECURITY DEFINER
  SET search_path = public, pg_temp
  AS $$
  DECLARE
    result JSONB;
  BEGIN
    IF NOT is_team() THEN
      RAISE EXCEPTION 'team only' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- The entitled statuses, and what counts as a running year, are
    -- is_entitled()'s; keep them in step.
    WITH entitled AS (
      SELECT user_id, cancel_at_period_end, current_period_end FROM subscriptions
      WHERE status IN ('active', 'trialing', 'past_due', 'unpaid')
    ), years AS (
      SELECT DISTINCT redeemed_by AS user_id FROM year_codes
      WHERE redeemed_by IS NOT NULL AND ends_at > now()
    ), members AS (
      SELECT f.user_id IS NOT NULL AS founder, e.user_id IS NOT NULL AS subscribed
      FROM founders f FULL JOIN entitled e USING (user_id) FULL JOIN years y USING (user_id)
    ), by_status AS (
      SELECT status,
             count(*) FILTER (WHERE billing_interval = 'month') AS monthly,
             count(*) FILTER (WHERE billing_interval = 'year') AS yearly,
             count(*) FILTER (WHERE billing_interval IS DISTINCT FROM 'month'
                                AND billing_interval IS DISTINCT FROM 'year') AS other
      FROM subscriptions GROUP BY status
    )
    SELECT jsonb_build_object(
      'members', (SELECT jsonb_build_object(
          'founders_only', count(*) FILTER (WHERE founder AND NOT subscribed),
          'subscription_only', count(*) FILTER (WHERE subscribed AND NOT founder),
          'both', count(*) FILTER (WHERE founder AND subscribed),
          'year_code_only', count(*) FILTER (WHERE NOT founder AND NOT subscribed),
          'total', count(*)) FROM members),
      'subscriptions', COALESCE((SELECT jsonb_agg(jsonb_build_object(
          'status', status, 'monthly', monthly, 'yearly', yearly, 'other', other) ORDER BY status)
        FROM by_status), '[]'::jsonb),
      'backer_seats', (SELECT jsonb_build_object('claimed', count(claimed_at), 'total', count(*)) FROM backer_codes),
      'backer_emails', (SELECT jsonb_build_object('claimed', count(claimed_at), 'total', count(*)) FROM backer_allowlist),
      'attention', jsonb_build_object(
        -- A Founder already has Membership for life, so a renewing subscription charges them for nothing.
        'founders_renewing', (SELECT count(*) FROM entitled e JOIN founders f USING (user_id)
                              WHERE NOT e.cancel_at_period_end),
        -- Past its period end yet still entitled: the webhook may have missed an event.
        'stale_periods', (SELECT count(*) FROM entitled WHERE current_period_end < now()))
    ) INTO result;
    RETURN result;
  END;
  $$;
  REVOKE EXECUTE ON FUNCTION ops_membership_counts() FROM public;
  REVOKE EXECUTE ON FUNCTION ops_membership_counts() FROM anon;
  GRANT EXECUTE ON FUNCTION ops_membership_counts() TO authenticated;
COMMIT;

-- ============================================
-- MIGRATION: Deck history (#495)
-- ============================================
-- One row per save that changed a deck's cards: changes is a list of lines
-- like "+1 Sol Ring", kind says what the save was. id and changed_at are the
-- client's. A row never changes, so there is no UPDATE policy: the client adds
-- the rows the cloud lacks (ON CONFLICT DO NOTHING) and deletes the ones past
-- the deck's latest 100. Rows go with their deck. Keyed by deck first, which
-- also serves the per-deck read. Owner-only through the deck, like deck_cards;
-- history is free, so INSERT has no is_entitled() gate (the client pauses its
-- writes on a Lapse). The client reads it in a query of its own, not in
-- PRISM_SELECT: without this table decks sync as usual and history stays on
-- each device until it exists. The deploy schema check does not cover it.
-- Tests: tests/deck-history.sql.
BEGIN;
  CREATE TABLE IF NOT EXISTS deck_history (
    deck_id UUID REFERENCES decks(id) ON DELETE CASCADE NOT NULL,
    id UUID NOT NULL,
    changed_at TIMESTAMPTZ NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('added', 'edit', 'import', 'swap')),
    changes JSONB NOT NULL CHECK (jsonb_typeof(changes) = 'array'),
    PRIMARY KEY (deck_id, id)
  );

  ALTER TABLE deck_history ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON deck_history FROM anon;

  DROP POLICY IF EXISTS "Users can view history of own decks" ON deck_history;
  CREATE POLICY "Users can view history of own decks"
    ON deck_history FOR SELECT
    USING (deck_id IN (SELECT d.id FROM decks d JOIN prisms p ON d.prism_id = p.id WHERE p.user_id = auth.uid()));

  DROP POLICY IF EXISTS "Users can add history to own decks" ON deck_history;
  CREATE POLICY "Users can add history to own decks"
    ON deck_history FOR INSERT
    WITH CHECK (deck_id IN (SELECT d.id FROM decks d JOIN prisms p ON d.prism_id = p.id WHERE p.user_id = auth.uid()));

  DROP POLICY IF EXISTS "Users can delete history of own decks" ON deck_history;
  CREATE POLICY "Users can delete history of own decks"
    ON deck_history FOR DELETE
    USING (deck_id IN (SELECT d.id FROM decks d JOIN prisms p ON d.prism_id = p.id WHERE p.user_id = auth.uid()));
COMMIT;

-- ============================================
-- MIGRATION: Surplus list (#514)
-- ============================================
-- Cards a player owns outside their decks: one row per card and account, beside
-- `prisms`, not under one. card_key is the client's normalized card name.
-- quantity 0 is a removed card, kept so the removal reaches every device, which
-- is why there is no DELETE policy (rows go with the account). updated_at is
-- the client's time of the change: surplus_cards_keep_newest runs the client's
-- merge again, so a device that has not read a newer change can't undo it.
-- INSERT is gated on is_entitled(), which an upsert's updates pass through too;
-- reading never is. The client reads it in a query of its own, not in
-- PRISM_SELECT: without this table PRISMs sync as usual and the list stays on
-- each device until it exists. The deploy schema check does not cover it.
-- Tests: tests/surplus-cards.sql.
BEGIN;
  CREATE TABLE IF NOT EXISTS surplus_cards (
    user_id UUID REFERENCES auth.users(id) ON DELETE CASCADE NOT NULL,
    card_key TEXT NOT NULL CHECK (char_length(card_key) BETWEEN 1 AND 400), -- lowercasing can lengthen a name
    name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
    quantity INTEGER NOT NULL CHECK (quantity BETWEEN 0 AND 9999),
    updated_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (user_id, card_key)
  );

  ALTER TABLE surplus_cards ENABLE ROW LEVEL SECURITY;
  REVOKE ALL ON surplus_cards FROM anon;

  DROP POLICY IF EXISTS "Users can view own surplus list" ON surplus_cards;
  CREATE POLICY "Users can view own surplus list"
    ON surplus_cards FOR SELECT
    USING (user_id = (SELECT auth.uid()));

  DROP POLICY IF EXISTS "Members can add to own surplus list" ON surplus_cards;
  CREATE POLICY "Members can add to own surplus list"
    ON surplus_cards FOR INSERT
    WITH CHECK (user_id = (SELECT auth.uid()) AND (SELECT is_entitled()));

  DROP POLICY IF EXISTS "Users can update own surplus list" ON surplus_cards;
  CREATE POLICY "Users can update own surplus list"
    ON surplus_cards FOR UPDATE
    USING (user_id = (SELECT auth.uid()))
    WITH CHECK (user_id = (SELECT auth.uid()));

  CREATE OR REPLACE FUNCTION surplus_cards_keep_newest()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    IF NEW.updated_at < OLD.updated_at THEN
      RETURN NULL; -- leaves the row as it is
    END IF;
    RETURN NEW;
  END;
  $$;

  DROP TRIGGER IF EXISTS surplus_cards_keep_newest ON surplus_cards;
  CREATE TRIGGER surplus_cards_keep_newest
    BEFORE UPDATE ON surplus_cards
    FOR EACH ROW EXECUTE FUNCTION surplus_cards_keep_newest();
COMMIT;

-- ============================================
-- MIGRATION: A password set before the address was confirmed is dropped
-- ============================================
-- Anyone can sign up with someone else's address. Supabase Auth keeps that first
-- password when the owner signs up again, accepts an invite or resets, so the
-- stranger could sign in to the owner's account, with its backer Membership or
-- artist page. The first confirmation therefore clears it, and the page the
-- mailed link opens asks for a password (askAboutLanding in auth.js).
-- Run it only once that client is live: an older one never asks, and a new user
-- would have to reset their password to sign in again.
-- confirmation_sent_at: an account made already confirmed (Discord, the admin
-- API, or "Confirm email" switched off) got no such link, so it keeps its password.
-- Tests: tests/unproven-password.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION drop_unproven_password()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    NEW.encrypted_password := '';
    RETURN NEW;
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION drop_unproven_password() FROM public;
  REVOKE EXECUTE ON FUNCTION drop_unproven_password() FROM anon;
  REVOKE EXECUTE ON FUNCTION drop_unproven_password() FROM authenticated;

  DROP TRIGGER IF EXISTS drop_unproven_password ON auth.users;
  CREATE TRIGGER drop_unproven_password
    BEFORE UPDATE ON auth.users
    FOR EACH ROW
    WHEN (OLD.email_confirmed_at IS NULL AND NEW.email_confirmed_at IS NOT NULL
          AND NEW.confirmation_sent_at IS NOT NULL)
    EXECUTE FUNCTION drop_unproven_password();
COMMIT;

-- ============================================
-- MIGRATION: One canonical image path per artwork
-- ============================================
-- The storage DELETE policy (#433) compares image_path with the file's name, and
-- pages use it as a URL. A path such as '<uid>/x.png?a' shows x.png but matches no
-- file, and two rows on one path let deleting one free the other's file: either
-- way unreviewed art could replace an approved image. So a path has exactly the
-- form gallery.js writes, and belongs to one row.
-- Both statements refuse to run while a live row breaks the rule. List those first:
--   SELECT id, status, image_path FROM gallery_artworks a
--   WHERE image_path !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(png|jpg|webp)$'
--      OR EXISTS (SELECT 1 FROM gallery_artworks b WHERE b.image_path = a.image_path AND b.id <> a.id);
-- Tests: tests/gallery-artists.sql.
BEGIN;
  ALTER TABLE gallery_artworks DROP CONSTRAINT IF EXISTS gallery_artworks_image_path_canonical;
  ALTER TABLE gallery_artworks ADD CONSTRAINT gallery_artworks_image_path_canonical
    CHECK (image_path ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\.(png|jpg|webp)$');
  CREATE UNIQUE INDEX IF NOT EXISTS gallery_artworks_image_path_key ON gallery_artworks (image_path);
COMMIT;

-- ============================================
-- MIGRATION: Review emails have a per-account limit
-- ============================================
-- The pending-upload cap (#437) frees a slot when an upload is withdrawn, so
-- upload, notify, withdraw in a loop emailed every admin without end. The
-- /api/gallery-notify edge function now claims each notice here with the service
-- role: at most 10 per account in a rolling 24 hours, under a per-account lock.
-- Past that the item still waits in the queue, just without an email. Returns
-- false at the limit or when the item was already notified. The limit lives here
-- and nowhere else. The user id outlives the item, not the account.
-- Tests: tests/gallery-artists.sql.
BEGIN;
  ALTER TABLE gallery_review_notices
    ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES auth.users(id) ON DELETE SET NULL;
  CREATE INDEX IF NOT EXISTS gallery_review_notices_user_recent
    ON gallery_review_notices (user_id, sent_at DESC);

  CREATE OR REPLACE FUNCTION claim_gallery_review_notice(p_user_id UUID, p_kind TEXT, p_item_id UUID)
    RETURNS boolean
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    PERFORM pg_advisory_xact_lock(hashtextextended('gallery_review_notice:' || p_user_id::text, 0));
    IF (SELECT count(*) FROM gallery_review_notices
        WHERE user_id = p_user_id AND sent_at >= now() - interval '24 hours') >= 10 THEN
      RETURN false;
    END IF;
    INSERT INTO gallery_review_notices (kind, item_id, user_id)
      VALUES (p_kind, p_item_id, p_user_id)
      ON CONFLICT DO NOTHING;
    RETURN FOUND;
  END;
  $$;

  -- Service role only (the edge function): the caller names the user.
  REVOKE EXECUTE ON FUNCTION claim_gallery_review_notice(UUID, TEXT, UUID) FROM public;
  REVOKE EXECUTE ON FUNCTION claim_gallery_review_notice(UUID, TEXT, UUID) FROM anon;
  REVOKE EXECUTE ON FUNCTION claim_gallery_review_notice(UUID, TEXT, UUID) FROM authenticated;
  GRANT EXECUTE ON FUNCTION claim_gallery_review_notice(UUID, TEXT, UUID) TO service_role;
COMMIT;

-- ============================================
-- MIGRATION: The server dates uploads and logs, and limits logs
-- ============================================
-- gallery_artworks: an admin's approval matches created_at (asReviewed in
-- gallery.js), so a row deleted and inserted again under the same id is not the
-- one reviewed. A chosen date also pinned an upload to the top of Newest.
-- app_logs: any account can insert, so a row is cut to size and an account's
-- rows past 1,000 in 24 hours are dropped without an error (the busiest had about
-- 100). A chosen date also kept a row past the nightly prune.
-- Only rows a client writes: the SQL editor and the service role set their own.
-- shortcut: concurrent inserts can overshoot the 1,000 by a few, add a lock if it matters.
-- Tests: tests/app-logs-retention.sql, tests/gallery-artists.sql.
BEGIN;
  CREATE INDEX IF NOT EXISTS idx_app_logs_user_created ON app_logs (user_id, created_at DESC);

  CREATE OR REPLACE FUNCTION gallery_artworks_stamp_created_at()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    IF current_user IN ('anon', 'authenticated') THEN
      NEW.created_at := now();
    END IF;
    RETURN NEW;
  END;
  $$;

  DROP TRIGGER IF EXISTS gallery_artworks_stamp_created_at ON gallery_artworks;
  CREATE TRIGGER gallery_artworks_stamp_created_at
    BEFORE INSERT ON gallery_artworks
    FOR EACH ROW EXECUTE FUNCTION gallery_artworks_stamp_created_at();

  CREATE OR REPLACE FUNCTION app_logs_limit()
    RETURNS trigger
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    IF current_user NOT IN ('anon', 'authenticated') THEN
      RETURN NEW;
    END IF;
    IF (SELECT count(*) FROM app_logs
        WHERE user_id = NEW.user_id AND created_at >= now() - interval '24 hours') >= 1000 THEN
      RETURN NULL;
    END IF;
    NEW.created_at := now();
    NEW.level := left(NEW.level, 20);
    NEW.message := left(NEW.message, 200);
    IF octet_length(NEW.metadata::text) > 8000 THEN
      NEW.metadata := jsonb_build_object('too_large', octet_length(NEW.metadata::text));
    END IF;
    RETURN NEW;
  END;
  $$;

  DROP TRIGGER IF EXISTS app_logs_limit ON app_logs;
  CREATE TRIGGER app_logs_limit
    BEFORE INSERT ON app_logs
    FOR EACH ROW EXECUTE FUNCTION app_logs_limit();
COMMIT;

-- ============================================
-- MIGRATION: Add deck_cards.printing (#624)
-- ============================================
-- The printing the player owns, one per card per deck: {key, updatedAt, imported, importedAt}
-- (js/modules/printings.js). It merges on its own updatedAt, not the deck's.
-- replace_deck_cards writes it, so run that block again too (the RPC section
-- above). Schema-first: PRISM_SELECT reads the column.
-- Safe to re-run (IF NOT EXISTS).
BEGIN;
  ALTER TABLE deck_cards
    ADD COLUMN IF NOT EXISTS printing JSONB DEFAULT NULL;
COMMIT;

-- ============================================
-- MIGRATION: Next batch signups (#601)
-- ============================================
-- "Missed the Kickstarter?" on the home page. Each row is the record of consent:
-- the address, the wording shown and when. /api/next-batch writes it with the
-- service role. News goes out through Shopify, imported by hand; delete the row
-- of anyone who asks to be removed. No tie to an account, so deleting one leaves
-- the signup. Run before deploying the function.
-- Safe to re-run (IF NOT EXISTS).
-- Tests: tests/next-batch.sql.
BEGIN;
  CREATE TABLE IF NOT EXISTS next_batch_signups (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL,
    consent_text TEXT NOT NULL,
    consented_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS next_batch_signups_email_key
    ON next_batch_signups (lower(email));

  ALTER TABLE next_batch_signups ENABLE ROW LEVEL SECURITY;
  -- next_batch_signups: RLS enabled, zero policies — service role only.

  -- A repeat does nothing. A plain insert would raise a unique violation, and
  -- Postgres logs that with the address in it. False means already on the list.
  CREATE OR REPLACE FUNCTION add_next_batch_signup(p_email TEXT, p_consent_text TEXT)
    RETURNS boolean
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    INSERT INTO next_batch_signups (email, consent_text) VALUES (p_email, p_consent_text)
      ON CONFLICT (lower(email)) DO NOTHING;
    RETURN FOUND;
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION add_next_batch_signup(TEXT, TEXT) FROM public;
  REVOKE EXECUTE ON FUNCTION add_next_batch_signup(TEXT, TEXT) FROM anon;
  REVOKE EXECUTE ON FUNCTION add_next_batch_signup(TEXT, TEXT) FROM authenticated;
  GRANT EXECUTE ON FUNCTION add_next_batch_signup(TEXT, TEXT) TO service_role;
COMMIT;

-- ============================================
-- MIGRATION: Confirm next batch signups (#638)
-- ============================================
-- A signup is emailed a link; only rows with confirmed_at go to Shopify.
-- confirm_token is the link's secret. send_count and last_sent_at are the send
-- claims: 3 per address, 24 hours apart, 100 a day in all. Sends to one address
-- are 24 hours apart, so rows sent in the last 24 hours are the day's sends.
-- Run before deploying the function. Safe to re-run.
-- Tests: tests/next-batch.sql.
BEGIN;
  ALTER TABLE next_batch_signups
    ADD COLUMN IF NOT EXISTS confirm_token UUID NOT NULL DEFAULT gen_random_uuid(),
    ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS send_count INT NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS last_sent_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS prev_sent_at TIMESTAMPTZ;
  CREATE UNIQUE INDEX IF NOT EXISTS next_batch_signups_token_key
    ON next_batch_signups (confirm_token);

  -- Claim before sending: {token, email}, or NULL when nothing may be sent.
  CREATE OR REPLACE FUNCTION claim_next_batch_confirmation(p_email TEXT)
    RETURNS jsonb
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    v_claim JSONB;
  BEGIN
    -- One claim at a time, so two cannot both take the day's last send.
    PERFORM pg_advisory_xact_lock(hashtextextended('next_batch_confirmation', 0));
    IF (SELECT count(*) FROM next_batch_signups WHERE last_sent_at > now() - interval '24 hours') >= 100 THEN
      RETURN NULL;
    END IF;
    UPDATE next_batch_signups
      SET send_count = send_count + 1, prev_sent_at = last_sent_at, last_sent_at = now()
      WHERE lower(email) = lower(p_email)
        AND confirmed_at IS NULL
        AND send_count < 3
        AND (last_sent_at IS NULL OR last_sent_at <= now() - interval '24 hours')
      RETURNING jsonb_build_object('token', confirm_token, 'email', email) INTO v_claim;
    RETURN v_claim;
  END;
  $$;

  -- The send failed: give the claim back.
  CREATE OR REPLACE FUNCTION release_next_batch_confirmation(p_token UUID)
    RETURNS boolean
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    UPDATE next_batch_signups
      SET send_count = greatest(send_count - 1, 0), last_sent_at = prev_sent_at
      WHERE confirm_token = p_token;
    RETURN FOUND;
  END;
  $$;

  -- The first press records the time; later ones keep it.
  CREATE OR REPLACE FUNCTION confirm_next_batch_signup(p_token UUID)
    RETURNS boolean
    LANGUAGE plpgsql
    SET search_path = public, pg_temp
  AS $$
  BEGIN
    UPDATE next_batch_signups SET confirmed_at = coalesce(confirmed_at, now())
      WHERE confirm_token = p_token;
    RETURN FOUND;
  END;
  $$;

  REVOKE EXECUTE ON FUNCTION claim_next_batch_confirmation(TEXT) FROM public;
  REVOKE EXECUTE ON FUNCTION claim_next_batch_confirmation(TEXT) FROM anon;
  REVOKE EXECUTE ON FUNCTION claim_next_batch_confirmation(TEXT) FROM authenticated;
  GRANT EXECUTE ON FUNCTION claim_next_batch_confirmation(TEXT) TO service_role;
  REVOKE EXECUTE ON FUNCTION release_next_batch_confirmation(UUID) FROM public;
  REVOKE EXECUTE ON FUNCTION release_next_batch_confirmation(UUID) FROM anon;
  REVOKE EXECUTE ON FUNCTION release_next_batch_confirmation(UUID) FROM authenticated;
  GRANT EXECUTE ON FUNCTION release_next_batch_confirmation(UUID) TO service_role;
  REVOKE EXECUTE ON FUNCTION confirm_next_batch_signup(UUID) FROM public;
  REVOKE EXECUTE ON FUNCTION confirm_next_batch_signup(UUID) FROM anon;
  REVOKE EXECUTE ON FUNCTION confirm_next_batch_signup(UUID) FROM authenticated;
  GRANT EXECUTE ON FUNCTION confirm_next_batch_signup(UUID) TO service_role;
COMMIT;

-- ============================================
-- MIGRATION: Save a PRISM's decks and split groups together (#597)
-- ============================================
-- A split is spread over prisms.split_groups and its variants' deck rows. One
-- transaction writes them all, with the cards and the deletes, and only while
-- the split groups and every deck are still as the save read them. Else it
-- raises and writes nothing: the client counts the save as failed, and its next
-- sync merges the other device's version. So no device reads half a split, or
-- writes an older copy over a newer one.
-- p_decks: decks rows, each with `cards` (as replace_deck_cards takes them) and
-- `expected_updated_at`, what the save read; the epoch for a deck it did not.
-- p_deleted_decks: { deck id: deleted at }. A deck edited since then stays.
-- replace_deck_cards keeps its signature: a page from before #597 calls it.
-- Run before deploying the client. Safe to re-run. Tests: tests/save-prism-decks.sql.
BEGIN;
  CREATE OR REPLACE FUNCTION save_prism_decks(
    p_prism_id UUID,
    p_decks JSONB,
    p_split_groups JSONB,
    p_expected_split_groups JSONB,
    p_deleted_decks JSONB
  )
    RETURNS void
    LANGUAGE plpgsql
    SECURITY INVOKER
    SET search_path = public, pg_temp
  AS $$
  DECLARE
    v_deck JSONB;
  BEGIN
    -- RLS gates only INSERT, which an upsert passes through and the UPDATEs and
    -- DELETE below do not. This save comes before the PRISM's upsert, so a page
    -- that has not heard of a Lapse would get its deck changes in.
    IF NOT is_entitled() THEN
      RAISE EXCEPTION 'not a Member: cloud saves are paused' USING ERRCODE = 'insufficient_privilege';
    END IF;

    -- Locks the PRISM's row too, so two saves of it run one after the other.
    UPDATE prisms SET split_groups = p_split_groups
      WHERE id = p_prism_id AND COALESCE(split_groups, '[]') = p_expected_split_groups;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'split groups saved on another device during this save';
    END IF;

    -- A deck id another PRISM of the account holds moves here (#595).
    INSERT INTO decks (id, prism_id, name, created_at, updated_at)
      SELECT (given->>'id')::uuid, p_prism_id, given->>'name', (given->>'created_at')::timestamptz, 'epoch'
      FROM jsonb_array_elements(p_decks) AS given
      WHERE (given->>'expected_updated_at')::timestamptz = 'epoch'
      ON CONFLICT (id) DO UPDATE SET prism_id = EXCLUDED.prism_id, updated_at = 'epoch'
        WHERE decks.prism_id <> EXCLUDED.prism_id;

    FOR v_deck IN SELECT value FROM jsonb_array_elements(p_decks) LOOP
      IF NOT replace_deck_cards(
        (v_deck->>'id')::uuid, v_deck->'cards', (v_deck->>'updated_at')::timestamptz,
        (v_deck->>'updated_at')::timestamptz, (v_deck->>'expected_updated_at')::timestamptz
      ) THEN
        RAISE EXCEPTION 'deck % saved or deleted on another device during this save', v_deck->>'id';
      END IF;
    END LOOP;

    UPDATE decks SET
      name = given.name, color = given.color, bracket = given.bracket,
      stripe_position = given.stripe_position, sort_order = given.sort_order,
      split_group_id = given.split_group_id, cards_updated_at = given.cards_updated_at,
      source_url = given.source_url
    FROM jsonb_populate_recordset(NULL::decks, p_decks) AS given
    WHERE decks.id = given.id;

    -- Compared as text: an id the cloud never took may not be a UUID.
    DELETE FROM decks USING jsonb_each_text(p_deleted_decks) AS gone(id, deleted_at)
      WHERE decks.prism_id = p_prism_id AND decks.id::text = gone.id
        AND decks.updated_at <= gone.deleted_at::timestamptz;
  END;
  $$;

  -- SECURITY INVOKER: RLS keeps it to the caller's own PRISMs and decks.
  GRANT EXECUTE ON FUNCTION save_prism_decks(UUID, JSONB, JSONB, JSONB, JSONB) TO authenticated;
COMMIT;
