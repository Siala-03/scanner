// Printing for split bills: one receipt per split (A, B, C...) and the main
// bill's record copy. Shared by the payment screen, the split approval panel
// and order history, so a split prints the same wherever it is printed from.
import { fetchSplitFamily } from '../api/splitBills';
import type { RestaurantReceiptSettings } from '../api/restaurants';
import type { Order } from '../types';
import {
  buildCombinedReceiptsHtml,
  buildSplitRecordHtml,
  orderToReceiptData,
  printReceipt,
  type ReceiptData,
} from './receipt';

export interface SplitPrintContext extends RestaurantReceiptSettings {
  restaurantName?: string;
  /** Name of the waiter on a bill, if known. */
  serverName?: (order: any) => string | undefined;
}

const isPaid = (order: any) =>
  ['confirmed', 'paid'].includes(String(order?.payment_status ?? order?.paymentStatus ?? '').toLowerCase());

/** Receipt for one split, showing its payments once it is paid. */
export function splitBillReceiptData(order: any, ctx: SplitPrintContext): ReceiptData {
  const paid = isPaid(order);
  const breakdown = Array.isArray(order?.payment_breakdown ?? order?.paymentBreakdown)
    ? (order.payment_breakdown ?? order.paymentBreakdown)
    : [];
  return orderToReceiptData(order as Order, {
    restaurantName: ctx.restaurantName || 'Company',
    restaurantAddress: ctx.address || '',
    restaurantPhone: ctx.phone || '',
    restaurantEmail: ctx.email || '',
    restaurantLogo: ctx.logo,
    restaurantCity: ctx.city,
    restaurantCountry: ctx.country,
    restaurantMomoCode: ctx.momoCode,
    taxRate: 0,
    serverName: ctx.serverName?.(order),
    orderType: 'dine-in',
    paymentStatus: paid ? 'paid' : 'pending',
    payments: paid
      ? breakdown.map((p: any) => ({ method: p.method, amount: Number(p.amount) || 0, reference: p.reference }))
      : [],
  });
}

/** Print these splits in one print job, one receipt per split. */
export function printSplitReceipts(children: any[], ctx: SplitPrintContext): void {
  if (children.length === 0) return;
  printReceipt(buildCombinedReceiptsHtml(children.map((c) => splitBillReceiptData(c, ctx))));
}

/** Print every split of the bill that `orderId` belongs to (the main bill or any split). */
export async function printAllSplitReceipts(orderId: string, ctx: SplitPrintContext): Promise<void> {
  const { children } = await fetchSplitFamily(orderId);
  if (children.length === 0) throw new Error('This bill has no splits.');
  printSplitReceipts(children, ctx);
}

/** Print the main bill's record copy (not a receipt), listing every split and its payment. */
export async function printSplitRecordCopy(orderId: string, ctx: SplitPrintContext): Promise<void> {
  const { parent, children } = await fetchSplitFamily(orderId);
  printReceipt(buildSplitRecordHtml({
    restaurantName: ctx.restaurantName || 'Company',
    restaurantAddress: [ctx.address, ctx.city].filter(Boolean).join(', '),
    restaurantPhone: ctx.phone,
    parent,
    children,
  }));
}
