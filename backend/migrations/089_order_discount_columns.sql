-- Split bills (085/086) read these order columns. On some databases they are
-- missing: 014 adds loyalty_discount together with a reference to rewards,
-- and fails as a whole where that table does not exist. Add them on their
-- own. Additive only; existing rows get 0.
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS loyalty_discount   integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS promotion_discount integer DEFAULT 0,
  ADD COLUMN IF NOT EXISTS manual_discount    numeric DEFAULT 0;
