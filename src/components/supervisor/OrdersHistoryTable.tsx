import { useState, useMemo, useEffect, ReactNode } from 'react';
import { Pagination } from '../ui/Pagination';
import { ChevronUpIcon, ChevronDownIcon, SearchIcon, CalendarIcon, DownloadIcon, FilterIcon } from 'lucide-react';
import { motion } from 'framer-motion';
import { useStaff } from '../../hooks/useStaff';
import { formatPrice } from '../../utils/currency';

interface OrdersHistoryTableProps {
  orders: any[];
  onSelectOrder: (order: any) => void;
  onExport?: () => void;
  selectionMode?: boolean;
  visibleOrderIds?: string[];
  onToggleVisible?: (order: any) => void;
}

type SortField = 'id' | 'tableNumber' | 'total' | 'createdAt' | 'status';
type SortDirection = 'asc' | 'desc';

// History shows whether an order has been paid, not where it is in the kitchen.
type PaymentState = 'paid' | 'pending' | 'cancelled' | 'split';

export function getPaymentState(order: any): PaymentState {
  if (order.status === 'cancelled') return 'cancelled';
  // Main bill of a split: kept for records, paid through its splits.
  if (order.status === 'split') return 'split';
  const ps = order.paymentStatus ?? order.payment_status;
  return ps === 'confirmed' || ps === 'paid' ? 'paid' : 'pending';
}

