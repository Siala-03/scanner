import { Fragment, useEffect, useMemo, useState } from 'react';
import { AlertTriangleIcon, ArrowDownIcon, ArrowUpIcon, DownloadIcon, PackageIcon, RefreshCwIcon, SearchIcon } from 'lucide-react';
import { fetchMovementsInRange } from '../../api/inventory';
import type { InventoryRecord, StockMovement } from '../../types/inventory';
import { formatPrice } from '../../utils/currency';

/**
 * Stock analysis: every item whose stock moved in the chosen period, with
 * opening stock, what came in and went out by kind, closing stock, and a
 * flag where the movements do not add up to the closing stock (stock that
 * changed without a record).
 */

type Preset = 'today' | 'yesterday' | '7d' | 'month' | 'custom';

interface ItemAnalysis {
  menuItemId: string;
  name: string;
  opening: number;
  received: number;
  sold: number;
  voided: number;
  waste: number;
  adjusted: number;
  closing: number;
  net: number;
  soldValue: number;
  wasteCost: number;
  /** Opening plus all movements differs from the recorded closing stock. */
  mismatch: number;
  moves: StockMovement[];
}

type SortKey = 'name' | 'opening' | 'received' | 'sold' | 'voided' | 'waste' | 'adjusted' | 'closing' | 'net' | 'soldValue';

const toLocalInput = (d: Date) => {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

function presetRange(preset: Exclude<Preset, 'custom'>): { from: Date; to: Date } {
  const now = new Date();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  if (preset === 'today') return { from: startOfToday, to: now };
  if (preset === 'yesterday') {
    const from = new Date(startOfToday);
    from.setDate(from.getDate() - 1);
    return { from, to: new Date(startOfToday.getTime() - 1) };
  }
  if (preset === '7d') {
    const from = new Date(startOfToday);
    from.setDate(from.getDate() - 6);
    return { from, to: now };
  }
  return { from: new Date(now.getFullYear(), now.getMonth(), 1), to: now };
}

const round = (n: number) => Math.round(n * 1000) / 1000;
const fmtQty = (n: number) => (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, ''));

function analyse(moves: StockMovement[], records: Map<string, InventoryRecord>): ItemAnalysis[] {
  const byItem = new Map<string, StockMovement[]>();
  moves
    // Price and cost audit entries move no stock.
    .filter((m) => Number(m.qty) !== 0)
    .forEach((m) => {
      const list = byItem.get(m.menuItemId) ?? [];
      list.push(m);
      byItem.set(m.menuItemId, list);
    });

  const rows: ItemAnalysis[] = [];
  byItem.forEach((list, menuItemId) => {
    // Newest first from the server: the last is the earliest movement.
    const earliest = list[list.length - 1];
    const latest = list[0];
    const rec = records.get(menuItemId);
    let received = 0, sold = 0, voided = 0, waste = 0, adjusted = 0, net = 0;
    list.forEach((m) => {
      const q = Number(m.qty) || 0;
      net += q;
      if (m.type === 'purchase') received += q;
      else if (m.type === 'sale') sold += -q;
      else if (m.type === 'return') voided += q;
      else if (m.type === 'waste') waste += -q;
      else adjusted += q; // adjustment, transfer
    });
    const opening = Number(earliest.stockBefore) || 0;
    const closing = Number(latest.balanceAfter) || 0;
    const netSold = Math.max(0, sold - voided);
    rows.push({
      menuItemId,
      name: latest.menuItemName || earliest.menuItemName || menuItemId,
      opening: round(opening),
      received: round(received),
      sold: round(sold),
      voided: round(voided),
      waste: round(waste),
      adjusted: round(adjusted),
      closing: round(closing),
      net: round(net),
      soldValue: netSold * (rec?.price ?? 0),
      wasteCost: waste * (rec?.unitCost ?? 0),
      mismatch: round(closing - (opening + net)),
      moves: list,
    });
  });
  return rows;
}

const MOVE_LABEL: Record<string, string> = {
  purchase: 'Received',
  sale: 'Order',
  return: 'Void',
  waste: 'Waste',
  transfer: 'Transfer',
  adjustment: 'Adjusted',
};

