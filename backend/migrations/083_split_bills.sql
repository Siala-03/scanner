-- Migration 083: Split bills
--
-- A table's bill can be split by item into separate bills, one per guest.
-- Each split is a normal order (its own receipt and payment) linked to the
-- main bill. The main bill keeps its items and total for the record and gets
-- status 'split', which takes it out of unpaid lists and order counts.
--
-- A manager must approve every split with their PIN, either on the spot or by
-- approving a request sent from the payment screen. The split itself runs in
-- one database function so it is all-or-nothing.
--
-- Safe to run more than once.

-- ── Columns on orders ───────────────────────────────────────────────────────
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS split_parent_id         text,        -- on a split: the main bill's id
  ADD COLUMN IF NOT EXISTS split_label             text,        -- on a split: 'A', 'B', ...
  ADD COLUMN IF NOT EXISTS split_guest             text,        -- on a split: optional guest name
  ADD COLUMN IF NOT EXISTS split_count             integer,     -- how many splits the bill was cut into
  ADD COLUMN IF NOT EXISTS split_parent_number     text,        -- on a split: main bill's order number
  ADD COLUMN IF NOT EXISTS split_prev_status       text,        -- on the main bill: status before the split
  ADD COLUMN IF NOT EXISTS split_requested_by      text,
  ADD COLUMN IF NOT EXISTS split_requested_by_name text,
  ADD COLUMN IF NOT EXISTS split_approved_by       text,
  ADD COLUMN IF NOT EXISTS split_approved_by_name  text,
  ADD COLUMN IF NOT EXISTS split_at                timestamptz;

CREATE INDEX IF NOT EXISTS idx_orders_split_parent ON orders (split_parent_id) WHERE split_parent_id IS NOT NULL;

-- Allow the 'split' status on the main bill.
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders
  ADD CONSTRAINT orders_status_check
  CHECK (status IN ('pending', 'verified', 'preparing', 'ready', 'served', 'cancelled', 'split'))
  NOT VALID;

