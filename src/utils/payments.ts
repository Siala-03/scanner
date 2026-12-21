// Management consumption ("Mgt" payment method, code 06) is food or drink the
// house consumed rather than sold, so it isn't revenue. Reports show it as its
// own figure. In a split bill only the Mgt portion is excluded.

export const MGT_PAYMENT_CODE = '06';

function paymentBreakdown(order: any): Array<{ method?: string; amount?: number }> {
  const raw = order?.paymentBreakdown ?? order?.payment_breakdown;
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
}

const orderTotal = (order: any): number => Number(order?.total ?? order?.total_price ?? 0) || 0;

/** How much of this order was management consumption. */
export function mgtAmount(order: any): number {
  if (!order || order.status === 'cancelled') return 0;
  const entries = paymentBreakdown(order);
  if (entries.length > 0) {
    return entries
      .filter((e) => String(e.method ?? '').toLowerCase() === 'mgt')
      .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
  }
  const type = order.paymentType ?? order.payment_type;
  return type === MGT_PAYMENT_CODE ? orderTotal(order) : 0;
}

/** The part of the order total that counts as revenue (total minus Mgt). */
export function revenueAmount(order: any): number {
  return Math.max(0, orderTotal(order) - mgtAmount(order));
}

/** Fraction of the order that is revenue, for scaling item-level figures. */
export function revenueShare(order: any): number {
  const total = orderTotal(order);
  return total > 0 ? revenueAmount(order) / total : 1;
}

// ── Shared sales rules for the dashboard, Analytics and Reports ────────────────
// A sale counts on the day it was ordered, once its payment is confirmed, and
// never if the order was later cancelled.

export function isPaidSale(order: any): boolean {
  const ps = String(order?.paymentStatus ?? order?.payment_status ?? '').toLowerCase();
  return (ps === 'confirmed' || ps === 'paid') && order?.status !== 'cancelled';
}

/** How much of this order was charged to a customer's credit account (not yet received). */
export function creditAmount(order: any): number {
  if (!order || order.status === 'cancelled') return 0;
  const entries = paymentBreakdown(order);
  if (entries.length > 0) {
    return entries
      .filter((e) => String(e.method ?? '').toLowerCase() === 'credit')
      .reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
  }
  return (order.paymentType ?? order.payment_type) === '05' ? orderTotal(order) : 0;
}

/** Money actually received for an order: revenue minus what went on credit. */
export function collectedAmount(order: any): number {
  return Math.max(0, revenueAmount(order) - creditAmount(order));
}

function orderItemsOf(order: any): any[] {
  const raw = order?.items;
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export const itemGross = (item: any): number =>
  Number(item?.totalPrice ?? item?.total_price) ||
  (Number(item?.unitPrice ?? item?.unit_price) || 0) * (Number(item?.quantity) || 1);

/**
 * Factor turning an item's list price into what it really earned, so item,
 * category and section sales add up to revenue after discounts and Mgt.
 */
export function itemRevenueScale(order: any): number {
  const gross = orderItemsOf(order)
    .filter((i) => i?.status !== 'cancelled')
    .reduce((sum, i) => sum + itemGross(i), 0);
  return gross > 0 ? revenueAmount(order) / gross : 0;
}
