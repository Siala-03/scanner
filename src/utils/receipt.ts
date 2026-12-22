import { Order } from '../types';
import { splitCaption } from './splitBill';

// ============================================
// PRINTER WIDTH HELPERS
// ============================================

const PRINTER_WIDTH_KEY = 'printerWidth';

export function getPrinterWidth(): '58mm' | '80mm' {
  const stored = localStorage.getItem(PRINTER_WIDTH_KEY);
  return stored === '58mm' ? '58mm' : '80mm';
}

export function setPrinterWidth(width: '58mm' | '80mm'): void {
  localStorage.setItem(PRINTER_WIDTH_KEY, width);
}

// ============================================
// CURRENCY FORMATTING
// ============================================

export function formatCurrency(value: number, currency: 'USD' | 'RWF' = 'USD'): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(value);
}

export function formatCurrencyNoSymbol(value: number, currency: 'USD' | 'RWF' = 'USD'): string {
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency: currency,
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  }).format(value).replace(/^\D+/, '').trim();
}

export function formatDateTime(dateString: string | Date): string {
  const date = typeof dateString === 'string' ? new Date(dateString) : dateString;
  return date.toLocaleString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

export function formatDate(dateString: string | Date): string {
  const date = typeof dateString === 'string' ? new Date(dateString) : dateString;
  return date.toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
}

// ============================================
// LOYALTY POINTS CALCULATION
// ============================================

export interface LoyaltyPointsResult {
  orderAmountRWF: number;
  pointsEarned: number;
  calculationNote: string;
}

/**
 * Calculate loyalty points based on order amount in RWF
 * Rule: 1 point for every 1,000 RWF above 5,000 RWF threshold
 */
export function calculateLoyaltyPoints(orderAmountRWF: number): LoyaltyPointsResult {
  const threshold = 5000;
  const pointsPerUnit = 1;
  const unitAmount = 1000;

  if (orderAmountRWF <= threshold) {
    return {
      orderAmountRWF,
      pointsEarned: 0,
      calculationNote: `No points for orders at or below ${formatCurrency(threshold, 'RWF')}`
    };
  }

  const eligibleAmount = orderAmountRWF - threshold;
  const pointsEarned = Math.floor(eligibleAmount / unitAmount) * pointsPerUnit;

  return {
    orderAmountRWF,
    pointsEarned,
    calculationNote: `1 point per ${formatCurrency(unitAmount, 'RWF')} above ${formatCurrency(threshold, 'RWF')}`
  };
}

// ============================================
// PAYMENT TYPES
// ============================================

export interface PaymentEntry {
  method: string;    // 'Cash', 'Mobile Money', 'Card', 'Bank Transfer', etc.
  amount: number;
  reference?: string; // MOMO transaction ID, card last 4, etc.
}

// ============================================
// RECEIPT DATA TYPES
// ============================================

export interface ReceiptItemData {
  quantity: number;
  name: string;
  unitPrice: number;
  totalPrice: number;
  specialInstructions?: string;
  category?: string;
}

export interface ReceiptData {
  // Restaurant Info
  restaurantName: string;
  restaurantAddress: string;
  restaurantPhone: string;
  restaurantEmail?: string;
  restaurantLogo?: string;   // base64 data URL or https URL
  restaurantCity?: string;
  restaurantCountry?: string;
  restaurantMomoCode?: string;
  taxId?: string;

  // Order Info
  orderNumber: string;
  receiptId: string;
  orderType: 'dine-in' | 'takeout' | 'delivery';
  tableNumber?: number;
  /** Waiter who served the order; the line is left out when unknown. */
  serverName?: string;
  orderDate: Date | string;

  // Customer Info
  customerName?: string;
  customerId?: string;

  // Items
  items: ReceiptItemData[];

  // Financials
  currency: 'USD' | 'RWF';
  subtotal: number;
  taxRate: number;
  taxAmount: number;
  discount?: number;
  discountDescription?: string;
  total: number;

  // Payment
  payments: PaymentEntry[];
  paymentStatus: 'paid' | 'pending' | 'partial';
  change?: number;

  // Delivery Info (if applicable)
  deliveryAddress?: string;
  deliveryProvider?: string;
  deliveryFee?: number;

  // Loyalty Points
  loyaltyPoints?: LoyaltyPointsResult & {
    pointsBalance: number;
  };

  // Additional
  notes?: string;
  specialInstructions?: string;
  /** On a split bill: e.g. "Split A of 3 · Main bill #ABC1234". */
  splitInfo?: string;
  /** On a split bill: the guest's name, if one was given. */
  splitGuest?: string;

  // OSDC / EBM fiscal metadata
  osdcVenueTin?: string;
  osdcBranchId?: string;
  osdcReceiptNo?: number | string;
  osdcReceiptSign?: string;
  osdcInternalData?: string;
  osdcSdcDateTime?: string;
  osdcQrData?: string;
}

// ============================================
// ORDER TO RECEIPT DATA CONVERSION
// ============================================

export interface BuildReceiptOptions {
  restaurantName: string;
  restaurantAddress: string;
  restaurantPhone: string;
  restaurantEmail?: string;
  restaurantLogo?: string;
  restaurantCity?: string;
  restaurantCountry?: string;
  restaurantMomoCode?: string;
  taxRate: number;
  /** Waiter who served the order; the line is left out when unknown. */
  serverName?: string;
  orderType?: 'dine-in' | 'takeout' | 'delivery';
  customerName?: string;
  payments?: PaymentEntry[];       // preferred: full split-payment list
  paymentMethod?: string;          // legacy: single method name
  paymentStatus?: 'paid' | 'pending' | 'partial';
  amountPaid?: number;             // legacy: single amount paid
  cardLast4?: string;              // legacy: card reference
  change?: number;                 // explicit change override (auto-computed if omitted)
  customerPointsBalance?: number;
  notes?: string;
  osdcVenueTin?: string;
  osdcBranchId?: string;
  osdcReceiptNo?: number | string;
  osdcReceiptSign?: string;
  osdcInternalData?: string;
  osdcSdcDateTime?: string;
  osdcQrData?: string;
}

export function orderToReceiptData(
  order: Order,
  options: BuildReceiptOptions
): ReceiptData {
  const o = order as any;
  const orderNumber = order.orderNumber || o.order_number || order.id;
  const receiptId = orderNumber;

  // Orders loaded straight from the DB (e.g. the payment panel) carry snake_case
  // item fields and may store items as a JSON string, so accept both shapes.
  const rawItems: any[] = Array.isArray(order.items)
    ? order.items
    : typeof (order.items as unknown) === 'string'
      ? (() => { try { const p = JSON.parse(order.items as unknown as string); return Array.isArray(p) ? p : []; } catch { return []; } })()
      : [];

  // Voided items stay on the order for the record but never print.
  const items: ReceiptItemData[] = rawItems.filter((item: any) => item?.status !== 'cancelled').map((item: any) => {
    const quantity = Number(item.quantity ?? 1) || 1;
    const unitPrice = Number(item.unitPrice ?? item.unit_price ?? item.menuItem?.price ?? item.price ?? 0) || 0;
    const baseName = item.menuItemName || item.menu_item_name || item.menuItem?.name || item.name || 'Item';
    const name = item.accompaniment === 'free' ? `${baseName} (accompaniment, free)`
      : item.accompaniment === 'charged' ? `${baseName} (accompaniment)`
      : baseName;
    const totalPrice = Number(item.totalPrice ?? item.total_price ?? unitPrice * quantity) || 0;
    return {
      quantity,
      name,
      unitPrice,
      totalPrice,
      specialInstructions: item.specialInstructions ?? item.special_instructions ?? item.notes,
      category: item.menuItem?.category ?? item.category,
    };
  });

  const total = Number(order.total ?? o.total_amount ?? items.reduce((s, i) => s + i.totalPrice, 0)) || 0;
  // Manager-approved discount: total is already discounted; show it as a line.
  const discount = Number(o.manual_discount ?? o.manualDiscount ?? 0) || 0;

  const loyaltyCalc = calculateLoyaltyPoints(total);
  const loyaltyPoints = options.customerPointsBalance !== undefined ? {
    ...loyaltyCalc,
    pointsBalance: options.customerPointsBalance + loyaltyCalc.pointsEarned,
  } : undefined;

  const orderType = options.orderType || (order.deliveryAddress ? 'delivery' : 'dine-in');

  return {
    restaurantName: options.restaurantName,
    restaurantAddress: options.restaurantAddress,
    restaurantPhone: options.restaurantPhone,
    restaurantEmail: options.restaurantEmail,
    restaurantLogo: options.restaurantLogo,
    restaurantCity: options.restaurantCity,
    restaurantCountry: options.restaurantCountry,
    restaurantMomoCode: options.restaurantMomoCode,

    orderNumber,
    receiptId,
    orderType,
    tableNumber: order.tableNumber ?? o.table_number,
    serverName: options.serverName,
    orderDate: new Date(),

    customerName: options.customerName || order.customerName || o.customer_name,
    customerId: order.customerId ?? o.customer_id,

    items,

    currency: 'RWF',
    subtotal: total + discount,
    taxRate: 0,
    // The customer sees only the percentage or amount; the reason stays internal.
    ...(discount > 0 ? { discount, discountDescription: Number(o.discount_percent) > 0 ? `${Number(o.discount_percent)}%` : undefined } : {}),
    taxAmount: 0,
    total,

    payments: options.payments ?? [{
      method: options.paymentMethod || 'Cash',
      amount: options.amountPaid ?? total,
      reference: options.cardLast4 ? `****${options.cardLast4}` : undefined,
    }],
    paymentStatus: options.paymentStatus || 'paid',
    change: (() => {
      if (options.change !== undefined) return options.change;
      const pmts = options.payments ?? [{ amount: options.amountPaid ?? total }];
      const paid = pmts.reduce((s, p) => s + p.amount, 0);
      return paid > total ? paid - total : undefined;
    })(),

    deliveryAddress: order.deliveryAddress,
    deliveryProvider: order.deliveryProvider,
    deliveryFee: 0,

    loyaltyPoints,

    notes: options.notes || order.notes,
    specialInstructions: order.specialInstructions,

    ...(o.split_parent_id ? {
      splitInfo: `${splitCaption(o)}${o.split_parent_number ? ` · Main bill #${o.split_parent_number}` : ''}`,
      splitGuest: o.split_guest || undefined,
    } : {}),

    osdcVenueTin: options.osdcVenueTin,
    osdcBranchId: options.osdcBranchId,
    osdcReceiptNo: options.osdcReceiptNo ?? order.ebmRcptNo,
    osdcReceiptSign: options.osdcReceiptSign ?? order.ebmRcptSign,
    osdcInternalData: options.osdcInternalData,
    osdcSdcDateTime: options.osdcSdcDateTime ?? (order.ebmFiscalizedAt ? new Date(order.ebmFiscalizedAt).toISOString().replace(/[-:TZ.]/g, '').slice(0, 14) : undefined),
    osdcQrData: options.osdcQrData,
  };
}

// ============================================
// HTML RECEIPT GENERATION
// ============================================

/**
 * Generate an 80mm thermal-optimised HTML receipt.
 * Uses @page { size: 80mm auto } so XPrinter / any 80mm USB printer
 * via window.print() gets the correct paper width automatically.
 */
export function buildReceiptHtml(receipt: ReceiptData, printerWidth: '58mm' | '80mm' = getPrinterWidth()): string {
  const {
    restaurantName,
    restaurantAddress,
    restaurantPhone,
    restaurantEmail,
    restaurantLogo,
    restaurantCity,
    restaurantCountry,
    restaurantMomoCode,
    orderNumber,
    receiptId,
    orderType,
    tableNumber,
    serverName,
    orderDate,
    customerName,
    items,
    currency,
    taxRate,
    taxAmount,
    total,
    payments,
    paymentStatus,
    change,
    deliveryAddress,
    loyaltyPoints,
    osdcVenueTin,
    osdcBranchId,
    osdcReceiptNo,
    osdcReceiptSign,
    osdcInternalData,
    osdcSdcDateTime,
    osdcQrData
  } = receipt;

  // RWF: no decimals; other currencies: standard formatting
  const fmt = (v: number) => currency === 'RWF'
    ? 'RWF ' + Math.round(v).toLocaleString('en-US')
    : formatCurrency(v, currency);

  const orderTypeDisplay = (orderType ?? 'dine-in').split('-').map((w: string) =>
    w.charAt(0).toUpperCase() + w.slice(1)
  ).join(' ');

  const computedQrData = osdcQrData || (
    osdcVenueTin && osdcBranchId && osdcReceiptNo && osdcSdcDateTime && osdcReceiptSign
      ? `${osdcVenueTin}|${osdcBranchId}|${osdcReceiptNo}|${osdcSdcDateTime}|${osdcReceiptSign}`
      : undefined
  );
  const qrImageUrl = computedQrData
    ? `https://api.qrserver.com/v1/create-qr-code/?size=220x220&margin=2&data=${encodeURIComponent(computedQrData)}`
    : undefined;

  const itemsHtml = items.map(item => `
    <tr>
      <td class="qty">${item.quantity}&times;</td>
      <td class="name">${item.name}${item.specialInstructions ? `<div class="note">&#8627; ${item.specialInstructions}</div>` : ''}</td>
      <td class="price">${fmt(item.totalPrice)}</td>
    </tr>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Receipt #${orderNumber}</title>
  <style>
    @page { size: ${printerWidth} auto; margin: 0 ${printerWidth === '58mm' ? '5mm' : '4mm'}; }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; font-weight: 900 !important; }
    body { font-family: Arial, 'Helvetica Neue', Helvetica, sans-serif; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9pt'}; color: #000; font-weight: 900 !important; line-height: 1.4; word-break: break-word; overflow-wrap: break-word; }

    @media screen {
      body { background: #c8c8c8; display: flex; flex-direction: column; align-items: center; padding: 20px 12px 40px; }
      .paper { background: #fff; width: ${printerWidth === '58mm' ? '48mm' : '72mm'}; padding: ${printerWidth === '58mm' ? '4mm 2mm 8mm' : '6mm 3mm 10mm'}; box-shadow: 0 3px 16px rgba(0,0,0,.22); }
    }
    @media print {
      html, body { background: #fff; display: block; }
      .paper { padding: ${printerWidth === '58mm' ? '2mm 1mm 10mm' : '3mm 2mm 14mm'}; }
      .footer { page-break-inside: avoid; }
      .no-print { display: none !important; }
      * { -webkit-print-color-adjust: exact; print-color-adjust: exact; font-weight: 900 !important; }
    }

    .hdr { text-align: center; padding-bottom: 6px; }
    .logo { max-height: ${printerWidth === '58mm' ? '45px' : '60px'}; max-width: ${printerWidth === '58mm' ? '100px' : '150px'}; object-fit: contain; display: block; margin: 0 auto 4px; }
    .brand { font-size: ${printerWidth === '58mm' ? '10pt' : '12pt'}; font-weight: 900 !important; letter-spacing: 0.5px; text-transform: uppercase; }
    .addr { font-size: ${printerWidth === '58mm' ? '7pt' : '8pt'}; color: #000; margin-top: 2px; line-height: 1.4; }
    .rbadge { display: inline-block; margin-top: 5px; padding: 1px 6px; border: 1.5px solid #000; font-size: 7pt; font-weight: 900 !important; letter-spacing: 1px; text-transform: uppercase; }

    .solid  { border: none; border-top: 2px solid #000; margin: 6px 0; }
    .dashed { border: none; border-top: 1.5px dashed #000; margin: 5px 0; }

    .meta { width: 100%; border-collapse: collapse; font-size: ${printerWidth === '58mm' ? '7pt' : '8pt'}; font-weight: 900 !important; }
    .meta td { padding: 1px 0; vertical-align: top; word-break: break-word; overflow-wrap: break-word; overflow: hidden; font-weight: 900 !important; }
    .meta td:first-child { color: #000; width: 38%; font-weight: 900 !important; }
    .meta td:last-child  { font-weight: 900 !important; text-align: left; width: 62%; word-break: break-word; overflow-wrap: break-word; }

    .items { width: 100%; border-collapse: collapse; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9pt'}; table-layout: fixed; font-weight: 900 !important; }
    .items th { font-size: ${printerWidth === '58mm' ? '6.5pt' : '7.5pt'}; font-weight: 900 !important; letter-spacing: 0.5px; text-transform: uppercase; color: #000; padding: 0 0 3px; border-bottom: 2px solid #000; text-align: left; }
    .items th:last-child { text-align: right; }
    .items td { padding: 3px 0; vertical-align: top; border-bottom: 1.5px dotted #000; overflow: hidden; font-weight: 900 !important; }
    .items .qty   { width: 8%; color: #000; font-weight: 900 !important; }
    .items .name  { width: 62%; padding-right: 4px; word-break: break-word; overflow-wrap: break-word; font-weight: 900 !important; }
    .items .price { width: 30%; text-align: right; font-weight: 900 !important; white-space: nowrap; overflow: hidden; }
    .note { font-size: ${printerWidth === '58mm' ? '6.5pt' : '7.5pt'}; color: #000; font-style: italic; margin-top: 1px; font-weight: 900 !important; }

    .totals { width: 100%; border-collapse: collapse; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9pt'}; font-weight: 900 !important; }
    .totals td { padding: 2px 0; font-weight: 900 !important; }
    .totals td:last-child { text-align: right; font-weight: 900 !important; }
    .grand td { font-size: ${printerWidth === '58mm' ? '10pt' : '12pt'}; font-weight: 900 !important; border-top: 2px solid #000; padding-top: 5px; }

    .pay-row { display: flex; justify-content: space-between; font-size: ${printerWidth === '58mm' ? '7pt' : '8pt'}; padding: 1px 0; font-weight: 900 !important; }
    .sbadge { display: inline-block; padding: 1px 6px; border-radius: 10px; font-size: 6.5pt; font-weight: 900 !important; letter-spacing: 0.5px; text-transform: uppercase; }
    .s-paid    { background: #d1fae5; color: #065f46; }
    .s-pending { background: #fef3c7; color: #92400e; }


    .loyalty-box { border: 1.5px dashed #b8952a; border-radius: 3px; padding: 5px; text-align: center; background: #fffbf0; }
    .loyalty-box .pts { font-size: ${printerWidth === '58mm' ? '12pt' : '14pt'}; font-weight: 900 !important; color: #92400e; }
    .loyalty-box .lbl { font-size: 6.5pt; font-weight: 900 !important; color: #92400e; letter-spacing: 0.5px; text-transform: uppercase; }

    .footer { text-align: center; font-size: ${printerWidth === '58mm' ? '7pt' : '8.5pt'}; color: #000; line-height: 1.6; }
    .thanks { font-size: ${printerWidth === '58mm' ? '9pt' : '10.5pt'}; font-weight: 900 !important; color: #000; letter-spacing: 0.5px; margin-bottom: 2px; }
    .powered { font-size: 6.5pt; color: #000; margin-top: 4px; }

    .print-btn { margin-top: 12px; padding: 7px 24px; background: #111; color: #fff; border: none; border-radius: 3px; font-family: inherit; font-size: 11px; cursor: pointer; }
    .print-btn:hover { background: #333; }
  </style>
</head>
<body>

<div class="paper">

  <div class="hdr">
    ${restaurantLogo ? `<img src="${restaurantLogo}" alt="${restaurantName}" class="logo">` : ''}
    <div class="brand">${restaurantName}</div>
    <div class="addr">
      ${[restaurantAddress, restaurantCity, restaurantCountry].filter(Boolean).join(', ')}<br>
      ${restaurantPhone}${restaurantEmail ? `<br>${restaurantEmail}` : ''}
      ${restaurantMomoCode ? `<br><strong style="font-size:10pt;letter-spacing:0.5px">MoMo: ${restaurantMomoCode}</strong>` : ''}
    </div>
  </div>

  <hr class="solid">

  <table class="meta">
    <tr><td>Order #</td>         <td>${orderNumber}</td></tr>
    <tr><td>Date &amp; Time</td> <td>${formatDateTime(orderDate)}</td></tr>
    <tr><td>Type</td>            <td>${orderTypeDisplay}</td></tr>
    ${tableNumber  ? `<tr><td>Table</td><td>${tableNumber}</td></tr>` : ''}
    ${serverName ? `<tr><td>Served by</td><td>${serverName}</td></tr>` : ''}
    ${customerName ? `<tr><td>Customer</td><td>${customerName}</td></tr>` : ''}
    ${receipt.splitInfo ? `<tr><td>Split bill</td><td>${escapeHtml(receipt.splitInfo)}</td></tr>` : ''}
    ${receipt.splitGuest ? `<tr><td>Guest</td><td>${escapeHtml(receipt.splitGuest)}</td></tr>` : ''}
  </table>

  <hr class="dashed">

  <table class="items">
    <thead><tr><th>Qty</th><th>Item</th><th style="text-align:right">Price</th></tr></thead>
    <tbody>${itemsHtml}</tbody>
  </table>

  <hr class="dashed">

  <table class="totals">
    ${taxRate > 0 || (receipt.discount ?? 0) > 0 ? `
    <tr><td>Subtotal</td><td>${fmt(receipt.subtotal)}</td></tr>` : ''}
    ${(receipt.discount ?? 0) > 0 ? `
    <tr><td>Discount${receipt.discountDescription ? ` ${receipt.discountDescription}` : ''}</td><td>-${fmt(receipt.discount ?? 0)}</td></tr>` : ''}
    ${taxRate > 0 ? `
    <tr><td>Tax (${taxRate}%)</td><td>${fmt(taxAmount)}</td></tr>` : ''}
    <tr class="grand">
      <td>TOTAL <span style="font-size:7pt;font-weight:900">(Tax Incl.)</span></td>
      <td>${fmt(total)}</td>
    </tr>
  </table>

  <hr class="dashed">

  ${payments.map(p => `
  <div class="pay-row">
    <span>${p.method}${p.reference ? ` <span style="font-size:8pt">(${p.reference})</span>` : ''}</span>
    <span style="font-weight:900">${fmt(p.amount)}</span>
  </div>`).join('')}
  ${payments.length > 1 ? `
  <div class="pay-row" style="border-top:2px solid #000;margin-top:3px;padding-top:4px;font-weight:900">
    <span>Total Paid</span>
    <span>${fmt(payments.reduce((s, p) => s + p.amount, 0))}</span>
  </div>` : ''}
  <div class="pay-row" style="margin-top:3px">
    <span>Status</span>
    <span class="sbadge ${paymentStatus === 'paid' ? 's-paid' : 's-pending'}">${paymentStatus}</span>
  </div>
  ${change !== undefined && change > 0 ? `<div class="pay-row"><span>Change</span><span style="font-weight:900">${fmt(change)}</span></div>` : ''}

  ${deliveryAddress ? `
  <hr class="dashed">
  <div style="font-size:8pt;line-height:1.6">
    <strong style="text-transform:uppercase;letter-spacing:1px;font-size:7pt">Delivery</strong><br>
    ${receipt.deliveryProvider ? `${receipt.deliveryProvider} &middot; ` : ''}${deliveryAddress}
  </div>` : ''}

  ${loyaltyPoints && loyaltyPoints.pointsEarned > 0 ? `
  <hr class="dashed">
  <div class="loyalty-box">
    <div class="lbl">Points Earned This Visit</div>
    <div class="pts">+${loyaltyPoints.pointsEarned} pts</div>
    <div style="font-size:8pt;font-weight:900;color:#92400e;margin-top:3px">Balance: ${loyaltyPoints.pointsBalance} pts</div>
  </div>` : ''}

  ${osdcReceiptSign || osdcReceiptNo ? `
  <hr class="dashed">
  <div style="font-size:8pt;font-weight:900;line-height:1.6">
    <div style="font-weight:900;letter-spacing:1px;text-transform:uppercase;margin-bottom:2px">RRA EBM Certified</div>
    ${osdcReceiptNo ? `<div>Receipt No: <strong>${osdcReceiptNo}</strong></div>` : ''}
    ${osdcSdcDateTime ? `<div>SDC Time: <strong>${osdcSdcDateTime}</strong></div>` : ''}
    ${osdcReceiptSign ? `<div style="word-break:break-all">EBM Signature: <strong>${osdcReceiptSign}</strong></div>` : ''}
    ${osdcInternalData ? `<div style="word-break:break-all">Internal Data: <strong>${osdcInternalData}</strong></div>` : ''}
  </div>
  ${qrImageUrl ? `<div style="text-align:center;margin-top:8px"><img src="${qrImageUrl}" alt="RRA QR" style="width:130px;height:130px;object-fit:contain" /></div>` : ''}
  ` : ''}

  <hr class="solid">

  <div class="footer">
    <div class="thanks">Thank you for choosing us!</div>
    <div>We hope to see you again soon.</div>
    <div style="font-size:8pt;font-weight:900;margin-top:4px">${receiptId}</div>
    <div class="powered">Powered by SERVV</div>
    ${osdcReceiptSign || osdcReceiptNo ? '' : `<div style="font-size:8pt;font-weight:900;margin-top:6px">This is not an official receipt</div>`}
  </div>

</div>

<button class="print-btn no-print" onclick="window.print()">Print Receipt</button>

<script>
  if (window.opener || window.name === 'receipt_print') {
    setTimeout(function() {
      window.print();
      window.addEventListener('afterprint', function() {
        setTimeout(function() { window.close(); }, 300);
      });
    }, 500);
  }
<\/script>

</body>
</html>`;
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ============================================
// SPLIT BILLS
// ============================================

/**
 * Several receipts in one print job (one popup), each on its own page so a
 * thermal printer cuts between them. Used to print every split of a bill at once.
 */
export function buildCombinedReceiptsHtml(receipts: ReceiptData[], printerWidth: '58mm' | '80mm' = getPrinterWidth()): string {
  if (receipts.length === 0) return '';
  const docs = receipts.map((r) => buildReceiptHtml(r, printerWidth));
  const paperOf = (html: string) => {
    const start = html.indexOf('<div class="paper">');
    const end = html.indexOf('<button class="print-btn');
    return start >= 0 && end > start ? html.slice(start, end) : '';
  };
  const papers = docs.map(paperOf).join('<div style="page-break-after:always;break-after:page;height:0"></div>');
  const first = docs[0];
  const start = first.indexOf('<div class="paper">');
  const end = first.indexOf('<button class="print-btn');
  if (start < 0 || end < 0) return first;
  return first.slice(0, start) + papers + first.slice(end);
}

export interface SplitRecordData {
  restaurantName: string;
  restaurantAddress?: string;
  restaurantPhone?: string;
  /** The main bill (status 'split'), kept unchanged. */
  parent: any;
  /** Its splits, A, B, C... */
  children: any[];
}

/**
 * The main bill of a split, for the restobar's records. Clearly marked as not
 * a receipt: customers get their own split receipts.
 */
export function buildSplitRecordHtml(data: SplitRecordData, printerWidth: '58mm' | '80mm' = getPrinterWidth()): string {
  const { parent, children } = data;
  const fmt = (v: number) => 'RWF ' + Math.round(Number(v) || 0).toLocaleString('en-US');
  const narrow = printerWidth === '58mm';
  const itemsOf = (o: any): any[] => {
    const raw = typeof o?.items === 'string' ? (() => { try { return JSON.parse(o.items); } catch { return []; } })() : o?.items;
    return Array.isArray(raw) ? raw : [];
  };
  const nameOf = (i: any) => i.menuItemName || i.menu_item_name || i.menuItem?.name || i.name || 'Item';
  const lineTotal = (i: any) => Number(i.totalPrice ?? i.total_price ?? 0) || 0;
  const isPaid = (o: any) => ['confirmed', 'paid'].includes(String(o?.payment_status ?? o?.paymentStatus ?? '').toLowerCase());
  const when = (v: any) => (v ? formatDateTime(v) : '');

  const parentItems = itemsOf(parent).filter((i) => i?.status !== 'cancelled');
  const discount = Number(parent.manual_discount ?? 0) || 0;
  const parentNumber = parent.order_number || parent.orderNumber || parent.id;
  const sumOfSplits = children.reduce((s, c) => s + (Number(c.total) || 0), 0);
  const balanced = Math.round(sumOfSplits) === Math.round(Number(parent.total) || 0);
  const allPaid = children.length > 0 && children.every(isPaid);

  const itemRows = parentItems.map((i) => `
    <tr><td class="qty">${Number(i.quantity) || 0}&times;</td><td class="name">${escapeHtml(nameOf(i))}</td><td class="price">${fmt(lineTotal(i))}</td></tr>`).join('');

  const splitBlocks = children.map((c) => {
    const items = itemsOf(c).filter((i) => i?.status !== 'cancelled');
    const breakdown = Array.isArray(c.payment_breakdown) ? c.payment_breakdown : [];
    const method = breakdown.length > 0
      ? breakdown.map((p: any) => `${escapeHtml(p.method)} ${fmt(p.amount)}`).join(' + ')
      : '';
    return `
    <div class="split">
      <div class="row strong"><span>Split ${escapeHtml(c.split_label)}${c.split_guest ? ` &middot; ${escapeHtml(c.split_guest)}` : ''}</span><span>${fmt(c.total)}</span></div>
      <div class="small">#${escapeHtml(c.order_number || c.id)}</div>
      ${items.map((i) => `<div class="row small"><span>${Number(i.quantity) || 0}&times; ${escapeHtml(nameOf(i))}</span><span>${fmt(lineTotal(i))}</span></div>`).join('')}
      ${Number(c.manual_discount) > 0 ? `<div class="row small"><span>Discount share</span><span>-${fmt(c.manual_discount)}</span></div>` : ''}
      <div class="row small"><span>Status</span><span>${isPaid(c) ? 'PAID' : 'UNPAID'}</span></div>
      ${method ? `<div class="small">${method}</div>` : ''}
      ${isPaid(c) && c.payment_confirmed_by_name ? `<div class="small">Confirmed by ${escapeHtml(c.payment_confirmed_by_name)} ${when(c.payment_confirmed_at)}</div>` : ''}
      ${c.ebm_rcpt_no ? `<div class="small">EBM receipt ${escapeHtml(c.ebm_rcpt_no)}</div>` : ''}
    </div>`;
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Main bill #${escapeHtml(parentNumber)} - record copy</title>
  <style>
    @page { size: ${printerWidth} auto; margin: 0 ${narrow ? '5mm' : '4mm'}; }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; font-weight: 900 !important; }
    body { font-family: Arial, Helvetica, sans-serif; font-size: ${narrow ? '7.5pt' : '9pt'}; color: #000; line-height: 1.4; word-break: break-word; }
    @media screen {
      body { background: #c8c8c8; display: flex; flex-direction: column; align-items: center; padding: 20px 12px 40px; }
      .paper { background: #fff; width: ${narrow ? '48mm' : '72mm'}; padding: 6mm 3mm 10mm; box-shadow: 0 3px 16px rgba(0,0,0,.22); }
    }
    @media print { html, body { background: #fff; } .paper { padding: 3mm 2mm 14mm; } .no-print { display: none !important; } }
    .hdr { text-align: center; }
    .brand { font-size: ${narrow ? '10pt' : '12pt'}; text-transform: uppercase; }
    .addr { font-size: ${narrow ? '7pt' : '8pt'}; }
    .stamp { margin: 6px 0; padding: 4px; border: 2px solid #000; text-align: center; font-size: ${narrow ? '8pt' : '10pt'}; letter-spacing: 0.5px; }
    .solid { border: none; border-top: 2px solid #000; margin: 6px 0; }
    .dashed { border: none; border-top: 1.5px dashed #000; margin: 5px 0; }
    .row { display: flex; justify-content: space-between; gap: 6px; }
    .small { font-size: ${narrow ? '6.5pt' : '7.5pt'}; }
    .strong { font-size: ${narrow ? '8pt' : '9.5pt'}; }
    .items { width: 100%; border-collapse: collapse; table-layout: fixed; }
    .items td { padding: 2px 0; vertical-align: top; border-bottom: 1px dotted #000; }
    .items .qty { width: 12%; } .items .name { width: 58%; } .items .price { width: 30%; text-align: right; white-space: nowrap; }
    .split { padding: 4px 0; border-bottom: 1.5px dashed #000; }
    .print-btn { margin-top: 12px; padding: 7px 24px; background: #111; color: #fff; border: none; border-radius: 3px; cursor: pointer; }
  </style>
</head>
<body>
<div class="paper">
  <div class="hdr">
    <div class="brand">${escapeHtml(data.restaurantName)}</div>
    <div class="addr">${escapeHtml(data.restaurantAddress || '')}${data.restaurantPhone ? `<br>${escapeHtml(data.restaurantPhone)}` : ''}</div>
  </div>
  <div class="stamp">RECORD COPY &mdash; NOT A RECEIPT</div>

  <div class="row"><span>Main bill</span><span>#${escapeHtml(parentNumber)}</span></div>
  ${parent.table_number ? `<div class="row"><span>Table</span><span>${escapeHtml(parent.table_number)}</span></div>` : ''}
  <div class="row"><span>Ordered</span><span>${when(parent.created_at ?? parent.createdAt)}</span></div>

  <hr class="dashed">
  <table class="items"><tbody>${itemRows}</tbody></table>
  ${discount > 0 ? `<div class="row"><span>Discount${parent.discount_approved_by_name ? ` (by ${escapeHtml(parent.discount_approved_by_name)})` : ''}</span><span>-${fmt(discount)}</span></div>` : ''}
  <div class="row strong"><span>BILL TOTAL</span><span>${fmt(parent.total)}</span></div>

  <hr class="solid">
  <div class="small">Split into ${children.length} bills${parent.split_requested_by_name ? ` &middot; set up by ${escapeHtml(parent.split_requested_by_name)}` : ''}</div>
  <div class="small">Approved by ${escapeHtml(parent.split_approved_by_name || 'manager')} ${when(parent.split_at)}</div>
  <hr class="dashed">
  ${splitBlocks}

  <div class="row strong" style="margin-top:4px"><span>Splits total</span><span>${fmt(sumOfSplits)}</span></div>
  <div class="small">${balanced ? 'Matches the bill total' : `Does NOT match the bill total (${fmt(parent.total)})`}</div>
  <div class="small" style="margin-top:4px">${allPaid ? 'Settled via split bill' : `${children.filter(isPaid).length} of ${children.length} splits paid`}</div>
  <hr class="solid">
  <div class="small" style="text-align:center">Printed ${formatDateTime(new Date())} &middot; Powered by SERVV</div>
</div>
<button class="print-btn no-print" onclick="window.print()">Print record copy</button>
<script>
  if (window.opener || window.name === 'receipt_print') {
    setTimeout(function() {
      window.print();
      window.addEventListener('afterprint', function() { setTimeout(function() { window.close(); }, 300); });
    }, 500);
  }
<\/script>
</body>
</html>`;
}

// ============================================
// BAR CHIT / DOCKET GENERATION (disabled — not used by current clients)
// ============================================

export interface ChitData {
  restaurantName?: string;
  restaurantLogo?: string;
  restaurantAddress?: string;
  restaurantPhone?: string;
  restaurantEmail?: string;
  restaurantCity?: string;
  restaurantCountry?: string;
  restaurantMomoCode?: string;
  orderNumber: string | number;
  tableLabel: string;
  waiterName?: string;
  time?: Date;
  items: Array<{ quantity: number; name: string; notes?: string; totalPrice?: number }>;
  total: number;
  /** Banner over the items, e.g. "ADDED ITEMS" when this chit is a later round. */
  heading?: string;
  notes?: string;
}

export function buildChitHtml(data: ChitData, printerWidth: '58mm' | '80mm' = getPrinterWidth()): string {
  const {
    restaurantName, restaurantLogo, restaurantAddress, restaurantPhone,
    restaurantEmail, restaurantCity, restaurantCountry, restaurantMomoCode,
    orderNumber, tableLabel, waiterName, items, total, heading,
  } = data;
  const now = data.time ?? new Date();
  const dateStr = now.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
  const timeStr = now.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });

  const fmt = (v: number) => 'RWF ' + Math.round(v).toLocaleString('en-US');

  const itemsHtml = items.map(item => `
    <tr>
      <td class="qty">${item.quantity}&times;</td>
      <td class="name">${item.name}${item.notes ? `<div class="note">&#8627; ${item.notes}</div>` : ''}</td>
      ${item.totalPrice != null ? `<td class="price">${fmt(item.totalPrice)}</td>` : ''}
    </tr>`).join('');

  const addrLine = [restaurantAddress, restaurantCity, restaurantCountry].filter(Boolean).join(', ');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Chit #${orderNumber}</title>
  <style>
    @page { size: ${printerWidth} auto; margin: 0 ${printerWidth === '58mm' ? '5mm' : '4mm'}; }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; font-weight: 900 !important; }
    body { font-family: Arial, 'Helvetica Neue', Helvetica, sans-serif; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9pt'}; color: #000; font-weight: 900 !important; line-height: 1.4; word-break: break-word; overflow-wrap: break-word; }

    @media screen {
      body { background: #c8c8c8; display: flex; flex-direction: column; align-items: center; padding: 20px 12px 40px; }
      .paper { background: #fff; width: ${printerWidth === '58mm' ? '48mm' : '72mm'}; padding: ${printerWidth === '58mm' ? '4mm 2mm 8mm' : '6mm 3mm 10mm'}; box-shadow: 0 3px 16px rgba(0,0,0,.22); }
    }
    @media print {
      html, body { background: #fff; display: block; }
      .paper { padding: ${printerWidth === '58mm' ? '2mm 1mm 10mm' : '3mm 2mm 14mm'}; }
      .no-print { display: none !important; }
      * { -webkit-print-color-adjust: exact; print-color-adjust: exact; font-weight: 900 !important; }
    }

    .hdr  { text-align: center; padding-bottom: 5px; }
    .logo { max-height: ${printerWidth === '58mm' ? '40px' : '55px'}; max-width: ${printerWidth === '58mm' ? '90px' : '140px'}; object-fit: contain; display: block; margin: 0 auto 4px; }
    .brand { font-size: ${printerWidth === '58mm' ? '10pt' : '12pt'}; font-weight: 900 !important; letter-spacing: 0.5px; text-transform: uppercase; }
    .addr  { font-size: ${printerWidth === '58mm' ? '6.5pt' : '8pt'}; color: #000; margin-top: 2px; line-height: 1.4; }
    .badge { display: inline-block; margin-top: 4px; padding: 1px 6px; border: 1.5px solid #000; font-size: 6.5pt; font-weight: 900 !important; letter-spacing: 1px; text-transform: uppercase; }

    .solid  { border: none; border-top: 2px solid #000; margin: 5px 0; }
    .dashed { border: none; border-top: 1.5px dashed #000; margin: 4px 0; }

    .order-block { text-align: center; padding: 3px 0; }
    .order-num   { font-size: ${printerWidth === '58mm' ? '16pt' : '20pt'}; font-weight: 900 !important; line-height: 1.1; }
    .table-label { font-size: ${printerWidth === '58mm' ? '10pt' : '13pt'}; font-weight: 900 !important; margin-top: 2px; text-transform: uppercase; }

    .meta { width: 100%; border-collapse: collapse; font-size: ${printerWidth === '58mm' ? '7pt' : '8.5pt'}; margin: 3px 0; font-weight: 900 !important; }
    .meta td { padding: 1px 0; vertical-align: top; word-break: break-word; overflow-wrap: break-word; overflow: hidden; font-weight: 900 !important; }
    .meta td:first-child { color: #000; width: 38%; font-weight: 900 !important; }
    .meta td:last-child  { font-weight: 900 !important; text-align: left; width: 62%; word-break: break-word; overflow-wrap: break-word; }

    .items { width: 100%; border-collapse: collapse; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9.5pt'}; table-layout: fixed; font-weight: 900 !important; }
    .items td { padding: 3px 0; vertical-align: top; border-bottom: 1.5px dotted #000; overflow: hidden; font-weight: 900 !important; }
    .items .qty   { width: 8%; color: #000; font-weight: 900 !important; }
    .items .name  { width: 62%; font-weight: 900 !important; padding-right: 4px; word-break: break-word; overflow-wrap: break-word; }
    .items .price { width: 30%; text-align: right; white-space: nowrap; font-size: ${printerWidth === '58mm' ? '7pt' : '8.5pt'}; font-weight: 900 !important; overflow: hidden; }
    .note { font-size: ${printerWidth === '58mm' ? '6.5pt' : '7.5pt'}; color: #000; font-style: italic; margin-top: 1px; font-weight: 900 !important; }


    .grand { width: 100%; border-collapse: collapse; margin-top: 4px; }
    .grand td { font-size: ${printerWidth === '58mm' ? '9.5pt' : '12pt'}; font-weight: 900 !important; padding: 2px 0; }
    .grand td:last-child { text-align: right; }

    .footer { text-align: center; font-size: ${printerWidth === '58mm' ? '6.5pt' : '8pt'}; color: #000; margin-top: 6px; letter-spacing: 0.5px; }
    .powered { font-size: 6.5pt; color: #000; margin-top: 2px; }

    .print-btn { margin-top: 12px; padding: 7px 24px; background: #111; color: #fff; border: none; border-radius: 3px; font-family: inherit; font-size: 11px; cursor: pointer; }
    .print-btn:hover { background: #333; }
  </style>
</head>
<body>

<div class="paper">

  <div class="hdr">
    ${restaurantLogo ? `<img src="${restaurantLogo}" alt="${restaurantName}" class="logo">` : ''}
    ${restaurantName ? `<div class="brand">${restaurantName}</div>` : ''}
    ${addrLine || restaurantPhone ? `
    <div class="addr">
      ${addrLine ? `${addrLine}<br>` : ''}
      ${restaurantPhone ?? ''}${restaurantEmail ? `<br>${restaurantEmail}` : ''}
      ${restaurantMomoCode ? `<br><strong>MoMo: ${restaurantMomoCode}</strong>` : ''}
    </div>` : ''}
    <div class="badge">Bar Chit</div>
  </div>

  <hr class="solid">

  <div class="order-block">
    <div class="order-num">#${orderNumber}</div>
    <div class="table-label">${tableLabel}</div>
  </div>

  <hr class="dashed">

  <table class="meta">
    <tr><td>Date</td><td>${dateStr}</td></tr>
    <tr><td>Time</td><td>${timeStr}</td></tr>
    ${waiterName ? `<tr><td>Waiter</td><td>${waiterName}</td></tr>` : ''}
  </table>

  <hr class="dashed">

  ${heading ? `<div style="text-align:center;font-weight:900;letter-spacing:1px;margin:2px 0 4px">${heading}</div>` : ''}
  <table class="items">
    <tbody>${itemsHtml}</tbody>
  </table>

  <hr class="solid">

  <table class="grand">
    <tr><td>TOTAL</td><td>${fmt(total)}</td></tr>
  </table>

  <div class="footer">
    <div>Printed ${timeStr}</div>
    <div class="powered">Powered by SERVV</div>
  </div>

</div>

<button class="print-btn no-print" onclick="window.print()">Print Chit</button>

<script>
  if (window.opener || window.name === 'chit_print') {
    setTimeout(function() {
      window.print();
      window.addEventListener('afterprint', function() {
        setTimeout(function() { window.close(); }, 300);
      });
    }, 300);
  }
<\/script>

</body>
</html>`;
}

// ============================================
// KITCHEN TICKET GENERATION
// ============================================

export interface KitchenTicketData {
  restaurantName: string;
  restaurantLogo?: string;
  orderNumber: string | number;
  tableNumber?: number | string;
  status: string;
  createdAt: string | Date;
  items: Array<{ quantity: number; name: string; notes?: string }>;
  notes?: string;
  loyaltyDiscount?: number;
  loyaltyFreeItemName?: string;
}

/**
 * Generate an 80mm kitchen order ticket (KOT) using the same CSS base
 * as buildReceiptHtml so all printed documents look consistent.
 */
export function buildKitchenTicketHtml(ticket: KitchenTicketData, printerWidth: '58mm' | '80mm' = getPrinterWidth()): string {
  const {
    restaurantName,
    restaurantLogo,
    orderNumber,
    tableNumber,
    status,
    createdAt,
    items,
    notes,
    loyaltyDiscount,
    loyaltyFreeItemName,
  } = ticket;

  const now = new Date();
  const placedAt = new Date(createdAt);
  const waitMinutes = Math.floor((now.getTime() - placedAt.getTime()) / 60000);
  const urgencyLabel = waitMinutes > 15 ? 'URGENT' : waitMinutes > 8 ? 'SOON' : 'ON TIME';
  const urgencyColor = waitMinutes > 15 ? '#b91c1c' : waitMinutes > 8 ? '#92400e' : '#065f46';
  const urgencyBg    = waitMinutes > 15 ? '#fee2e2' : waitMinutes > 8 ? '#fef3c7' : '#d1fae5';

  const printedAt = now.toLocaleString('en-US', {
    year: 'numeric', month: 'short', day: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
  const placedAtStr = placedAt.toLocaleString('en-GB', {
    day: '2-digit', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });

  const itemsHtml = items.map(item => `
    <tr>
      <td class="qty">${item.quantity}&times;</td>
      <td class="name">${item.name}${item.notes ? `<div class="note">&#8627; ${item.notes}</div>` : ''}</td>
    </tr>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Kitchen Ticket #${orderNumber}</title>
  <style>
    @page { size: ${printerWidth} auto; margin: 0 ${printerWidth === '58mm' ? '5mm' : '4mm'}; }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; font-weight: 900 !important; }
    body { font-family: Arial, 'Helvetica Neue', Helvetica, sans-serif; font-size: ${printerWidth === '58mm' ? '8pt' : '10pt'}; font-weight: 900 !important; color: #000; line-height: 1.4; word-break: break-word; overflow-wrap: break-word; }

    @media screen {
      body { background: #c8c8c8; display: flex; flex-direction: column; align-items: center; padding: 20px 12px 40px; }
      .paper { background: #fff; width: ${printerWidth === '58mm' ? '48mm' : '72mm'}; padding: ${printerWidth === '58mm' ? '4mm 2mm 8mm' : '6mm 3mm 10mm'}; box-shadow: 0 3px 16px rgba(0,0,0,.22); }
    }
    @media print {
      html, body { background: #fff; display: block; }
      .paper { padding: ${printerWidth === '58mm' ? '2mm 1mm 10mm' : '3mm 2mm 14mm'}; }
      .no-print { display: none !important; }
      * { -webkit-print-color-adjust: exact; print-color-adjust: exact; font-weight: 900 !important; }
    }

    .hdr { text-align: center; padding-bottom: 6px; }
    .logo { max-height: ${printerWidth === '58mm' ? '45px' : '60px'}; max-width: ${printerWidth === '58mm' ? '100px' : '150px'}; object-fit: contain; display: block; margin: 0 auto 4px; }
    .brand { font-size: ${printerWidth === '58mm' ? '10pt' : '12pt'}; font-weight: 900 !important; letter-spacing: 0.5px; text-transform: uppercase; }
    .rbadge { display: inline-block; margin-top: 5px; padding: 1px 8px; border: 1.5px solid #000; font-size: ${printerWidth === '58mm' ? '7pt' : '8pt'}; font-weight: 900 !important; letter-spacing: 1px; text-transform: uppercase; }

    .solid  { border: none; border-top: 2px solid #000; margin: 6px 0; }
    .dashed { border: none; border-top: 1.5px dashed #000; margin: 5px 0; }

    .order-block { text-align: center; padding: 3px 0; }
    .order-num { font-size: ${printerWidth === '58mm' ? '18pt' : '24pt'}; font-weight: 900 !important; line-height: 1.1; }
    .table-num { font-size: ${printerWidth === '58mm' ? '11pt' : '14pt'}; font-weight: 900 !important; margin-top: 2px; }
    .status-badge { display: inline-block; margin-top: 4px; padding: 1px 8px; border: 1.5px solid #000; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9pt'}; font-weight: 900 !important; letter-spacing: 1px; text-transform: uppercase; }

    .meta { width: 100%; border-collapse: collapse; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9pt'}; }
    .meta td { padding: 1px 0; vertical-align: top; word-break: break-word; overflow-wrap: break-word; overflow: hidden; font-weight: 900 !important; }
    .meta td:first-child { color: #000; width: 38%; font-weight: 900 !important; }
    .meta td:last-child  { font-weight: 900 !important; text-align: left; width: 62%; word-break: break-word; overflow-wrap: break-word; }

    .urgency-row { display: flex; justify-content: space-between; align-items: center; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9pt'}; margin: 3px 0; font-weight: 900 !important; }
    .urgency-badge { padding: 1px 6px; border-radius: 3px; font-weight: 900 !important; font-size: ${printerWidth === '58mm' ? '7pt' : '8pt'}; letter-spacing: 0.5px; }

    .items { width: 100%; border-collapse: collapse; font-size: ${printerWidth === '58mm' ? '9pt' : '11pt'}; table-layout: fixed; font-weight: 900 !important; }
    .items td { padding: 4px 0; vertical-align: top; border-bottom: 1.5px dotted #000; overflow: hidden; font-weight: 900 !important; }
    .items .qty  { width: 8%; color: #000; font-weight: 900 !important; }
    .items .name { width: 92%; font-weight: 900 !important; word-break: break-word; overflow-wrap: break-word; }
    .note { font-size: ${printerWidth === '58mm' ? '7pt' : '8pt'}; color: #000; font-style: italic; margin-top: 1px; font-weight: 900 !important; }

    .special-box { border: 2px solid #000; padding: ${printerWidth === '58mm' ? '4px 5px' : '6px 8px'}; margin: ${printerWidth === '58mm' ? '5px 0' : '8px 0'}; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9pt'}; font-weight: 900 !important; line-height: 1.4; }
    .special-box .lbl { font-size: 6.5pt; letter-spacing: 1px; text-transform: uppercase; margin-bottom: 1px; }

    .loyalty-box { border: 1.5px dashed #b8952a; border-radius: 3px; padding: 4px 6px; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9pt'}; background: #fffbf0; color: #92400e; }

    .footer { text-align: center; font-size: ${printerWidth === '58mm' ? '7pt' : '9pt'}; color: #000; line-height: 1.6; }
    .powered { font-size: 6.5pt; color: #000; margin-top: 3px; }

    .print-btn { margin-top: 12px; padding: 7px 24px; background: #111; color: #fff; border: none; border-radius: 3px; font-family: inherit; font-size: 11px; cursor: pointer; }
    .print-btn:hover { background: #333; }
  </style>
</head>
<body>

<div class="paper">

  <div class="hdr">
    ${restaurantLogo ? `<img src="${restaurantLogo}" alt="${restaurantName}" class="logo">` : ''}
    <div class="brand">${restaurantName}</div>
    <div class="rbadge">Kitchen Ticket</div>
  </div>

  <hr class="solid">

  <div class="order-block">
    <div class="order-num">Order #${orderNumber}</div>
    ${tableNumber != null ? `<div class="table-num">TABLE ${tableNumber}</div>` : ''}
    <div class="status-badge">${status.toUpperCase()}</div>
  </div>

  <hr class="dashed">

  <table class="meta">
    <tr><td>Placed</td><td>${placedAtStr}</td></tr>
    <tr>
      <td>Wait</td>
      <td>
        <span>${waitMinutes} min</span>
        &nbsp;<span class="urgency-badge" style="background:${urgencyBg};color:${urgencyColor}">${urgencyLabel}</span>
      </td>
    </tr>
  </table>

  <hr class="dashed">

  ${notes ? `
  <div class="special-box">
    <div class="lbl">&#9888; Special Request</div>
    ${notes}
  </div>` : ''}

  <table class="items">
    <tbody>${itemsHtml}</tbody>
  </table>

  ${(loyaltyDiscount && loyaltyDiscount > 0) || loyaltyFreeItemName ? `
  <hr class="dashed">
  <div class="loyalty-box">
    ${loyaltyDiscount && loyaltyDiscount > 0 ? `<div>&#127873; Loyalty Discount Applied</div>` : ''}
    ${loyaltyFreeItemName ? `<div>&#127873; Free Item: ${loyaltyFreeItemName}</div>` : ''}
  </div>` : ''}

  <hr class="solid">

  <div class="footer">
    <div>Printed: ${printedAt}</div>
    <div class="powered">Powered by SERVV</div>
  </div>

</div>

<button class="print-btn no-print" onclick="window.print()">Print Ticket</button>

<script>
  if (window.opener || window.name === 'kitchen_print') {
    setTimeout(function() {
      window.print();
      window.addEventListener('afterprint', function() {
        setTimeout(function() { window.close(); }, 300);
      });
    }, 500);
  }
<\/script>

</body>
</html>`;
}

/**
 * Open a kitchen ticket in a named 80mm-wide window.
 */
export function printKitchenTicket(html: string, printerWidth: '58mm' | '80mm' = getPrinterWidth()): void {
  const popupWidth = printerWidth === '58mm' ? 240 : 322;
  const printWindow = window.open('', 'kitchen_print', `width=${popupWidth},height=700,toolbar=0,scrollbars=1,status=0`);
  if (!printWindow) {
    throw new Error('Unable to open print window. Please allow pop-ups.');
  }
  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
}

// ============================================
// PRINT FUNCTION
// ============================================

/**
 * Open receipt in a named 80mm-wide window.
 * The embedded script auto-prints and auto-closes when opened this way.
 */
// `windowName` lets two documents (e.g. a bar chit and a receipt) print back to
// back without the second overwriting the first's popup.
export function printReceipt(
  html: string,
  printerWidth: '58mm' | '80mm' = getPrinterWidth(),
  windowName = 'receipt_print',
): void {
  const popupWidth = printerWidth === '58mm' ? 240 : 322;
  const printWindow = window.open('', windowName, `width=${popupWidth},height=700,toolbar=0,scrollbars=1,status=0`);
  if (!printWindow) {
    throw new Error('Unable to open print window. Please allow pop-ups.');
  }
  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
}

// ============================================
// HTML DOWNLOAD
// ============================================

export function downloadReceiptHtml(receipt: ReceiptData, filename?: string): void {
  const html = buildReceiptHtml(receipt);
  const blob = new Blob([html], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename || `receipt-${receipt.orderNumber || Date.now()}.html`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// ============================================
// CONVENIENCE FUNCTION
// ============================================

export function printOrderReceipt(
  order: Order,
  options: BuildReceiptOptions
): void {
  const receiptData = orderToReceiptData(order, options);
  const html = buildReceiptHtml(receiptData);
  printReceipt(html);
}

// ============================================
// EXPENSE RECEIPT HELPERS
// ============================================

export interface ExpenseReceiptData {
  id: string;
  referenceNumber?: string;
  category?: { name: string };
  vendorName?: string;
  description: string;
  amount: number;
  currency: string;
  taxRate: number;
  taxAmount?: number;
  expenseDate: string;
  paymentMethod?: string;
  paymentStatus: string;
  approvalStatus: string;
  notes?: string;
}

/**
 * Build HTML receipt for an expense — 80mm thermal-optimised, matches order receipt style.
 */
export function buildExpenseReceiptHtml(
  expense: ExpenseReceiptData,
  restaurantName = 'Company',
  restaurantAddress = '',
  restaurantPhone = '',
  restaurantLogo = '',
  printerWidth: '58mm' | '80mm' = getPrinterWidth()
): string {
  const taxAmount = expense.taxAmount !== undefined
    ? expense.taxAmount
    : (expense.amount * expense.taxRate) / 100;
  const total = expense.amount + taxAmount;
  const receiptRef = expense.referenceNumber || expense.id.slice(0, 8).toUpperCase();
  const paymentMethod = (expense.paymentMethod || 'cash').replace(/_/g, ' ');
  const approvalStatus = expense.approvalStatus;

  const fmt = (v: number) => expense.currency === 'RWF'
    ? 'RWF ' + Math.round(v).toLocaleString('en-US')
    : `${expense.currency} ${v.toFixed(2)}`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Expense Receipt #${receiptRef}</title>
  <style>
    @page { size: ${printerWidth} auto; margin: 0 ${printerWidth === '58mm' ? '5mm' : '4mm'}; }
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; font-weight: 900 !important; }
    body { font-family: Arial, 'Helvetica Neue', Helvetica, sans-serif; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9pt'}; color: #000; font-weight: 900 !important; line-height: 1.4; word-break: break-word; overflow-wrap: break-word; }

    @media screen {
      body { background: #c8c8c8; display: flex; flex-direction: column; align-items: center; padding: 20px 12px 40px; }
      .paper { background: #fff; width: ${printerWidth === '58mm' ? '48mm' : '72mm'}; padding: ${printerWidth === '58mm' ? '4mm 2mm 8mm' : '6mm 3mm 10mm'}; box-shadow: 0 3px 16px rgba(0,0,0,.22); }
    }
    @media print {
      html, body { background: #fff; display: block; }
      .paper { padding: ${printerWidth === '58mm' ? '2mm 1mm 10mm' : '3mm 2mm 14mm'}; }
      .footer { page-break-inside: avoid; }
      .no-print { display: none !important; }
      * { -webkit-print-color-adjust: exact; print-color-adjust: exact; font-weight: 900 !important; }
    }

    .hdr { text-align: center; padding-bottom: 6px; }
    .logo { max-height: ${printerWidth === '58mm' ? '45px' : '60px'}; max-width: ${printerWidth === '58mm' ? '100px' : '150px'}; object-fit: contain; display: block; margin: 0 auto 4px; }
    .brand { font-size: ${printerWidth === '58mm' ? '10pt' : '12pt'}; font-weight: 900 !important; letter-spacing: 0.5px; text-transform: uppercase; }
    .sub { font-size: ${printerWidth === '58mm' ? '7pt' : '8pt'}; color: #000; margin-top: 2px; line-height: 1.4; }
    .rbadge { display: inline-block; margin-top: 5px; padding: 1px 6px; border: 1.5px solid #000; font-size: 7pt; font-weight: 900 !important; letter-spacing: 1px; text-transform: uppercase; }

    .solid  { border: none; border-top: 2px solid #000; margin: 6px 0; }
    .dashed { border: none; border-top: 1.5px dashed #000; margin: 5px 0; }

    .meta { width: 100%; border-collapse: collapse; font-size: ${printerWidth === '58mm' ? '7pt' : '8.5pt'}; font-weight: 900 !important; }
    .meta td { padding: 1px 0; vertical-align: top; word-break: break-word; overflow-wrap: break-word; overflow: hidden; font-weight: 900 !important; }
    .meta td:first-child { color: #000; width: 40%; font-weight: 900 !important; }
    .meta td:last-child  { font-weight: 900 !important; text-align: left; width: 60%; word-break: break-word; overflow-wrap: break-word; }

    .desc-lbl { font-size: ${printerWidth === '58mm' ? '6.5pt' : '8pt'}; font-weight: 900 !important; letter-spacing: 1px; text-transform: uppercase; color: #000; margin-bottom: 2px; }
    .desc-box { font-size: ${printerWidth === '58mm' ? '7pt' : '9pt'}; line-height: 1.4; color: #000; border-top: 1.5px dotted #000; border-bottom: 1.5px dotted #000; padding: 4px 0; margin: 2px 0; font-weight: 900 !important; }

    .totals { width: 100%; border-collapse: collapse; font-size: ${printerWidth === '58mm' ? '7.5pt' : '9pt'}; font-weight: 900 !important; }
    .totals td { padding: 2px 0; font-weight: 900 !important; }
    .totals td:last-child { text-align: right; font-weight: 900 !important; }
    .grand td { font-size: ${printerWidth === '58mm' ? '10pt' : '12pt'}; font-weight: 900 !important; border-top: 2px solid #000; padding-top: 5px; }

    .pay-row { display: flex; justify-content: space-between; font-size: ${printerWidth === '58mm' ? '7pt' : '8pt'}; padding: 1px 0; font-weight: 900 !important; }
    .sbadge { display: inline-block; padding: 1px 6px; border-radius: 10px; font-size: 6.5pt; font-weight: 900 !important; letter-spacing: 0.5px; text-transform: uppercase; }
    .s-paid     { background: #d1fae5; color: #065f46; }
    .s-pending  { background: #fef3c7; color: #92400e; }
    .s-approved { background: #d1fae5; color: #065f46; }
    .s-rejected { background: #fee2e2; color: #991b1b; }
    .s-draft    { background: #f1f5f9; color: #475569; }

    .notes-box { border: 1.5px dashed #000; border-radius: 3px; padding: 3px 5px; font-size: ${printerWidth === '58mm' ? '7pt' : '8pt'}; color: #000; font-style: italic; line-height: 1.4; }

    .footer { text-align: center; font-size: ${printerWidth === '58mm' ? '7pt' : '8.5pt'}; color: #000; line-height: 1.6; }
    .thanks { font-size: ${printerWidth === '58mm' ? '9pt' : '10.5pt'}; font-weight: 900 !important; color: #000; letter-spacing: 0.5px; margin-bottom: 2px; }
    .powered { font-size: 6.5pt; color: #000; margin-top: 4px; }

    .print-btn { margin-top: 12px; padding: 7px 24px; background: #111; color: #fff; border: none; border-radius: 3px; font-family: inherit; font-size: 11px; cursor: pointer; }
    .print-btn:hover { background: #333; }
  </style>
</head>
<body>
<div class="paper">

  <div class="hdr">
    ${restaurantLogo ? `<img src="${restaurantLogo}" alt="${restaurantName}" class="logo">` : ''}
    <div class="brand">${restaurantName}</div>
    ${restaurantAddress || restaurantPhone ? `<div class="sub">${[restaurantAddress, restaurantPhone].filter(Boolean).join('<br>')}</div>` : ''}
    <div class="rbadge">Expense Receipt</div>
  </div>

  <hr class="solid">

  <table class="meta">
    <tr><td>Receipt #</td>  <td>${receiptRef}</td></tr>
    <tr><td>Date</td>       <td>${new Date(expense.expenseDate).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' })}</td></tr>
    <tr><td>Generated</td>  <td>${new Date().toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</td></tr>
    ${expense.category?.name ? `<tr><td>Category</td><td>${expense.category.name}</td></tr>` : ''}
    ${expense.vendorName ? `<tr><td>Vendor</td><td>${expense.vendorName}</td></tr>` : ''}
  </table>

  <hr class="dashed">

  <div class="desc-lbl">Description</div>
  <div class="desc-box">${expense.description}</div>

  <hr class="dashed">

  <table class="totals">
    <tr><td>Subtotal</td><td>${fmt(expense.amount)}</td></tr>
    ${taxAmount > 0 ? `<tr><td>Tax (${expense.taxRate}%)</td><td>${fmt(taxAmount)}</td></tr>` : ''}
    <tr class="grand"><td>TOTAL</td><td>${fmt(total)}</td></tr>
  </table>

  <hr class="dashed">

  <div class="pay-row">
    <span>Payment</span>
    <span style="text-transform:capitalize">${paymentMethod}</span>
  </div>
  <div class="pay-row">
    <span>Payment Status</span>
    <span class="sbadge s-${expense.paymentStatus}">${expense.paymentStatus}</span>
  </div>
  <div class="pay-row">
    <span>Approval</span>
    <span class="sbadge s-${approvalStatus}">${approvalStatus.replace(/_/g, ' ')}</span>
  </div>

  ${expense.notes ? `
  <hr class="dashed">
  <div class="notes-box"><strong>Note:</strong> ${expense.notes}</div>` : ''}

  <hr class="solid">

  <div class="footer">
    <div class="thanks">Thank you!</div>
    <div style="font-size:8pt;font-weight:900;margin-top:4px">${receiptRef}</div>
    <div class="powered">Powered by SERVV</div>
  </div>

</div>
<button class="print-btn no-print" onclick="window.print()">Print Receipt</button>

<script>
  if (window.opener || window.name === 'receipt_print') {
    setTimeout(function() {
      window.print();
      window.addEventListener('afterprint', function() {
        setTimeout(function() { window.close(); }, 300);
      });
    }, 500);
  }
<\/script>
</body>
</html>`;
}

export function downloadExpenseReceiptHtml(html: string, filename?: string): void {
  const blob = new Blob([html], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename || 'expense-receipt.html';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export function printExpenseReceipt(html: string, printerWidth: '58mm' | '80mm' = getPrinterWidth()): void {
  const popupWidth = printerWidth === '58mm' ? 240 : 322;
  const printWindow = window.open('', 'receipt_print', `width=${popupWidth},height=700,toolbar=0,scrollbars=1,status=0`);
  if (!printWindow) {
    throw new Error('Unable to open print window. Please allow pop-ups.');
  }
  printWindow.document.open();
  printWindow.document.write(html);
  printWindow.document.close();
}
