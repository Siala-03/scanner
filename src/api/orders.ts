import { supabase } from '../lib/supabase';
import type { Order, CreateOrderInput, UpdateOrderStatusInput } from '../types/orders';
import { decrementInventoryForOrder, restoreInventoryForOrder } from './inventory';
import { fetchIpRestriction } from './restaurants';
import {
  getClientPublicIp,
  getCachedIpRestrictionSettings,
  cacheIpRestrictionSettings,
} from '../utils/ipRestriction';

const db = supabase;

function getRestaurantId(): string | undefined {
  if (typeof window !== 'undefined') {
    const direct = localStorage.getItem('restaurantId');
    if (direct && direct.trim()) return direct;

    const authUserRaw = localStorage.getItem('authUser');
    if (authUserRaw) {
      try {
        const authUser = JSON.parse(authUserRaw);
        const fallbackId = authUser?.restaurantId || authUser?.restaurant_id;
        if (typeof fallbackId === 'string' && fallbackId.trim()) {
          localStorage.setItem('restaurantId', fallbackId);
          return fallbackId;
        }
      } catch {
        // Ignore malformed authUser payload and return undefined below
      }
    }

    return undefined;
  }
  return undefined;
}

function getStaffId(): string | null {
  if (typeof window !== 'undefined') {
    return localStorage.getItem('staffId');
  }
  return null;
}

