-- Run with `npm run test:sql`. Never run on production. Fixtures roll back.
-- The first confirmation of an address drops the password set before it.
BEGIN;

INSERT INTO auth.users (id, email, encrypted_password, confirmation_sent_at, email_confirmed_at) VALUES
  ('5a000000-0000-0000-0000-000000000001', 'squatted@example.invalid', 'stranger-hash', now(), NULL),
  ('5a000000-0000-0000-0000-000000000002', 'waiting@example.invalid', 'stranger-hash', now(), NULL),
  ('5a000000-0000-0000-0000-000000000003', 'no-mail@example.invalid', 'own-hash', NULL, NULL),
  ('5a000000-0000-0000-0000-000000000004', 'member@example.invalid', 'own-hash', now(), now());

UPDATE auth.users SET email_confirmed_at = now() WHERE id IN
  ('5a000000-0000-0000-0000-000000000001', '5a000000-0000-0000-0000-000000000003');
UPDATE auth.users SET confirmation_sent_at = now() WHERE id = '5a000000-0000-0000-0000-000000000002';
UPDATE auth.users SET email = 'member-new@example.invalid', email_confirmed_at = now() + interval '1 minute'
  WHERE id = '5a000000-0000-0000-0000-000000000004';

DO $$
DECLARE
  hash_of CONSTANT JSONB := (SELECT jsonb_object_agg(right(id::text, 1), encrypted_password) FROM auth.users
                             WHERE id::text LIKE '5a000000-%');
BEGIN
  ASSERT hash_of->>'1' = '', 'a confirmed address must lose the password set before it';
  ASSERT hash_of->>'2' = 'stranger-hash', 'an update that confirms nothing changes no password';
  ASSERT hash_of->>'3' = 'own-hash', 'an account confirmed without a mailed link keeps its password';
  ASSERT hash_of->>'4' = 'own-hash', 'a confirmed account keeps its password through an email change';
END $$;

-- The password chosen on the page the link opens stays.
UPDATE auth.users SET encrypted_password = 'owner-hash' WHERE id = '5a000000-0000-0000-0000-000000000001';
DO $$
BEGIN
  ASSERT (SELECT encrypted_password FROM auth.users WHERE id = '5a000000-0000-0000-0000-000000000001') = 'owner-hash';
END $$;

ROLLBACK;