const PAYMENT_BADGE: Record<PaymentState, { label: string; className: string }> = {
  paid: { label: 'Paid', className: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30' },
  pending: { label: 'Pending', className: 'bg-amber-500/15 text-amber-300 border-amber-500/30' },
  cancelled: { label: 'Cancelled', className: 'bg-red-500/15 text-red-300 border-red-500/30' },
  split: { label: 'Split', className: 'bg-indigo-500/15 text-indigo-300 border-indigo-500/30' },
};

export function OrdersHistoryTable({ orders, onSelectOrder, onExport, selectionMode = false, visibleOrderIds = [], onToggleVisible }: OrdersHistoryTableProps) {
  const [sortConfig, setSortConfig] = useState<{ field: SortField; direction: SortDirection }>({
    field: 'createdAt',
    direction: 'desc'
  });
  
  // Filter states
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [dateFrom, setDateFrom] = useState<string>('');
  const [dateTo, setDateTo] = useState<string>('');
  const [waiterFilter, setWaiterFilter] = useState<string>('all');

  const PAGE_SIZE = 20;
  const [page, setPage] = useState(1);
  
  const { staff } = useStaff();

  // Build table-number → waiter-id lookup from current assignments
  const tableToWaiter = useMemo(() => {
    const map = new Map<number, string>();
    staff.forEach(s => {
      ((s as any).assignedTables || []).forEach((t: number) => map.set(t, s.id));
    });
    return map;
  }, [staff]);

  const staffIds = useMemo(() => new Set(staff.map(s => s.id)), [staff]);

  /** Resolve the responsible waiter for an order using three-tier fallback. */
  const resolveWaiterId = (order: any): string | null => {
    const assigned = order.assignedWaiterId ?? order.assigned_waiter_id;
    if (assigned && staffIds.has(assigned)) return assigned;
    // Only fall back to the creator if they are a waiter — managers/supervisors
    // who placed or managed the order should not appear as the assigned waiter.
    const creator = order.createdBy ?? order.created_by;
    const creatorStaff = creator ? staff.find(s => s.id === creator) : null;
    if (creatorStaff && creatorStaff.role === 'waiter') return creatorStaff.id;
    return order.tableNumber != null ? tableToWaiter.get(order.tableNumber) ?? null : null;
  };

  // Get unique waiters from orders
  const waiters = useMemo(() => {
    const uniqueWaiters = new Map<string, string>();
    orders.forEach(order => {
      const wid = resolveWaiterId(order);
      if (wid) {
        const s = staff.find(s => s.id === wid);
        uniqueWaiters.set(wid, s?.name || wid);
      }
    });
    return Array.from(uniqueWaiters.entries()).map(([id, name]) => ({ id, name }));
  }, [orders, staff, tableToWaiter, staffIds]);

  // Status options
  const statusOptions: { value: string; label: string }[] = [
    { value: 'all', label: 'All Statuses' },
    { value: 'paid', label: 'Paid' },
    { value: 'pending', label: 'Pending' },
    { value: 'cancelled', label: 'Cancelled' }
  ];

  // Filter orders
  const filteredOrders = useMemo(() => {
    let result = [...orders];
    
    // Search filter
    if (searchQuery) {
      const query = searchQuery.toLowerCase();
      result = result.filter(order => 
        order.id.toLowerCase().includes(query) ||
        (order as any).orderNumber?.toLowerCase().includes(query) ||
        order.tableNumber?.toString().includes(query) ||
        (order as any).customerName?.toLowerCase().includes(query)
      );
    }
    
    // Status filter
    if (statusFilter !== 'all') {
      result = result.filter(order => getPaymentState(order) === statusFilter);
    }
    
    // Waiter filter
    if (waiterFilter !== 'all') {
      result = result.filter(order => resolveWaiterId(order) === waiterFilter);
    }
    
    // Date range filter
    if (dateFrom) {
      const fromDate = new Date(dateFrom);
      fromDate.setHours(0, 0, 0, 0);
      result = result.filter(order => new Date(order.createdAt) >= fromDate);
    }
    
    if (dateTo) {
      const toDate = new Date(dateTo);
      toDate.setHours(23, 59, 59, 999);
      result = result.filter(order => new Date(order.createdAt) <= toDate);
    }
    
    return result;
  }, [orders, searchQuery, statusFilter, waiterFilter, dateFrom, dateTo, staffIds, tableToWaiter]);

  // Sort orders
  const sortedOrders = useMemo(() => {
    const sorted = [...filteredOrders].sort((a, b) => {
      const direction = sortConfig.direction === 'asc' ? 1 : -1;
      switch (sortConfig.field) {
        case 'id':
          return a.id.localeCompare(b.id) * direction;
        case 'tableNumber':
          return ((a.tableNumber || 0) - (b.tableNumber || 0)) * direction;
        case 'total':
          return (a.total - b.total) * direction;
        case 'status':
          return getPaymentState(a).localeCompare(getPaymentState(b)) * direction;
        case 'createdAt':
          return (new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime()) * direction;
        default:
          return 0;
      }
    });
    return sorted;
  }, [filteredOrders, sortConfig]);

  // Reset to page 1 when the user changes a filter — not on background staff refreshes
  useEffect(() => { setPage(1); }, [searchQuery, statusFilter, waiterFilter, dateFrom, dateTo]);

  const pagedOrders = useMemo(
    () => sortedOrders.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE),
    [sortedOrders, page, PAGE_SIZE]
  );

  const handleSort = (field: SortField) => {
    setSortConfig(prev => ({
      field,
      direction: prev.field === field && prev.direction === 'desc' ? 'asc' : 'desc'
    }));
  };

  const clearFilters = () => {
    setSearchQuery('');
    setStatusFilter('all');
    setWaiterFilter('all');
    setDateFrom('');
    setDateTo('');
  };

  const SortIcon = ({ field }: { field: SortField }) => {
    if (sortConfig.field !== field) return null;
    return sortConfig.direction === 'asc' ?
      <ChevronUpIcon className="w-4 h-4" /> :
      <ChevronDownIcon className="w-4 h-4" />;
  };

  const HeaderCell = ({ field, children }: { field: SortField; children: ReactNode }) =>
    <th
      className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase tracking-wider cursor-pointer hover:text-white transition-colors"
      onClick={() => handleSort(field)}
    >
      <div className="flex items-center gap-1">
        {children}
        <SortIcon field={field} />
      </div>
    </th>;

  const hasActiveFilters = searchQuery || statusFilter !== 'all' || waiterFilter !== 'all' || dateFrom || dateTo;

  const formatDuration = (minutes: number | null): string => {
    if (minutes === null || !Number.isFinite(minutes) || minutes < 0) return '-';
    if (minutes < 60) return `${minutes}m`;
    const hrs = Math.floor(minutes / 60);
    const mins = minutes % 60;
    return mins === 0 ? `${hrs}h` : `${hrs}h ${mins}m`;
  };

  return (
    <div className="space-y-4">
      {/* Filters */}
      <div className="bg-slate-800/50 rounded-lg p-4 border border-slate-700/50">
        <div className="flex flex-col lg:flex-row gap-4">
          {/* Search */}
          <div className="flex-1">
            <div className="relative">
              <SearchIcon className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-400" />
              <input
                type="text"
                placeholder="Search by Order ID, Table, or Customer..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-10 pr-4 py-2 rounded-lg bg-slate-700 border border-slate-600 text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500 placeholder-slate-400"
              />
            </div>
          </div>
          
          {/* Status Filter */}
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            className="px-3 py-2 rounded-lg bg-slate-700 border border-slate-600 text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
          >
            {statusOptions.map(opt => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          
          {/* Waiter Filter */}
          <select
            value={waiterFilter}
            onChange={(e) => setWaiterFilter(e.target.value)}
            className="px-3 py-2 rounded-lg bg-slate-700 border border-slate-600 text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
          >
            <option value="all">All Waiters</option>
            {waiters.map(w => (
              <option key={w.id} value={w.id}>{w.name}</option>
            ))}
          </select>
        </div>
        
        <div className="flex flex-col lg:flex-row gap-4 mt-4">
          {/* Date From */}
          <div className="flex items-center gap-2">
            <CalendarIcon className="w-4 h-4 text-slate-400" />
            <label className="text-sm text-slate-400">From:</label>
            <input
              type="date"
              value={dateFrom}
              onChange={(e) => setDateFrom(e.target.value)}
              className="px-3 py-2 rounded-lg bg-slate-700 border border-slate-600 text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
            />
          </div>
          
          {/* Date To */}
          <div className="flex items-center gap-2">
            <CalendarIcon className="w-4 h-4 text-slate-400" />
            <label className="text-sm text-slate-400">To:</label>
            <input
              type="date"
              value={dateTo}
              onChange={(e) => setDateTo(e.target.value)}
              className="px-3 py-2 rounded-lg bg-slate-700 border border-slate-600 text-slate-100 text-sm focus:outline-none focus:ring-2 focus:ring-amber-500"
            />
          </div>
          
          {/* Clear & Export */}
          <div className="flex items-center gap-2 ml-auto">
            {hasActiveFilters && (
              <button
                onClick={clearFilters}
                className="px-3 py-2 text-sm text-slate-400 hover:text-white transition-colors"
              >
                Clear Filters
              </button>
            )}
            {onExport && (
              <button
                onClick={onExport}
                className="flex items-center gap-2 px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-sm font-medium transition-colors"
              >
                <DownloadIcon className="w-4 h-4" />
                Export CSV
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Results count */}
      <div className="flex items-center justify-between">
        <p className="text-sm text-slate-400">
          <span className="text-white font-medium">{sortedOrders.length}</span> orders matched
          {sortedOrders.length !== orders.length && (
            <span> (of <span className="text-white font-medium">{orders.length}</span> total)</span>
          )}
        </p>
      </div>

      {/* Table */}
      <div className="overflow-x-auto rounded-lg border border-slate-700/50">
        <table className="w-full">
          <thead className="bg-slate-800/50 border-b border-slate-700">
            <tr>
              {selectionMode && (
                <th className="w-12 px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase tracking-wider">
                  Show
                </th>
              )}
              <HeaderCell field="id">Order #</HeaderCell>
              <HeaderCell field="tableNumber">Table</HeaderCell>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase tracking-wider">
                Customer
              </th>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase tracking-wider">
                Waiter
              </th>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase tracking-wider">
                Items
              </th>
              <HeaderCell field="total">Total</HeaderCell>
              <HeaderCell field="status">Status</HeaderCell>
              <HeaderCell field="createdAt">Date & Time</HeaderCell>
              <th className="px-4 py-3 text-left text-xs font-medium text-slate-400 uppercase tracking-wider">
                Duration
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-700/50">
            {sortedOrders.length === 0 ? (
              <tr>
                <td colSpan={selectionMode ? 10 : 9} className="px-4 py-12 text-center text-slate-400">
                  <FilterIcon className="w-12 h-12 mx-auto mb-3 opacity-50" />
                  <p>No orders found matching your filters</p>
                </td>
              </tr>
            ) : (
              pagedOrders.map((order: any, index) => {
                const resolvedWaiterId = resolveWaiterId(order);
                const waiter = resolvedWaiterId ? staff.find((s) => s.id === resolvedWaiterId) : null;
                const createdAt = new Date(order.createdAt);
                const servedAtRaw = (order as any).servedAt ?? (order as any).served_at ??
                  ((order.status === 'served') ? ((order as any).updatedAt ?? (order as any).updated_at) : null);
                const servedAt = servedAtRaw ? new Date(servedAtRaw) : null;
                const durationMinutes = servedAt && !Number.isNaN(servedAt.getTime())
                  ? Math.max(0, Math.round((servedAt.getTime() - createdAt.getTime()) / 60000))
                  : null;
                
                return (
                  <motion.tr
                    key={order.id}
                    initial={{ opacity: 0, x: -20 }}
                    animate={{ opacity: 1, x: 0 }}
                    transition={{ delay: index * 0.02 }}
                    onClick={() => onSelectOrder(order)}
                    className="hover:bg-slate-700/30 cursor-pointer transition-all duration-200"
                  >
                    {selectionMode && (
                      <td className="w-12 px-4 py-3">
                        <input
                          type="checkbox"
                          checked={visibleOrderIds.includes(order.id)}
                          onChange={() => onToggleVisible?.(order)}
                          onClick={(event) => event.stopPropagation()}
                          className="h-4 w-4 rounded border-slate-600 bg-slate-800 text-amber-500 focus:ring-amber-500"
                          aria-label={`Show order ${order.orderNumber || order.id}`}
                        />
                      </td>
                    )}
                    <td className="px-4 py-3 text-sm font-bold text-white">
                      #{(order as any).orderNumber || order.id.slice(0, 8)}
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-300 font-medium">
                      {order.tableNumber || '-'}
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-300">
                      {(order as any).customerName || '-'}
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-300">
                      <span className="px-2 py-1 bg-slate-700/30 rounded-md">
                        {waiter?.name || 'Unassigned'}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-300">
                      <span className="px-2 py-1 bg-slate-700/30 rounded-md">
                        {order.items?.length || 0} items
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm font-bold text-amber-400">
                      {formatPrice(order.total)}
                    </td>
                    <td className="px-4 py-3">
                      {(() => {
                        const badge = PAYMENT_BADGE[getPaymentState(order)];
                        return (
                          <span className={`inline-flex px-2 py-0.5 rounded-full border text-xs font-semibold ${badge.className}`}>
                            {badge.label}
                          </span>
                        );
                      })()}
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-400">
                      <div>{createdAt.toLocaleDateString()}</div>
                      <div className="text-xs">{createdAt.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</div>
                    </td>
                    <td className="px-4 py-3 text-sm text-slate-300">
                      {order.status === 'served' ? formatDuration(durationMinutes) : '-'}
                    </td>
                  </motion.tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      <Pagination page={page} pageSize={PAGE_SIZE} totalCount={sortedOrders.length} onPageChange={setPage} />
    </div>
  );
}