-- ── Split requests (sent for a manager to approve later) ───────────────────
CREATE TABLE IF NOT EXISTS order_split_requests (
  id                text PRIMARY KEY,
  restaurant_id     text NOT NULL,
  order_id          text NOT NULL,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  shares            jsonb NOT NULL,          -- [{guest?, items:[{id, quantity}]}]
  order_total       numeric(12,2),
  reason            text,
  requested_by      text,
  requested_by_name text,
  decided_by        text,
  decided_by_name   text,
  decided_at        timestamptz,
  reject_reason     text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_order_split_requests_pending
  ON order_split_requests (order_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_order_split_requests_restaurant
  ON order_split_requests (restaurant_id, status);

-- Same access model as the other tenant tables (see 075): the app uses the
-- anon key with its own staff login.
ALTER TABLE order_split_requests ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "order_split_requests_select" ON order_split_requests;
CREATE POLICY "order_split_requests_select" ON order_split_requests FOR SELECT USING (true);
DROP POLICY IF EXISTS "order_split_requests_insert" ON order_split_requests;
CREATE POLICY "order_split_requests_insert" ON order_split_requests FOR INSERT WITH CHECK (true);
DROP POLICY IF EXISTS "order_split_requests_update" ON order_split_requests;
CREATE POLICY "order_split_requests_update" ON order_split_requests FOR UPDATE USING (true) WITH CHECK (true);

-- Live updates for the manager's approvals list (ignored if already added).
DO $$
BEGIN
  ALTER PUBLICATION supabase_realtime ADD TABLE order_split_requests;
EXCEPTION WHEN OTHERS THEN NULL;
END $$;

-- ── Manager PIN check ───────────────────────────────────────────────────────
-- PINs are SHA-256 hashes in restaurants.settings.staff_pins (see 081).
-- Returns the manager's name, or raises an error the app shows as is.
CREATE OR REPLACE FUNCTION split_bill_check_manager(p_restaurant_id text, p_manager_id text, p_pin text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_name text;
  v_role text;
  v_hash text;
BEGIN
  SELECT name, role INTO v_name, v_role
  FROM staff
  WHERE id::text = p_manager_id AND restaurant_id::text = p_restaurant_id;

  IF v_name IS NULL THEN
    RAISE EXCEPTION 'Approving manager not found.';
  END IF;
  IF v_role NOT IN ('manager', 'superadmin') THEN
    RAISE EXCEPTION 'Only a manager can approve a split bill.';
  END IF;

  SELECT settings -> 'staff_pins' ->> p_manager_id INTO v_hash
  FROM restaurants
  WHERE id::text = p_restaurant_id;

  IF v_hash IS NULL OR v_hash = '' THEN
    RAISE EXCEPTION 'This manager has no PIN. Set one in Staff, then Credentials.';
  END IF;
  IF p_pin IS NULL OR encode(sha256(convert_to(p_pin, 'UTF8')), 'hex') <> lower(v_hash) THEN
    RAISE EXCEPTION 'Incorrect PIN.';
  END IF;

  RETURN v_name;
END;
$$;

-- ── Split a bill ────────────────────────────────────────────────────────────
-- p_shares: [{ "guest": "Alice", "items": [{ "id": "<item id>", "quantity": 2 }] }, ...]
-- When p_request_id is given, the shares come from that pending request.
-- Returns { "children": [<order ids>] }.
CREATE OR REPLACE FUNCTION split_order(
  p_restaurant_id     text,
  p_order_id          text,
  p_shares            jsonb,
  p_manager_id        text,
  p_manager_pin       text,
  p_requested_by      text DEFAULT NULL,
  p_requested_by_name text DEFAULT NULL,
  p_request_id        text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order        orders%ROWTYPE;
  v_request      order_split_requests%ROWTYPE;
  v_manager_name text;
  v_shares       jsonb := p_shares;
  v_items        jsonb;
  v_live         jsonb := '[]'::jsonb;
  v_item         jsonb;
  v_share        jsonb;
  v_share_item   jsonb;
  v_n            integer;
  v_idx          integer;
  v_label        text;
  v_child_items  jsonb;
  v_sub          numeric;
  v_total_sub    numeric := 0;
  v_discount     numeric;
  v_tax          numeric;
  v_disc_left    numeric;
  v_tax_left     numeric;
  v_d            numeric;
  v_t            numeric;
  v_qty          numeric;
  v_unit         numeric;
  v_assigned     numeric;
  v_child_id     text;
  v_ids          text[] := '{}';
  v_base_number  text;
  v_now          timestamptz := now();
  v_changed      text := 'The bill has changed since this split was set up. Set up the split again.';
BEGIN
  v_manager_name := split_bill_check_manager(p_restaurant_id, p_manager_id, p_manager_pin);

  SELECT * INTO v_order
  FROM orders
  WHERE id = p_order_id AND restaurant_id::text = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found.';
  END IF;

  IF p_request_id IS NOT NULL THEN
    SELECT * INTO v_request
    FROM order_split_requests
    WHERE id = p_request_id AND order_id = p_order_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Split request not found.';
    END IF;
    IF v_request.status <> 'pending' THEN
      RAISE EXCEPTION 'This split request was already %.', v_request.status;
    END IF;
    v_shares := v_request.shares;
  END IF;

  IF v_order.status = 'split' OR v_order.split_parent_id IS NOT NULL THEN
    RAISE EXCEPTION 'This bill is already split.';
  END IF;
  IF v_order.status = 'cancelled' THEN
    RAISE EXCEPTION 'This order is cancelled.';
  END IF;
  IF lower(coalesce(v_order.payment_status, 'unpaid')) IN ('confirmed', 'paid') THEN
    RAISE EXCEPTION 'This order is already paid.';
  END IF;
  IF EXISTS (
    SELECT 1 FROM order_cancellation_requests
    WHERE order_id::text = p_order_id AND status = 'pending'
  ) THEN
    RAISE EXCEPTION 'A void request is waiting on this order. Settle it before splitting.';
  END IF;

  -- Items may be stored as a JSON string inside the jsonb column.
  v_items := to_jsonb(v_order.items);
  IF jsonb_typeof(v_items) = 'string' THEN
    v_items := (v_items #>> '{}')::jsonb;
  END IF;
  IF v_items IS NULL OR jsonb_typeof(v_items) <> 'array' THEN
    RAISE EXCEPTION 'This order has no items to split.';
  END IF;

  -- Only items still on the bill can be split; voided lines stay on the main bill.
  SELECT coalesce(jsonb_agg(i), '[]'::jsonb) INTO v_live
  FROM jsonb_array_elements(v_items) i
  WHERE coalesce(i ->> 'status', '') <> 'cancelled';

  IF v_shares IS NULL OR jsonb_typeof(v_shares) <> 'array' THEN
    RAISE EXCEPTION 'No split was given.';
  END IF;
  v_n := jsonb_array_length(v_shares);
  IF v_n < 2 OR v_n > 10 THEN
    RAISE EXCEPTION 'A bill can be split into 2 to 10 bills.';
  END IF;

  -- Every share needs at least one item, with positive quantities only.
  FOR v_idx IN 0 .. v_n - 1 LOOP
    v_share := v_shares -> v_idx;
    IF jsonb_typeof(v_share -> 'items') <> 'array'
       OR NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements(v_share -> 'items') si
         WHERE (si ->> 'quantity')::numeric > 0
       ) THEN
      RAISE EXCEPTION 'Split % has no items.', chr(65 + v_idx);
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(v_share -> 'items') si
      WHERE (si ->> 'quantity')::numeric < 0
    ) THEN
      RAISE EXCEPTION 'Quantities cannot be negative.';
    END IF;
  END LOOP;

  -- Each item must be shared out exactly: nothing left over, nothing twice.
  FOR v_item IN SELECT * FROM jsonb_array_elements(v_live) LOOP
    SELECT coalesce(sum((si ->> 'quantity')::numeric), 0) INTO v_assigned
    FROM jsonb_array_elements(v_shares) s, jsonb_array_elements(s -> 'items') si
    WHERE si ->> 'id' = v_item ->> 'id';
    IF v_assigned <> coalesce((v_item ->> 'quantity')::numeric, 0) THEN
      RAISE EXCEPTION '%', v_changed;
    END IF;
    v_total_sub := v_total_sub + coalesce((v_item ->> 'total_price')::numeric, (v_item ->> 'totalPrice')::numeric, 0);
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_shares) s, jsonb_array_elements(s -> 'items') si
    WHERE (si ->> 'quantity')::numeric > 0
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_live) l WHERE l ->> 'id' = si ->> 'id')
  ) THEN
    RAISE EXCEPTION '%', v_changed;
  END IF;

  v_discount    := coalesce(v_order.manual_discount, 0);
  v_tax         := coalesce(v_order.tax, 0);
  v_disc_left   := v_discount;
  v_tax_left    := v_tax;
  v_base_number := coalesce(nullif(v_order.order_number, ''), v_order.id);

  FOR v_idx IN 0 .. v_n - 1 LOOP
    v_share := v_shares -> v_idx;
    v_label := chr(65 + v_idx);
    v_child_items := '[]'::jsonb;
    v_sub := 0;

    FOR v_share_item IN SELECT * FROM jsonb_array_elements(v_share -> 'items') LOOP
      v_qty := (v_share_item ->> 'quantity')::numeric;
      CONTINUE WHEN v_qty IS NULL OR v_qty <= 0;
      SELECT l INTO v_item FROM jsonb_array_elements(v_live) l WHERE l ->> 'id' = v_share_item ->> 'id' LIMIT 1;
      v_unit := coalesce(
        (v_item ->> 'unit_price')::numeric,
        (v_item ->> 'unitPrice')::numeric,
        coalesce((v_item ->> 'total_price')::numeric, (v_item ->> 'totalPrice')::numeric, 0)
          / nullif((v_item ->> 'quantity')::numeric, 0),
        0
      );
      v_child_items := v_child_items || jsonb_build_array(
        v_item || jsonb_build_object(
          'quantity', v_qty,
          'total_price', v_unit * v_qty,
          'totalPrice', v_unit * v_qty
        )
      );
      v_sub := v_sub + v_unit * v_qty;
    END LOOP;

    -- Spread the main bill's discount and tax by each split's share of the
    -- subtotal, in whole RWF; the last split takes what rounding leaves.
    IF v_idx = v_n - 1 THEN
      v_d := v_disc_left;
      v_t := v_tax_left;
    ELSIF v_total_sub > 0 THEN
      v_d := round(v_discount * v_sub / v_total_sub);
      v_t := round(v_tax * v_sub / v_total_sub);
    ELSE
      v_d := 0;
      v_t := 0;
    END IF;
    v_d := least(v_d, v_sub + v_t);
    v_disc_left := v_disc_left - v_d;
    v_tax_left  := v_tax_left - v_t;

    v_child_id := v_order.id || '-' || lower(v_label);

    INSERT INTO orders
    SELECT * FROM jsonb_populate_record(
      NULL::orders,
      to_jsonb(v_order) || jsonb_build_object(
        'id',                      v_child_id,
        'order_number',            v_base_number || '-' || v_label,
        'items',                   v_child_items,
        'subtotal',                v_sub,
        'tax',                     v_t,
        'manual_discount',         v_d,
        'total',                   v_sub + v_t - v_d,
        'idempotency_key',         NULL,
        'payment_status',          'unpaid',
        'payment_type',            NULL,
        'payment_breakdown',       NULL,
        'payment_note',            NULL,
        'payment_confirmed_by',    NULL,
        'payment_confirmed_by_name', NULL,
        'payment_confirmed_at',    NULL,
        'split_parent_id',         v_order.id,
        'split_label',             v_label,
        'split_guest',             nullif(trim(coalesce(v_share ->> 'guest', '')), ''),
        'split_count',             v_n,
        'split_parent_number',     v_base_number,
        'split_prev_status',       NULL,
        'split_requested_by',      coalesce(p_requested_by, v_request.requested_by),
        'split_requested_by_name', coalesce(p_requested_by_name, v_request.requested_by_name),
        'split_approved_by',       p_manager_id,
        'split_approved_by_name',  v_manager_name,
        'split_at',                v_now,
        'updated_at',              v_now
      )
    );

    v_ids := v_ids || v_child_id;
  END LOOP;

  -- The main bill keeps its items and total as the record.
  UPDATE orders
  SET status                  = 'split',
      split_prev_status       = v_order.status,
      split_count             = v_n,
      split_requested_by      = coalesce(p_requested_by, v_request.requested_by),
      split_requested_by_name = coalesce(p_requested_by_name, v_request.requested_by_name),
      split_approved_by       = p_manager_id,
      split_approved_by_name  = v_manager_name,
      split_at                = v_now,
      updated_at              = v_now
  WHERE id = v_order.id;

  IF p_request_id IS NOT NULL THEN
    UPDATE order_split_requests
    SET status = 'approved', decided_by = p_manager_id, decided_by_name = v_manager_name, decided_at = v_now
    WHERE id = p_request_id;
  END IF;

  -- Any other pending request on this bill is now out of date.
  UPDATE order_split_requests
  SET status = 'rejected', decided_by = p_manager_id, decided_by_name = v_manager_name,
      decided_at = v_now, reject_reason = 'Bill was split another way'
  WHERE order_id = p_order_id AND status = 'pending';

  RETURN jsonb_build_object('children', to_jsonb(v_ids));
