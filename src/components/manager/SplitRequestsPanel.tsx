import { useCallback, useEffect, useState } from 'react';
import { CheckCircleIcon, PrinterIcon, RefreshCwIcon, ScissorsIcon, XCircleIcon } from 'lucide-react';
import { supabase } from '../../lib/supabase';
import { fetchOrderById } from '../../api/orders';
import {
  approveSplitRequest,
  fetchSplitRequests,
  rejectSplitRequest,
  type SplitRequest,
} from '../../api/splitBills';
import { itemsOf } from '../../utils/orderItems';
import { formatPrice } from '../../utils/currency';
import { printAllSplitReceipts, printSplitRecordCopy } from '../../utils/splitPrint';
import type { RestaurantReceiptSettings } from '../../api/restaurants';

interface SplitRequestsPanelProps {
  restaurantId?: string;
  managerId?: string;
  managerName?: string;
  restaurantName?: string;
  receiptSettings?: RestaurantReceiptSettings;
}

const letter = (i: number) => String.fromCharCode(65 + i);
const CHANGED = 'The bill has changed';

/** Item names and prices for a request's preview, from the live order. */
function sharePreview(order: any, request: SplitRequest) {
  const byId = new Map<string, any>(itemsOf(order).map((i: any) => [String(i.id), i]));
  return (request.shares ?? []).map((share, idx) => {
    const lines = (share.items ?? []).map((si) => {
      const item = byId.get(String(si.id));
      const qty = Number(si.quantity) || 0;
      const itemQty = Number(item?.quantity) || 0;
      const unit = Number(item?.unit_price ?? item?.unitPrice ?? (itemQty ? Number(item?.total_price ?? item?.totalPrice ?? 0) / itemQty : 0)) || 0;
      return { name: item?.menu_item_name ?? item?.menuItemName ?? 'Item (no longer on the bill)', qty, amount: unit * qty };
    });
    return { label: letter(idx), guest: share.guest, lines, total: lines.reduce((s, l) => s + l.amount, 0) };
  });
}

