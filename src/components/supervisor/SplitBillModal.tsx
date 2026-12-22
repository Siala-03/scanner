import { useEffect, useMemo, useState } from 'react';
import { CheckCircleIcon, MinusIcon, PlusIcon, PrinterIcon, SendIcon, XIcon } from 'lucide-react';
import { formatPrice } from '../../utils/currency';
import { liveItems } from '../../utils/orderItems';
import { createSplitRequest, fetchSplitFamily, splitOrder, type SplitShare } from '../../api/splitBills';

const inputClass =
  'w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500';

const MIN_GUESTS = 2;
const MAX_GUESTS = 10;
const letter = (i: number) => String.fromCharCode(65 + i);

interface Line {
  id: string;
  name: string;
  quantity: number;
  unitPrice: number;
}

function toLines(order: any): Line[] {
  return liveItems(order).map((item: any) => {
    const quantity = Number(item.quantity) || 0;
    const total = Number(item.totalPrice ?? item.total_price ?? 0) || 0;
    const unitPrice = Number(item.unitPrice ?? item.unit_price ?? (quantity ? total / quantity : 0)) || 0;
    return {
      id: String(item.id),
      name: item.menuItemName ?? item.menu_item_name ?? item.menuItem?.name ?? 'Item',
      quantity,
      unitPrice,
    };
  });
}

/** True when the bill has something to split: two or more items, or one item ordered more than once. */
export function canSplitOrder(order: any): boolean {
  const lines = toLines(order);
  return lines.length >= 2 || (lines.length === 1 && lines[0].quantity >= 2);
}