END;
$$;

-- ── Undo a split ────────────────────────────────────────────────────────────
-- Only while no split is paid or has had items voided. Kitchen/bar progress on
-- the splits is carried back to the main bill.
CREATE OR REPLACE FUNCTION unsplit_order(
  p_restaurant_id text,
  p_order_id      text,
  p_manager_id    text,
  p_manager_pin   text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_order      orders%ROWTYPE;
  v_items      jsonb;
  v_new_items  jsonb := '[]'::jsonb;
  v_item       jsonb;
  v_status     text;
  v_rank       integer;
  v_best_rank  integer;
  v_order_rank integer;
  v_child      record;
  v_child_items jsonb;
  v_ci         jsonb;
  v_now        timestamptz := now();
BEGIN
  PERFORM split_bill_check_manager(p_restaurant_id, p_manager_id, p_manager_pin);

  SELECT * INTO v_order
  FROM orders
  WHERE id = p_order_id AND restaurant_id::text = p_restaurant_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Order not found.';
  END IF;
  IF v_order.status <> 'split' THEN
    RAISE EXCEPTION 'This bill is not split.';
  END IF;

  PERFORM 1 FROM orders WHERE split_parent_id = p_order_id FOR UPDATE;

  IF EXISTS (
    SELECT 1 FROM orders
    WHERE split_parent_id = p_order_id
      AND lower(coalesce(payment_status, 'unpaid')) IN ('confirmed', 'paid')
  ) THEN
    RAISE EXCEPTION 'A split has already been paid, so this split cannot be undone.';
  END IF;

  -- Rank statuses so the least advanced one wins when merging back.
  v_order_rank := NULL;
  FOR v_child IN SELECT * FROM orders WHERE split_parent_id = p_order_id LOOP
    IF v_child.status = 'cancelled' THEN
      RAISE EXCEPTION 'A split was cancelled, so this split cannot be undone.';
    END IF;
    v_child_items := to_jsonb(v_child.items);
    IF jsonb_typeof(v_child_items) = 'string' THEN
      v_child_items := (v_child_items #>> '{}')::jsonb;
    END IF;
    IF EXISTS (
      SELECT 1 FROM jsonb_array_elements(coalesce(v_child_items, '[]'::jsonb)) ci
      WHERE ci ->> 'status' = 'cancelled'
    ) THEN
      RAISE EXCEPTION 'Items were voided on a split, so this split cannot be undone.';
    END IF;
    v_rank := CASE v_child.status
      WHEN 'pending' THEN 0 WHEN 'verified' THEN 1 WHEN 'preparing' THEN 2
      WHEN 'ready' THEN 3 WHEN 'served' THEN 4 ELSE 0 END;
    IF v_order_rank IS NULL OR v_rank < v_order_rank THEN
      v_order_rank := v_rank;
      v_status := v_child.status;
    END IF;
  END LOOP;

  v_items := to_jsonb(v_order.items);
  IF jsonb_typeof(v_items) = 'string' THEN
    v_items := (v_items #>> '{}')::jsonb;
  END IF;

  -- Carry each item's kitchen/bar status back from the splits.
  FOR v_item IN SELECT * FROM jsonb_array_elements(coalesce(v_items, '[]'::jsonb)) LOOP
    IF coalesce(v_item ->> 'status', '') <> 'cancelled' THEN
      v_best_rank := NULL;
      FOR v_child IN SELECT items FROM orders WHERE split_parent_id = p_order_id LOOP
        v_child_items := to_jsonb(v_child.items);
        IF jsonb_typeof(v_child_items) = 'string' THEN
          v_child_items := (v_child_items #>> '{}')::jsonb;
        END IF;
        FOR v_ci IN
          SELECT ci FROM jsonb_array_elements(coalesce(v_child_items, '[]'::jsonb)) ci
          WHERE ci ->> 'id' = v_item ->> 'id'
        LOOP
          v_rank := CASE v_ci ->> 'status'
            WHEN 'pending' THEN 0 WHEN 'preparing' THEN 1 WHEN 'ready' THEN 2 WHEN 'served' THEN 3 ELSE 0 END;
          IF v_best_rank IS NULL OR v_rank < v_best_rank THEN
            v_best_rank := v_rank;
            v_item := v_item || jsonb_build_object('status', coalesce(v_ci ->> 'status', 'pending'));
          END IF;
        END LOOP;
      END LOOP;
    END IF;
    v_new_items := v_new_items || jsonb_build_array(v_item);
  END LOOP;

  DELETE FROM orders WHERE split_parent_id = p_order_id;

  UPDATE orders
  SET status                  = coalesce(v_status, v_order.split_prev_status, 'served'),
      items                   = v_new_items,
      split_prev_status       = NULL,
      split_count             = NULL,
      split_requested_by      = NULL,
      split_requested_by_name = NULL,
      split_approved_by       = NULL,
      split_approved_by_name  = NULL,
      split_at                = NULL,
      updated_at              = v_now
  WHERE id = p_order_id;

  RETURN jsonb_build_object('order_id', p_order_id);
END;
$$;

GRANT EXECUTE ON FUNCTION split_order(text, text, jsonb, text, text, text, text, text) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION unsplit_order(text, text, text, text) TO anon, authenticated;
REVOKE ALL ON FUNCTION split_bill_check_manager(text, text, text) FROM PUBLIC;
