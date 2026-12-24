import { useState, useEffect, useMemo } from 'react';
import { motion } from 'framer-motion';
import { ShoppingCartIcon, ArrowLeftIcon, FileTextIcon, CalendarIcon } from 'lucide-react';
import type { Order as OrderType, OrderStatus } from '../../types';
import { Card } from '../../components/ui/Card';
import { OrdersHistoryTable } from '../../components/supervisor/OrdersHistoryTable';
import { OrderDetailModal } from '../../components/waiter/OrderDetailModal';
import { fetchOrdersByDateRange, cancelOrder, fetchCancellationRequestByOrderId, fetchOrderCount } from '../../api/orders';
import type { CancellationDetails } from '../../components/waiter/OrderDetailModal';
import { VoidReasonModal } from '../../components/shared/VoidReasonModal';
import type { RestaurantReceiptSettings } from '../../api/restaurants';
import { fetchDailyTransactionVisibility, saveDailyTransactionVisibility } from '../../api/restaurants';
import { buildReceiptHtml, orderToReceiptData, printReceipt, buildKitchenTicketHtml, printKitchenTicket, buildSplitRecordHtml } from '../../utils/receipt';
import { printSplitReceipts } from '../../utils/splitPrint';
import { fetchSplitFamily } from '../../api/splitBills';
import { downloadCsv, buildOrdersCsv } from '../../utils/csv';
import { revenueAmount } from '../../utils/payments';
import { countsAsOrder } from '../../utils/splitBill';
import { liveItems } from '../../utils/orderItems';

// Type alias to handle both API and local Order types
type Order = OrderType & {
  orderNumber?: string;
  customerName?: string;
  items?: any[];
  tax?: number;
};

interface OrderHistoryPageProps {
  onBack: () => void;
  existingOrders?: Order[];
  restaurantName?: string;
  receiptSettings?: RestaurantReceiptSettings;
  restaurantId?: string;
  allowVisibilitySelection?: boolean;
}

// How far back Order History loads. Older orders stay in Reports.
const HISTORY_DAYS = 90;

/** Newest data wins: live orders replace or extend the loaded history. */
function mergeLiveOrders(history: Order[], live?: Order[]): Order[] {
  if (!live || live.length === 0) return history;
  const byId = new Map(history.map((o) => [o.id, o]));
  live.forEach((o) => byId.set(o.id, o));
  return Array.from(byId.values()).sort(
    (a, b) => new Date(b.createdAt as any).getTime() - new Date(a.createdAt as any).getTime(),
  );
}