/** Manager picks their name and enters their PIN; checked by the database. */
export function ManagerPinFields({
  managers, managerId, pin, onManagerChange, onPinChange,
}: {
  managers: { id: string; name: string }[];
  managerId: string;
  pin: string;
  onManagerChange: (id: string) => void;
  onPinChange: (pin: string) => void;
}) {
  return (
    <div className="space-y-2">
      <select value={managerId} onChange={(e) => onManagerChange(e.target.value)} className={inputClass}>
        <option value="">Approving manager…</option>
        {managers.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
      </select>
      <input
        type="password"
        inputMode="numeric"
        maxLength={4}
        value={pin}
        onChange={(e) => onPinChange(e.target.value.replace(/\D/g, '').slice(0, 4))}
        placeholder="Manager PIN"
        className={`${inputClass} tracking-widest`}
      />
    </div>
  );
}

interface SplitBillModalProps {
  order: any;
  orderLabel: string;
  /** Managers who can approve with their PIN. */
  managers: { id: string; name: string }[];
  staffId?: string | null;
  staffName?: string | null;
  /** Print the receipts for these splits (one print job). */
  onPrintSplits: (children: any[]) => void;
  /** Called after the bill was split or the request was sent. */
  onDone: (result: { split: boolean }) => void;
  onClose: () => void;
}

export function SplitBillModal({
  order, orderLabel, managers, staffId, staffName, onPrintSplits, onDone, onClose,
}: SplitBillModalProps) {
  const lines = useMemo(() => toLines(order), [order]);
  const [step, setStep] = useState<'assign' | 'approve' | 'done' | 'sent'>('assign');
  const [guests, setGuests] = useState(2);
  const [names, setNames] = useState<string[]>(() => Array(MAX_GUESTS).fill(''));
  // qty[itemId][guestIndex] = how many of that item the guest pays for
  const [qty, setQty] = useState<Record<string, number[]>>(() =>
    Object.fromEntries(lines.map((l) => [l.id, Array(MAX_GUESTS).fill(0)])),
  );
  const [reason, setReason] = useState('');
  const [managerId, setManagerId] = useState(managers.length === 1 ? managers[0].id : '');
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [children, setChildren] = useState<any[]>([]);

  // Fewer guests: whatever the removed guests had goes back to unassigned.
  useEffect(() => {
    setQty((prev) => {
      const next: Record<string, number[]> = {};
      for (const [id, arr] of Object.entries(prev)) next[id] = arr.map((v, i) => (i < guests ? v : 0));
      return next;
    });
  }, [guests]);

  const assignedOf = (id: string) => (qty[id] ?? []).slice(0, guests).reduce((s, v) => s + v, 0);
  const guestTotals = Array.from({ length: guests }, (_, g) =>
    lines.reduce((s, l) => s + (qty[l.id]?.[g] ?? 0) * l.unitPrice, 0),
  );
  const guestHasItems = Array.from({ length: guests }, (_, g) => lines.some((l) => (qty[l.id]?.[g] ?? 0) > 0));
  const unassignedAmount = lines.reduce((s, l) => s + Math.max(0, l.quantity - assignedOf(l.id)) * l.unitPrice, 0);
  const allAssigned = lines.every((l) => Math.abs(assignedOf(l.id) - l.quantity) < 1e-9);
  const everyGuestHasItems = guestHasItems.every(Boolean);
  const discount = Number(order.manual_discount ?? 0) || 0;
  const subtotal = lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0);

  const setGuestQty = (id: string, g: number, value: number) => {
    setQty((prev) => {
      const arr = [...(prev[id] ?? Array(MAX_GUESTS).fill(0))];
      arr[g] = Math.max(0, value);
      return { ...prev, [id]: arr };
    });
  };

  /** Give the whole line to one guest. */
  const giveAll = (line: Line, g: number) => {
    setQty((prev) => ({ ...prev, [line.id]: Array.from({ length: MAX_GUESTS }, (_, i) => (i === g ? line.quantity : 0)) }));
  };

  const step1 = (line: Line, g: number, delta: number) => {
    const current = qty[line.id]?.[g] ?? 0;
    const left = line.quantity - assignedOf(line.id);
    if (delta > 0 && left <= 0) return;
    const add = delta > 0 ? Math.min(1, left) : -Math.min(1, current);
    setGuestQty(line.id, g, current + add);
  };

  const buildShares = (): SplitShare[] =>
    Array.from({ length: guests }, (_, g) => ({
      guest: names[g].trim() || undefined,
      items: lines
        .filter((l) => (qty[l.id]?.[g] ?? 0) > 0)
        .map((l) => ({ id: l.id, quantity: qty[l.id][g] })),
    }));

  const approveNow = async () => {
    setError('');
    if (!managerId) return setError('Choose the approving manager.');
    if (!/^\d{4}$/.test(pin)) return setError('Enter the manager’s 4-digit PIN.');
    setBusy(true);
    try {
      await splitOrder(order.id, buildShares(), { managerId, pin }, { id: staffId, name: staffName });
      const family = await fetchSplitFamily(order.id).catch(() => null);
      setChildren(family?.children ?? []);
      setStep('done');
      onDone({ split: true });
    } catch (e: any) {
      setPin('');
      setError(e?.message || 'Could not split the bill.');
    } finally {
      setBusy(false);
    }
  };

  const sendForApproval = async () => {
    setError('');
    setBusy(true);
    try {
      await createSplitRequest(order, buildShares(), { reason, requestedBy: staffId, requestedByName: staffName });
      setStep('sent');
      onDone({ split: false });
    } catch (e: any) {
      setError(e?.message || 'Could not send the split request.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-2xl max-h-[92vh] flex flex-col rounded-2xl border border-slate-700 bg-slate-800"
      >
        <div className="flex items-start justify-between px-5 pt-5 pb-3 border-b border-slate-700">
          <div>
            <h3 className="text-lg font-semibold text-white">Split bill</h3>
            <p className="text-xs text-slate-400">{orderLabel} · bill {formatPrice(Number(order.total) || 0)}</p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white" aria-label="Close">
            <XIcon className="w-5 h-5" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
          {step === 'assign' && (
            <>
              <div className="flex items-center justify-between gap-3">
                <span className="text-sm text-slate-300">Number of bills</span>
                <div className="flex items-center gap-2">
                  <button
                    onClick={() => setGuests((n) => Math.max(MIN_GUESTS, n - 1))}
                    disabled={guests <= MIN_GUESTS}
                    className="w-8 h-8 rounded-lg bg-slate-700 text-slate-200 disabled:opacity-40 flex items-center justify-center"
                    aria-label="Fewer bills"
                  ><MinusIcon className="w-4 h-4" /></button>
                  <span className="w-6 text-center font-semibold text-white">{guests}</span>
                  <button
                    onClick={() => setGuests((n) => Math.min(MAX_GUESTS, n + 1))}
                    disabled={guests >= MAX_GUESTS}
                    className="w-8 h-8 rounded-lg bg-slate-700 text-slate-200 disabled:opacity-40 flex items-center justify-center"
                    aria-label="More bills"
                  ><PlusIcon className="w-4 h-4" /></button>
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {Array.from({ length: guests }, (_, g) => (
                  <div key={g} className={`rounded-lg border px-2 py-1.5 ${guestHasItems[g] ? 'border-indigo-500/40 bg-indigo-500/10' : 'border-slate-700 bg-slate-900/40'}`}>
                    <div className="flex items-center gap-2">
                      <span className="w-6 h-6 rounded-full bg-indigo-500 text-white text-xs font-bold flex items-center justify-center shrink-0">{letter(g)}</span>
                      <input
                        value={names[g]}
                        onChange={(e) => setNames((prev) => prev.map((n, i) => (i === g ? e.target.value : n)))}
                        placeholder="Guest name (optional)"
                        className="min-w-0 flex-1 bg-transparent text-xs text-slate-100 placeholder-slate-500 focus:outline-none"
                      />
                    </div>
                    <div className="text-right text-sm font-semibold text-slate-100 mt-0.5">{formatPrice(guestTotals[g])}</div>
                  </div>
                ))}
              </div>

              <div className="space-y-2">
                {lines.map((line) => {
                  const left = line.quantity - assignedOf(line.id);
                  return (
                    <div key={line.id} className="rounded-lg border border-slate-700 bg-slate-900/40 p-2.5">
                      <div className="flex justify-between text-sm">
                        <span className="text-slate-100 truncate mr-2">{line.name} ×{line.quantity}</span>
                        <span className={`shrink-0 text-xs ${left > 0 ? 'text-amber-300' : 'text-emerald-400'}`}>
                          {left > 0 ? `${left} left` : 'Assigned'}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5 mt-2">
                        {Array.from({ length: guests }, (_, g) => {
                          const mine = qty[line.id]?.[g] ?? 0;
                          if (line.quantity <= 1 || !Number.isInteger(line.quantity)) {
                            return (
                              <button
                                key={g}
                                onClick={() => (mine > 0 ? setGuestQty(line.id, g, 0) : giveAll(line, g))}
                                className={`w-9 h-8 rounded-lg text-xs font-bold border ${mine > 0 ? 'bg-indigo-500 border-indigo-400 text-white' : 'bg-slate-800 border-slate-600 text-slate-300 hover:border-slate-400'}`}
                              >{letter(g)}</button>
                            );
                          }
                          return (
                            <div key={g} className={`flex items-center rounded-lg border ${mine > 0 ? 'border-indigo-400 bg-indigo-500/15' : 'border-slate-600 bg-slate-800'}`}>
                              <button onClick={() => step1(line, g, -1)} className="px-1.5 h-8 text-slate-300 disabled:opacity-30" disabled={mine <= 0} aria-label={`One less for ${letter(g)}`}>
                                <MinusIcon className="w-3 h-3" />
                              </button>
                              <button
                                onClick={() => giveAll(line, g)}
                                title={`Give all to ${letter(g)}`}
                                className="text-xs font-bold text-slate-100 px-1"
                              >{letter(g)}{mine > 0 ? `·${mine}` : ''}</button>
                              <button onClick={() => step1(line, g, 1)} className="px-1.5 h-8 text-slate-300 disabled:opacity-30" disabled={left <= 0} aria-label={`One more for ${letter(g)}`}>
                                <PlusIcon className="w-3 h-3" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>

              {discount > 0 && (
                <p className="text-xs text-purple-300">
                  The discount of {formatPrice(discount)} is shared across the bills by their size.
                </p>
              )}
            </>
          )}

          {step === 'approve' && (
            <>
              <div className="rounded-lg border border-slate-700 bg-slate-900/40 divide-y divide-slate-700/60">
                {Array.from({ length: guests }, (_, g) => {
                  const share = subtotal > 0 ? guestTotals[g] / subtotal : 0;
                  return (
                    <div key={g} className="px-3 py-2">
                      <div className="flex justify-between text-sm font-semibold text-slate-100">
                        <span>Bill {letter(g)}{names[g].trim() ? ` · ${names[g].trim()}` : ''}</span>
                        <span>{formatPrice(guestTotals[g] - (discount > 0 ? Math.round(discount * share) : 0))}</span>
                      </div>
                      {lines.filter((l) => (qty[l.id]?.[g] ?? 0) > 0).map((l) => (
                        <div key={l.id} className="flex justify-between text-xs text-slate-400">
                          <span>{qty[l.id][g]}× {l.name}</span>
                          <span>{formatPrice(qty[l.id][g] * l.unitPrice)}</span>
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
              {discount > 0 && <p className="text-xs text-slate-500">Discount shares are rounded; the last bill takes any difference.</p>}

              <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason (optional)" className={inputClass} />

              <div className="rounded-lg border border-slate-700 p-3 space-y-2">
                <p className="text-xs font-medium text-slate-300">Manager approval: approve here</p>
                <ManagerPinFields
                  managers={managers}
                  managerId={managerId}
                  pin={pin}
                  onManagerChange={(id) => { setManagerId(id); setPin(''); }}
                  onPinChange={setPin}
                />
                <button
                  onClick={() => void approveNow()}
                  disabled={busy}
                  className="w-full rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                >
                  {busy ? 'Working…' : 'Approve and split'}
                </button>
              </div>

              <div className="rounded-lg border border-slate-700 p-3 space-y-2">
                <p className="text-xs font-medium text-slate-300">Manager not here?</p>
                <p className="text-xs text-slate-500">The bill is locked until a manager approves or rejects the split.</p>
                <button
                  onClick={() => void sendForApproval()}
                  disabled={busy}
                  className="w-full rounded-lg border border-slate-500 px-4 py-2 text-sm text-slate-200 hover:bg-slate-700 disabled:opacity-50 flex items-center justify-center gap-2"
                >
                  <SendIcon className="w-4 h-4" /> Send to manager for approval
                </button>
              </div>
            </>
          )}

          {step === 'done' && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-emerald-400">
                <CheckCircleIcon className="w-5 h-5" />
                <span className="font-medium">Bill split into {guests}</span>
              </div>
              <p className="text-sm text-slate-400">
                Each bill is now listed for payment on its own. The main bill is kept for the records.
              </p>
              <div className="rounded-lg border border-slate-700 bg-slate-900/40 divide-y divide-slate-700/60">
                {children.map((c) => (
                  <div key={c.id} className="flex items-center justify-between px-3 py-2 text-sm">
                    <span className="text-slate-100">
                      Bill {c.split_label}{c.split_guest ? ` · ${c.split_guest}` : ''}
                    </span>
                    <div className="flex items-center gap-3">
                      <span className="text-slate-300">{formatPrice(Number(c.total) || 0)}</span>
                      <button onClick={() => onPrintSplits([c])} className="text-slate-400 hover:text-white" title="Print this bill">
                        <PrinterIcon className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {step === 'sent' && (
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-amber-300">
                <SendIcon className="w-5 h-5" />
                <span className="font-medium">Sent to the manager</span>
              </div>
              <p className="text-sm text-slate-400">
                The bill is locked until a manager approves the split. Once approved, the separate bills appear here for payment.
              </p>
            </div>
          )}

          {error && <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200">{error}</div>}
        </div>

        <div className="flex items-center justify-between gap-2 px-5 py-3 border-t border-slate-700">
          {step === 'assign' && (
            <>
              <span className={`text-sm ${unassignedAmount > 0 ? 'text-amber-300' : 'text-emerald-400'}`}>
                {unassignedAmount > 0 ? `Unassigned: ${formatPrice(unassignedAmount)}` : 'Every item is assigned'}
              </span>
              <div className="flex gap-2">
                <button onClick={onClose} className="rounded-lg bg-slate-700 px-4 py-2 text-sm text-slate-200 hover:bg-slate-600">Cancel</button>
                <button
                  onClick={() => { setError(''); setStep('approve'); }}
                  disabled={!allAssigned || !everyGuestHasItems}
                  title={!everyGuestHasItems ? 'Every bill needs at least one item' : undefined}
                  className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                >Continue</button>
              </div>
            </>
          )}
          {step === 'approve' && (
            <>
              <button onClick={() => { setError(''); setStep('assign'); }} className="rounded-lg bg-slate-700 px-4 py-2 text-sm text-slate-200 hover:bg-slate-600">Back</button>
              <span />
            </>
          )}
          {step === 'done' && (
            <>
              <button
                onClick={() => onPrintSplits(children)}
                disabled={children.length === 0}
                className="rounded-lg bg-slate-700 px-4 py-2 text-sm text-slate-100 hover:bg-slate-600 disabled:opacity-50 flex items-center gap-2"
              >
                <PrinterIcon className="w-4 h-4" /> Print all bills
              </button>
              <button onClick={onClose} className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400">Done</button>
            </>
          )}
          {step === 'sent' && (
            <>
              <span />
              <button onClick={onClose} className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400">Close</button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
