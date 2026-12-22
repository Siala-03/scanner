-- Migration 085: Split bills, safer
--
-- Fixes found in review of 083:
--   1. A staff member with no role passed the manager check (NULL NOT IN ...).
--   2. The PIN check could be called directly over the API on Supabase, because
--      Supabase grants new functions to anon/authenticated, not only PUBLIC.
--   3. A pending split request could be edited after the manager looked at it,
--      so the manager could approve a different split than the one shown. A
--      request is now fixed once sent, and only split_order can approve it.
--   4. Undoing a split deleted the split bills even when one had a payment
--      started, an EBM invoice or a void request waiting. Those now block undo.
--   5. Split bills could add up to more or less than the main bill (unspent
--      discount, rounding, loyalty/promo discounts left out). The split bills
--      now always add up to the main bill's total exactly, and each item's
--      line totals add up to that item's line total exactly.
--   6. Items with no id or a repeated id now get a clear message instead of
--      "The bill has changed".
--   7. Refund, void and EBM fields of the main bill are no longer copied onto
--      the split bills.
--   8. The realtime step no longer hides unexpected errors.
--
-- Needs 083. Safe to run more than once.

-- ── 1. Manager PIN check ────────────────────────────────────────────────────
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

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Approving manager not found.';
  END IF;
  IF v_role IS NULL OR v_role NOT IN ('manager', 'superadmin') THEN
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

  RETURN coalesce(v_name, 'Manager');
END;
$$;

-- ── 2. Only split_order / unsplit_order may call the PIN check ─────────────
REVOKE ALL ON FUNCTION split_bill_check_manager(text, text, text) FROM PUBLIC;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON FUNCTION split_bill_check_manager(text, text, text) FROM anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    REVOKE ALL ON FUNCTION split_bill_check_manager(text, text, text) FROM authenticated;
  END IF;
END $$;

-- ── 3. A split request is fixed once sent ──────────────────────────────────
-- Staff may still reject a pending request directly (the app does this), but
-- the split itself, its order and who asked cannot change, a decided request
-- cannot change at all, and only split_order can mark one approved.
CREATE OR REPLACE FUNCTION order_split_requests_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.status          := 'pending';
    NEW.decided_by      := NULL;
    NEW.decided_by_name := NULL;
    NEW.decided_at      := NULL;
    NEW.reject_reason   := NULL;
    NEW.created_at      := now();
    RETURN NEW;
  END IF;

  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'This split request was already %.', OLD.status;
  END IF;

  IF NEW.id                IS DISTINCT FROM OLD.id
     OR NEW.restaurant_id  IS DISTINCT FROM OLD.restaurant_id
     OR NEW.order_id       IS DISTINCT FROM OLD.order_id
     OR NEW.shares         IS DISTINCT FROM OLD.shares
     OR NEW.order_total    IS DISTINCT FROM OLD.order_total
     OR NEW.reason         IS DISTINCT FROM OLD.reason
     OR NEW.requested_by   IS DISTINCT FROM OLD.requested_by
     OR NEW.requested_by_name IS DISTINCT FROM OLD.requested_by_name
     OR NEW.created_at     IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'A split request cannot be changed once sent. Reject it and send a new one.';
  END IF;

  IF NEW.status = 'approved'
     AND coalesce(current_setting('app.split_approving', true), '') <> 'on' THEN
    RAISE EXCEPTION 'A split request is approved by a manager entering their PIN.';
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_order_split_requests_guard ON order_split_requests;
CREATE TRIGGER trg_order_split_requests_guard
  BEFORE INSERT OR UPDATE ON order_split_requests
  FOR EACH ROW EXECUTE FUNCTION order_split_requests_guard();

