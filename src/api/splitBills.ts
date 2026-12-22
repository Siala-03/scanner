import { supabase } from '../lib/supabase';
import type { Order } from '../types';

const db = supabase;

function getRestaurantId(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const direct = localStorage.getItem('restaurantId');
  if (direct && direct.trim()) return direct;
  try {
    const raw = localStorage.getItem('authUser');
    const parsed = raw ? JSON.parse(raw) : null;
    const id = parsed?.restaurantId || parsed?.restaurant_id;
    return typeof id === 'string' && id.trim() ? id : undefined;
  } catch {
    return undefined;
  }
}

/** One guest's part: which items, and how many of each. */
export interface SplitShare {
  guest?: string;
  items: { id: string; quantity: number }[];
}

export interface SplitRequest {
  id: string;
  restaurant_id: string;
  order_id: string;
  status: 'pending' | 'approved' | 'rejected';
  shares: SplitShare[];
  order_total: number | null;
  reason: string | null;
  requested_by: string | null;
  requested_by_name: string | null;
  decided_by: string | null;
  decided_by_name: string | null;
  decided_at: string | null;
  reject_reason: string | null;
  created_at: string;
}

const MIGRATION_HINT = 'Split bills need a database update first (migration 083).';

/** Turn a Supabase error into a message staff can act on. */
function toError(error: any): Error {
  const message = String(error?.message ?? error ?? 'Something went wrong');
  const code = String(error?.code ?? '');
  if (
    code === 'PGRST202' || code === '42883' || code === '42P01' || code === 'PGRST205' ||
    /split_order|unsplit_order|order_split_requests|split_parent_id/.test(message)
  ) {
    return new Error(MIGRATION_HINT);
  }
  return new Error(message);
}

/** Split a bill now, approved on the spot with the manager's PIN. */
export async function splitOrder(
  orderId: string,
  shares: SplitShare[],
  approval: { managerId: string; pin: string },
  requestedBy?: { id?: string | null; name?: string | null },
): Promise<string[]> {
  const restaurantId = getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');
  const { data, error } = await db.rpc('split_order', {
    p_restaurant_id: restaurantId,
    p_order_id: orderId,
    p_shares: shares,
    p_manager_id: approval.managerId,
    p_manager_pin: approval.pin,
    p_requested_by: requestedBy?.id ?? null,
    p_requested_by_name: requestedBy?.name ?? null,
    p_request_id: null,
  });
  if (error) throw toError(error);
  return ((data as any)?.children ?? []) as string[];
}

/** Undo a split while none of its bills is paid. */
export async function unsplitOrder(parentId: string, approval: { managerId: string; pin: string }): Promise<void> {
  const restaurantId = getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');
  const { error } = await db.rpc('unsplit_order', {
    p_restaurant_id: restaurantId,
    p_order_id: parentId,
    p_manager_id: approval.managerId,
    p_manager_pin: approval.pin,
  });
  if (error) throw toError(error);
}

/** Send a split for a manager to approve later. */
export async function createSplitRequest(
  order: { id: string; total?: number },
  shares: SplitShare[],
  opts: { reason?: string; requestedBy?: string | null; requestedByName?: string | null },
): Promise<SplitRequest> {
  const restaurantId = getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');
  const payload = {
    id: `osr-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
    restaurant_id: restaurantId,
    order_id: order.id,
    status: 'pending',
    shares,
    order_total: Number(order.total) || 0,
    reason: opts.reason?.trim() || null,
    requested_by: opts.requestedBy ?? null,
    requested_by_name: opts.requestedByName ?? null,
  };
  const { data, error } = await db.from('order_split_requests').insert(payload).select().single();
  if (error) {
    if (error.code === '23505') throw new Error('A split for this bill is already waiting for a manager.');
    throw toError(error);
  }
  return data as SplitRequest;
}

export async function fetchSplitRequests(
  status: SplitRequest['status'] | 'all' = 'pending',
  restaurantId?: string,
): Promise<SplitRequest[]> {
  const restaurant = restaurantId || getRestaurantId();
  if (!restaurant) return [];
  let query = db
    .from('order_split_requests')
    .select('*')
    .eq('restaurant_id', restaurant)
    .order('created_at', { ascending: false })
    .limit(200);
  if (status !== 'all') query = query.eq('status', status);
  const { data, error } = await query;
  if (error) throw toError(error);
  return (data ?? []) as SplitRequest[];
}

/** Manager approves a pending request with their PIN; the split happens now. */
export async function approveSplitRequest(
  request: SplitRequest,
  approval: { managerId: string; pin: string },
): Promise<string[]> {
  const restaurantId = getRestaurantId() || request.restaurant_id;
  const { data, error } = await db.rpc('split_order', {
    p_restaurant_id: restaurantId,
    p_order_id: request.order_id,
    p_shares: null,
    p_manager_id: approval.managerId,
    p_manager_pin: approval.pin,
    p_requested_by: null,
    p_requested_by_name: null,
    p_request_id: request.id,
  });
  if (error) throw toError(error);
  return ((data as any)?.children ?? []) as string[];
}

export async function rejectSplitRequest(
  requestId: string,
  opts: { managerId?: string | null; managerName?: string | null; reason?: string },
): Promise<void> {
  const { error } = await db
    .from('order_split_requests')
    .update({
      status: 'rejected',
      decided_by: opts.managerId ?? null,
      decided_by_name: opts.managerName ?? null,
      decided_at: new Date().toISOString(),
      reject_reason: opts.reason?.trim() || null,
    })
    .eq('id', requestId)
    .eq('status', 'pending');
  if (error) throw toError(error);
}

/** The main bill and all its splits, for the record copy. */
export async function fetchSplitFamily(orderId: string): Promise<{ parent: Order; children: Order[] }> {
  const restaurantId = getRestaurantId();
  if (!restaurantId) throw new Error('No company selected');

  const { data: start, error: startErr } = await db
    .from('orders').select('*').eq('id', orderId).eq('restaurant_id', restaurantId).maybeSingle();
  if (startErr) throw toError(startErr);
  if (!start) throw new Error('Order not found');

  const parentId = (start as any).split_parent_id || (start as any).id;
  let parent = start as any;
  if (parentId !== (start as any).id) {
    const { data, error } = await db
      .from('orders').select('*').eq('id', parentId).eq('restaurant_id', restaurantId).maybeSingle();
    if (error) throw toError(error);
    if (!data) throw new Error('Main bill not found');
    parent = data;
  }

  const { data: kids, error: kidsErr } = await db
    .from('orders').select('*').eq('split_parent_id', parentId).eq('restaurant_id', restaurantId)
    .order('split_label', { ascending: true });
  if (kidsErr) throw toError(kidsErr);
  return { parent: parent as Order, children: (kids ?? []) as Order[] };
}