export function SplitRequestsPanel({ restaurantId, managerId, managerName, restaurantName, receiptSettings }: SplitRequestsPanelProps) {
  // Splits approved here this session, so their bills can be printed straight away.
  const [approved, setApproved] = useState<{ requestId: string; orderId: string; label: string }[]>([]);
  const printCtx = { ...(receiptSettings ?? {}), restaurantName };
  const runPrint = (job: Promise<void>) => job.catch((err: any) => alert(err?.message || 'Could not print. Please allow pop-ups.'));
  const [requests, setRequests] = useState<SplitRequest[]>([]);
  const [orders, setOrders] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [pins, setPins] = useState<Record<string, string>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, { tone: 'error' | 'ok'; text: string }>>({});

  const load = useCallback(async () => {
    try {
      const pending = await fetchSplitRequests('pending', restaurantId);
      setRequests(pending);
      setLoadError('');
      const missing = pending.map((r) => r.order_id).filter((id) => !orders[id]);
      if (missing.length > 0) {
        const fetched = await Promise.all(missing.map((id) => fetchOrderById(id).catch(() => null)));
        setOrders((prev) => {
          const next = { ...prev };
          fetched.forEach((o, i) => { if (o) next[missing[i]] = o; });
          return next;
        });
      }
    } catch (err: any) {
      setLoadError(err?.message || 'Could not load split requests.');
    } finally {
      setLoading(false);
    }
    // orders is only read to skip refetching; leaving it out avoids a reload loop.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [restaurantId]);

  useEffect(() => {
    void load();
    const poll = setInterval(() => void load(), 15_000);
    if (!restaurantId) return () => clearInterval(poll);
    const channel = supabase
      .channel(`split-requests-${restaurantId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'order_split_requests', filter: `restaurant_id=eq.${restaurantId}` }, () => void load())
      .subscribe();
    return () => {
      clearInterval(poll);
      supabase.removeChannel(channel);
    };
  }, [restaurantId, load]);

  const say = (id: string, tone: 'error' | 'ok', text: string) => setMessages((prev) => ({ ...prev, [id]: { tone, text } }));

  const approve = async (req: SplitRequest) => {
    const pin = pins[req.id] ?? '';
    if (!managerId) return say(req.id, 'error', 'Sign in as a manager to approve.');
    if (!/^\d{4}$/.test(pin)) return say(req.id, 'error', 'Enter your 4-digit PIN.');
    setBusyId(req.id);
    try {
      await approveSplitRequest(req, { managerId, pin });
      say(req.id, 'ok', 'Approved. The separate bills are now on the payment screen.');
      const o = orders[req.order_id];
      const label = `#${o?.order_number ?? req.order_id.slice(-6).toUpperCase()}${o?.table_number ? ` · Table ${o.table_number}` : ''} · ${req.shares?.length ?? 0} bills`;
      setApproved((prev) => [{ requestId: req.id, orderId: req.order_id, label }, ...prev.filter((a) => a.requestId !== req.id)]);
      setRequests((prev) => prev.filter((r) => r.id !== req.id));
    } catch (err: any) {
      const text = err?.message || 'Could not approve the split.';
      setPins((prev) => ({ ...prev, [req.id]: '' }));
      if (text.startsWith(CHANGED)) {
        // The bill changed after the request (e.g. an item was voided): the
        // request can never go through, so close it and let staff redo it.
        await rejectSplitRequest(req.id, { managerId, managerName, reason: 'The bill changed after the request' })
          .catch(() => undefined); // it will show again on the next refresh if this failed
        setRequests((prev) => prev.filter((r) => r.id !== req.id));
        alert(`${text}\n\nThe request was closed; staff can set up the split again.`);
      } else {
        say(req.id, 'error', text);
      }
    } finally {
      setBusyId(null);
    }
  };

  const reject = async (req: SplitRequest) => {
    const reason = window.prompt('Reason for rejecting this split (optional):') ?? null;
    if (reason === null) return;
    setBusyId(req.id);
    try {
      await rejectSplitRequest(req.id, { managerId, managerName, reason });
      setRequests((prev) => prev.filter((r) => r.id !== req.id));
    } catch (err: any) {
      say(req.id, 'error', err?.message || 'Could not reject the split.');
    } finally {
      setBusyId(null);
    }
  };

  // Nothing to show: keep the page clean (the split feature may not be set up).
  if (!loading && requests.length === 0 && !loadError) return null;

  return (
    <div className="mb-6 space-y-3">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <ScissorsIcon className="w-4 h-4 text-indigo-300" />
          <h2 className="text-lg font-semibold text-slate-100">Split bill requests</h2>
          {requests.length > 0 && (
            <span className="rounded-full bg-indigo-500/20 px-2 py-0.5 text-xs font-medium text-indigo-200">{requests.length}</span>
          )}
        </div>
        <button onClick={() => void load()} className="flex items-center gap-1.5 text-xs text-slate-400 hover:text-slate-200 px-2 py-1.5 rounded-lg hover:bg-slate-700">
          <RefreshCwIcon className="w-3.5 h-3.5" /> Refresh
        </button>
      </div>

      {approved.length > 0 && (
        <div className="space-y-2">
          {approved.map((a) => (
            <div key={a.requestId} className="flex flex-wrap items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-2">
              <CheckCircleIcon className="w-4 h-4 text-emerald-300" />
              <span className="mr-auto text-sm text-emerald-100">Split approved: {a.label}</span>
              <button
                onClick={() => void runPrint(printAllSplitReceipts(a.orderId, printCtx))}
                className="flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
              >
                <PrinterIcon className="w-3.5 h-3.5" /> Print split bills
              </button>
              <button
                onClick={() => void runPrint(printSplitRecordCopy(a.orderId, printCtx))}
                className="flex items-center gap-1.5 rounded-lg border border-slate-600 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700"
              >
                <PrinterIcon className="w-3.5 h-3.5" /> Record copy
              </button>
              <button
                onClick={() => setApproved((prev) => prev.filter((x) => x.requestId !== a.requestId))}
                className="text-xs text-slate-400 hover:text-slate-200"
              >
                Dismiss
              </button>
            </div>
          ))}
        </div>
      )}

      {loadError && (
        <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">{loadError}</div>
      )}

      <div className="grid gap-3 lg:grid-cols-2">
        {requests.map((req) => {
          const order = orders[req.order_id];
          const preview = order ? sharePreview(order, req) : [];
          const number = order?.order_number ?? req.order_id.slice(-6).toUpperCase();
          const table = order?.table_number;
          const msg = messages[req.id];
          const busy = busyId === req.id;
          return (
            <div key={req.id} className="rounded-xl border border-slate-700 bg-slate-800/60 p-4 space-y-3">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="font-semibold text-slate-100 text-sm">
                    #{number}{table ? ` · Table ${table}` : ''} · split into {req.shares?.length ?? 0}
                  </p>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Asked by {req.requested_by_name || 'staff'} · {new Date(req.created_at).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
                  </p>
                  {req.reason && <p className="text-xs text-slate-300 mt-1">“{req.reason}”</p>}
                </div>
                <span className="shrink-0 font-bold text-slate-100">{formatPrice(Number(order?.total ?? req.order_total ?? 0))}</span>
              </div>

              {order ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  {preview.map((share) => (
                    <div key={share.label} className="rounded-lg border border-slate-700 bg-slate-900/40 px-3 py-2">
                      <div className="flex justify-between text-sm font-medium text-slate-100">
                        <span>Bill {share.label}{share.guest ? ` · ${share.guest}` : ''}</span>
                        <span>{formatPrice(share.total)}</span>
                      </div>
                      {share.lines.map((l, i) => (
                        <div key={i} className="flex justify-between text-xs text-slate-400">
                          <span className="truncate mr-2">{l.qty}× {l.name}</span>
                          <span className="shrink-0">{formatPrice(l.amount)}</span>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              ) : (
                <p className="text-xs text-slate-500">Loading the bill…</p>
              )}
              {Number(order?.manual_discount ?? 0) > 0 && (
                <p className="text-xs text-purple-300">The bill's discount of {formatPrice(Number(order.manual_discount))} is shared across the bills by their size.</p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={4}
                  value={pins[req.id] ?? ''}
                  onChange={(e) => setPins((prev) => ({ ...prev, [req.id]: e.target.value.replace(/\D/g, '').slice(0, 4) }))}
                  placeholder="Your PIN"
                  className="w-28 rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm tracking-widest text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500"
                />
                <button
                  onClick={() => void approve(req)}
                  disabled={busy}
                  className="flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-2 text-sm font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                >
                  <CheckCircleIcon className="w-4 h-4" /> {busy ? 'Working…' : 'Approve split'}
                </button>
                <button
                  onClick={() => void reject(req)}
                  disabled={busy}
                  className="flex items-center gap-1.5 rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-300 hover:bg-red-500/20 disabled:opacity-50"
                >
                  <XCircleIcon className="w-4 h-4" /> Reject
                </button>
              </div>
              {msg && (
                <p className={`text-xs ${msg.tone === 'error' ? 'text-red-300' : 'text-emerald-300'}`}>{msg.text}</p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
