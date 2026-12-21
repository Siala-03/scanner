import { describe, it, expect } from 'vitest';
import { isKitchenItem, liveItems, latestRound, itemRound } from '../utils/orderItems';

const order = {
  items: [
    { id: 'a', name: 'Burger', requires_kitchen: true, round: 1 },
    { id: 'b', name: 'Beer', category: 'beers', round: 1 },
    { id: 'c', name: 'Juice', requiresKitchen: false, round: 2 },
    { id: 'd', name: 'Chips', category: 'snacks', round: 2 },
    { id: 'e', name: 'Wine', category: 'wine', round: 2, status: 'cancelled' },
  ],
};

describe('orderItems', () => {
  it('uses the saved kitchen flag first, then the category', () => {
    expect(isKitchenItem({ requires_kitchen: false, category: 'dinner' })).toBe(false);
    expect(isKitchenItem({ category: 'Corkage' })).toBe(false);
    expect(isKitchenItem({ category: 'dinner' })).toBe(true);
    expect(isKitchenItem({})).toBe(true); // unknown → kitchen, so food is never missed
  });

  it('splits live items between kitchen and bar, leaving voided items out', () => {
    expect(liveItems(order, 'kitchen').map((i) => i.id)).toEqual(['a', 'd']);
    expect(liveItems(order, 'bar').map((i) => i.id)).toEqual(['b', 'c']);
    expect(liveItems(order).length).toBe(4);
  });

  it('finds the latest round', () => {
    expect(latestRound(liveItems(order))).toBe(2);
    expect(itemRound({})).toBe(1);
    expect(liveItems({ items: JSON.stringify(order.items) }).length).toBe(4);
  });
});
