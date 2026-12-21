// Shared rules for splitting an order's items between the kitchen and the bar,
// and for telling rounds ("added items") apart. Used by bar chits, kitchen
// tickets (KOT) and the kitchen display.

// Categories served by the bar. Older orders may not carry a kitchen flag on
// their items, so the category decides for them.
const BAR_CATEGORIES = new Set([
  'corkage', 'alcoholic-drinks', 'alcoholic drinks', 'beers', 'beer', 'wine', 'wines', 'spirits',
  'soft-drinks', 'soft drinks', 'coffee', 'tea', 'juices', 'juice', 'cocktails', 'mocktails',
  'non-alcoholic', 'water', 'drinks', 'beverages', 'bar',
]);

export function itemsOf(order: any): any[] {
  const raw = order?.items;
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

export const isCancelledItem = (item: any): boolean => item?.status === 'cancelled';

/** True for food that goes to the kitchen; false for drinks served by the bar. */
export function isKitchenItem(item: any): boolean {
  const flag = item?.requiresKitchen ?? item?.requires_kitchen ?? item?.menuItem?.requiresKitchen;
  if (typeof flag === 'boolean') return flag;
  const category = String(item?.category ?? item?.menuItem?.category ?? '').toLowerCase().trim();
  return category ? !BAR_CATEGORIES.has(category) : true;
}

export const itemRound = (item: any): number => Number(item?.round) || 1;

/** Live (not voided) items, optionally only the kitchen or only the bar ones. */
export function liveItems(order: any, station?: 'kitchen' | 'bar'): any[] {
  return itemsOf(order).filter((item) => {
    if (isCancelledItem(item)) return false;
    if (station === 'kitchen') return isKitchenItem(item);
    if (station === 'bar') return !isKitchenItem(item);
    return true;
  });
}

/** The newest round present in a list of items (1 when nothing was added later). */
export const latestRound = (items: any[]): number =>
  items.reduce((max, item) => Math.max(max, itemRound(item)), 1);
