# Split Bill — Implementation Plan (draft v2)

> **Status: implemented.** How it was built differs from the plan below in
> these ways:
> - The split runs in the Postgres functions `split_order` and
>   `unsplit_order` (migration `083_split_bills.sql`), called through Supabase
>   RPC, because the frontend talks to Supabase directly. Each function
>   checks the manager's PIN and does the whole split in one step.
> - Splitting is done from the supervisor **Payment Approval** panel, using
>   the Split button. Managers approve requests sent to them under
>   **Cancellation & Split Requests**. There is no entry point on the waiter
>   dashboard yet.
> - EBM: the payment panel's EBM call is turned off today ("CORS issues"), so
>   no EBM invoices are issued for splits or for any other bill. When it's
>   turned back on, each split is fiscalised as its own order and the main
>   bill never is.
> - The record copy prints from a split's card ("Record copy") and from Order
>   History, where a split main bill always prints as the record copy.

## 1. Requirements

1. A table's bill is split **by items**: each item (or part of an item's
   quantity) is given to one guest.
2. **Each split prints as its own receipt** and is paid on its own.
3. The **main bill is kept by the restobar for records**. It is never deleted
   or edited, and it can be printed as a record copy that shows how it was
   split.
4. **A manager must approve** a split before it happens.

The existing feature where the supervisor takes one bill's payment in several
methods (Cash + MoMo, `orders.payment_breakdown`) stays as it is, and it can
also be used on each split.

## 2. How it works

```
Waiter picks items per guest ──► Split request (pending)
                                          │
                  Manager approves (PIN on the spot, or from their dashboard)
                                          │
              Main bill ──► status 'split', kept unchanged for records
                 ├── Split A (#1042-A) ──► own receipt, own payment, own EBM invoice
                 ├── Split B (#1042-B) ──► own receipt, own payment, own EBM invoice
                 └── Split C (#1042-C) ──► ...
```

Each split is a **child order**. It's a normal order with its own items,
total, payment and receipt, linked to the main bill. Why child orders:

- **Receipts**: receipt printing is per order, so each split prints its own
  receipt with no new printing logic.
- **EBM**: fiscalisation is per order (`intentKey = sale:{orderId}`), so each
  guest's receipt gets its own EBM invoice. The main bill is **never**
  fiscalised, so the sale isn't declared twice.
- **Payments and reports**: the Payment Approval panel, payment-method
  reconciliation and revenue all work per order. They only need to skip the
  main bill.

## 3. Manager approval

There are two ways to approve, and both reuse code that already exists:

| Situation | Flow | Reuses |
|-----------|------|--------|
| Manager is beside the waiter or supervisor | Manager picks their name and enters their 4-digit PIN in the split modal, and the split happens immediately | `DiscountModal` pattern (`fetchPinHashes`, `verifyPinAgainstHash`) |
| Manager is elsewhere | Split is saved as a **pending request**, the manager sees it in their approvals list and taps Approve / Reject | `order_cancellation_requests` pattern (void requests) |

Rules:

- Only staff with the **manager** role can approve. Supervisors and waiters
  can only request.
- While a request is pending, the bill is **locked**. No payment, no new
  items, no voids. This stops the bill changing under the proposed split.
- If the bill changes before approval (an item is voided), the request is
  automatically rejected and the waiter has to redo the split.
- Every approval stores who approved it and when, and this is printed on the
  record copy.

## 4. Database (migration `083_split_bills.sql`)

```sql
-- Split requests (pending -> approved / rejected)
CREATE TABLE IF NOT EXISTS order_split_requests (
  id                 text PRIMARY KEY,
  restaurant_id      uuid NOT NULL,
  order_id           uuid NOT NULL REFERENCES orders(id),
  status             text NOT NULL DEFAULT 'pending', -- pending | approved | rejected
  shares             jsonb NOT NULL,  -- [{label, items:[{itemId, quantity}]}]
  reason             text,
  requested_by       text,
  requested_by_name  text,
  decided_by         text,
  decided_by_name    text,
  decided_at         timestamptz,
  reject_reason      text,
  created_at         timestamptz DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_split_request_pending
  ON order_split_requests(order_id) WHERE status = 'pending';

-- Link splits to the main bill
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS split_parent_id  uuid REFERENCES orders(id),
  ADD COLUMN IF NOT EXISTS split_label      text,   -- "A", "B" or guest name
  ADD COLUMN IF NOT EXISTS split_request_id text REFERENCES order_split_requests(id);

CREATE INDEX IF NOT EXISTS idx_orders_split_parent ON orders(split_parent_id);
```

- Add `'split'` to the allowed `orders.status` values (DB constraint, if any,
  and the `OrderStatus` TS type).
- RLS on `order_split_requests` follows `order_cancellation_requests`.

## 5. Backend

### `POST /orders/:id/split-requests`: create a request

Body: `{ shares, reason, requestedBy, requestedByName, approval? }`

- `approval = { managerId, managerName }` is sent when the manager approved
  with a PIN on the spot. The request is then created **and** executed in one
  step. For security the PIN check should move to the backend (send the PIN,
  verify the hash server-side), because a client-side check can be bypassed.
