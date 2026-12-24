import { useState, useEffect, useCallback, useRef } from 'react';
import {
  CheckCircleIcon, ClockIcon, BanknoteIcon, CreditCardIcon,
  SmartphoneIcon, RefreshCwIcon, UserIcon, PlusIcon, XIcon,
  WifiOffIcon, BriefcaseIcon, WalletIcon,
} from 'lucide-react';
import { fetchUnpaidOrders, confirmPayment, fetchOrderCancellationRequests, requestOrderCancellation } from '../../api/orders';
import { VoidReasonModal } from '../shared/VoidReasonModal';
import { fiscalizeOrder } from '../../api/ebm';
import { formatPrice } from '../../utils/currency';
import { supabase } from '../../lib/supabase';
import { enqueuePayment } from '../../lib/orderQueue';
import { flushPendingPayments } from '../../utils/offlineSync';
import { OfflineBanner } from '../ui/OfflineBanner';
import { orderToReceiptData, buildReceiptHtml, printReceipt, buildKitchenTicketHtml, printKitchenTicket } from '../../utils/receipt';
import { PrinterIcon } from 'lucide-react';
import { getCreditAccounts, createCreditAccount, addCreditCharge } from '../../api/credit';
import type { CustomerCreditAccount } from '../../types/credit';
import { DiscountModal } from './DiscountModal';
import { liveItems } from '../../utils/orderItems';
import { SplitBillModal, ManagerPinFields, canSplitOrder } from './SplitBillModal';
import { fetchSplitRequests, fetchSplitFamily, unsplitOrder } from '../../api/splitBills';
import { buildCombinedReceiptsHtml, buildSplitRecordHtml } from '../../utils/receipt';
import { isSplitChild, splitCaption } from '../../utils/splitBill';

interface Order {
  id: string;
  orderNumber?: string;
  order_number?: string;
  tableNumber?: number;
  table_number?: number;
  customerName?: string;
  customer_name?: string;
  items?: any[];
  total: number;
  status: string;
  paymentStatus?: string;
  payment_status?: string;
  createdAt?: string | Date;
  created_at?: string;
  assigned_waiter_id?: string;
  assignedWaiterId?: string;
}

const PAYMENT_METHODS = [
  { code: '01', label: 'Cash',  icon: BanknoteIcon  },
  { code: '02', label: 'Card',  icon: CreditCardIcon },
  { code: '04', label: 'MoMo',  icon: SmartphoneIcon },
  // Management consumption ("Other" before; historic code 99 still reads as Other)
  { code: '06', label: 'Mgt', icon: BriefcaseIcon },
  // Charged to a customer credit account (settled later on the Credit page)
  { code: '05', label: 'Credit', icon: WalletIcon },
];

const CREDIT_CODE = '05';
const MGT_CODE = '06';
const MGT_ROLES = ['manager', 'supervisor', 'superadmin'];

/** Which credit account an order's credit portion goes to ('new' = create one). */
interface CreditSelection {
  accountId: string;
  name: string;
  phone: string;
  idNumber: string;
  limit: string;
}

const emptyCreditSelection = (): CreditSelection => ({ accountId: '', name: '', phone: '', idNumber: '', limit: '' });

interface SplitEntry {
  code: string;
  label: string;
  amount: string; // user-typed string; '' means "fill remainder"
  momoRef: string;
}

function defaultSplits(): SplitEntry[] {
  return [{ code: '01', label: 'Cash', amount: '', momoRef: '' }];
}

function getSplits(map: Record<string, SplitEntry[]>, orderId: string): SplitEntry[] {
  return map[orderId] ?? defaultSplits();
}

/** Sum of all entered amounts (treating '' as 0 for in-progress entry). */
function enteredTotal(splits: SplitEntry[]): number {
  return splits.reduce((s, e) => s + (parseFloat(e.amount) || 0), 0);
}

/**
 * Resolve effective amounts: single split gets the full total;
 * in multi-split the last entry auto-fills the remainder.
 */
function resolveAmounts(splits: SplitEntry[], total: number): Array<SplitEntry & { effectiveAmount: number }> {
  if (splits.length === 1) {
    return [{ ...splits[0], effectiveAmount: total }];
  }
  const nonLastSum = splits.slice(0, -1).reduce((s, e) => s + (parseFloat(e.amount) || 0), 0);
  const remainder = Math.max(0, total - nonLastSum);
  return splits.map((s, i) => ({
    ...s,
    effectiveAmount: i === splits.length - 1 ? remainder : (parseFloat(s.amount) || 0),
  }));
}

/** True when amounts are valid for the given order total. */
function splitsValid(splits: SplitEntry[], total: number): boolean {
  if (splits.length === 1) return true;
  const resolved = resolveAmounts(splits, total);
  return resolved.every((s) => s.effectiveAmount > 0);
}

/** Build a human-readable note for the split, e.g. "Cash: 5000, MoMo: 3000 (ref: 123456)" */
function buildNote(splits: SplitEntry[], orderTotal: number): string | undefined {
  const resolved = resolveAmounts(splits, orderTotal);
  if (resolved.length <= 1 && !resolved[0]?.momoRef) return undefined;
  return resolved.map((s) => {
    const ref = s.momoRef ? ` (ref: ${s.momoRef})` : '';
    return `${s.label}: ${formatPrice(s.effectiveAmount)}${ref}`;
  }).join(' + ');
}

interface PaymentApprovalPanelProps {
  restaurantId?: string;
  restaurantName?: string;
  restaurantInfo?: { address?: string; phone?: string; email?: string; logo?: string; city?: string; country?: string; momoCode?: string };
  staffId?: string;
  staffName?: string;
  /** Pre-loaded orders from the parent's useOrders hook. When provided, the panel
   *  skips its own fetch and derives display state directly from this array. */
  orders?: any[];
}

const CACHE_KEY = 'supervisor_pending_orders_cache';

