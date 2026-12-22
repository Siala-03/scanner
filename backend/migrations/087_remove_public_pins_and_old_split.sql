-- Migration 087: Remove the public copy of staff PINs, and the old split calls
--
-- Run ONLY after the new frontend and the staff-pin Edge Function are live.
-- This migration checks for that itself: it stops with an error unless the
-- Edge Function has already saved at least one PIN in its own salted format,
-- which happens the first time anyone sets a PIN or enters a correct PIN on
-- the new app. (080 did the same job without this check and had to be rolled
-- back by 081.)
--
-- What it does:
--   1. Copies into staff_pins any PIN set or changed through an old app since
--      079, and removes PINs that were cleared there.
--   2. Removes restaurants.settings.staff_pins (readable with the public key).
--   3. Removes split_order / unsplit_order / split_bill_check_manager, which
--      checked PINs against that public copy. Splits now go through the
--      staff-pin Edge Function (split_order_approved / unsplit_order_approved).
--
-- Safe to run more than once.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM staff_pins WHERE pin_hash LIKE 'pbkdf2$%') THEN
    RAISE EXCEPTION 'Not yet: deploy the staff-pin Edge Function and the new app, then set or enter one PIN on the new app, then run 087 again.';
  END IF;
END $$;

-- 1. Old apps wrote PINs to settings only. A legacy (sha256$) row is replaced
--    by the settings value; a PIN already set through the Edge Function
--    (pbkdf2$) is newer and is kept.
INSERT INTO staff_pins (staff_id, restaurant_id, pin_hash)
SELECT p.key, r.id::text, 'sha256$' || lower(p.value)
FROM restaurants r,
     jsonb_each_text(COALESCE(r.settings -> 'staff_pins', '{}'::jsonb)) AS p(key, value)
WHERE p.value ~* '^[0-9a-f]{64}$'
ON CONFLICT (staff_id) DO UPDATE
  SET pin_hash = EXCLUDED.pin_hash, failed_attempts = 0, locked_until = NULL, updated_at = now()
  WHERE staff_pins.pin_hash LIKE 'sha256$%' AND staff_pins.pin_hash <> EXCLUDED.pin_hash;

DELETE FROM staff_pins sp
USING restaurants r
WHERE r.id::text = sp.restaurant_id
  AND jsonb_typeof(r.settings -> 'staff_pins') = 'object'
  AND sp.pin_hash LIKE 'sha256$%'
  AND NOT (r.settings -> 'staff_pins') ? sp.staff_id;

-- 2. No more public PIN hashes.
UPDATE restaurants
SET settings = settings - 'staff_pins'
WHERE settings ? 'staff_pins';

-- 3. The old split calls read PINs from the copy removed above.
DROP FUNCTION IF EXISTS split_order(text, text, jsonb, text, text, text, text, text);
DROP FUNCTION IF EXISTS unsplit_order(text, text, text, text);
DROP FUNCTION IF EXISTS split_bill_check_manager(text, text, text);