- Validation:
  - The order must be unpaid, not cancelled, not already split, with no
    pending void or split request.
  - There must be 2–10 shares, each with at least one item.
  - Only **active** quantities count (voided lines and partial voids are
    left out).
  - For every line, the quantities across shares must add up exactly to the
    line's quantity. Every item is assigned once and only once. A line can
    be shared (2 of 3 beers to A, 1 to B).

### `POST /split-requests/:id/approve` and `/reject` (manager only)

Approve runs **one transaction** with `SELECT ... FOR UPDATE` on the main bill:

1. Check again that the bill is unchanged since the request was made (compare
   its items and total with the request). If it changed, reject automatically.
2. Create one child order per share:
   - It copies restaurant, table, waiter and customer.
   - It's numbered `#1042-A`, `#1042-B`, and so on.
   - It holds that share's items, with each item's kitchen/bar status as it is.
   - Its `total` is computed from its items.
3. **Discount on the main bill**: spread it across the splits in proportion
   to each split's subtotal, with the last split taking the rounding
   remainder. Copy the discount reason and approver.
4. Set the main bill `status = 'split'`. Its items and total stay **as they
   were**, which is the record.
5. Mark the request approved, with the manager and time.
6. Emit realtime updates for the main bill and each split.
7. **Do not deduct stock again.** Stock was deducted when the items were
   ordered (`decrementInventoryForOrder`); a split only moves items onto
   new orders.

### `POST /orders/:id/unsplit` (manager only)

Allowed only while **no split has been paid**. It deletes the splits and
restores the main bill to its previous status, for when a split was done
wrong.

## 6. Printing

**Split receipt (customer).** This is the normal receipt layout for that split's
order, plus:
- a header line: `Split bill A of 3 · Main bill #1042 · Table 5`
- only that split's items, total, discount share, and payment method(s)
- the EBM fiscal block for that split, as for any paid order

**Main bill record copy (restobar).** A new print layout, available from the
order details and from Reports, that's clearly marked **"RECORD COPY — NOT A
RECEIPT"** and has no EBM block. It shows:
- all original items, the original total and any discount
- "Split into 3 by \<requested by\>, approved by \<manager\> at \<time\>"
- a table of splits: label, items, amount, payment method, paid/unpaid,
  EBM receipt number
- a footer check: sum of splits = main bill total

Waiters and supervisors can print the record copy at any time. Once every
split is paid it shows "Settled via split bill".

## 7. Frontend

**Split bill button.** It appears on the order card in the Waiter dashboard
and in the Payment Approval panel. It shows for unpaid, unsplit orders with 2
or more items or a quantity above 1.

**Split modal:**
1. Choose the number of guests (2–10), with optional names (default
   A, B, C…).
2. A list of items with one chip per guest. Tap to assign. Items with
   quantity above 1 get a stepper per guest.
3. A live total per guest and an **"Unassigned: X RWF"** bar. Continue
   stays disabled until it's 0.
4. Optional reason.
5. Approval step:
   - **"Manager approve here"**: the manager picks their name and enters
     their PIN, and the split happens immediately.
   - **"Send for approval"**: the bill shows a *Split pending approval*
     badge and is locked.

**Manager approvals list.** Split requests appear next to void requests, each
showing the main bill and a side-by-side preview of every split with its
items and totals, with Approve / Reject (reject needs a reason).

**After approval:**
- The main bill leaves the unpaid lists and shows *Split · 1 of 3 paid*
  with a "Print record copy" action.
- The splits are listed under the table ("Table 5 · #1042-A / B / C").
  Each has the usual Confirm payment (multi-method allowed) and Print
  receipt.
- The manager can use "Undo split" while nothing is paid.

## 8. Changes needed elsewhere

These are needed so totals aren't counted twice:

- `fetchUnpaidOrders`, `fetchUnpaidTotals`, `filterPending` (Payment Approval)
  and dashboard unpaid counts must leave out `status = 'split'`.
- Revenue, analytics, reports, KPIs and waiter performance must leave out the
  main bill, counting the splits instead. Grep `.from('orders')` in
  `src/api/analytics.ts`, `ReportsPage`, `RevenueReports`,
  `StaffPerformance` and `backend/src/routes/kpis.ts`.
- `findMergeableOpenOrder` / `fetchOpenOrderById` must never add items to a
  `split` main bill or to a bill with a pending split request. New items for
  the table start a new order.
- Voids: block void requests on a split main bill. Voids happen on the split
  that holds the item.
- Loyalty and credit: these apply per split, never to the main bill.
- Offline: the split needs a connection, so disable the button when offline.

## 9. Build order

1. Migration, types, and the `split` exclusions in §8. These are safe to ship
   alone.
2. Backend request / approve / reject / unsplit, with tests in
   `orders.test.ts`. Cover: shares must cover every item exactly, voided
   lines left out, discount spread and remainder, the bill changing before
   approval, rejecting paid bills, and no stock deduction.
3. Split modal with PIN approval in the Payment Approval panel.
4. Send-for-approval flow and the manager approvals list.
5. Split receipt header and the main bill record copy print.
6. Waiter dashboard entry point and the grouped table view.
7. QA run:
   - split a 3-guest bill and pay each split with a different method
   - check each EBM receipt
   - print the record copy
   - check the daily report total = the original bill