export function StockAnalysis({ inventory }: { inventory: InventoryRecord[] }) {
  const [preset, setPreset] = useState<Preset>('today');
  const [customFrom, setCustomFrom] = useState(() => toLocalInput(presetRange('today').from));
  const [customTo, setCustomTo] = useState(() => toLocalInput(new Date()));
  const [moves, setMoves] = useState<StockMovement[]>([]);
  const [loading, setLoading] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const [search, setSearch] = useState('');
  const [sortKey, setSortKey] = useState<SortKey>('sold');
  const [sortDesc, setSortDesc] = useState(true);
  const [expanded, setExpanded] = useState<string | null>(null);

  const range = useMemo(() => {
    if (preset !== 'custom') return presetRange(preset);
    return { from: new Date(customFrom), to: new Date(new Date(customTo).getTime() + 59_999) };
  }, [preset, customFrom, customTo, reloadKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const rangeValid = !Number.isNaN(range.from.getTime()) && !Number.isNaN(range.to.getTime()) && range.from <= range.to;

  useEffect(() => {
    if (!rangeValid) return;
    let cancelled = false;
    setLoading(true);
    setExpanded(null);
    fetchMovementsInRange(range.from.toISOString(), range.to.toISOString())
      .then((data) => { if (!cancelled) setMoves(data); })
      .catch(() => { if (!cancelled) setMoves([]); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [range, rangeValid]);

  const records = useMemo(() => new Map(inventory.map((r) => [r.menuItemId, r])), [inventory]);
  const rows = useMemo(() => analyse(moves, records), [moves, records]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = q ? rows.filter((r) => r.name.toLowerCase().includes(q)) : rows;
    return [...filtered].sort((a, b) => {
      const av = a[sortKey], bv = b[sortKey];
      const cmp = typeof av === 'string' ? av.localeCompare(bv as string) : (av as number) - (bv as number);
      return sortDesc ? -cmp : cmp;
    });
  }, [rows, search, sortKey, sortDesc]);

  const totals = useMemo(() => rows.reduce(
    (t, r) => ({
      sold: t.sold + Math.max(0, r.sold - r.voided),
      soldValue: t.soldValue + r.soldValue,
      received: t.received + r.received,
      waste: t.waste + r.waste,
      wasteCost: t.wasteCost + r.wasteCost,
      mismatches: t.mismatches + (r.mismatch !== 0 ? 1 : 0),
    }),
    { sold: 0, soldValue: 0, received: 0, waste: 0, wasteCost: 0, mismatches: 0 },
  ), [rows]);

  const sortBy = (key: SortKey) => {
    if (key === sortKey) setSortDesc((d) => !d);
    else { setSortKey(key); setSortDesc(key !== 'name'); }
  };

  const exportCsv = () => {
    const header = ['Item', 'Opening', 'Received', 'Sold', 'Voids', 'Waste', 'Adjusted', 'Closing', 'Net change', 'Sales value', 'Waste cost', 'Unrecorded change'];
    const lines = visible.map((r) => [r.name, r.opening, r.received, r.sold, r.voided, r.waste, r.adjusted, r.closing, r.net, Math.round(r.soldValue), Math.round(r.wasteCost), r.mismatch]);
    const csv = [header, ...lines]
      .map((cells) => cells.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `stock-analysis-${toLocalInput(range.from).slice(0, 10)}-to-${toLocalInput(range.to).slice(0, 10)}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const Th = ({ k, label, right = true }: { k: SortKey; label: string; right?: boolean }) => (
    <th className={`px-3 py-2 font-medium ${right ? 'text-right' : 'text-left'}`}>
      <button onClick={() => sortBy(k)} className="inline-flex items-center gap-1 hover:text-slate-200">
        {label}
        {sortKey === k && (sortDesc ? <ArrowDownIcon className="w-3 h-3" /> : <ArrowUpIcon className="w-3 h-3" />)}
      </button>
    </th>
  );

  const presets: { id: Preset; label: string }[] = [
    { id: 'today', label: 'Today' },
    { id: 'yesterday', label: 'Yesterday' },
    { id: '7d', label: 'Last 7 days' },
    { id: 'month', label: 'This month' },
    { id: 'custom', label: 'Custom' },
  ];

  return (
    <div className="mt-3 rounded-xl border border-slate-700 bg-slate-800/60 p-3">
      <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-3 mb-3">
        <div>
          <div className="text-xs uppercase tracking-wide text-slate-400">Stock analysis</div>
          <div className="text-lg font-semibold text-gray-100">Items with stock changes</div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-lg border border-slate-600 overflow-hidden">
            {presets.map((p) => (
              <button
                key={p.id}
                onClick={() => setPreset(p.id)}
                className={`px-2.5 py-1 text-xs font-medium transition ${preset === p.id ? 'bg-amber-500/20 text-amber-200' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'}`}
              >
                {p.label}
              </button>
            ))}
          </div>
          <button
            onClick={() => setReloadKey((k) => k + 1)}
            className="p-1.5 rounded-lg border border-slate-600 bg-slate-800 text-slate-300 hover:bg-slate-700"
            title="Refresh"
          >
            <RefreshCwIcon className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            onClick={exportCsv}
            disabled={visible.length === 0}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-600 bg-slate-800 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-40"
          >
            <DownloadIcon className="w-3.5 h-3.5" /> CSV
          </button>
        </div>
      </div>

      {preset === 'custom' && (
        <div className="flex flex-wrap items-center gap-2 mb-3 text-xs text-slate-400">
          <label className="flex items-center gap-1.5">
            From
            <input type="datetime-local" value={customFrom} max={customTo} onChange={(e) => setCustomFrom(e.target.value)}
              className="rounded-md border border-slate-600 bg-slate-800 px-2 py-1 text-slate-200 [color-scheme:dark]" />
          </label>
          <label className="flex items-center gap-1.5">
            To
            <input type="datetime-local" value={customTo} min={customFrom} onChange={(e) => setCustomTo(e.target.value)}
              className="rounded-md border border-slate-600 bg-slate-800 px-2 py-1 text-slate-200 [color-scheme:dark]" />
          </label>
          {!rangeValid && <span className="text-amber-400">"From" must be before "To".</span>}
        </div>
      )}

      {/* Summary */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-2 mb-3">
        <div className="rounded-lg border border-slate-700 bg-slate-900/40 p-2.5">
          <div className="text-[11px] uppercase tracking-wide text-slate-400">Items moved</div>
          <div className="text-xl font-semibold text-gray-100">{rows.length}</div>
        </div>
        <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/5 p-2.5">
          <div className="text-[11px] uppercase tracking-wide text-emerald-400">Units sold</div>
          <div className="text-xl font-semibold text-emerald-300">{fmtQty(round(totals.sold))}</div>
          <div className="text-[11px] text-slate-400">{formatPrice(totals.soldValue)} at menu price</div>
        </div>
        <div className="rounded-lg border border-sky-500/25 bg-sky-500/5 p-2.5">
          <div className="text-[11px] uppercase tracking-wide text-sky-400">Units received</div>
          <div className="text-xl font-semibold text-sky-300">{fmtQty(round(totals.received))}</div>
        </div>
        <div className="rounded-lg border border-red-500/25 bg-red-500/5 p-2.5">
          <div className="text-[11px] uppercase tracking-wide text-red-400">Waste</div>
          <div className="text-xl font-semibold text-red-300">{fmtQty(round(totals.waste))}</div>
          <div className="text-[11px] text-slate-400">{formatPrice(totals.wasteCost)} at cost</div>
        </div>
        <div className={`rounded-lg border p-2.5 ${totals.mismatches ? 'border-amber-500/40 bg-amber-500/10' : 'border-slate-700 bg-slate-900/40'}`}>
          <div className={`text-[11px] uppercase tracking-wide ${totals.mismatches ? 'text-amber-400' : 'text-slate-400'}`}>Don't add up</div>
          <div className={`text-xl font-semibold ${totals.mismatches ? 'text-amber-300' : 'text-gray-100'}`}>{totals.mismatches}</div>
          <div className="text-[11px] text-slate-400">stock changed without a record</div>
        </div>
      </div>

      <div className="relative mb-2 max-w-xs">
        <SearchIcon className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-500" />
        <input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search items…"
          className="w-full rounded-lg border border-slate-600 bg-slate-900/60 pl-8 pr-3 py-1.5 text-xs text-slate-200 placeholder-slate-500"
        />
      </div>

      <div className="overflow-x-auto max-h-[520px] overflow-y-auto rounded-lg border border-slate-700/60">
        <table className="w-full min-w-[920px] text-xs">
          <thead className="sticky top-0 bg-slate-800 text-slate-400 uppercase tracking-wide text-[10px]">
            <tr>
              <Th k="name" label="Item" right={false} />
              <Th k="opening" label="Opening" />
              <Th k="received" label="Received" />
              <Th k="sold" label="Sold" />
              <Th k="voided" label="Voids" />
              <Th k="waste" label="Waste" />
              <Th k="adjusted" label="Adjusted" />
              <Th k="closing" label="Closing" />
              <Th k="net" label="Net change" />
              <Th k="soldValue" label="Sales value" />
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-700/40">
            {loading && rows.length === 0 ? (
              <tr><td colSpan={10} className="px-3 py-8 text-center text-slate-500">Loading stock movements…</td></tr>
            ) : visible.length === 0 ? (
              <tr>
                <td colSpan={10} className="px-3 py-8 text-center text-slate-500">
                  <PackageIcon className="w-5 h-5 mx-auto mb-1 opacity-60" />
                  {rows.length === 0 ? 'No stock changes in this period.' : 'No items match your search.'}
                </td>
              </tr>
            ) : visible.map((r) => (
              <Fragment key={r.menuItemId}>
                <tr
                  onClick={() => setExpanded(expanded === r.menuItemId ? null : r.menuItemId)}
                  className={`cursor-pointer text-slate-300 ${expanded === r.menuItemId ? 'bg-slate-700/30' : 'hover:bg-slate-700/20'}`}
                  title="Click for every movement"
                >
                  <td className="px-3 py-2 text-left">
                    <span className="font-medium text-gray-100">{r.name}</span>
                    {r.mismatch !== 0 && (
                      <span
                        className="ml-2 inline-flex items-center gap-0.5 rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300"
                        title={`Opening plus movements gives ${fmtQty(round(r.opening + r.net))}, but closing stock is ${fmtQty(r.closing)}`}
                      >
                        <AlertTriangleIcon className="w-3 h-3" /> {r.mismatch > 0 ? '+' : ''}{fmtQty(r.mismatch)} unrecorded
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right">{fmtQty(r.opening)}</td>
                  <td className="px-3 py-2 text-right text-sky-300">{r.received ? `+${fmtQty(r.received)}` : '-'}</td>
                  <td className="px-3 py-2 text-right text-emerald-300 font-semibold">{r.sold ? fmtQty(r.sold) : '-'}</td>
                  <td className="px-3 py-2 text-right text-red-300">{r.voided ? fmtQty(r.voided) : '-'}</td>
                  <td className="px-3 py-2 text-right text-red-300">{r.waste ? fmtQty(r.waste) : '-'}</td>
                  <td className="px-3 py-2 text-right">{r.adjusted ? `${r.adjusted > 0 ? '+' : ''}${fmtQty(r.adjusted)}` : '-'}</td>
                  <td className="px-3 py-2 text-right font-semibold text-gray-100">{fmtQty(r.closing)}</td>
                  <td className={`px-3 py-2 text-right font-semibold ${r.net < 0 ? 'text-red-300' : r.net > 0 ? 'text-emerald-300' : 'text-slate-400'}`}>
                    {r.net > 0 ? '+' : ''}{fmtQty(r.net)}
                  </td>
                  <td className="px-3 py-2 text-right">{r.soldValue ? formatPrice(r.soldValue) : '-'}</td>
                </tr>
                {expanded === r.menuItemId && (
                  <tr className="bg-slate-900/50">
                    <td colSpan={10} className="px-3 py-2">
                      <table className="w-full max-w-3xl text-[11px]">
                        <thead>
                          <tr className="text-left text-slate-500">
                            <th className="py-1 pr-3 font-medium">Time</th>
                            <th className="py-1 pr-3 font-medium">What</th>
                            <th className="py-1 pr-3 font-medium">Reference</th>
                            <th className="py-1 pr-3 font-medium text-right">Qty</th>
                            <th className="py-1 pr-3 font-medium text-right">Stock after</th>
                            <th className="py-1 pr-3 font-medium">Notes</th>
                          </tr>
                        </thead>
                        <tbody>
                          {r.moves.map((m) => {
                            const q = Number(m.qty) || 0;
                            const when = new Date(m.timestamp);
                            return (
                              <tr key={m.id} className="border-t border-slate-700/40 text-slate-300">
                                <td className="py-1 pr-3 whitespace-nowrap">
                                  {when.toLocaleDateString('en-GB', { day: '2-digit', month: 'short' })} {when.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}
                                </td>
                                <td className="py-1 pr-3">{MOVE_LABEL[m.type] ?? m.type}</td>
                                <td className="py-1 pr-3">{m.reference ? `#${m.reference}` : '-'}</td>
                                <td className={`py-1 pr-3 text-right font-semibold ${q < 0 ? 'text-red-300' : 'text-emerald-300'}`}>{q > 0 ? '+' : ''}{fmtQty(q)}</td>
                                <td className="py-1 pr-3 text-right">{fmtQty(Number(m.balanceAfter) || 0)}</td>
                                <td className="py-1 pr-3 text-slate-500 truncate max-w-[220px]">{m.notes || ''}</td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-[11px] text-slate-500">
        Opening + received − sold + voids − waste ± adjusted = closing. An item flagged "unrecorded" had its stock changed without a stock record in this period.
      </p>
    </div>
  );
}