function getStaffName(): string | null {
  if (typeof window === 'undefined') return null;
  const raw = localStorage.getItem('authUser');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const name = parsed?.name;
    return typeof name === 'string' && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

export interface OrderCancellationRequest {
  id: string;
  order_id: string;
  restaurant_id: string;
  status: 'pending' | 'approved' | 'rejected';
  reason: string | null;
  // Item ids the request targets. Empty = whole order (legacy behavior, also
  // used when every item on the order was selected).
  item_ids: string[];
  // How many of each targeted item to void (e.g. 2 of 6). Missing = all of it.
  item_quantities: Record<string, number>;
  requested_by: string | null;
  requested_by_name: string | null;
  requested_at: string;
  reviewed_by: string | null;
  reviewed_by_name: string | null;
  reviewed_at: string | null;
  review_notes: string | null;
  created_at: string;
  updated_at: string;
}

function generateShortOrderNumber(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let value = '';
  for (let i = 0; i < 7; i += 1) {
    value += chars[Math.floor(Math.random() * chars.length)];
  }
  return value;
}

export async function fetchOrders(status?: string, restaurantId?: string): Promise<Order[]> {
  const restaurant = restaurantId || getRestaurantId();

  // Fetch orders from the last 48 hours — keeps the payload small regardless of history size.
  const since = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

  // Only superadmin may fetch without a restaurant filter; everyone else gets nothing.
  if (!restaurant) {
    const role = typeof window !== 'undefined' ? localStorage.getItem('staffRole') : null;
    if (role !== 'superadmin') return [];
    const { data, error } = await db
      .from('orders')
      .select('*')
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(500);
    if (error) return [];
    return (data ?? []) as Order[];
  }

  let query = db
    .from('orders')
    .select('*')
    .eq('restaurant_id', restaurant)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(500);

  if (status && status !== 'all') {
    query = query.eq('status', status);
  }

  const { data, error } = await query;
  if (error) return [];
  return (data ?? []) as Order[];
}

export async function fetchUnpaidOrders(restaurantId?: string): Promise<Order[]> {
  const restaurant = restaurantId || getRestaurantId();
  if (!restaurant) return [];

  // Filter on the server so we never hit the 1000-row Supabase default limit.
  // Only orders that are not confirmed/paid and not cancelled are returned.
  // The main bill of a split is a record only: its splits are paid instead.
  const { data, error } = await db
    .from('orders')
    .select('*')
    .eq('restaurant_id', restaurant)
    .not('payment_status', 'in', '("confirmed","paid")')
    .not('status', 'in', '("cancelled","split")')
    .order('created_at', { ascending: false });

  if (error) {
    console.warn('[fetchUnpaidOrders] Query failed, falling back to fetchOrders:', error.message);
    const all = await fetchOrders('all', restaurant);
    return all.filter((o: any) =>
      o.payment_status !== 'confirmed' && o.payment_status !== 'paid' && o.status !== 'cancelled' && o.status !== 'split'
    );
  }

  return (data ?? []) as Order[];
}

export async function fetchOrdersByDateRange(startDate: string, endDate: string, restaurantId?: string): Promise<Order[]> {
  const restaurant = restaurantId || getRestaurantId();
  if (!restaurant) return [];

  // Supabase caps every response at 1,000 rows (a larger .limit() is silently
  // ignored), so page through the range. MAX_ROWS guards against runaway loads.
  const PAGE = 1000;
  const MAX_ROWS = 50_000;
  const rows: Order[] = [];
  for (let from = 0; from < MAX_ROWS; from += PAGE) {
    const { data, error } = await db
      .from('orders')
      .select('*')
      .eq('restaurant_id', restaurant)
      .gte('created_at', startDate)
      .lte('created_at', endDate)
      .order('created_at', { ascending: false })
      .range(from, from + PAGE - 1);
    if (error) {
      if (rows.length === 0) throw error; // let the caller show a load error
      break;
    }
    rows.push(...((data ?? []) as Order[]));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

// Page through a filtered orders query (Supabase caps each response at 1,000 rows).
async function fetchAllOrderRows(
  columns: string,
  filter: (q: any) => any,
  restaurantId?: string,
): Promise<any[]> {
  const restaurant = restaurantId || getRestaurantId();
  if (!restaurant) return [];
  const PAGE = 1000;
  const rows: any[] = [];
  for (let from = 0; from < 50_000; from += PAGE) {
    const { data, error } = await filter(
      db.from('orders').select(columns).eq('restaurant_id', restaurant),
    ).order('id').range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data ?? []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

/** Every unpaid, non-cancelled order, however old (the live list only holds 48 h). */
export async function fetchUnpaidTotals(restaurantId?: string): Promise<{ count: number; total: number }> {
  const rows = await fetchAllOrderRows(
    'total',
    (q) => q.not('payment_status', 'in', '("confirmed","paid")').not('status', 'in', '("cancelled","split")'),
    restaurantId,
  );
  return { count: rows.length, total: rows.reduce((s, r) => s + (Number(r.total) || 0), 0) };
}

/** Orders whose payment was confirmed at or after `sinceIso`, for "collected today". */
export async function fetchPaymentsConfirmedSince(sinceIso: string, restaurantId?: string): Promise<any[]> {
  return fetchAllOrderRows(
    'id, total, status, payment_status, payment_type, payment_breakdown',
    (q) => q.gte('payment_confirmed_at', sinceIso),
    restaurantId,
  );
}

export async function fetchKitchenOrders(restaurantId?: string): Promise<Order[]> {
  const restaurant = restaurantId || getRestaurantId();
  if (!restaurant) return [];

  // Only look back 24 hours — orders older than that are stale and should
  // never keep a table marked as occupied/urgent.
  const since = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();

  const { data, error } = await db
    .from('orders')
    .select('*')
    .eq('restaurant_id', restaurant)
    .in('status', ['pending', 'verified', 'preparing', 'ready'])
    .gte('created_at', since)
    .order('created_at', { ascending: true });

  if (error) return [];
  return (data ?? []) as Order[];
}

/** Returns the exact total order count for a restaurant without fetching rows. */
export async function fetchOrderCount(restaurantId?: string): Promise<number> {
  const restaurant = restaurantId || getRestaurantId();
  if (!restaurant) return 0;

  const { count, error } = await db
    .from('orders')
    .select('*', { count: 'exact', head: true })
    .eq('restaurant_id', restaurant);

  if (error) return 0;
  return count ?? 0;
}

export async function fetchOrderById(id: string): Promise<Order> {
  const restaurantId = getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');

  const { data, error } = await db
    .from('orders')
    .select('*')
    .eq('id', id)
    .eq('restaurant_id', restaurantId)
    .single();

  if (error) throw error;
  return data as Order;
}

/** Look up which staff member is assigned to a given table for a restaurant. */
async function lookupAssignedWaiter(restaurantId: string, tableNumber: number): Promise<string | null> {
  try {
    const query = db
      .from('staff')
      .select('id, assigned_tables')
      .eq('restaurant_id', restaurantId)
      .not('assigned_tables', 'is', null);

    const { data } = await withTimeout(query, 5000, { data: null } as any);

    if (!data) return null;
    for (const row of data) {
      const tables: number[] = Array.isArray(row.assigned_tables) ? row.assigned_tables : [];
      if (tables.includes(tableNumber)) return row.id;
    }
  } catch {
    // Non-fatal — order creation continues without assignment
  }
  return null;
}

const MERGEABLE_ORDER_STATUSES = ['pending', 'verified', 'preparing', 'ready', 'served'];

function withTimeout<T>(promise: Promise<T>, ms: number, fallback: T): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((resolve) => setTimeout(() => resolve(fallback), ms)),
  ]);
}

export async function findMergeableOpenOrder(
  tableNumber: number,
  restaurantId?: string,
  maxAgeMinutes = 120
): Promise<Order | null> {
  const restaurant = restaurantId || getRestaurantId();
  if (!restaurant || !Number.isInteger(tableNumber) || tableNumber <= 0 || tableNumber === 999) {
    return null;
  }

  const cutoff = new Date(Date.now() - maxAgeMinutes * 60_000).toISOString();

  const query = db
    .from('orders')
    .select('*')
    .eq('restaurant_id', restaurant)
    .eq('table_number', tableNumber)
    .in('status', MERGEABLE_ORDER_STATUSES)
    .gte('created_at', cutoff)
    .order('updated_at', { ascending: false })
    .limit(6);

  const { data, error } = await withTimeout(query, 8000, { data: null, error: null } as any);

  if (error || !Array.isArray(data) || data.length === 0) {
    return null;
  }

  // Never add items to one guest's split of a split bill.
  const target = data.find((row: any) => {
    const paymentStatus = String(row?.payment_status ?? row?.paymentStatus ?? 'unpaid').toLowerCase();
    return paymentStatus !== 'confirmed' && paymentStatus !== 'paid' && !row?.split_parent_id;
  });

  return (target ?? null) as Order | null;
}

/** A specific order, if it still belongs to this restaurant and can take more items. */
async function fetchOpenOrderById(orderId: string, restaurantId?: string): Promise<Order | null> {
  const restaurant = restaurantId || getRestaurantId();
  if (!restaurant || !orderId) return null;
  const { data, error } = await withTimeout(
    db.from('orders').select('*').eq('id', orderId).eq('restaurant_id', restaurant).maybeSingle() as unknown as Promise<any>,
    8000,
    { data: null, error: null } as any,
  );
  if (error || !data) return null;
  const paymentStatus = String(data.payment_status ?? data.paymentStatus ?? 'unpaid').toLowerCase();
  const open = MERGEABLE_ORDER_STATUSES.includes(data.status) && paymentStatus !== 'confirmed' && paymentStatus !== 'paid' && !data.split_parent_id;
  return open ? (data as Order) : null;
}

export async function createOrder(order: CreateOrderInput): Promise<Order> {
  const restaurantId = (order as any).restaurantId || getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');

  const parseOrderItems = (raw: unknown): any[] => {
    if (Array.isArray(raw)) return raw;
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [];
  };

  const mergeNotes = (existing: unknown, incoming: unknown): string | null => {
    const left = typeof existing === 'string' ? existing.trim() : '';
    const right = typeof incoming === 'string' ? incoming.trim() : '';
    if (!left && !right) return null;
    if (!left) return right;
    if (!right) return left;
    if (left === right) return left;
    return `${left}\n${right}`;
  };

  // IP restriction — skip for online orders (table 999 = delivery/takeaway via QR)
  const isOnline = order.tableNumber === 999;
  if (!isOnline && typeof window !== 'undefined') {
    try {
      let ipSettings = getCachedIpRestrictionSettings(restaurantId);
      if (!ipSettings) {
        ipSettings = await withTimeout(
          fetchIpRestriction(restaurantId),
          5000,
          { enabled: false, allowedIps: [] }
        );
        cacheIpRestrictionSettings(restaurantId, ipSettings);
      }
      if (ipSettings.enabled && ipSettings.allowedIps.length > 0) {
        const clientIp = await getClientPublicIp();
        if (!clientIp || !ipSettings.allowedIps.includes(clientIp)) {
          throw new Error(
            'Orders can only be placed from within the restaurant network. ' +
            'Please connect to the restaurant Wi-Fi and try again.'
          );
        }
      }
    } catch (err: any) {
      // Re-throw IP restriction errors; swallow transient lookup failures
      if (err.message?.includes('restaurant network')) throw err;
      console.warn('[createOrder] IP restriction check failed (non-blocking):', err.message);
    }
  }

  const staffId = getStaffId();
  const staffRole = typeof window !== 'undefined' ? localStorage.getItem('staffRole') : null;
  const orderId = `order-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  const orderNumber = generateShortOrderNumber();

  const items = order.items.map((item, index) => ({
    id: `item-${Date.now()}-${index}`,
    menu_item_id: item.menuItemId,
    menu_item_name: item.menuItemName,
    quantity: item.quantity,
    unit_price: item.unitPrice,
    total_price: item.quantity * item.unitPrice,
    notes: item.notes || null,
    category: (item as any).category || null,
    requires_kitchen: (item as any).requiresKitchen ?? null,
    ...(item.accompaniment ? { accompaniment: item.accompaniment } : {}),
    status: 'pending',
    round: 1,
  }));

  const total = items.reduce((sum, item) => sum + item.total_price, 0);

  // Resolve which waiter should be assigned to this order:
  // 1. If explicitly provided in input, use that.
  // 2. If the creator is a waiter, assign to them.
  // 3. Otherwise, look up the waiter assigned to the table.
  // 4. Fallback: always record the staffId as responsible so the order stays visible.
  let assignedWaiterId: string | null = (order as any).assignedWaiterId ?? null;
  if (!assignedWaiterId) {
    if (staffId && staffRole === 'waiter') {
      assignedWaiterId = staffId;
    } else if (order.tableNumber != null) {
      assignedWaiterId = await lookupAssignedWaiter(restaurantId, order.tableNumber);
    }
    // Final fallback: record the creator so the order is never orphaned.
    // Waiter portals use created_by as a secondary ownership check.
    if (!assignedWaiterId && staffId && staffRole === 'waiter') {
      assignedWaiterId = staffId;
    }
  }

  const isOnlineOrder = order.tableNumber === 999;

  const idempotencyKey = (order as any).idempotencyKey || crypto.randomUUID();

  const shouldAttemptTabMerge =
    Number.isInteger(order.tableNumber) &&
    Number(order.tableNumber) > 0 &&
    Number(order.tableNumber) !== 999 &&
    (order as any).allowMergeToOpenTab === true;

  if (shouldAttemptTabMerge) {
    // Merge into the exact order the staff member chose. Guessing "the most
    // recently updated open order on the table" picked the wrong one whenever a
    // table had two open orders, so the receipt printed a different order.
    const explicitTargetId = (order as any).mergeIntoOrderId as string | undefined;
    let mergeTarget = explicitTargetId
      ? await fetchOpenOrderById(explicitTargetId, restaurantId)
      : await findMergeableOpenOrder(Number(order.tableNumber), restaurantId);

    // Retry when someone else changed the order between our read and our write
    // (optimistic lock miss) instead of silently splitting off a new order.
    for (let attempt = 0; mergeTarget && attempt < 3; attempt++) {
      const existingItems = parseOrderItems((mergeTarget as any).items);
      const existingSubtotal = Number((mergeTarget as any).subtotal ?? (mergeTarget as any).total ?? 0);
      const existingTax = Number((mergeTarget as any).tax ?? 0);
      const mergedSubtotal = existingSubtotal + total;
      const mergedTotal = mergedSubtotal + existingTax;
      const mergedNotes = mergeNotes((mergeTarget as any).notes, order.notes);

      // Assign next round number to new items
      const maxRound = existingItems.reduce((max: number, i: any) => Math.max(max, i.round ?? 1), 1);
      const nextRound = maxRound + 1;
      const roundedItems = items.map(i => ({ ...i, round: nextRound }));

      const mergedRequiresKitchen = Boolean((mergeTarget as any).requires_kitchen ?? (mergeTarget as any).requiresKitchen) || Boolean(order.requiresKitchen);
      const mergeStatus = staffRole === 'waiter' ? (mergedRequiresKitchen ? 'verified' : 'ready') : 'pending';
      const mergePayloads: Array<Record<string, unknown>> = [
        {
          items: [...existingItems, ...roundedItems],
          subtotal: mergedSubtotal,
          total: mergedTotal,
          notes: mergedNotes,
          status: mergeStatus,
          payment_status: 'unpaid',
          requires_kitchen: mergedRequiresKitchen,
          assigned_waiter_id: (mergeTarget as any).assigned_waiter_id || assignedWaiterId,
          updated_at: new Date().toISOString(),
        },
        {
          items: [...existingItems, ...roundedItems],
          subtotal: mergedSubtotal,
          total: mergedTotal,
          notes: mergedNotes,
          status: mergeStatus,
          payment_status: 'unpaid',
          updated_at: new Date().toISOString(),
        },
        {
          items: [...existingItems, ...roundedItems],
          total: mergedTotal,
          status: mergeStatus,
          updated_at: new Date().toISOString(),
        },
      ];

      let lockMiss = false;
      for (const payload of mergePayloads) {
        let mergeQuery = db
          .from('orders')
          .update(payload)
          .eq('id', (mergeTarget as any).id);

        if ((mergeTarget as any).updated_at) {
          mergeQuery = mergeQuery.eq('updated_at', (mergeTarget as any).updated_at);
        }

        const mergeResult = await withTimeout(mergeQuery.select().maybeSingle(), 5000, { data: null, error: { message: 'Merge timed out' } } as any);
        if (!mergeResult.error && mergeResult.data) {
          try {
            await decrementInventoryForOrder(
              order.items.map(item => ({ menuItemId: item.menuItemId, quantity: item.quantity, menuItemName: item.menuItemName })),
              { reference: String((mergeResult.data as any).order_number || orderNumber), performedBy: staffId || undefined }
            );
          } catch (err) {
            console.warn('[createOrder] Inventory decrement failed after merge:', err);
          }
          return mergeResult.data as Order;
        }

        // No error but no row: the order changed since we read it, so re-read and retry.
        if (!mergeResult.error && !mergeResult.data) {
          lockMiss = true;
          break;
        }

        // Timeout or server error: stop (as before). After a timeout the update may
        // still have landed, so retrying could add the items twice.
        break;
      }

      if (!lockMiss) break; // create a new order instead
      mergeTarget = await fetchOpenOrderById((mergeTarget as any).id, restaurantId);
    }
  }

  // Waiter-placed orders skip "incoming" — they are already approved by definition.
  // Kitchen orders go to "verified" so the KDS picks them up; non-kitchen go straight to "ready".
  const isWaiterPlaced = staffRole === 'waiter' && !isOnlineOrder;
  const initialStatus = isWaiterPlaced
    ? (order.requiresKitchen ? 'verified' : 'ready')
    : 'pending';

  const payload: Record<string, unknown> = {
    id: orderId,
    order_number: orderNumber,
    table_number: order.tableNumber,
    customer_name: order.customerName || null,
    customer_phone: (order as any).customerPhone || null,
    customer_id: order.customerId || null,
    status: initialStatus,
    idempotency_key: idempotencyKey,
    items,
    subtotal: total,
    tax: 0,
    total,
    notes: order.notes || null,
    created_by: staffId,
    payment_status: 'unpaid',
    restaurant_id: restaurantId,
    assigned_waiter_id: assignedWaiterId,
  };

  // Optional columns — only include if the schema supports them.
  // Each is wrapped in its own insert attempt via the fallback loop below.
  const optionalColumns: Record<string, unknown> = {
    requires_kitchen: order.requiresKitchen ?? false,
    is_online_order: isOnlineOrder,
    customer_email: (order as any).customerEmail || null,
    customer_address: (order as any).customerAddress || null,
  };

  // Try with all optional columns, then drop them one-by-one on failure
  const optionalKeys = Object.keys(optionalColumns);

  for (let drop = 0; drop <= optionalKeys.length; drop++) {
    const attempt = { ...payload };
    for (let i = drop; i < optionalKeys.length; i++) {
      // skip — don't add columns we've already dropped
    }
    // Add optional columns that haven't been dropped yet
    for (let i = drop; i < optionalKeys.length; i++) {
      attempt[optionalKeys[i]] = optionalColumns[optionalKeys[i]];
    }

    const result = await withTimeout(
      db.from('orders').insert(attempt).select().single(),
      5000,
      { data: null, error: { message: 'Request timed out', code: 'TIMEOUT' } } as any
    );

    // Timeout is not a schema error — retrying with fewer columns won't help
    if (result.error?.code === 'TIMEOUT') {
      throw result.error;
    }

    if (result.error?.code === '23505') {
      const { data: existing } = await withTimeout(
        db.from('orders').select('*')
          .or(`idempotency_key.eq.${idempotencyKey},id.eq.${orderId}`)
          .limit(1)
          .single(),
        5000,
        { data: null } as any
      );
      if (existing) return existing as Order;
    }

    if (!result.error) {
      // Success — decrement inventory (best-effort)
      try {
        await decrementInventoryForOrder(
          order.items.map(item => ({ menuItemId: item.menuItemId, quantity: item.quantity, menuItemName: item.menuItemName })),
          { reference: orderNumber, performedBy: staffId || undefined }
        );
      } catch (err) {
        console.warn('[createOrder] Inventory decrement failed:', err);
      }
      return result.data as Order;
    }

    // Auth/permission errors are not retryable — fail immediately
    if (result.error?.code === '42501' || result.error?.code === 'PGRST301' ||
        result.error?.message?.includes('row-level security')) {
      throw result.error;
    }

    if (drop < optionalKeys.length) {
      console.warn(`[createOrder] Insert failed (dropping "${optionalKeys[drop]}"):`, result.error.message);
    } else {
      throw result.error;
    }
  }

  throw new Error('Order creation failed after all attempts');
}

export async function updateOrderStatus(
  id: string,
  statusUpdate: UpdateOrderStatusInput
): Promise<Order> {
  const restaurantId = getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');
  const now = new Date().toISOString();
  const fullUpdates: Record<string, unknown> = {
    status: statusUpdate.status,
    updated_at: now,
  };

  if (statusUpdate.assignedTo !== undefined) {
    fullUpdates.assigned_to = statusUpdate.assignedTo;
    fullUpdates.assigned_waiter_id = statusUpdate.assignedTo;
  }

  if (statusUpdate.status === 'served' || (statusUpdate.status as string) === 'completed') {
    fullUpdates.completed_at = now;
  }

  if (statusUpdate.status === 'cancelled') {
    fullUpdates.cancelled_at = now;
    if (statusUpdate.cancellationReason) {
      fullUpdates.cancellation_note = statusUpdate.cancellationReason;
    }
    if (statusUpdate.cancelledBy) {
      fullUpdates.cancelled_by_name = statusUpdate.cancelledBy;
    }
  }

  let result = await db.from('orders').update(fullUpdates).eq('id', id).eq('restaurant_id', restaurantId).select().single();

  // If full update fails, try assignment-only variants before dropping waiter linkage.
  if (result.error) {
    console.warn('[updateOrderStatus] Full update failed, retrying with fallback variants:', result.error.message);

    if (statusUpdate.assignedTo !== undefined) {
      result = await db
        .from('orders')
        .update({
          status: statusUpdate.status,
          assigned_waiter_id: statusUpdate.assignedTo,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .eq('restaurant_id', restaurantId)
        .select()
        .single();
    }

    if (result.error && statusUpdate.assignedTo !== undefined) {
      result = await db
        .from('orders')
        .update({
          status: statusUpdate.status,
          assigned_to: statusUpdate.assignedTo,
          updated_at: new Date().toISOString(),
        })
        .eq('id', id)
        .eq('restaurant_id', restaurantId)
        .select()
        .single();
    }

    if (result.error) {
      result = await db
        .from('orders')
        .update({ status: statusUpdate.status, updated_at: new Date().toISOString() })
        .eq('id', id)
        .eq('restaurant_id', restaurantId)
        .select()
        .single();
    }
  }

  if (result.error) throw result.error;
  return result.data as Order;
}

export interface PaymentBreakdownEntry {
  method: string;   // 'Cash', 'Card', 'Mobile Money', 'Bank Transfer', etc.
  amount: number;
  reference?: string; // MOMO ref, card last-4, etc.
}

/**
 * Apply (or replace) a manager-approved discount on an unpaid order.
 * The discount comes off orders.total, so the payment, receipt and revenue all
 * use the discounted amount. Re-applying replaces the previous discount; an
 * amount of 0 removes it. Needs migration 082.
 */
export async function applyOrderDiscount(
  orderId: string,
  opts: { amount: number; percent?: number | null; reason: string; approvedBy: string; approvedByName: string },
): Promise<Order> {
  const restaurantId = getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');

  const { data: current, error: readError } = await db
    .from('orders')
    .select('total, manual_discount, payment_status')
    .eq('id', orderId)
    .eq('restaurant_id', restaurantId)
    .maybeSingle();
  if (readError) {
    if (/manual_discount/.test(readError.message || '')) {
      throw new Error('Discounts need a database update first (migration 082).');
    }
    throw readError;
  }
  if (!current) throw new Error('Order not found');
  const paid = ['confirmed', 'paid'].includes(String(current.payment_status ?? '').toLowerCase());
  if (paid) throw new Error('This order is already paid.');

  // Undo any earlier discount, then take off the new one.
  const fullTotal = (Number(current.total) || 0) + (Number(current.manual_discount) || 0);
  const amount = Math.min(Math.max(0, Math.round(opts.amount * 100) / 100), fullTotal);

  const fields: Record<string, unknown> = {
      total: fullTotal - amount,
      manual_discount: amount,
      discount_percent: opts.percent ?? null,
      discount_reason: amount > 0 ? opts.reason : null,
      discount_approved_by: amount > 0 ? opts.approvedBy : null,
      discount_approved_by_name: amount > 0 ? opts.approvedByName : null,
      discount_approved_at: amount > 0 ? new Date().toISOString() : null,
      updated_at: new Date().toISOString(),
  };
  const save = () =>
    db.from('orders').update(fields).eq('id', orderId).eq('restaurant_id', restaurantId).select().single();
  let { data, error } = await save();
  // 082 may have been run before discount_percent was added to it; the receipt
  // then shows the amount only.
  if (error && /discount_percent/.test(error.message || '')) {
    delete fields.discount_percent;
    ({ data, error } = await save());
  }
  if (error) throw error;
  return data as Order;
}

export async function confirmPayment(
  orderId: string,
  opts: {
    paymentType?: string;
    paymentBreakdown?: PaymentBreakdownEntry[];
    confirmedBy?: string;
    confirmedByName?: string;
    restaurantId?: string;
    note?: string;
  }
): Promise<Order> {
  const restaurantId = opts.restaurantId || getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');
  const now = new Date().toISOString();

  const paymentFields: Record<string, unknown> = {
    payment_type: opts.paymentType || null,
    payment_breakdown: opts.paymentBreakdown || null,
    payment_note: opts.note || null,
  };

  const confirmedByFields: Record<string, unknown> = {
    payment_confirmed_by: opts.confirmedBy || null,
    payment_confirmed_by_name: opts.confirmedByName || null,
    payment_confirmed_at: now,
  };

  const baseFields: Record<string, unknown> = {
    payment_status: 'confirmed',
    status: 'served',
    completed_at: now,
    updated_at: now,
  };

  const coreFields: Record<string, unknown> = {
    status: 'served',
    updated_at: now,
  };

  const attempts = [
    { ...baseFields, ...confirmedByFields, ...paymentFields },
    { ...baseFields },
    { ...coreFields, payment_status: 'confirmed' },
  ];

  let result: any;
  for (const payload of attempts) {
    result = await withTimeout(
      db.from('orders').update(payload).eq('id', orderId).eq('restaurant_id', restaurantId).select().single(),
      5000,
      { data: null, error: { message: 'Request timed out', code: 'TIMEOUT' } } as any
    );
    if (!result.error) return result.data as Order;
    if (result.error?.code === 'TIMEOUT') break;
    console.warn('[confirmPayment] Attempt failed, trying smaller payload:', result.error.message);
  }

  throw result?.error || new Error('Failed to confirm payment');
}

export async function updateOrderItemStatus(
  orderId: string,
  itemId: string,
  status: string
): Promise<Order> {
  const restaurantId = getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');
  const { data: order, error: fetchError } = await db
    .from('orders')
    .select('items')
    .eq('id', orderId)
    .eq('restaurant_id', restaurantId)
    .single();

  if (fetchError) throw fetchError;

  const updatedItems = (order.items || []).map((item: any) =>
    item.id === itemId ? { ...item, status } : item
  );

  const { data, error } = await db
    .from('orders')
    .update({
      items: updatedItems,
      updated_at: new Date().toISOString()
    })
    .eq('id', orderId)
    .eq('restaurant_id', restaurantId)
    .select()
    .single();

  if (error) throw error;
  return data as Order;
}

export async function cancelOrder(id: string, reason?: string): Promise<void> {
  const restaurantId = getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');
  // Fetch items before cancelling so we can restore inventory
  const { data: order } = await db
    .from('orders')
    .select('items, order_number')
    .eq('id', id)
    .eq('restaurant_id', restaurantId)
    .single();

  let { error } = await db
    .from('orders')
    .update({
      status: 'cancelled',
      ...(reason ? { cancel_reason: reason } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq('id', id)
    .eq('restaurant_id', restaurantId);

  // PGRST204 = column not in schema cache (migration 074 not yet applied) — retry without it
  if (error?.code === 'PGRST204') {
    ({ error } = await db
      .from('orders')
      .update({ status: 'cancelled', updated_at: new Date().toISOString() })
      .eq('id', id)
      .eq('restaurant_id', restaurantId));
  }

  if (error) throw error;

  // Restore inventory for the cancelled items (best-effort, non-blocking)
  if (order) {
    const rawItems = typeof order.items === 'string'
      ? (() => { try { return JSON.parse(order.items); } catch { return []; } })()
      : (order.items ?? []);
    const items = Array.isArray(rawItems) ? rawItems : [];
    const restoreList = items
      .map((item: any) => ({
        menuItemId: item.menuItemId ?? item.menu_item_id ?? '',
        quantity: Number(item.quantity) || 0,
      }))
      .filter((i) => i.menuItemId && i.quantity > 0);

    if (restoreList.length > 0) {
      try {
        await restoreInventoryForOrder(restoreList, {
          reference: order.order_number ?? id,
          reason: reason ?? 'Order cancelled',
        });
      } catch (err) {
        console.warn('[cancelOrder] Inventory restore failed:', err);
      }
    }
  }
}

// jsonb should already deserialize to an array via supabase-js, but stay defensive
// like the rest of this file in case a raw string ever comes back.
// item_ids entries are plain ids (void the whole line) or { id, qty } (void part
// of it). Both shapes live in the same jsonb column, so no migration is needed.
function normalizeCancellationRequest(raw: any): OrderCancellationRequest {
  let entries = raw?.item_ids;
  if (typeof entries === 'string') {
    try { entries = JSON.parse(entries); } catch { entries = []; }
  }
  const ids: string[] = [];
  const quantities: Record<string, number> = {};
  (Array.isArray(entries) ? entries : []).forEach((e: any) => {
    if (typeof e === 'string') ids.push(e);
    else if (e && typeof e.id === 'string') {
      ids.push(e.id);
      if (Number(e.qty) > 0) quantities[e.id] = Number(e.qty);
    }
  });
  return { ...raw, item_ids: ids, item_quantities: quantities } as OrderCancellationRequest;
}

export async function requestOrderCancellation(
  orderId: string,
  opts?: {
    reason?: string; restaurantId?: string; requestedBy?: string; requestedByName?: string; itemIds?: string[];
    /** Partial voids: how many of an item to void. Omitted ids are voided in full. */
    itemQuantities?: Record<string, number>;
  }
): Promise<OrderCancellationRequest> {
  const restaurantId = opts?.restaurantId || getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');

  const { data: existingPending, error: existingError } = await db
    .from('order_cancellation_requests')
    .select('*')
    .eq('order_id', orderId)
    .eq('restaurant_id', restaurantId)
    .eq('status', 'pending')
    .maybeSingle();

  if (existingError) throw existingError;
  if (existingPending) return normalizeCancellationRequest(existingPending);

  const now = new Date().toISOString();
  const payload = {
    id: `ocr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    order_id: orderId,
    restaurant_id: restaurantId,
    status: 'pending' as const,
    reason: opts?.reason?.trim() || null,
    item_ids: (opts?.itemIds ?? []).map((id) =>
      opts?.itemQuantities?.[id] ? { id, qty: opts.itemQuantities[id] } : id,
    ),
    requested_by: opts?.requestedBy || getStaffId(),
    requested_by_name: opts?.requestedByName || getStaffName(),
    requested_at: now,
    reviewed_by: null,
    reviewed_by_name: null,
    reviewed_at: null,
    review_notes: null,
    updated_at: now,
  };

  const { data, error } = await db
    .from('order_cancellation_requests')
    .insert(payload)
    .select()
    .single();

  if (error) throw error;
  return normalizeCancellationRequest(data);
}

export async function fetchCancellationRequestByOrderId(
  orderId: string
): Promise<OrderCancellationRequest | null> {
  const { data, error } = await db
    .from('order_cancellation_requests')
    .select('*')
    .eq('order_id', orderId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) { console.error('fetchCancellationRequestByOrderId error:', error); return null; }
  return data ? normalizeCancellationRequest(data) : null;
}

export async function fetchOrderCancellationRequests(
  status: 'pending' | 'approved' | 'rejected' | 'all' = 'all',
  restaurantId?: string
): Promise<OrderCancellationRequest[]> {
  const tenantId = restaurantId || getRestaurantId();
  if (!tenantId) return [];

  let query = db
    .from('order_cancellation_requests')
    .select('*')
    .eq('restaurant_id', tenantId)
    .order('created_at', { ascending: false });

  if (status !== 'all') query = query.eq('status', status);

  const { data, error } = await query;
  if (error) throw error;
  return (data || []).map(normalizeCancellationRequest);
}

/**
 * Cancel specific items on an order rather than the whole order. Items are kept
 * in place with status: 'cancelled' (not deleted) so receipts/kitchen history
 * still show what was voided and why; subtotal/total are recalculated from the
 * remaining live items. If every item ends up cancelled, the whole order is
 * cancelled instead via cancelOrder so it doesn't linger as an "active" order
 * with nothing left on it.
 */
export async function cancelOrderItems(
  orderId: string,
  itemIds: string[],
  reason?: string,
  /** How many of each item to void; an item not listed is voided in full. */
  quantities: Record<string, number> = {},
): Promise<void> {
  const restaurantId = getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');
  if (!itemIds.length) throw new Error('No items specified for cancellation');

  const { data: order, error: fetchErr } = await db
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .eq('restaurant_id', restaurantId)
    .single();

  if (fetchErr) throw fetchErr;
  if (!order) throw new Error('Order not found');

  const rawItems = typeof (order as any).items === 'string'
    ? (() => { try { return JSON.parse((order as any).items); } catch { return []; } })()
    : ((order as any).items ?? []);
  const items = Array.isArray(rawItems) ? rawItems : [];

  const idSet = new Set(itemIds);
  const isLive = (i: any) => i.status !== 'cancelled';
  const now = Date.now();
  const cancelledItems: any[] = [];
  const updatedItems: any[] = [];

  items.forEach((i: any) => {
    if (!idSet.has(i.id) || !isLive(i)) { updatedItems.push(i); return; }
    const qty = Number(i.quantity) || 0;
    const voidQty = Math.min(qty, Math.max(1, Math.floor(Number(quantities[i.id]) || qty)));
    const unit = Number(i.unit_price ?? i.unitPrice ?? (qty ? Number(i.total_price ?? i.totalPrice ?? 0) / qty : 0)) || 0;
    if (voidQty >= qty) {
      const whole = { ...i, status: 'cancelled', cancel_reason: reason || null };
      updatedItems.push(whole);
      cancelledItems.push(whole);
      return;
    }
    // Partial void (e.g. 2 of 6 returned): the line keeps the rest, and the
    // returned quantity is recorded as its own cancelled line for the audit trail.
    const keep = qty - voidQty;
    updatedItems.push({ ...i, quantity: keep, total_price: unit * keep, totalPrice: unit * keep });
    const voided = {
      ...i,
      id: `${i.id}-void-${now}`,
      quantity: voidQty,
      total_price: unit * voidQty,
      totalPrice: unit * voidQty,
      status: 'cancelled',
      cancel_reason: reason || null,
    };
    updatedItems.push(voided);
    cancelledItems.push(voided);
  });

  if (cancelledItems.length === 0) throw new Error('No matching items found to cancel');

  const remainingItems = updatedItems.filter(isLive);
  if (remainingItems.length === 0) {
    // Every item requested — same end state as cancelling the whole order.
    await cancelOrder(orderId, reason);
    return;
  }

  // Only live items count; earlier voids used to be added back into the total.
  const newSubtotal = remainingItems.reduce(
    (sum: number, i: any) => sum + Number(i.total_price ?? i.totalPrice ?? 0), 0
  );
  const existingTax = Number((order as any).tax ?? 0);
  // Keep any manager-approved discount, but never more than what's left.
  const discount = Math.min(Number((order as any).manual_discount ?? 0) || 0, newSubtotal + existingTax);
  const newTotal = newSubtotal + existingTax - discount;

  const { error: updateErr } = await db
    .from('orders')
    .update({
      items: updatedItems,
      subtotal: newSubtotal,
      total: newTotal,
      ...(discount !== Number((order as any).manual_discount ?? 0) ? { manual_discount: discount } : {}),
      updated_at: new Date().toISOString(),
    })
    .eq('id', orderId)
    .eq('restaurant_id', restaurantId);

  if (updateErr) throw updateErr;

  const restoreList = cancelledItems
    .map((item: any) => ({
      menuItemId: item.menuItemId ?? item.menu_item_id ?? '',
      quantity: Number(item.quantity) || 0,
      menuItemName: item.menuItemName ?? item.menu_item_name,
    }))
    .filter((i) => i.menuItemId && i.quantity > 0);

  if (restoreList.length > 0) {
    try {
      await restoreInventoryForOrder(restoreList, {
        reference: (order as any).order_number ?? orderId,
        reason: reason ?? 'Item cancelled',
      });
    } catch (err) {
      console.warn('[cancelOrderItems] Inventory restore failed:', err);
    }
  }
}

export async function approveOrderCancellationRequest(
  requestId: string,
  opts?: { reviewNotes?: string; reviewedBy?: string; reviewedByName?: string }
): Promise<OrderCancellationRequest> {
  const { data: rawRequest, error: requestError } = await db
    .from('order_cancellation_requests')
    .select('*')
    .eq('id', requestId)
    .single();

  if (requestError) throw requestError;
  if (!rawRequest) throw new Error('Cancellation request not found');
  const request = normalizeCancellationRequest(rawRequest);

  if (request.status === 'approved') return request;
  if (request.status === 'rejected') throw new Error('Request is already rejected');

  if (request.item_ids.length > 0) {
    await cancelOrderItems(request.order_id, request.item_ids, request.reason ?? undefined, request.item_quantities);
  } else {
    await cancelOrder(request.order_id, request.reason ?? undefined);
  }

  const now = new Date().toISOString();
  const { data, error } = await db
    .from('order_cancellation_requests')
    .update({
      status: 'approved',
      reviewed_by: opts?.reviewedBy || getStaffId(),
      reviewed_by_name: opts?.reviewedByName || getStaffName(),
      reviewed_at: now,
      review_notes: opts?.reviewNotes?.trim() || null,
      updated_at: now,
    })
    .eq('id', requestId)
    .select()
    .single();

  if (error) throw error;
  return normalizeCancellationRequest(data);
}

export async function rejectOrderCancellationRequest(
  requestId: string,
  opts?: { reviewNotes?: string; reviewedBy?: string; reviewedByName?: string }
): Promise<OrderCancellationRequest> {
  const now = new Date().toISOString();
  const { data, error } = await db
    .from('order_cancellation_requests')
    .update({
      status: 'rejected',
      reviewed_by: opts?.reviewedBy || getStaffId(),
      reviewed_by_name: opts?.reviewedByName || getStaffName(),
      reviewed_at: now,
      review_notes: opts?.reviewNotes?.trim() || null,
      updated_at: now,
    })
    .eq('id', requestId)
    .eq('status', 'pending')
    .select()
    .single();

  if (error) throw error;
  return normalizeCancellationRequest(data);
}

export async function seedTestOrders(): Promise<{ message: string; count: number }> {
  const restaurantId = getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');
  
  const testOrders = [
    { table: 1, items: [{ name: 'Burger', price: 1299 }, { name: 'Fries', price: 499 }] },
    { table: 2, items: [{ name: 'Pizza', price: 1499 }] },
    { table: 3, items: [{ name: 'Salad', price: 899 }, { name: 'Cola', price: 199 }] }
  ];

  const orders = testOrders.map((test, i) => {
    const total = test.items.reduce((sum, item) => sum + item.price, 0);
    return {
      id: `test-order-${i + 1}`,
      order_number: `TEST${Date.now().toString().slice(-4)}${i}`,
      table_number: test.table,
      status: 'pending',
      items: test.items.map((item, j) => ({
        id: `item-${i}-${j}`,
        menu_item_id: `menu-${j}`,
        menu_item_name: item.name,
        quantity: 1,
        unit_price: item.price,
        total_price: item.price,
        status: 'pending'
      })),
      subtotal: total,
      tax: 0,
      total,
      restaurant_id: restaurantId
    };
  });

  const { error } = await db.from('orders').upsert(orders, { onConflict: 'id' });
  if (error) throw error;

  return { message: 'Test orders created', count: orders.length };
}