-- ── 5–7. Split a bill ───────────────────────────────────────────────────────
-- Same call as 083. p_shares: [{ "guest": "Alice", "items": [{ "id": "<item id>", "quantity": 2 }] }, ...]
-- When p_request_id is given, the shares come from that pending request.
-- Returns { "children": [<order ids>] }.
--
-- Money: each item's line total is shared out by quantity, and the last piece
-- of each item takes what rounding leaves, so item lines add up exactly. The
-- main bill's total, tax and discounts are then shared out by each split's
-- part of the subtotal using running totals, so the split bills add up to the
-- main bill exactly and no split bill can go below zero.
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
  v_live         jsonb;
  v_item         jsonb;
  v_share        jsonb;
  v_share_item   jsonb;
  v_n            integer;
  v_idx          integer;
  v_label        text;
  v_id           text;
  v_qty          numeric;
  v_q_left       numeric;
  v_a_left       numeric;
  v_amt          numeric;
  v_assigned     numeric;
  v_left         jsonb := '{}'::jsonb;   -- item id -> {"q": quantity left, "a": amount left}
  v_child_items  jsonb[] := '{}';
  v_subs         numeric[] := '{}';
  v_list         jsonb;
  v_sub          numeric;
  v_total_sub    numeric := 0;
  v_cum_sub      numeric := 0;
  v_frac         numeric;
  v_frac_prev    numeric := 0;
  v_last         boolean;
  v_p_total      numeric;
  v_p_tax        numeric;
  v_p_disc       numeric;
  v_p_promo      numeric;
  v_p_loyal      numeric;
  v_total        numeric;
  v_t            numeric;
  v_d            numeric;
  v_pr           numeric;
  v_ly           numeric;
  v_child_id     text;
  v_ids          text[] := '{}';
  v_base_number  text;
  v_requested_by      text;
  v_requested_by_name text;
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

  v_requested_by      := coalesce(p_requested_by, v_request.requested_by);
  v_requested_by_name := coalesce(p_requested_by_name, v_request.requested_by_name);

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

  -- Every item needs its own id so the split can say which is which.
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(v_live) l WHERE coalesce(l ->> 'id', '') = '')
     OR (SELECT count(DISTINCT l ->> 'id') FROM jsonb_array_elements(v_live) l)
        <> jsonb_array_length(v_live) THEN
    RAISE EXCEPTION 'Some items on this bill cannot be told apart, so it cannot be split. Remove and re-add them, then try again.';
  END IF;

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
    IF jsonb_typeof(v_share -> 'items') IS DISTINCT FROM 'array'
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
    v_qty := coalesce((v_item ->> 'quantity')::numeric, 0);
    IF v_assigned <> v_qty THEN
      RAISE EXCEPTION '%', v_changed;
    END IF;
    v_amt := coalesce(
      (v_item ->> 'total_price')::numeric,
      (v_item ->> 'totalPrice')::numeric,
      (v_item ->> 'unit_price')::numeric * v_qty,
      (v_item ->> 'unitPrice')::numeric * v_qty,
      0
    );
    v_left := v_left || jsonb_build_object(v_item ->> 'id', jsonb_build_object('q', v_qty, 'a', v_amt));
    v_total_sub := v_total_sub + v_amt;
  END LOOP;

  IF EXISTS (
    SELECT 1
    FROM jsonb_array_elements(v_shares) s, jsonb_array_elements(s -> 'items') si
    WHERE (si ->> 'quantity')::numeric > 0
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(v_live) l WHERE l ->> 'id' = si ->> 'id')
  ) THEN
    RAISE EXCEPTION '%', v_changed;
  END IF;

  -- Pass 1: each split's items and subtotal.
  FOR v_idx IN 0 .. v_n - 1 LOOP
    v_share := v_shares -> v_idx;
    v_list := '[]'::jsonb;
    v_sub := 0;

    FOR v_share_item IN SELECT * FROM jsonb_array_elements(v_share -> 'items') LOOP
      v_qty := (v_share_item ->> 'quantity')::numeric;
      CONTINUE WHEN v_qty IS NULL OR v_qty <= 0;
      v_id := v_share_item ->> 'id';
      SELECT l INTO v_item FROM jsonb_array_elements(v_live) l WHERE l ->> 'id' = v_id LIMIT 1;

      v_q_left := (v_left -> v_id ->> 'q')::numeric;
      v_a_left := (v_left -> v_id ->> 'a')::numeric;
      IF v_qty >= v_q_left THEN
        v_amt := v_a_left;                     -- last piece takes what is left
      ELSE
        v_amt := least(v_a_left, round(v_a_left * v_qty / v_q_left));
      END IF;
      v_left := jsonb_set(v_left, ARRAY[v_id],
                  jsonb_build_object('q', v_q_left - v_qty, 'a', v_a_left - v_amt));

      v_list := v_list || jsonb_build_array(
        v_item || jsonb_build_object('quantity', v_qty, 'total_price', v_amt, 'totalPrice', v_amt)
      );
      v_sub := v_sub + v_amt;
    END LOOP;

    v_child_items := v_child_items || v_list;
    v_subs := v_subs || v_sub;
  END LOOP;

  -- Pass 2: share out the main bill's money and write the split bills.
  v_p_tax   := coalesce(v_order.tax, 0);
  v_p_disc  := coalesce(v_order.manual_discount, 0);
  v_p_promo := coalesce(v_order.promotion_discount, 0);
  v_p_loyal := coalesce(v_order.loyalty_discount, 0);
  v_p_total := greatest(coalesce(v_order.total, v_total_sub + v_p_tax - v_p_disc), 0);
  v_base_number := coalesce(nullif(v_order.order_number, ''), v_order.id);

  FOR v_idx IN 1 .. v_n LOOP
    v_label   := chr(64 + v_idx);
    v_last    := v_idx = v_n;
    v_sub     := v_subs[v_idx];
    v_cum_sub := v_cum_sub + v_sub;
    v_frac    := CASE WHEN v_total_sub > 0 THEN v_cum_sub / v_total_sub ELSE v_idx::numeric / v_n END;

    -- Part of X for this split = round(X * running share) - round(X * previous running share);
    -- the last split takes X minus everything before it.
    v_total := CASE WHEN v_last THEN v_p_total ELSE round(v_p_total * v_frac) END - round(v_p_total * v_frac_prev);
    v_t     := CASE WHEN v_last THEN v_p_tax   ELSE round(v_p_tax   * v_frac) END - round(v_p_tax   * v_frac_prev);
    v_d     := CASE WHEN v_last THEN v_p_disc  ELSE round(v_p_disc  * v_frac) END - round(v_p_disc  * v_frac_prev);
    v_pr    := CASE WHEN v_last THEN v_p_promo ELSE round(v_p_promo * v_frac) END - round(v_p_promo * v_frac_prev);
    v_ly    := CASE WHEN v_last THEN v_p_loyal ELSE round(v_p_loyal * v_frac) END - round(v_p_loyal * v_frac_prev);
    v_frac_prev := v_frac;

    v_child_id := v_order.id || '-' || lower(v_label);

    INSERT INTO orders
    SELECT * FROM jsonb_populate_record(
      NULL::orders,
      to_jsonb(v_order) || jsonb_build_object(
        'id',                        v_child_id,
        'order_number',              v_base_number || '-' || v_label,
        'items',                     v_child_items[v_idx],
        'subtotal',                  v_sub,
        'tax',                       v_t,
        'manual_discount',           v_d,
        'promotion_discount',        v_pr,
        'loyalty_discount',          v_ly,
        'total',                     v_total,
        'idempotency_key',           NULL,
        'payment_status',            'unpaid',
        'payment_type',              NULL,
        'payment_breakdown',         NULL,
        'payment_note',              NULL,
        'payment_confirmed_by',      NULL,
        'payment_confirmed_by_name', NULL,
        'payment_confirmed_at',      NULL,
        'completed_at',              NULL,
        'refund_amount',             NULL,
        'refund_reason',             NULL,
        'refunded_at',               NULL,
        'refunded_by',               NULL,
        'cancel_reason',             NULL,
        'ebm_invoice_id',            NULL,
        'ebm_rcpt_sign',             NULL,
        'ebm_rcpt_no',               NULL,
        'ebm_fiscalized_at',         NULL,
        'split_parent_id',           v_order.id,
        'split_label',               v_label,
        'split_guest',               nullif(trim(coalesce(v_shares -> (v_idx - 1) ->> 'guest', '')), ''),
        'split_count',               v_n,
        'split_parent_number',       v_base_number,
        'split_prev_status',         NULL,
        'split_requested_by',        v_requested_by,
        'split_requested_by_name',   v_requested_by_name,
        'split_approved_by',         p_manager_id,
        'split_approved_by_name',    v_manager_name,
        'split_at',                  v_now,
        'updated_at',                v_now
      )
    );

    v_ids := v_ids || v_child_id;
  END LOOP;

  -- The main bill keeps its items and total as the record.
  UPDATE orders
  SET status                  = 'split',
      split_prev_status       = v_order.status,
      split_count             = v_n,
      split_requested_by      = v_requested_by,
      split_requested_by_name = v_requested_by_name,
      split_approved_by       = p_manager_id,
      split_approved_by_name  = v_manager_name,
      split_at                = v_now,
      updated_at              = v_now
  WHERE id = v_order.id;

  IF p_request_id IS NOT NULL THEN
    PERFORM set_config('app.split_approving', 'on', true);
    UPDATE order_split_requests
    SET status = 'approved', decided_by = p_manager_id, decided_by_name = v_manager_name, decided_at = v_now
    WHERE id = p_request_id;
    PERFORM set_config('app.split_approving', 'off', true);
  END IF;

  -- Any other pending request on this bill is now out of date.
  UPDATE order_split_requests
  SET status = 'rejected', decided_by = p_manager_id, decided_by_name = v_manager_name,
      decided_at = v_now, reject_reason = 'Bill was split another way'
  WHERE order_id = p_order_id AND status = 'pending';

  RETURN jsonb_build_object('children', to_jsonb(v_ids));
