// Split bills: a main bill (status 'split') is kept for the record and its
// items are moved onto one child order per guest (split_parent_id set).

/** The main bill of a split: kept for records, never paid or counted itself. */
export const isSplitParent = (order: any): boolean => order?.status === 'split';

/** One guest's share of a split bill. */
export const isSplitChild = (order: any): boolean => !!(order?.split_parent_id ?? order?.splitParentId);

/**
 * False for orders that are not real orders or sales: cancelled ones, and the
 * main bill of a split (its splits are counted instead).
 */
export const countsAsOrder = (order: any): boolean =>
  order?.status !== 'cancelled' && order?.status !== 'split';

/** "Split A of 3", or '' when the order is not a split. */
export function splitCaption(order: any): string {
  if (!isSplitChild(order)) return '';
  const label = order?.split_label ?? '';
  const count = Number(order?.split_count) || 0;
  return count > 0 ? `Split ${label} of ${count}` : `Split ${label}`;
}