function filterPending(allOrders: any[]): any[] {
  return allOrders.filter((o) => {
    const ps = o.paymentStatus ?? o.payment_status;
    const st = o.status;
    // The main bill of a split is a record only; its splits are paid instead.
    return ps !== 'confirmed' && ps !== 'paid' && st !== 'cancelled' && st !== 'split';
  });
}

export function PaymentApprovalPanel({ restaurantId, restaurantName, restaurantInfo, staffId, staffName, orders: externalOrders }: PaymentApprovalPanelProps) {
  const [orders,       setOrders]       = useState<Order[]>(() =>
    externalOrders ? filterPending(externalOrders) as Order[] : []
  );
  const [staffMap,     setStaffMap]     = useState<Record<string, string>>({});
  // Managers/supervisors who can be recorded as consuming an order (Mgt payment)
  const [mgtStaff,     setMgtStaff]     = useState<{ id: string; name: string }[]>([]);
  // Managers who can approve a discount with their PIN
  const [approvers,    setApprovers]    = useState<{ id: string; name: string }[]>([]);
  const [discountOrder, setDiscountOrder] = useState<Order | null>(null);
  // Split bills: the bill being split, bills locked by a split waiting for a
  // manager, and the split whose undo is being approved.
  const [splitTarget,  setSplitTarget]  = useState<Order | null>(null);
  const [pendingSplitRequests, setPendingSplitRequests] = useState<Set<string>>(new Set());
  const [undoTarget,   setUndoTarget]   = useState<Order | null>(null);
  const [undoManagerId, setUndoManagerId] = useState('');
  const [undoPin,      setUndoPin]      = useState('');
  const [undoError,    setUndoError]    = useState('');
  const [undoBusy,     setUndoBusy]     = useState(false);
  const [loading,      setLoading]      = useState(!externalOrders);
  const [confirming,   setConfirming]   = useState<string | null>(null);
  const [cancelling,   setCancelling]   = useState<string | null>(null);
  const [pendingCancelRequests, setPendingCancelRequests] = useState<Set<string>>(new Set());
  const [voidTarget,   setVoidTarget]   = useState<Order | null>(null);
  const [splitsMap,    setSplitsMap]    = useState<Record<string, SplitEntry[]>>({});
  const [justConfirmed, setJustConfirmed] = useState<Set<string>>(new Set());
  const [justQueued,   setJustQueued]   = useState<Set<string>>(new Set());
  const [isOnline,     setIsOnline]     = useState(() => navigator.onLine);
  const ordersRef = useRef<Order[]>([]); // keeps last-known list for offline fallback
  const [creditAccounts, setCreditAccounts] = useState<CustomerCreditAccount[]>([]);
  const [creditSelMap, setCreditSelMap] = useState<Record<string, CreditSelection>>({});
  // Orders whose credit charge already went through, so a retried confirm doesn't charge twice.
  const creditChargedRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    getCreditAccounts()
      .then((accs) => setCreditAccounts(accs.filter((a) => a.status === 'active')))
      .catch(() => { /* credit is optional; the picker just stays empty */ });
  }, [restaurantId]);

  const patchCreditSel = (orderId: string, patch: Partial<CreditSelection>) => {
    setCreditSelMap((prev) => ({ ...prev, [orderId]: { ...(prev[orderId] ?? emptyCreditSelection()), ...patch } }));
  };

  /** null when the credit part of this order is ready to charge, otherwise why not. */
  const creditProblem = (orderId: string, amount: number): string | null => {
    const sel = creditSelMap[orderId] ?? emptyCreditSelection();
    if (!isOnline) return 'Credit needs an internet connection';
    if (!sel.accountId) return 'Choose a credit account';
    if (sel.accountId === 'new') {
      if (!sel.name.trim() || !sel.phone.trim() || !sel.idNumber.trim()) return 'Enter name, phone and ID for the new account';
      if ((parseFloat(sel.limit) || 0) < amount) return 'Credit limit must cover this amount';
      return null;
    }
    const acc = creditAccounts.find((a) => a.id === sel.accountId);
    if (!acc) return 'Choose a credit account';
    if (amount > acc.availableCredit) return `Over limit - only ${formatPrice(acc.availableCredit)} available`;
    return null;
  };

  /** Charge the credit portion of an order to the selected (or a new) account. */
  const chargeOrderToCredit = async (order: Order, amount: number) => {
    if (creditChargedRef.current.has(order.id)) return;
    const sel = creditSelMap[order.id] ?? emptyCreditSelection();
    let account = creditAccounts.find((a) => a.id === sel.accountId);
    if (sel.accountId === 'new') {
      account = await createCreditAccount({
        customerName: sel.name.trim(),
        customerPhone: sel.phone.trim(),
        creditLimit: parseFloat(sel.limit) || amount,
        notes: `ID/Passport: ${sel.idNumber.trim()}`,
      });
    }
    if (!account) throw new Error('No credit account selected');
    const label = order.orderNumber ?? order.order_number ?? order.id.slice(-6).toUpperCase();
    const { account: updated } = await addCreditCharge({
      accountId: account.id,
      customerId: account.customerId || '',
      amount,
      orderId: order.id,
      description: `Order #${label}`,
      performedBy: staffId || '',
      performedByName: staffName || '',
    });
    creditChargedRef.current.add(order.id);
    setCreditAccounts((prev) => [updated, ...prev.filter((a) => a.id !== updated.id)]);
  };

  // When a parent-supplied orders array is provided, derive display state from it
  // directly — no separate API call needed.
  useEffect(() => {
    if (externalOrders === undefined) return;
    const pending = filterPending(externalOrders) as Order[];
    ordersRef.current = pending;
    setOrders(pending);
    setLoading(false);
  }, [externalOrders]);

  const loadPendingOrders = useCallback(async () => {
    if (!restaurantId) return;

    // Bills with a split waiting for a manager are locked (non-fatal if the
    // split-bill migration hasn't been run yet).
    fetchSplitRequests('pending', restaurantId)
      .then((r) => setPendingSplitRequests(new Set(r.map((x) => x.order_id))))
      .catch(() => { /* non-fatal */ });

    // When parent supplies orders, only refresh cancellation requests.
    if (externalOrders !== undefined) {
      fetchOrderCancellationRequests('pending', restaurantId)
        .then((r) => setPendingCancelRequests(new Set(r.map((x) => x.order_id))))
        .catch(() => { /* non-fatal */ });
      return;
    }

    try {
      // Use allSettled so a cancellation-request failure doesn't kill the whole panel
      const [ordersResult, cancelResult] = await Promise.allSettled([
        fetchUnpaidOrders(restaurantId),
        fetchOrderCancellationRequests('pending', restaurantId),
      ]);

      if (ordersResult.status === 'rejected') {
        console.error('Failed to load pending orders:', ordersResult.reason);
        if (ordersRef.current.length === 0) {
          try {
            const cached = localStorage.getItem(CACHE_KEY);
            if (cached) {
              const parsed = JSON.parse(cached) as Order[];
              ordersRef.current = parsed;
              setOrders(parsed);
            }
          } catch { /* ignore */ }
        }
        return;
      }

      const pending = ordersResult.value as any[];
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(pending)); } catch { /* ignore */ }
      ordersRef.current = pending;
      setOrders(pending);

      if (cancelResult.status === 'fulfilled') {
        setPendingCancelRequests(new Set(cancelResult.value.map((r) => r.order_id)));
      } else {
        console.warn('Failed to load cancellation requests:', cancelResult.reason);
      }
    } finally {
      setLoading(false);
    }
  }, [restaurantId, externalOrders]);

  useEffect(() => {
    if (!restaurantId) return;
    supabase
      .from('staff')
      .select('id, name, role')
      .eq('restaurant_id', restaurantId)
      .then(({ data }) => {
        if (data) {
          const map: Record<string, string> = {};
          data.forEach((s: any) => { map[s.id] = s.name; });
          setStaffMap(map);
          setMgtStaff(
            data
              .filter((s: any) => MGT_ROLES.includes(s.role))
              .map((s: any) => ({ id: s.id, name: s.name }))
              .sort((a: any, b: any) => a.name.localeCompare(b.name)),
          );
          setApprovers(
            data
              .filter((s: any) => s.role === 'manager' || s.role === 'superadmin')
              .map((s: any) => ({ id: s.id, name: s.name }))
              .sort((a: any, b: any) => a.name.localeCompare(b.name)),
          );
        }
      });
  }, [restaurantId]);

  useEffect(() => {
    loadPendingOrders();
    const poll = setInterval(loadPendingOrders, 10_000);

    const onOnline = () => {
      setIsOnline(true);
      loadPendingOrders();
      // Flush any payments that were queued while offline
      void flushPendingPayments(
        (orderId) => {
          // Remove from list once confirmed on server
          setOrders((prev) => prev.filter((o) => o.id !== orderId));
          ordersRef.current = ordersRef.current.filter((o) => o.id !== orderId);
        },
        (_orderId, reason) => console.error('[PaymentQueue] Sync failed:', reason)
      );
    };
    const onOffline = () => setIsOnline(false);

    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);

    if (!restaurantId) {
      return () => {
        clearInterval(poll);
        window.removeEventListener('online', onOnline);
        window.removeEventListener('offline', onOffline);
      };
    }

    const channel = supabase
      .channel(`payment-approval-${restaurantId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders', filter: `restaurant_id=eq.${restaurantId}` }, () => {
        loadPendingOrders();
      })
      .subscribe();

    return () => {
      clearInterval(poll);
      supabase.removeChannel(channel);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, [restaurantId, loadPendingOrders]);

  // ── Cancel ─────────────────────────────────────────────────────────────────

  const handleCancel = (order: Order) => {
    setVoidTarget(order);
  };

  const handleVoidConfirmed = async (reason: string) => {
    const order = voidTarget;
    if (!order) return;
    setVoidTarget(null);
    setCancelling(order.id);
    try {
      await requestOrderCancellation(order.id, {
        reason,
        requestedBy: staffId,
        requestedByName: staffName,
      });
      setPendingCancelRequests((prev) => new Set(prev).add(order.id));
    } catch (err) {
      console.error('Failed to send cancellation request:', err);
      alert('Failed to send cancellation request. Please try again.');
    } finally {
      setCancelling(null);
    }
  };

  const handlePrintKOT = (order: Order) => {
    // Kitchen ticket: food only (drinks go on the bar chit), no voided items.
    const raw = liveItems(order, 'kitchen');
    if (raw.length === 0) { alert('No kitchen items on this order.'); return; }

    const kotItems = raw.map((item: any) => ({
      quantity: item.quantity ?? 1,
      name: item.menuItem?.name || item.menuItemName || item.menu_item_name || 'Item',
      notes: item.notes ?? item.specialInstructions ?? item.special_instructions,
    }));

    try {
      const html = buildKitchenTicketHtml({
        restaurantName: restaurantName || 'Kitchen',
        orderNumber: order.orderNumber ?? order.id,
        tableNumber: (order as any).tableNumber ?? (order as any).table_number,
        status: order.status,
        createdAt: (order as any).createdAt ?? (order as any).created_at,
        items: kotItems,
        notes: (order as any).notes ?? (order as any).specialInstructions ?? (order as any).special_instructions,
      });
      printKitchenTicket(html);
    } catch {
      alert('Could not open print window. Please allow pop-ups.');
    }
  };

  const handlePrintFullBill = (order: Order) => {
    try {
      const receiptData = orderToReceiptData(order as any, {
        restaurantName: restaurantName || 'Company',
        restaurantAddress: restaurantInfo?.address || '',
        restaurantPhone: restaurantInfo?.phone || '',
        restaurantEmail: restaurantInfo?.email || '',
        restaurantLogo: restaurantInfo?.logo,
        restaurantCity: restaurantInfo?.city,
        restaurantCountry: restaurantInfo?.country,
        restaurantMomoCode: restaurantInfo?.momoCode,
        taxRate: 0,
        serverName: getWaiterName(order) ?? undefined,
        orderType: 'dine-in',
        notes: `Full bill - ${(order.items || []).length} items`,
      });
      printReceipt(buildReceiptHtml(receiptData));
    } catch {
      alert('Could not open print window. Please allow pop-ups.');
    }
  };

  // ── Split bills ────────────────────────────────────────────────────────────

  /** Receipt data for one split: its own items and total, paid or not yet. */
  const splitReceiptData = (order: any) => {
    const paid = ['confirmed', 'paid'].includes(String(order.payment_status ?? order.paymentStatus ?? '').toLowerCase());
    const breakdown = Array.isArray(order.payment_breakdown) ? order.payment_breakdown : [];
    return orderToReceiptData(order, {
      restaurantName: restaurantName || 'Company',
      restaurantAddress: restaurantInfo?.address || '',
      restaurantPhone: restaurantInfo?.phone || '',
      restaurantEmail: restaurantInfo?.email || '',
      restaurantLogo: restaurantInfo?.logo,
      restaurantCity: restaurantInfo?.city,
      restaurantCountry: restaurantInfo?.country,
      restaurantMomoCode: restaurantInfo?.momoCode,
      taxRate: 0,
      serverName: getWaiterName(order) ?? undefined,
      orderType: 'dine-in',
      paymentStatus: paid ? 'paid' : 'pending',
      payments: paid
        ? breakdown.map((p: any) => ({ method: p.method, amount: Number(p.amount) || 0, reference: p.reference }))
        : [],
    });
  };

  /** Print one or more split bills in a single print job, one page each. */
  const printSplits = (children: any[]) => {
    if (children.length === 0) return;
    try {
      printReceipt(buildCombinedReceiptsHtml(children.map(splitReceiptData)));
    } catch {
      alert('Could not open print window. Please allow pop-ups.');
    }
  };

  /** Print every split of the bill this split belongs to. */
  const handlePrintAllSplits = async (order: Order) => {
    try {
      const { children } = await fetchSplitFamily(order.id);
      printSplits(children);
    } catch (err: any) {
      alert(err?.message || 'Could not load the split bills.');
    }
  };

  /** The main bill, marked as a record copy, with every split and its payment. */
  const handlePrintRecordCopy = async (order: Order) => {
    try {
      const { parent, children } = await fetchSplitFamily(order.id);
      printReceipt(buildSplitRecordHtml({
        restaurantName: restaurantName || 'Company',
        restaurantAddress: [restaurantInfo?.address, restaurantInfo?.city].filter(Boolean).join(', '),
        restaurantPhone: restaurantInfo?.phone,
        parent,
        children,
      }));
    } catch (err: any) {
      alert(err?.message || 'Could not print the record copy.');
    }
  };

  const openUndo = (order: Order) => {
    setUndoTarget(order);
    setUndoManagerId(approvers.length === 1 ? approvers[0].id : '');
    setUndoPin('');
    setUndoError('');
  };

  const handleUndoSplit = async () => {
    const order = undoTarget as any;
    if (!order) return;
    setUndoError('');
    if (!undoManagerId) return setUndoError('Choose the approving manager.');
    if (!/^\d{4}$/.test(undoPin)) return setUndoError('Enter the manager’s 4-digit PIN.');
    setUndoBusy(true);
    try {
      await unsplitOrder(order.split_parent_id, { managerId: undoManagerId, pin: undoPin });
      setUndoTarget(null);
      loadPendingOrders();
    } catch (err: any) {
      setUndoPin('');
      setUndoError(err?.message || 'Could not undo the split.');
    } finally {
      setUndoBusy(false);
    }
  };

  // ── Payment-method split helpers (one bill paid with several methods) ───────

  const patchSplits = (orderId: string, fn: (prev: SplitEntry[]) => SplitEntry[]) => {
    setSplitsMap((prev) => ({ ...prev, [orderId]: fn(getSplits(prev, orderId)) }));
  };

  const toggleMethod = (orderId: string, code: string, label: string) => {
    patchSplits(orderId, (prev) => {
      const exists = prev.find((s) => s.code === code);
      if (exists) {
        // Don't allow removing the last method
        if (prev.length === 1) return prev;
        return prev.filter((s) => s.code !== code);
      }
      return [...prev, { code, label, amount: '', momoRef: '' }];
    });
  };

  const setAmount = (orderId: string, code: string, amount: string) => {
    patchSplits(orderId, (prev) =>
      prev.map((s) => s.code === code ? { ...s, amount } : s)
    );
  };

  const setMomoRef = (orderId: string, code: string, momoRef: string) => {
    patchSplits(orderId, (prev) =>
      prev.map((s) => s.code === code ? { ...s, momoRef } : s)
    );
  };

  // ── Confirm ──────────────────────────────────────────────────────────────

  const handleConfirm = async (order: Order) => {
    const splits = getSplits(splitsMap, order.id);
    const resolved = resolveAmounts(splits, order.total);
    const primary = resolved.reduce((a, b) => a.effectiveAmount >= b.effectiveAmount ? a : b);
    const note = buildNote(splits, order.total);
    const creditPart = resolved.find((s) => s.code === CREDIT_CODE);
    const creditSel = creditSelMap[order.id];
    const creditAccountName = creditSel?.accountId === 'new'
      ? creditSel.name.trim()
      : creditAccounts.find((a) => a.id === creditSel?.accountId)?.customerName;
    const paymentBreakdown = resolved
      .filter((s) => s.effectiveAmount > 0)
      .map((s) => ({
        method: s.label,
        amount: s.effectiveAmount,
        ...(s.momoRef ? { reference: s.momoRef } : {}),
        ...(s.code === CREDIT_CODE && creditAccountName ? { reference: `Credit: ${creditAccountName}` } : {}),
      }));
    const paymentData = {
      paymentType:     primary.code,
      paymentBreakdown,
      confirmedBy:     staffId,
      confirmedByName: staffName,
      restaurantId,
      note,
    };

    // ── Offline path ──────────────────────────────────────────────────────
    // (Credit is blocked offline by creditProblem — it needs the live balance.)
    if (!isOnline) {
      try {
        const sessionRes = await supabase.auth.getSession().catch(() => ({ data: { session: null } }));
        await enqueuePayment({
          idempotencyKey: `payment-${order.id}`,
          orderId: order.id,
          paymentData: paymentData as Record<string, unknown>,
          status: 'pending',
          supabaseUrl: import.meta.env.VITE_SUPABASE_URL as string,
          supabaseAnonKey: import.meta.env.VITE_SUPABASE_ANON_KEY as string,
          authToken: sessionRes.data.session?.access_token ?? null,
          refreshToken: sessionRes.data.session?.refresh_token ?? null,
        });
      } catch (err) {
        console.error('[PaymentQueue] Failed to enqueue:', err);
      }
      setJustQueued((prev) => new Set(prev).add(order.id));
      setTimeout(() => {
        setOrders((prev) => prev.filter((o) => o.id !== order.id));
        ordersRef.current = ordersRef.current.filter((o) => o.id !== order.id);
        setJustQueued((prev) => { const s = new Set(prev); s.delete(order.id); return s; });
      }, 1800);
      return;
    }

    // ── Online path ───────────────────────────────────────────────────────
    setConfirming(order.id);
    try {
      if (creditPart && creditPart.effectiveAmount > 0) {
        await chargeOrderToCredit(order, creditPart.effectiveAmount);
      }
      await confirmPayment(order.id, paymentData);

      // EBM fiscalization disabled — CORS issues with backend routing
      // if (restaurantId) {
      //   fiscalizeOrder(order.id, { restaurantId, paymentType: primary.code })
      //     .catch((err) => console.warn('[EBM] Fiscalization skipped:', err));
      // }

      setJustConfirmed((prev) => new Set(prev).add(order.id));
      setTimeout(() => {
        setOrders((prev) => prev.filter((o) => o.id !== order.id));
        ordersRef.current = ordersRef.current.filter((o) => o.id !== order.id);
        setJustConfirmed((prev) => { const s = new Set(prev); s.delete(order.id); return s; });
      }, 1200);
    } catch (err) {
      console.error('Failed to confirm payment:', err);
      alert('Failed to confirm payment. Please try again.');
    } finally {
      setConfirming(null);
    }
  };

  // ── Render helpers ───────────────────────────────────────────────────────

  const getOrderLabel = (order: Order) => {
    const num = order.orderNumber ?? order.order_number ?? order.id.slice(-6).toUpperCase();
    const table = order.tableNumber ?? order.table_number;
    return table ? `#${num} - Table ${table}` : `#${num}`;
  };

  const getWaiterName = (order: Order) => {
    const wid = order.assigned_waiter_id ?? order.assignedWaiterId;
    return wid ? (staffMap[wid] || null) : null;
  };

  const statusColor: Record<string, string> = {
    pending:  'bg-amber-500/15 text-amber-300 border-amber-500/25',
    preparing:'bg-orange-500/15 text-orange-300 border-orange-500/25',
    ready:    'bg-emerald-500/15 text-emerald-300 border-emerald-500/25',
    served:   'bg-sky-500/15 text-sky-300 border-sky-500/25',
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-48 text-slate-400">
        <RefreshCwIcon className="w-5 h-5 animate-spin mr-2" />
        Loading orders…
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <OfflineBanner />

      {/* Offline notice specific to payments */}
      {!isOnline && (
        <div className="flex items-center gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm text-amber-200">
          <WifiOffIcon className="w-4 h-4 shrink-0 text-amber-400" />
          <span>
            You're offline. Payments confirmed now will be <strong>queued</strong> and synced
            automatically when the connection is restored.
          </span>
        </div>
      )}

      {/* Header */}
      <div className="flex items-center justify-between">
        <div>
          <h2 className="text-lg font-semibold text-slate-100">Pending Payment Approval</h2>
          <p className="text-sm text-slate-400 mt-0.5">
            {orders.length === 0
              ? 'No orders awaiting payment'
              : `${orders.length} order${orders.length !== 1 ? 's' : ''} awaiting confirmation`}
          </p>
        </div>
        <button
          onClick={loadPendingOrders}
          className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-200 transition-colors px-2 py-1.5 rounded-lg hover:bg-slate-700"
        >
          <RefreshCwIcon className="w-3.5 h-3.5" />
          Refresh
        </button>
      </div>

      {orders.length === 0 ? (
        <div className="flex flex-col items-center justify-center h-48 text-slate-500 bg-slate-800/40 rounded-xl border border-slate-700">
          <CheckCircleIcon className="w-10 h-10 mb-2 text-emerald-500/50" />
          <p className="text-sm">All caught up - no unpaid orders</p>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {orders.map((order) => {
            const confirmed = justConfirmed.has(order.id);
            const queued    = justQueued.has(order.id);
            const busy      = confirming === order.id;
            const waiterName = getWaiterName(order);
            const splits    = getSplits(splitsMap, order.id);
            const isMulti   = splits.length > 1;
            const allocated = enteredTotal(splits);
            const remaining = order.total - allocated;
            const valid     = splitsValid(splits, order.total);
            const momoEntry = splits.find((s) => s.code === '04');
            const momoRefMissing = !!momoEntry && !momoEntry.momoRef.trim();
            const creditAmount = resolveAmounts(splits, order.total).find((s) => s.code === CREDIT_CODE)?.effectiveAmount ?? 0;
            const hasCredit = splits.some((s) => s.code === CREDIT_CODE);
            const creditIssue = hasCredit ? creditProblem(order.id, creditAmount) : null;
            const creditSel = creditSelMap[order.id] ?? emptyCreditSelection();
            const mgtEntry = splits.find((s) => s.code === MGT_CODE);
            const mgtNameMissing = !!mgtEntry && !mgtEntry.momoRef.trim();
            const cancellationRequested = pendingCancelRequests.has(order.id);
            const splitChild = isSplitChild(order);
            const splitLocked = pendingSplitRequests.has(order.id);
            const canConfirm = valid && !momoRefMissing && !creditIssue && !mgtNameMissing && !splitLocked;
            const showSplit = !splitChild && !splitLocked && !cancellationRequested && canSplitOrder(order);

            return (
              <div
                key={order.id}
                className={`rounded-xl border p-4 transition-all duration-300 ${
                  confirmed
                    ? 'border-emerald-500/40 bg-emerald-900/20'
                    : queued
                    ? 'border-amber-500/40 bg-amber-900/10'
                    : 'border-slate-700 bg-slate-800/60'
                }`}
              >
                {/* Order header */}
                <div className="flex items-start justify-between mb-2">
                  <div>
                    <p className="font-semibold text-slate-100 text-sm">{getOrderLabel(order)}</p>
                    {(order.customerName || order.customer_name) && (
                      <p className="text-xs text-slate-400 mt-0.5">{order.customerName ?? order.customer_name}</p>
                    )}
                    {splitChild && (
                      <p className="mt-1 inline-flex items-center gap-1 rounded-full border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 text-[11px] font-medium text-indigo-300">
                        {splitCaption(order)}
                        {(order as any).split_guest ? ` · ${(order as any).split_guest}` : ''}
                        {(order as any).split_parent_number ? ` · main bill #${(order as any).split_parent_number}` : ''}
                      </p>
                    )}
                  </div>
                  <span className={`text-xs px-2 py-0.5 rounded-full border font-medium ${statusColor[order.status] ?? 'bg-slate-700 text-slate-300 border-slate-600'}`}>
                    {order.status}
                  </span>
                </div>

                {waiterName && (
                  <div className="flex items-center gap-1.5 mb-2 text-xs text-slate-400">
                    <UserIcon className="w-3 h-3 text-slate-500" />
                    <span>Served by <span className="text-slate-300 font-medium">{waiterName}</span></span>
                  </div>
                )}

                {order.items && order.items.length > 0 && (
                  <div className="mb-3 space-y-0.5">
                    {order.items.slice(0, 3).map((item: any, i: number) => (
                      <div key={i} className="flex justify-between text-xs text-slate-400">
                        <span className="truncate mr-2">{item.menuItemName ?? item.menu_item_name ?? 'Item'} ×{item.quantity}</span>
                        <span className="shrink-0">{formatPrice(item.totalPrice ?? item.total_price ?? 0)}</span>
                      </div>
                    ))}
                    {order.items.length > 3 && (
                      <p className="text-xs text-slate-500">+{order.items.length - 3} more</p>
                    )}
                  </div>
                )}

                {Number((order as any).manual_discount ?? 0) > 0 && (
                  <div className="flex justify-between items-center pt-2 border-t border-slate-700 text-xs">
                    <span className="text-purple-300 truncate mr-2">
                      Discount{(order as any).discount_reason ? ` (${(order as any).discount_reason})` : ''}
                      {(order as any).discount_approved_by_name ? ` · by ${(order as any).discount_approved_by_name}` : ''}
                    </span>
                    <span className="text-purple-300 shrink-0">-{formatPrice(Number((order as any).manual_discount))}</span>
                  </div>
                )}
                <div className="flex justify-between items-center mb-3 pt-2 border-t border-slate-700">
                  <span className="text-xs text-slate-400">Total</span>
                  <span className="font-bold text-slate-100">{formatPrice(order.total)}</span>
                </div>

                {/* ── Payment method toggles ── */}
                <div className="flex gap-1.5 mb-3">
                  {PAYMENT_METHODS.map(({ code, label, icon: Icon }) => {
                    const active = splits.some((s) => s.code === code);
                    return (
                      <button
                        key={code}
                        onClick={() => toggleMethod(order.id, code, label)}
                        className={`flex-1 flex flex-col items-center gap-0.5 py-1.5 rounded-lg border text-xs transition-all ${
                          active
                            ? 'border-indigo-500 bg-indigo-500/15 text-indigo-300'
                            : 'border-slate-600 bg-slate-700/40 text-slate-400 hover:border-slate-500'
                        }`}
                      >
                        <Icon className="w-3.5 h-3.5" />
                        {label}
                        {active && splits.length > 1 && (
                          <XIcon className="w-2.5 h-2.5 opacity-60" />
                        )}
                        {!active && (
                          <PlusIcon className="w-2.5 h-2.5 opacity-40" />
                        )}
                      </button>
                    );
                  })}
                </div>

                {/* ── Per-method amount + ref fields ── */}
                <div className="space-y-2 mb-3">
                  {splits.map((entry, idx) => {
                    const isLast = idx === splits.length - 1;
                    // Last entry in multi-split auto-fills remainder
                    const autoAmount = isMulti && isLast
                      ? remaining + (parseFloat(entry.amount) || 0)
                      : null;

                    return (
                      <div key={entry.code} className="space-y-1.5">
                        {isMulti && (
                          <div className="flex items-center gap-2">
                            <span className="text-xs text-slate-400 w-12 shrink-0">{entry.label}</span>
                            {isLast ? (
                              <div className="flex-1 px-3 py-1.5 bg-slate-700/40 border border-slate-700 rounded-lg text-xs text-slate-300 font-medium">
                                {formatPrice(Math.max(0, autoAmount ?? 0))}
                                <span className="text-slate-500 ml-1">(remainder)</span>
                              </div>
                            ) : (
                              <input
                                type="number"
                                min="0"
                                step="100"
                                value={entry.amount}
                                onChange={(e) => setAmount(order.id, entry.code, e.target.value)}
                                placeholder="Amount"
                                className="flex-1 px-3 py-1.5 bg-slate-700 border border-slate-600 rounded-lg text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                              />
                            )}
                          </div>
                        )}

                        {entry.code === MGT_CODE && (
                          <div className={isMulti ? 'pl-14' : ''}>
                            {/* Stored as the payment reference, e.g. "Consumed by: Aline" */}
                            <select
                              value={entry.momoRef}
                              onChange={(e) => setMomoRef(order.id, entry.code, e.target.value)}
                              className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                            >
                              <option value="">Consumed by… (required)</option>
                              {mgtStaff.map((m) => (
                                <option key={m.id} value={`Consumed by: ${m.name}`}>{m.name}</option>
                              ))}
                            </select>
                          </div>
                        )}

                        {entry.code === '04' && (
                          <div className={isMulti ? 'pl-14' : ''}>
                            <input
                              type="text"
                              value={entry.momoRef}
                              onChange={(e) => setMomoRef(order.id, entry.code, e.target.value)}
                              placeholder="MoMo Ref / Transaction ID (required)"
                              className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Running total when split */}
                  {isMulti && (
                    <div className={`flex justify-between text-xs pt-1 ${
                      valid ? 'text-emerald-400' : remaining > 0 ? 'text-amber-400' : 'text-red-400'
                    }`}>
                      <span>{valid ? 'Balanced' : remaining > 0 ? `Remaining: ${formatPrice(remaining)}` : `Over by: ${formatPrice(-remaining)}`}</span>
                      <span>{formatPrice(allocated)} / {formatPrice(order.total)}</span>
                    </div>
                  )}

                  {/* Credit account picker */}
                  {hasCredit && (
                    <div className="space-y-1.5 rounded-lg border border-slate-700 bg-slate-900/40 p-2">
                      <select
                        value={creditSel.accountId}
                        onChange={(e) => patchCreditSel(order.id, { accountId: e.target.value })}
                        className="w-full bg-slate-700 border border-slate-600 rounded-lg px-3 py-1.5 text-xs text-slate-100 focus:outline-none focus:border-indigo-500"
                      >
                        <option value="">Charge {formatPrice(creditAmount)} to…</option>
                        {creditAccounts.map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.customerName}{a.customerPhone ? ` (${a.customerPhone})` : ''} - {formatPrice(a.availableCredit)} available
                          </option>
                        ))}
                        <option value="new">+ New credit account</option>
                      </select>
                      {creditSel.accountId === 'new' && (
                        <div className="grid grid-cols-2 gap-1.5">
                          <input
                            value={creditSel.name}
                            onChange={(e) => patchCreditSel(order.id, { name: e.target.value })}
                            placeholder="Customer name"
                            className="col-span-2 bg-slate-700 border border-slate-600 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                          />
                          <input
                            type="tel"
                            value={creditSel.phone}
                            onChange={(e) => patchCreditSel(order.id, { phone: e.target.value })}
                            placeholder="Phone"
                            className="bg-slate-700 border border-slate-600 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                          />
                          <input
                            value={creditSel.idNumber}
                            onChange={(e) => patchCreditSel(order.id, { idNumber: e.target.value })}
                            placeholder="ID / Passport"
                            className="bg-slate-700 border border-slate-600 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                          />
                          <input
                            type="number"
                            min="0"
                            step="100"
                            value={creditSel.limit}
                            onChange={(e) => patchCreditSel(order.id, { limit: e.target.value })}
                            placeholder={`Credit limit (min ${formatPrice(creditAmount)})`}
                            className="col-span-2 bg-slate-700 border border-slate-600 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-indigo-500"
                          />
                        </div>
                      )}
                      {creditIssue && creditSel.accountId && (
                        <p className="text-xs text-amber-400">{creditIssue}</p>
                      )}
                    </div>
                  )}

                  {/* Single-method note field */}
                  {!isMulti && splits[0]?.code !== '04' && splits[0]?.code !== CREDIT_CODE && splits[0]?.code !== MGT_CODE && (
                    <input
                      type="text"
                      value={splits[0]?.momoRef || ''}
                      onChange={(e) => setMomoRef(order.id, splits[0].code, e.target.value)}
                      placeholder="Note (optional)"
                      className="w-full bg-slate-700/50 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-slate-100 placeholder-slate-500 focus:outline-none focus:border-slate-500"
                    />
                  )}
                </div>

                {/* Confirm button */}
                {confirmed ? (
                  <div className="flex flex-col items-center gap-0.5 py-2">
                    <div className="flex items-center gap-1.5 text-emerald-400 text-sm">
                      <CheckCircleIcon className="w-4 h-4" />
                      Payment Confirmed
                    </div>
                    {staffName && <p className="text-xs text-slate-500">by {staffName}</p>}
                  </div>
                ) : queued ? (
                  <div className="flex flex-col items-center gap-0.5 py-2">
                    <div className="flex items-center gap-1.5 text-amber-400 text-sm">
                      <WifiOffIcon className="w-4 h-4" />
                      Queued - will sync when online
                    </div>
                    <p className="text-xs text-slate-500">Payment recorded offline</p>
                  </div>
                ) : (
                  <>
                    <div className="flex gap-2 mb-2">
                      {(order as any).requiresKitchen !== false && (
                        <button
                          onClick={() => handlePrintKOT(order)}
                          className="flex-1 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-200 text-sm font-medium transition-colors flex items-center justify-center gap-2"
                        >
                          <PrinterIcon className="w-3.5 h-3.5" /> Print KOT
                        </button>
                      )}
                      <button
                        onClick={() => handlePrintFullBill(order)}
                        className="flex-1 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 text-slate-200 text-sm font-medium transition-colors flex items-center justify-center gap-2"
                      >
                        <PrinterIcon className="w-3.5 h-3.5" /> Full Bill
                      </button>
                      <button
                        onClick={() => setDiscountOrder(order)}
                        disabled={splitLocked}
                        className="flex-1 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 disabled:opacity-50 disabled:cursor-not-allowed text-purple-200 text-sm font-medium transition-colors"
                      >
                        Discount
                      </button>
                      {showSplit && (
                        <button
                          onClick={() => setSplitTarget(order)}
                          className="flex-1 py-2 rounded-lg bg-slate-700 hover:bg-slate-600 text-indigo-200 text-sm font-medium transition-colors"
                        >
                          Split
                        </button>
                      )}
                    </div>
                    {splitChild && (
                      <div className="flex gap-2 mb-2">
                        <button
                          onClick={() => void handlePrintAllSplits(order)}
                          className="flex-1 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-sm font-medium transition-colors flex items-center justify-center gap-1.5"
                        >
                          <PrinterIcon className="w-3.5 h-3.5" /> Print split bills
                        </button>
                        <button
                          onClick={() => void handlePrintRecordCopy(order)}
                          className="flex-1 py-2 rounded-lg border border-slate-600 hover:bg-slate-700 text-slate-200 text-sm transition-colors flex items-center justify-center gap-1.5"
                        >
                          <PrinterIcon className="w-3.5 h-3.5" /> Record copy
                        </button>
                        <button
                          onClick={() => openUndo(order)}
                          className="flex-1 py-1.5 rounded-lg border border-slate-600 hover:bg-slate-700 text-slate-300 text-xs transition-colors"
                        >
                          Undo split
                        </button>
                      </div>
                    )}
                    {splitLocked && (
                      <p className="flex items-center justify-center gap-1.5 text-xs text-amber-300 mb-2">
                        <ClockIcon className="w-3 h-3" /> Split waiting for manager approval
                      </p>
                    )}
                    <button
                      onClick={() => handleConfirm(order)}
                      disabled={busy || cancelling === order.id || !canConfirm}
                      className="w-full py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-sm font-medium transition-colors flex items-center justify-center gap-2"
                    >
                      {busy ? (
                        <><RefreshCwIcon className="w-3.5 h-3.5 animate-spin" /> Confirming…</>
                      ) : (
                        <><CheckCircleIcon className="w-3.5 h-3.5" /> Confirm Payment</>
                      )}
                    </button>
                    {mgtNameMissing && valid && !momoRefMissing && (
                      <p className="text-xs text-amber-400 text-center mt-1">Choose who consumed this order</p>
                    )}
                    {momoRefMissing && valid && (
                      <p className="text-xs text-amber-400 text-center mt-1">Enter MoMo transaction ref above to confirm</p>
                    )}
                    <button
                      onClick={() => handleCancel(order)}
                      disabled={busy || cancelling === order.id || cancellationRequested || splitLocked}
                      className="w-full mt-2 py-1.5 rounded-lg border border-red-500/40 bg-red-500/10 hover:bg-red-500/20 disabled:opacity-50 disabled:cursor-not-allowed text-red-400 text-xs font-medium transition-colors flex items-center justify-center gap-1.5"
                    >
                      {cancelling === order.id ? (
                        <><RefreshCwIcon className="w-3 h-3 animate-spin" /> Sending Request…</>
                      ) : cancellationRequested ? (
                        <><ClockIcon className="w-3 h-3" /> Awaiting Manager Approval</>
                      ) : (
                        <><XIcon className="w-3 h-3" /> Request Cancellation</>
                      )}
                    </button>
                  </>
                )}

                <div className="flex items-center gap-1 mt-2 text-xs text-slate-500">
                  <ClockIcon className="w-3 h-3" />
                  {new Date(order.createdAt ?? order.created_at ?? '').toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {discountOrder && (
        <DiscountModal
          orderId={discountOrder.id}
          orderLabel={getOrderLabel(discountOrder)}
          fullTotal={Number(discountOrder.total) + Number((discountOrder as any).manual_discount ?? 0)}
          currentDiscount={Number((discountOrder as any).manual_discount ?? 0)}
          managers={approvers}
          onClose={() => setDiscountOrder(null)}
          onApplied={(updated) => {
            const patch = {
              total: Number(updated.total) || 0,
              manual_discount: updated.manual_discount,
              discount_percent: updated.discount_percent,
              discount_reason: updated.discount_reason,
              discount_approved_by: updated.discount_approved_by,
              discount_approved_by_name: updated.discount_approved_by_name,
            };
            setOrders((prev) => prev.map((o) => (o.id === discountOrder.id ? { ...o, ...patch } : o)));
            ordersRef.current = ordersRef.current.map((o) => (o.id === discountOrder.id ? { ...o, ...patch } : o));
            setDiscountOrder(null);
          }}
        />
      )}

      {splitTarget && (
        <SplitBillModal
          order={splitTarget}
          orderLabel={getOrderLabel(splitTarget)}
          managers={approvers}
          staffId={staffId}
          staffName={staffName}
          onPrintSplits={printSplits}
          onDone={({ split }) => {
            if (!split) setPendingSplitRequests((prev) => new Set(prev).add(splitTarget.id));
            loadPendingOrders();
          }}
          onClose={() => setSplitTarget(null)}
        />
      )}

      {undoTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => setUndoTarget(null)}>
          <div onClick={(e) => e.stopPropagation()} className="w-full max-w-sm space-y-3 rounded-2xl border border-slate-700 bg-slate-800 p-5">
            <div className="flex items-start justify-between">
              <div>
                <h3 className="text-lg font-semibold text-white">Undo split</h3>
                <p className="text-xs text-slate-400">
                  Main bill #{(undoTarget as any).split_parent_number ?? ''} goes back to one bill. Only possible while no split is paid.
                </p>
              </div>
              <button onClick={() => setUndoTarget(null)} className="text-slate-400 hover:text-white" aria-label="Close">
                <XIcon className="w-5 h-5" />
              </button>
            </div>
            <ManagerPinFields
              managers={approvers}
              managerId={undoManagerId}
              pin={undoPin}
              onManagerChange={(id) => { setUndoManagerId(id); setUndoPin(''); }}
              onPinChange={setUndoPin}
            />
            {undoError && <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200">{undoError}</div>}
            <div className="flex justify-end gap-2">
              <button onClick={() => setUndoTarget(null)} className="rounded-lg bg-slate-700 px-4 py-2 text-sm text-slate-200 hover:bg-slate-600">Cancel</button>
              <button
                onClick={() => void handleUndoSplit()}
                disabled={undoBusy}
                className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
              >
                {undoBusy ? 'Working…' : 'Undo split'}
              </button>
            </div>
          </div>
        </div>
      )}

      {voidTarget && (
        <VoidReasonModal
          orderLabel={getOrderLabel(voidTarget)}
          isSubmitting={cancelling === voidTarget.id}
          onConfirm={handleVoidConfirmed}
          onCancel={() => setVoidTarget(null)}
        />
      )}
    </div>
  );
}