export function OrderHistoryPage({ onBack, existingOrders, restaurantName = '', receiptSettings = {}, restaurantId, allowVisibilitySelection = false }: OrderHistoryPageProps) {
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [cancellationDetails, setCancellationDetails] = useState<CancellationDetails | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [usingLocalData, setUsingLocalData] = useState(false);
  const [exactTotalCount, setExactTotalCount] = useState<number | null>(null);
  const [voidTargetId, setVoidTargetId] = useState<string | null>(null);
  const [isVoiding, setIsVoiding] = useState(false);
  const [visibilityEnabled, setVisibilityEnabled] = useState(false);
  const [visibleOrderIds, setVisibleOrderIds] = useState<string[]>([]);
  const [managingVisibility, setManagingVisibility] = useState(false);
  const [savingVisibility, setSavingVisibility] = useState(false);

  // Normalize orders from Supabase snake_case to camelCase
  const convertOrders = (orders: any[]): Order[] => {
    return orders.map(order => ({
      ...order,
      id: order.id,
      orderNumber: String(order.orderNumber || order.order_number || order.id || '').trim().slice(0, 7).toUpperCase(),
      tableNumber: order.tableNumber ?? order.table_number,
      customerName: order.customerName || order.customer_name,
      status: order.status,
      items: order.items || [],
      total: order.total || 0,
      subtotal: order.subtotal || 0,
      createdAt: order.createdAt ? new Date(order.createdAt) : new Date(order.created_at),
      updatedAt: order.updatedAt ? new Date(order.updatedAt) : new Date(order.updated_at || order.created_at),
    }));
  };

  // Fetch all orders on mount
  useEffect(() => {
    async function loadOrders() {
      try {
        setLoading(true);

        // Fetch the exact count independently — Supabase's server-side row cap
        // does not apply to count-only queries, so this is always accurate.
        fetchOrderCount().then(c => setExactTotalCount(c)).catch(() => {});

        // History needs more than the live order list (which only holds the last
        // 48 hours), so load the last HISTORY_DAYS from the server.
        const since = new Date(Date.now() - HISTORY_DAYS * 24 * 60 * 60 * 1000).toISOString();
        const history = convertOrders(await fetchOrdersByDateRange(since, new Date().toISOString()));
        setOrders(mergeLiveOrders(history, existingOrders));
        setUsingLocalData(false);
        setError(null);
      } catch (err) {
        console.warn('Failed to fetch orders from API:', err);
        setOrders([]);
        setUsingLocalData(false);
        setError('Unable to load orders from server.');
      } finally {
        setLoading(false);
      }
    }
    loadOrders();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep recent orders live: fold the parent's realtime list into the loaded history.
  useEffect(() => {
    if (existingOrders && existingOrders.length > 0) {
      setOrders((prev) => mergeLiveOrders(prev, existingOrders));
    }
  }, [existingOrders]);

  useEffect(() => {
    if (!allowVisibilitySelection || !restaurantId) {
      setVisibilityEnabled(false);
      setVisibleOrderIds([]);
      return;
    }
    fetchDailyTransactionVisibility(restaurantId)
      .then((settings) => {
        setVisibilityEnabled(settings.enabled);
        setVisibleOrderIds(settings.visibleOrderIds);
      })
      .catch(() => {
        setVisibilityEnabled(false);
        setVisibleOrderIds([]);
      });
  }, [allowVisibilitySelection, restaurantId]);

  const defaultVisibleIdSet = useMemo(() => {
    if (!visibilityEnabled) return null;
    const byDay = new Map<string, Order[]>();
    orders.forEach((order) => {
      const date = new Date(order.createdAt as any);
      if (Number.isNaN(date.getTime())) return;
      const key = `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`;
      const list = byDay.get(key) || [];
      list.push(order);
      byDay.set(key, list);
    });
    const ids = new Set<string>();
    byDay.forEach((list) => {
      list
        .sort((a, b) => new Date(b.createdAt as any).getTime() - new Date(a.createdAt as any).getTime())
        .slice(0, 10)
        .forEach((order) => ids.add(order.id));
    });
    return ids;
  }, [orders, visibilityEnabled]);

  const displayedOrders = useMemo(() => {
    if (!allowVisibilitySelection || !visibilityEnabled || managingVisibility) return orders;
    if (visibleOrderIds.length === 0) {
      return orders.filter((order) => defaultVisibleIdSet?.has(order.id));
    }
    const allowed = new Set(visibleOrderIds);
    return orders.filter((order) => allowed.has(order.id));
  }, [allowVisibilitySelection, visibilityEnabled, managingVisibility, orders, visibleOrderIds, defaultVisibleIdSet]);

  const handleToggleVisible = (order: Order) => {
    setVisibleOrderIds((current) => {
      const base = current.length > 0
        ? new Set(current)
        : new Set(defaultVisibleIdSet || []);
      if (base.has(order.id)) base.delete(order.id);
      else base.add(order.id);

      const targetDate = new Date(order.createdAt as any);
      const targetKey = Number.isNaN(targetDate.getTime())
        ? ''
        : `${targetDate.getFullYear()}-${targetDate.getMonth()}-${targetDate.getDate()}`;
      const sameDay = orders
        .filter((item) => {
          const date = new Date(item.createdAt as any);
          if (Number.isNaN(date.getTime())) return false;
          return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}` === targetKey;
        })
        .sort((a, b) => new Date(b.createdAt as any).getTime() - new Date(a.createdAt as any).getTime());
      const keep = sameDay.filter((item) => base.has(item.id)).slice(0, 10).map((item) => item.id);
      sameDay.forEach((item) => {
        if (base.has(item.id) && !keep.includes(item.id)) base.delete(item.id);
      });
      return Array.from(base);
    });
  };

  const saveVisibleTransactions = async () => {
    if (!restaurantId) return;
    setSavingVisibility(true);
    try {
      await saveDailyTransactionVisibility(restaurantId, {
        enabled: visibilityEnabled,
        limit: 10,
        visibleOrderIds,
      });
      setManagingVisibility(false);
    } catch (error) {
      alert(error instanceof Error ? error.message : 'Failed to save visible transactions.');
    } finally {
      setSavingVisibility(false);
    }
  };

  // Calculate summary statistics
  const stats = useMemo(() => {
    const isConfirmed = (o: Order) => {
      const ps = (o as any).paymentStatus ?? (o as any).payment_status;
      return ps === 'confirmed' || ps === 'paid';
    };

    const nonCancelled = orders.filter(countsAsOrder); // also leaves out split main bills

    // Mgt consumption isn't revenue
    const confirmedRevenue = nonCancelled
      .filter(isConfirmed)
      .reduce((sum, o) => sum + revenueAmount(o), 0);

    const unconfirmedRevenue = nonCancelled
      .filter(o => !isConfirmed(o))
      .reduce((sum, o) => sum + (typeof o.total === 'number' ? o.total : 0), 0);

    return {
      totalOrders: exactTotalCount ?? orders.length,
      confirmedRevenue,
      unconfirmedRevenue,
      totalRevenue: confirmedRevenue + unconfirmedRevenue,
      // Payment-based, matching the Status column: paid vs. still awaiting payment.
      pendingCount: nonCancelled.filter(o => !isConfirmed(o)).length,
      servedCount: nonCancelled.filter(isConfirmed).length,
    };
  }, [orders, exactTotalCount]);

  const handleExport = () => {
    downloadCsv('order-history.csv', buildOrdersCsv(orders as any));
  };

  const handleUpdateOrderStatus = (orderId: string, status: OrderStatus) => {
    setOrders(prev => prev.map(order => 
      order.id === orderId ? { ...order, status } : order
    ));
    setSelectedOrder(null);
  };

  const handleSelectOrder = async (order: Order) => {
    setSelectedOrder(order);
    setCancellationDetails(null);
    if (order.status === 'cancelled') {
      // Try the approval-workflow table first, then fall back to order fields
      const req = await fetchCancellationRequestByOrderId(order.id).catch(() => null);
      if (req) {
        setCancellationDetails({
          reason: req.reason || (order as any).cancel_reason || null,
          requestedByName: req.requested_by_name,
          requestedAt: req.requested_at,
          approvedByName: req.reviewed_by_name,
          approvedAt: req.reviewed_at,
        });
      } else {
        // Direct cancel — only reason is stored on the order itself
        const reason = (order as any).cancel_reason ?? (order as any).cancelReason ?? null;
        if (reason) {
          setCancellationDetails({
            reason,
            requestedByName: null,
            requestedAt: null,
            approvedByName: null,
            approvedAt: null,
          });
        }
      }
    }
  };

  const handleCancelOrder = (orderId: string) => {
    setVoidTargetId(orderId);
  };

  const handleVoidConfirmed = async (reason: string) => {
    if (!voidTargetId) return;
    const id = voidTargetId;
    setVoidTargetId(null);
    setIsVoiding(true);
    try {
      await cancelOrder(id, reason);
      handleUpdateOrderStatus(id, 'cancelled');
    } catch (err) {
      console.error('Failed to cancel order:', err);
      alert('Failed to cancel order. Please try again.');
    } finally {
      setIsVoiding(false);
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
        tableNumber: order.tableNumber,
        status: order.status,
        createdAt: order.createdAt,
        items: kotItems,
        notes: (order as any).notes ?? order.specialInstructions,
      });
      printKitchenTicket(html);
    } catch {
      alert('Could not open print window. Please allow pop-ups.');
    }
  };

  const handlePrintReceipt = (order: Order) => {
    // The main bill of a split is never a customer receipt: print its record copy.
    if ((order as any).status === 'split') {
      fetchSplitFamily(order.id)
        .then(({ parent, children }) => printReceipt(buildSplitRecordHtml({
          restaurantName: restaurantName || 'Company',
          restaurantAddress: [receiptSettings.address, receiptSettings.city].filter(Boolean).join(', '),
          restaurantPhone: receiptSettings.phone,
          parent,
          children,
        })))
        .catch((err) => alert(err?.message || 'Could not print the record copy.'));
      return;
    }
    // One guest's split: print it as its own receipt, paid or not.
    if ((order as any).split_parent_id ?? (order as any).splitParentId) {
      try {
        printSplitReceipts([order], { ...receiptSettings, restaurantName });
      } catch {
        alert('Could not open print window. Please allow pop-ups in your browser.');
      }
      return;
    }
    const rawItems = Array.isArray(order.items)
      ? order.items
      : typeof order.items === 'string'
        ? (() => {
            try {
              const parsed = JSON.parse(order.items);
              return Array.isArray(parsed) ? parsed : [];
            } catch {
              return [];
            }
          })()
        : [];

    const normalizedOrder = {
      ...order,
      items: rawItems,
    } as OrderType;

    try {
      const receiptData = orderToReceiptData(normalizedOrder, {
        restaurantName: restaurantName || 'Company',
        restaurantAddress: receiptSettings.address || '',
        restaurantPhone: receiptSettings.phone || '',
        restaurantEmail: receiptSettings.email || '',
        restaurantLogo: receiptSettings.logo,
        restaurantCity: receiptSettings.city,
        restaurantCountry: receiptSettings.country,
        restaurantMomoCode: receiptSettings.momoCode,
        taxRate: 0,
        orderType: order.deliveryAddress ? 'delivery' : order.tableNumber == null ? 'takeout' : 'dine-in',
        paymentStatus: 'pending',
        payments: [{ method: 'Pending', amount: 0 }],
      });
      printReceipt(buildReceiptHtml(receiptData));
    } catch (err) {
      console.error('Failed to print order history receipt:', err);
      alert('Could not open print window. Please allow pop-ups in your browser.');
    }
  };

  return (
    <div className="supervisor-surface min-h-screen bg-gradient-to-br from-slate-900 via-slate-800 to-slate-900 transition-colors">
      {/* Fixed Header with Back Button */}
      <div className="sticky top-0 z-50 bg-slate-800/90 backdrop-blur-sm border-b border-slate-700">
        <div className="flex items-center gap-3 px-4 py-3">
          <button
            onClick={onBack}
            className="p-2 rounded-lg bg-slate-700/50 hover:bg-slate-700 text-slate-300 hover:text-slate-100 transition-all duration-200 active:scale-95"
            aria-label="Go back"
          >
            <ArrowLeftIcon className="w-5 h-5" />
          </button>
          <div className="flex-1">
            <h1 className="text-xl font-bold text-slate-100">
              Order History
            </h1>
            <p className="text-sm text-slate-400">
              View and analyze all past orders
              {usingLocalData && <span className="ml-2 text-amber-400">(Local Data)</span>}
            </p>
          </div>
        </div>
      </div>

      <div className="max-w-6xl mx-auto p-4 md:p-8">

        {/* Summary Cards */}
        <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3 md:gap-4 mb-6">
          <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0 }}>
            <Card className="bg-slate-800/50 backdrop-blur border border-slate-700/50 p-4">
              <div className="flex items-center gap-2 mb-1">
                <ShoppingCartIcon className="w-4 h-4 text-amber-400" />
                <span className="text-xs text-slate-400 uppercase">Total Orders</span>
              </div>
              <p className="text-2xl font-bold text-slate-100">{stats.totalOrders}</p>
            </Card>
          </motion.div>

          <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.05 }}>
            <Card className="bg-slate-800/50 backdrop-blur border border-slate-700/50 p-4">
              <div className="flex items-center gap-2 mb-1">
                <FileTextIcon className="w-4 h-4 text-green-400" />
                <span className="text-xs text-slate-400 uppercase">Paid</span>
              </div>
              <p className="text-2xl font-bold text-green-400">{stats.servedCount}</p>
            </Card>
          </motion.div>

          <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.1 }}>
            <Card className="bg-slate-800/50 backdrop-blur border border-slate-700/50 p-4">
              <div className="flex items-center gap-2 mb-1">
                <CalendarIcon className="w-4 h-4 text-yellow-400" />
                <span className="text-xs text-slate-400 uppercase">Pending</span>
              </div>
              <p className="text-2xl font-bold text-yellow-400">{stats.pendingCount}</p>
            </Card>
          </motion.div>

          {/* Total Revenue */}
          <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.15 }}>
            <Card className="bg-slate-800/50 backdrop-blur border border-slate-700/50 p-4">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-xs text-slate-400 uppercase">Total Revenue</span>
              </div>
              <p className="text-2xl font-bold text-amber-400">
                RWF {Math.round(stats.totalRevenue).toLocaleString()}
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5">Confirmed + awaiting</p>
            </Card>
          </motion.div>

          {/* Confirmed Revenue */}
          <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.2 }}>
            <Card className="bg-slate-800/50 backdrop-blur border border-slate-700/50 p-4">
              <div className="flex items-center gap-2 mb-1">
                <span className="text-xs text-slate-400 uppercase">Confirmed Revenue</span>
              </div>
              <p className="text-2xl font-bold text-emerald-400">
                RWF {Math.round(stats.confirmedRevenue).toLocaleString()}
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5">Payment confirmed</p>
            </Card>
          </motion.div>

          {/* Awaiting Payment */}
          <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.25 }}>
            <Card className={`backdrop-blur p-4 border ${stats.unconfirmedRevenue > 0 ? 'bg-orange-500/10 border-orange-500/40' : 'bg-slate-800/50 border-slate-700/50'}`}>
              <div className="flex items-center gap-2 mb-1">
                <span className={`text-xs uppercase ${stats.unconfirmedRevenue > 0 ? 'text-orange-400' : 'text-slate-400'}`}>Awaiting Payment</span>
              </div>
              <p className={`text-2xl font-bold ${stats.unconfirmedRevenue > 0 ? 'text-orange-400' : 'text-slate-400'}`}>
                RWF {Math.round(stats.unconfirmedRevenue).toLocaleString()}
              </p>
              <p className="text-[10px] text-slate-500 mt-0.5">Not yet confirmed</p>
            </Card>
          </motion.div>

        </div>

        {/* Orders Table */}
        <motion.div 
          initial={{ opacity: 0, y: 20 }} 
          animate={{ opacity: 1, y: 0 }} 
          transition={{ delay: 0.25 }}
        >
          <Card className="bg-slate-800/50 backdrop-blur border border-slate-700/50" padding="none">
            <div className="p-6 border-b border-slate-700">
              <div className="flex items-center justify-between">
                <h2 className="text-lg font-semibold text-slate-100 flex items-center gap-2">
                  <ShoppingCartIcon className="w-5 h-5" />
                  All Orders
                </h2>
                {allowVisibilitySelection && visibilityEnabled && (
                  managingVisibility ? (
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setManagingVisibility(false)}
                        className="px-3 py-1.5 text-xs font-medium rounded-lg border border-slate-600 text-slate-300 hover:bg-slate-700"
                      >
                        Cancel
                      </button>
                      <button
                        type="button"
                        disabled={savingVisibility}
                        onClick={saveVisibleTransactions}
                        className="px-3 py-1.5 text-xs font-medium rounded-lg bg-amber-500 text-slate-950 hover:bg-amber-400 disabled:opacity-50"
                      >
                        {savingVisibility ? 'Saving...' : 'Save visible transactions'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        if (visibleOrderIds.length === 0 && defaultVisibleIdSet) {
                          setVisibleOrderIds(Array.from(defaultVisibleIdSet));
                        }
                        setManagingVisibility(true);
                      }}
                      className="px-3 py-1.5 text-xs font-medium rounded-lg border border-amber-500/40 text-amber-300 hover:bg-amber-500/10"
                    >
                      Manage daily visibility
                    </button>
                  )
                )}
              </div>
              {allowVisibilitySelection && visibilityEnabled && managingVisibility && (
                <p className="mt-2 text-xs text-slate-400">
                  Select up to 10 transactions for each day. Changes apply after saving.
                </p>
              )}
            </div>
            
            {loading ? (
              <div className="p-12 text-center">
                <div className="animate-spin w-8 h-8 border-2 border-amber-500 border-t-transparent rounded-full mx-auto mb-4"></div>
                <p className="text-slate-400">Loading orders...</p>
              </div>
            ) : error ? (
              <div className="p-12 text-center">
                <p className="text-red-400">{error}</p>
              </div>
            ) : (
              <OrdersHistoryTable
                orders={displayedOrders}
                onSelectOrder={handleSelectOrder}
                onExport={handleExport}
                selectionMode={managingVisibility}
                visibleOrderIds={visibleOrderIds}
                onToggleVisible={handleToggleVisible}
              />
            )}
          </Card>
        </motion.div>
      </div>

      {/* Order Detail Modal */}
      <OrderDetailModal
        order={selectedOrder as any}
        isOpen={!!selectedOrder}
        onClose={() => { setSelectedOrder(null); setCancellationDetails(null); }}
        onApprove={(order) => handleUpdateOrderStatus(order.id, 'verified')}
        onReject={(id) => handleUpdateOrderStatus(id, 'cancelled')}
        onCancel={handleCancelOrder}
        onMarkReady={(id) => handleUpdateOrderStatus(id, 'ready')}
        onMarkServed={(id) => handleUpdateOrderStatus(id, 'served')}
        onPrintReceipt={handlePrintReceipt}
        onPrintKOT={handlePrintKOT}
        cancellationDetails={cancellationDetails}
      />

      {voidTargetId && (
        <VoidReasonModal
          orderLabel={`Order ${voidTargetId.slice(-8).toUpperCase()}`}
          isSubmitting={isVoiding}
          onConfirm={handleVoidConfirmed}
          onCancel={() => setVoidTargetId(null)}
        />
      )}
    </div>
  );
}