END;
$$;

-- ── 4. Undo a split ─────────────────────────────────────────────────────────
-- Only while no split bill is paid, has a payment started, has an EBM invoice,
-- has a void request waiting, or has had items voided. Kitchen/bar progress on
-- the split bills is carried back to the main bill.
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
  v_order       orders%ROWTYPE;
  v_items       jsonb;
  v_new_items   jsonb := '[]'::jsonb;
  v_item        jsonb;
  v_status      text;
  v_rank        integer;
  v_best_rank   integer;
  v_order_rank  integer;
  v_child       record;
  v_child_items jsonb;
  v_ci          jsonb;
  v_now         timestamptz := now();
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

  v_order_rank := NULL;
  FOR v_child IN SELECT * FROM orders WHERE split_parent_id = p_order_id ORDER BY split_label LOOP
    IF lower(coalesce(v_child.payment_status, 'unpaid')) IN ('confirmed', 'paid') THEN
      RAISE EXCEPTION 'Split % has already been paid, so this split cannot be undone.', v_child.split_label;
    END IF;
    IF v_child.payment_type IS NOT NULL OR v_child.payment_breakdown IS NOT NULL THEN
      RAISE EXCEPTION 'A payment was started on split %, so this split cannot be undone.', v_child.split_label;
    END IF;
    IF v_child.ebm_invoice_id IS NOT NULL
       OR EXISTS (SELECT 1 FROM ebm_invoices WHERE order_id::text = v_child.id AND coalesce(status, '') <> 'failed')
       OR EXISTS (SELECT 1 FROM ebm_fiscal_jobs WHERE order_id::text = v_child.id AND status <> 'failed') THEN
      RAISE EXCEPTION 'Split % has an EBM invoice, so this split cannot be undone.', v_child.split_label;
    END IF;
    IF EXISTS (
      SELECT 1 FROM order_cancellation_requests
      WHERE order_id::text = v_child.id AND status = 'pending'
    ) THEN
      RAISE EXCEPTION 'A void request is waiting on split %. Settle it before undoing the split.', v_child.split_label;
    END IF;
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

    -- The least advanced status wins when merging back.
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

  -- Carry each item's kitchen/bar status back from the split bills.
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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    GRANT EXECUTE ON FUNCTION split_order(text, text, jsonb, text, text, text, text, text) TO anon;
    GRANT EXECUTE ON FUNCTION unsplit_order(text, text, text, text) TO anon;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    GRANT EXECUTE ON FUNCTION split_order(text, text, jsonb, text, text, text, text, text) TO authenticated;
    GRANT EXECUTE ON FUNCTION unsplit_order(text, text, text, text) TO authenticated;
  END IF;
END $$;

-- ── 8. Live updates for the manager's approvals list ───────────────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime')
     AND NOT EXISTS (
       SELECT 1 FROM pg_publication_tables
       WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'order_split_requests'
     ) THEN
    ALTER PUBLICATION supabase_realtime ADD TABLE order_split_requests;
  END IF;
END $$;
