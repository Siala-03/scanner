-- Menu items can be marked as accompaniments: free on a table's first
-- order, charged when added later (staff can change it per order line).
-- Additive only: one nullable-safe column with a default; nothing else changes.
ALTER TABLE menu_items
  ADD COLUMN IF NOT EXISTS is_accompaniment boolean NOT NULL DEFAULT false;
