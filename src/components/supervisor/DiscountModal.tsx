import { useEffect, useState } from 'react';
import { XIcon } from 'lucide-react';
import { formatPrice } from '../../utils/currency';
import { fetchPinStatus, verifyStaffPin } from '../../utils/staffPin';
import { applyOrderDiscount } from '../../api/orders';

interface DiscountModalProps {
  orderId: string;
  orderLabel: string;
  /** The order total before any discount (current total + existing discount). */
  fullTotal: number;
  currentDiscount: number;
  /** Managers who can approve; approval is their PIN entered on this device. */
  managers: { id: string; name: string }[];
  onApplied: (updatedOrder: any) => void;
  onClose: () => void;
}

const inputClass =
  'w-full rounded-lg border border-slate-600 bg-slate-900 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-amber-500';

export function DiscountModal({ orderId, orderLabel, fullTotal, currentDiscount, managers, onApplied, onClose }: DiscountModalProps) {
  const [mode, setMode] = useState<'amount' | 'percent'>('amount');
  const [value, setValue] = useState('');
  const [reason, setReason] = useState('');
  const [managerId, setManagerId] = useState(managers.length === 1 ? managers[0].id : '');
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [pinStaff, setPinStaff] = useState<Record<string, boolean>>({});

  useEffect(() => {
    fetchPinStatus().then(setPinStaff).catch(() => setPinStaff({}));
  }, []);

  const num = parseFloat(value) || 0;
  const discount = Math.min(fullTotal, Math.max(0, mode === 'percent' ? (fullTotal * num) / 100 : num));
  const roundedDiscount = Math.round(discount);
  const newTotal = fullTotal - roundedDiscount;
  const managerHasPin = !!managerId && !!pinStaff[managerId];

  const apply = async (amount: number) => {
    setError('');
    if (amount > 0 && !reason.trim()) return setError('Add a reason for the discount.');
    if (!managerId) return setError('Choose the approving manager.');
    if (!pinStaff[managerId]) return setError('This manager has no PIN. Set one in Staff, then Credentials.');
    if (!/^\d{4}$/.test(pin)) return setError('Enter the manager’s 4-digit PIN.');
    setSaving(true);
    try {
      const check = await verifyStaffPin(managerId, pin);
      if (!check.valid) {
        setPin('');
        return setError(
          check.lockedSeconds
            ? `Too many attempts. Try again in ${Math.ceil(check.lockedSeconds / 60)} min.`
            : check.offline
              ? 'Offline: this manager’s PIN hasn’t been used on this device yet.'
              : 'Incorrect PIN.',
        );
      }
      const manager = managers.find((m) => m.id === managerId);
      const updated = await applyOrderDiscount(orderId, {
        amount,
        percent: amount > 0 && mode === 'percent' ? Math.min(100, num) : null,
        reason: reason.trim(),
        approvedBy: managerId,
        approvedByName: manager?.name ?? '',
      });
      onApplied(updated);
    } catch (e: any) {
      setError(e?.message || 'Could not apply the discount.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div onClick={(e) => e.stopPropagation()} className="w-full max-w-sm space-y-3 rounded-2xl border border-slate-700 bg-slate-800 p-5">
        <div className="flex items-start justify-between">
          <div>
            <h3 className="text-lg font-semibold text-white">Discount</h3>
            <p className="text-xs text-slate-400">{orderLabel} · bill {formatPrice(fullTotal)}</p>
          </div>
          <button onClick={onClose} className="text-slate-400 hover:text-white" aria-label="Close">
            <XIcon className="w-5 h-5" />
          </button>
        </div>

        <div className="flex rounded-lg bg-slate-900/60 p-1 gap-1">
          {(['amount', 'percent'] as const).map((m) => (
            <button
              key={m}
              onClick={() => setMode(m)}
              className={`flex-1 py-1.5 rounded-md text-sm font-medium ${mode === m ? 'bg-amber-500 text-slate-900' : 'text-slate-400 hover:text-slate-200'}`}
            >
              {m === 'amount' ? 'Amount (RWF)' : 'Percentage (%)'}
            </button>
          ))}
        </div>

        <input
          autoFocus
          type="number"
          min="0"
          step={mode === 'percent' ? '1' : '100'}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          placeholder={mode === 'percent' ? 'e.g. 10' : 'e.g. 2000'}
          className={inputClass}
        />
        <input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Reason, e.g. regular customer" className={inputClass} />

        <div className="rounded-lg border border-slate-700 bg-slate-900/50 px-3 py-2 text-sm">
          <div className="flex justify-between text-slate-400"><span>Discount</span><span>-{formatPrice(roundedDiscount)}</span></div>
          <div className="flex justify-between font-semibold text-white"><span>New total</span><span>{formatPrice(newTotal)}</span></div>
        </div>

        <div className="border-t border-slate-700 pt-3 space-y-2">
          <p className="text-xs font-medium text-slate-300">Manager approval</p>
          <select value={managerId} onChange={(e) => { setManagerId(e.target.value); setPin(''); }} className={inputClass}>
            <option value="">Approving manager…</option>
            {managers.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
          </select>
          {managerId && !managerHasPin && (
            <p className="text-xs text-amber-400">No PIN set for this manager. Set one in Staff, then Credentials.</p>
          )}
          <input
            type="password"
            inputMode="numeric"
            maxLength={4}
            value={pin}
            onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 4))}
            placeholder="Manager PIN"
            className={`${inputClass} tracking-widest`}
          />
        </div>

        {error && <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3 py-2 text-sm text-red-200">{error}</div>}

        <div className="flex justify-between gap-2 pt-1">
          {currentDiscount > 0 ? (
            <button
              onClick={() => void apply(0)}
              disabled={saving}
              className="rounded-lg border border-slate-600 px-3 py-2 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-50"
            >
              Remove discount
            </button>
          ) : <span />}
          <div className="flex gap-2">
            <button onClick={onClose} className="rounded-lg bg-slate-700 px-4 py-2 text-sm text-slate-200 hover:bg-slate-600">Cancel</button>
            <button
              onClick={() => void apply(roundedDiscount)}
              disabled={saving || roundedDiscount <= 0}
              className="rounded-lg bg-amber-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50"
            >
              {saving ? 'Applying…' : 'Apply'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
