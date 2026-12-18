-- Migration 082: Manager-approved discounts on orders
--
-- A discount lowers orders.total (so revenue reflects what was actually
-- charged) and records how much, why, and which manager approved it.
-- Safe to run more than once.

ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS manual_discount           numeric(12,2) DEFAULT 0,
  ADD COLUMN IF NOT EXISTS discount_percent          numeric(5,2), -- set when entered as a percentage
  ADD COLUMN IF NOT EXISTS discount_reason           text,
  ADD COLUMN IF NOT EXISTS discount_approved_by      text,
  ADD COLUMN IF NOT EXISTS discount_approved_by_name text,
  ADD COLUMN IF NOT EXISTS discount_approved_at      timestamptz;
