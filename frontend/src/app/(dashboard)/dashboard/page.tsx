'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import type { ReactNode } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { useAuthStore } from '@/store/auth';
import api from '@/lib/api';
import { ArrowDownRight, ArrowRight, ArrowUpDown, ArrowUpRight, Banknote, BarChart3, CalendarDays, ChefHat, ChevronDown, ClipboardList, Clock, Download, FileSpreadsheet, FileText, Hourglass, LayoutGrid, Lock, Minus, Package, ReceiptText, RotateCcw, Search, Tags, Timer, TrendingUp, Trophy, Wallet, type LucideIcon } from 'lucide-react';
import { useTranslations, useLocale, type AppConfig } from 'use-intl';
import { Ltr } from '@/components/layout/Ltr';
import { CashCloseModal } from '@/components/dashboard/CashCloseModal';
import { useCashClose } from '@/hooks/useCashClose';
import toast from 'react-hot-toast';
import { useFormatCurrency } from '@/hooks/useFormatCurrency';
import { useFormatDate } from '@/hooks/useFormatDate';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { PAYMENT_METHODS } from '@/lib/payment-methods';
import { ORDER_STATUS_LABEL_KEYS } from '@/lib/i18n-enums';
import { splitHoursMinutes } from '@/lib/table-timing';
import { tenantCan } from '@/lib/permissions';
import { businessDateForInstant } from '@shared/business-date';
import { downloadBlob } from '@/lib/download';


interface PaymentMethodBreakdown {
  method: string | null;
  count: number;
  total: number;
}

interface DailyStats {
  sales: number;
  runningOrders: number;
  pendingOrders: number;
  tablesOccupied: number;
  avgTableTurnMinutes?: number | null;
  paymentMethods: PaymentMethodBreakdown[];
}

interface DaySummary {
  date: string;
  orders: { count: number; total: number };
  bills: { count: number; total: number; collected: number };
  customers: { new: number };
  paymentMethods: PaymentMethodBreakdown[];
}

interface RefundActivity {
  id: number;
  amount: number;
  method: string;
  reason: string | null;
  created_at: string;
  bill_number: string;
  paid_at: string;
  order_number: string;
  approved_by_name: string;
}

interface FinancialSummary {
  startDate: string;
  endDate: string;
  grossCollected: number;
  refunded: number;
  netCollected: number;
  billCount: number;
  refundCount: number;
  averageOrderValue: number;
  foodSales?: number;
  serviceCharges?: number;
  deliveryCharges?: number;
  packagingCharges?: number;
  taxes?: number;
  discounts?: number;
  paymentMethods: PaymentMethodBreakdown[];
  refunds: RefundActivity[];
}

interface TopProduct {
  product_id: string | number;
  product_name: string;
  product_sku?: string | null;
  category_id?: string | null;
  category_name?: string | null;
  total_quantity: number;
  total_revenue: number;
  order_count: number;
}

interface RecentOrder {
  id: number;
  order_number: string;
  status: string;
  total: number;
  customer_name: string | null;
  table_name: string | null;
  created_at: string;
}

interface TopStaff {
  user_id: string;
  name: string;
  role: string;
  revenue: number;
  orderCount: number;
}

interface TopCategory {
  category_id: string | null;
  name: string;
  quantity: number;
  revenue: number;
}

interface HourBucket {
  hour: number;
  orderCount: number;
}

interface DayBucket {
  dayIndex: number;
  orderCount: number;
}


interface Insights {
  windowDays: number;
  aov: number;
  avgPrepTimeMinutes: number | null;
  topStaff: TopStaff[];
  topCategories: TopCategory[];
  busiestHour: HourBucket | null;
  idlestHour: HourBucket | null;
  busiestDayOfWeek: DayBucket | null;
  idlestDayOfWeek: DayBucket | null;
}

interface WeeklyComparison {
  sales: number;
  averageOrderValue: number;
}

interface DashboardTile {
  label: string;
  value: string | number;
  icon: LucideIcon;
  color: string;
  iconBg: string;
  href: string;
  comparison?: ReactNode;
  meta?: string;
}

interface DashboardMetric {
  label: string;
  value: string;
  icon: LucideIcon;
  iconBg: string;
  comparison?: ReactNode;
}

function getMonthRange(month: string): { startDate: string; endDate: string } {
  const [year, monthNumber] = month.split('-').map(Number);
  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate();
  return { startDate: `${month}-01`, endDate: `${month}-${String(lastDay).padStart(2, '0')}` };
}

function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

/** Formats a 0-23 local hour index as a locale-appropriate time label (e.g. "2 PM"). */
function formatHourLabel(hour: number, locale: string): string {
  const reference = new Date(Date.UTC(2000, 0, 1, hour));
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', timeZone: 'UTC' }).format(reference);
}

/** Formats a 0=Sunday..6=Saturday index as a locale-appropriate weekday name. */
function formatWeekdayLabel(dayIndex: number, locale: string): string {
  // Reference Sunday date for locale weekday formatting.
  const reference = new Date(2000, 0, 2 + dayIndex);
  return new Intl.DateTimeFormat(locale, { weekday: 'long' }).format(reference);
}

const orderStatusColor: Record<string, string> = {
  pending: 'text-yellow-600 dark:text-yellow-400',
  preparing: 'text-blue-600 dark:text-blue-400',
  ready: 'text-green-600 dark:text-green-400',
  served: 'text-purple-600 dark:text-purple-400',
  completed: 'text-muted-foreground',
  cancelled: 'text-red-500 dark:text-red-400',
};

type OrdersKey = keyof AppConfig['Messages']['orders'];
type PosKey = keyof AppConfig['Messages']['pos'];

// Built-in payment method label keys mapped to typed `pos` leaf keys.
const BUILT_IN_PAYMENT_KEYS = {
  cash: 'methodCash',
  card: 'methodCard',
} as const satisfies Record<'cash' | 'card', PosKey>;

export default function DashboardPage() {
  const searchParams = useSearchParams();
  const { currentTenant } = useAuthStore();
  const t = useTranslations('dashboard');
  const tCommon = useTranslations('common');
  const tPos = useTranslations('pos');
  const tOrders = useTranslations('orders');
  const router = useRouter();
  const [stats, setStats] = useState<DailyStats | null>(null);
  const [daySummary, setDaySummary] = useState<DaySummary | null>(null);
  const [financialSummary, setFinancialSummary] = useState<FinancialSummary | null>(null);
  const [topProducts, setTopProducts] = useState<TopProduct[]>([]);
  const [itemSales, setItemSales] = useState<TopProduct[]>([]);
  const [itemSalesTotalQuantity, setItemSalesTotalQuantity] = useState(0);
  const [itemSalesLoadedKey, setItemSalesLoadedKey] = useState<string>('');
  const [itemSalesSearch, setItemSalesSearch] = useState('');
  const [itemSalesSort, setItemSalesSort] = useState<'quantity' | 'revenue' | 'name'>('quantity');
  const [itemSalesSortDir, setItemSalesSortDir] = useState<'asc' | 'desc'>('desc');
  const [includeUnsoldItems, setIncludeUnsoldItems] = useState(false);
  const [recentOrders, setRecentOrders] = useState<RecentOrder[]>([]);
  const [insights, setInsights] = useState<Insights | null>(null);
  const [weeklyComparison, setWeeklyComparison] = useState<WeeklyComparison | null>(null);
  const [loading, setLoading] = useState(true);
  const [isExporting, setIsExporting] = useState(false);
  const [showGstExportModal, setShowGstExportModal] = useState(false);
  const [gstExportStart, setGstExportStart] = useState('');
  const [gstExportEnd, setGstExportEnd] = useState('');
  const [gstIncludeUnpaid, setGstIncludeUnpaid] = useState(false);
  const itemSalesSectionRef = useRef<HTMLElement>(null);
  const itemSalesSearchRef = useRef<HTMLInputElement>(null);

  const isOwner = tenantCan(currentTenant, 'dashboard.view');
  const canViewFinancials = tenantCan(currentTenant, 'reports.financial.view');
  const canExportSales = tenantCan(currentTenant, 'reports.daily-sales.export');
  const fmt = useFormatCurrency();
  // Financial figures require `reports.financial.view`, independently of `dashboard.view`;
  // mask them instead of showing a misleading zero when that permission isn't granted.
  const fmtFinancial = (value: number): string => (canViewFinancials ? fmt(value) : '—');
  const numFinancial = (value: number): string | number => (canViewFinancials ? value : '—');
  const { formatDateTime } = useFormatDate();
  const locale = useLocale();
  const timeZone = currentTenant?.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  // The store's business day starts at its configured time, not at midnight, so
  // the day picker and its upper bound follow the same rule the cash-close modal
  // and the drawer movements use instead of the plain tenant-local date.
  const todayLocal = businessDateForInstant({
    instant: new Date(),
    timezone: timeZone,
    startTime: currentTenant?.business_day_start_time || '00:00',
  });
  const [selectedDate, setSelectedDate] = useState(todayLocal);
  const [selectedMonth, setSelectedMonth] = useState(todayLocal.slice(0, 7));
  const [periodMode, setPeriodMode] = useState<'day' | 'month'>('day');
  const dayInputRef = useRef<HTMLInputElement>(null);
  const monthInputRef = useRef<HTMLInputElement>(null);
  const isToday = periodMode === 'day' && selectedDate === todayLocal;
  const range = periodMode === 'month'
    ? getMonthRange(selectedMonth)
    : { startDate: selectedDate, endDate: selectedDate };

  /** Opens Chromium's native calendar UI while preserving keyboard fallback. */
  const openPicker = (input: HTMLInputElement | null) => {
    if (!input) return;
    try {
      input.showPicker();
    } catch {
      // Older embedded Chromium builds may not expose showPicker. Focusing the
      // native input still leaves keyboard date entry available.
      input.focus();
    }
  };

  useEffect(() => {
    if (currentTenant && !isOwner) {
      router.replace('/pos');
    }
  }, [currentTenant, isOwner, router]);

  // Reset loading state during render when query parameters change.
  const syncKey = `${isOwner}:${periodMode}:${range.startDate}:${range.endDate}`;
  const [syncedKey, setSyncedKey] = useState(syncKey);
  if (syncKey !== syncedKey) {
    setSyncedKey(syncKey);
    if (isOwner) setLoading(true);
  }

  useEffect(() => {
    if (!isOwner) return;
    const controller = new AbortController();
    const dailyStatsRequest = isToday
      ? api.get('/reports/daily-stats', { signal: controller.signal })
      : Promise.resolve(null);
    const scopedSummary = periodMode === 'month'
      ? Promise.resolve(null)
      : api.get('/reports/summary', { params: { date: selectedDate }, signal: controller.signal });
    const previousWeekDate = shiftDate(selectedDate, -7);
    const comparisonRequest = periodMode === 'day' && canViewFinancials
      ? api.get('/reports/financial-summary', {
          params: { start_date: previousWeekDate, end_date: previousWeekDate },
          signal: controller.signal,
        })
          .then((res) => ({
            sales: Number(res.data.financialSummary?.netCollected ?? 0),
            averageOrderValue: Number(res.data.financialSummary?.averageOrderValue ?? 0),
          }))
          .catch((err: unknown) => {
            if (err instanceof Error && (err.name === 'CanceledError' || err.name === 'AbortError')) throw err;
            return null;
          })
      : Promise.resolve(null);
    // `dashboard.view` and `reports.financial.view` are independently configurable, so an
    // owner may grant one without the other. Skip the financial-summary call entirely in
    // that case rather than letting its 403 reject the whole Promise.all and blank the tiles
    // (running orders, tables, top products, ...) that only need `dashboard.view`.
    const financialSummaryRequest = canViewFinancials
      ? api.get('/reports/financial-summary', { params: { start_date: range.startDate, end_date: range.endDate }, signal: controller.signal })
      : Promise.resolve(null);
    Promise.all([
      dailyStatsRequest,
      scopedSummary,
      financialSummaryRequest,
      api.get('/reports/topProducts', { params: { start_date: range.startDate, end_date: range.endDate, limit: 5 }, signal: controller.signal }),
      api.get('/reports/recentOrders', {
        params: periodMode === 'month'
          ? { start_date: range.startDate, end_date: range.endDate, limit: 6 }
          : { date: selectedDate, limit: 6 },
        signal: controller.signal,
      }),
      api.get('/reports/insights', { params: { days: 30 }, signal: controller.signal }),
      comparisonRequest,
    ])
      .then(([statsRes, summaryRes, financialRes, topRes, recentRes, insightsRes, comparisonRes]) => {
        setStats(statsRes?.data ?? null);
        setDaySummary(summaryRes?.data?.summary ?? null);
        setFinancialSummary(financialRes?.data.financialSummary ?? null);
        setTopProducts(topRes.data.topProducts || []);
        setRecentOrders(recentRes.data.recentOrders || []);
        setInsights(insightsRes.data);
        setWeeklyComparison(comparisonRes);
      })
      .catch((err: unknown) => {
        if (err instanceof Error && (err.name === 'CanceledError' || err.name === 'AbortError')) return;
        toast.error(tCommon('somethingWrong'));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOwner, canViewFinancials, periodMode, selectedDate, selectedMonth]);

  const itemSalesQueryKey = `${range.startDate}:${range.endDate}:${includeUnsoldItems}`;
  const itemSalesLoading = isOwner && itemSalesLoadedKey !== itemSalesQueryKey;

  useEffect(() => {
    if (!isOwner) return;
    const controller = new AbortController();
    api
      .get('/reports/item-sales', {
        params: {
          start_date: range.startDate,
          end_date: range.endDate,
          include_unsold: includeUnsoldItems ? 'true' : 'false',
        },
        signal: controller.signal,
      })
      .then((res) => {
        setItemSales(res.data.items || []);
        setItemSalesTotalQuantity(Number(res.data.totalQuantity || 0));
      })
      .catch((err: unknown) => {
        if (err instanceof Error && (err.name === 'CanceledError' || err.name === 'AbortError')) return;
        setItemSales([]);
        setItemSalesTotalQuantity(0);
      })
      .finally(() => {
        if (!controller.signal.aborted) setItemSalesLoadedKey(itemSalesQueryKey);
      });
    return () => controller.abort();
  }, [isOwner, range.startDate, range.endDate, includeUnsoldItems, itemSalesQueryKey]);

  const toggleItemSalesSort = (column: 'quantity' | 'revenue' | 'name') => {
    if (itemSalesSort === column) {
      setItemSalesSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setItemSalesSort(column);
      setItemSalesSortDir(column === 'name' ? 'asc' : 'desc');
    }
  };

  const filteredItemSales = useMemo(() => {
    const q = itemSalesSearch.trim().toLowerCase();
    const list = q
      ? itemSales.filter((item) =>
          item.product_name.toLowerCase().includes(q) ||
          (item.category_name ?? '').toLowerCase().includes(q) ||
          (item.product_sku ?? '').toLowerCase().includes(q),
        )
      : itemSales;
    const factor = itemSalesSortDir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      if (itemSalesSort === 'name') {
        return a.product_name.localeCompare(b.product_name) * factor;
      }
      if (itemSalesSort === 'revenue') {
        const diff = (Number(a.total_revenue) - Number(b.total_revenue)) * factor;
        return diff !== 0 ? diff : a.product_name.localeCompare(b.product_name);
      }
      const diff = (Number(a.total_quantity) - Number(b.total_quantity)) * factor;
      return diff !== 0 ? diff : a.product_name.localeCompare(b.product_name);
    });
  }, [itemSales, itemSalesSearch, itemSalesSort, itemSalesSortDir]);

  const scrollToItemSales = () => {
    itemSalesSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    setTimeout(() => itemSalesSearchRef.current?.focus(), 250);
  };

  // Day-close wizard lives in useCashClose + CashCloseModal; the page
  // only opens it and mounts it.
  const cashClose = useCashClose();
  const { openCloseModal } = cashClose;
  const cashCloseAction = searchParams.get('action');
  const requestedCashCloseView = searchParams.get('view');
  const cashCloseView = requestedCashCloseView === 'x-report' || requestedCashCloseView === 'z-report'
    ? requestedCashCloseView
    : null;
  useEffect(() => {
    if (cashCloseAction !== 'cash-close') return;
    openCloseModal(cashCloseView);
    router.replace('/dashboard', { scroll: false });
  }, [cashCloseAction, cashCloseView, openCloseModal, router]);

  const extractExportErrorMessage = async (error: unknown): Promise<string | null> => {
    if (!error || typeof error !== 'object') return null;
    const maybeAxios = error as {
      response?: { status?: number; data?: unknown };
      message?: string;
    };
    const status = maybeAxios.response?.status;
    const data = maybeAxios.response?.data;
    if (data instanceof Blob) {
      try {
        const text = await data.text();
        const parsed = JSON.parse(text) as { error?: string };
        if (parsed?.error) return status ? `${parsed.error} (${status})` : parsed.error;
      } catch {
        // non-JSON blob error
      }
    } else if (data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string') {
      const msg = (data as { error: string }).error;
      return status ? `${msg} (${status})` : msg;
    }
    if (status) return `HTTP ${status}`;
    return maybeAxios.message || null;
  };

  const exportDailySales = async (format: 'xlsx' | 'csv') => {
    if (periodMode !== 'day' || isExporting) return;
    setIsExporting(true);
    try {
      if (format === 'xlsx') {
        const res = await api.get('/reports/daily-sales/export', {
          params: { date: selectedDate, format: 'xlsx' },
          responseType: 'blob',
        });
        downloadBlob(res.data as Blob, `daily-sales-${selectedDate}.xlsx`);
        return;
      }
      toast(t('exportCsvStarted'));
      for (const part of ['summary', 'items'] as const) {
        const res = await api.get('/reports/daily-sales/export', {
          params: { date: selectedDate, format: 'csv', part },
          responseType: 'blob',
        });
        downloadBlob(res.data as Blob, `daily-sales-${selectedDate}-${part}.csv`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } catch (error: unknown) {
      const detail = await extractExportErrorMessage(error);
      console.error('[Dashboard] Daily sales export failed:', detail || error);
      toast.error(detail ? `${tCommon('downloadFailed')}: ${detail}` : tCommon('downloadFailed'));
    } finally {
      setIsExporting(false);
    }
  };

  const shiftMonths = (dateStr: string, deltaMonths: number): string => {
    const [y, m, d] = dateStr.split('-').map(Number);
    const targetMonthIndex = y * 12 + (m - 1) + deltaMonths;
    const targetYear = Math.floor(targetMonthIndex / 12);
    const targetMonth = ((targetMonthIndex % 12) + 12) % 12;
    const maxDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
    const clampedDay = Math.min(d, maxDay);
    return `${String(targetYear).padStart(4, '0')}-${String(targetMonth + 1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
  };

  const openGstExportModal = () => {
    setGstExportStart(range.startDate);
    setGstExportEnd(range.endDate);
    setShowGstExportModal(true);
  };

  const exportGstInvoices = async (
    startDate: string,
    endDate: string,
    format: 'xlsx' | 'csv',
    part: 'invoices' | 'items' = 'invoices',
    includeUnpaid = false,
  ) => {
    if (isExporting) return;
    if (!startDate || !endDate || startDate > endDate) {
      toast.error(t('exportInvalidRange'));
      return;
    }
    setIsExporting(true);
    try {
      const period = startDate === endDate ? startDate : `${startDate}-to-${endDate}`;
      const res = await api.get('/reports/gst-invoices/export', {
        params: {
          start_date: startDate,
          end_date: endDate,
          format,
          ...(format === 'csv' ? { part } : {}),
          ...(includeUnpaid ? { include_unpaid: 'true' } : {}),
        },
        responseType: 'blob',
      });
      const filename = format === 'xlsx'
        ? `gst-invoices-${period}.xlsx`
        : `gst-invoices-${period}-${part}.csv`;
      downloadBlob(res.data as Blob, filename);
    } catch (error: unknown) {
      const detail = await extractExportErrorMessage(error);
      console.error('[Dashboard] GST invoice export failed:', detail || error);
      toast.error(detail ? `${tCommon('downloadFailed')}: ${detail}` : tCommon('downloadFailed'));
    } finally {
      setIsExporting(false);
    }
  };

  if (!isOwner) return null;

  const paymentMethods = financialSummary?.paymentMethods ?? [];
  const paymentMethodsTotal = paymentMethods.reduce((sum, pm) => sum + Number(pm.total), 0);

  const getComparisonBadge = (current: number, previous: number) => {
    const difference = current - previous;
    const direction = difference === 0 ? 'flat' : difference > 0 ? 'up' : 'down';
    const percent = previous === 0 ? null : Math.round((Math.abs(difference) / Math.abs(previous)) * 100);
    const Icon = direction === 'up' ? ArrowUpRight : direction === 'down' ? ArrowDownRight : Minus;
    const label = difference === 0
      ? t('kpiNoChangeVsSameDayLastWeek')
      : previous === 0
        ? t('kpiNewVsSameDayLastWeek')
        : t('kpiChangeVsSameDayLastWeek', { percent: `${direction === 'down' ? '-' : direction === 'up' ? '+' : ''}${percent}` });
    const tone = direction === 'up'
      ? 'bg-emerald-100/80 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300'
      : direction === 'down'
        ? 'bg-red-100/80 text-red-700 dark:bg-red-950/50 dark:text-red-300'
        : 'bg-muted text-muted-foreground';
    return (
      <span className={`inline-flex items-center gap-1 rounded-full px-2 py-1 text-[11px] font-semibold ${tone}`}>
        <Icon size={13} />
        {label}
      </span>
    );
  };

  const salesComparison = weeklyComparison
    ? getComparisonBadge(financialSummary?.netCollected ?? 0, weeklyComparison.sales)
    : null;
  const aovComparison = weeklyComparison
    ? getComparisonBadge(financialSummary?.averageOrderValue ?? 0, weeklyComparison.averageOrderValue)
    : null;
  const primaryTiles: DashboardTile[] = periodMode === 'month'
    ? [
        {
          label: t('netCollections'),
          value: fmtFinancial(financialSummary?.netCollected ?? 0),
          icon: Banknote,
          color: 'border-emerald-200 bg-emerald-50/80 dark:border-emerald-800/50 dark:bg-emerald-950/30',
          iconBg: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300',
          href: '/orders',
        },
        {
          label: t('grossCollections'),
          value: fmtFinancial(financialSummary?.grossCollected ?? 0),
          icon: TrendingUp,
          color: 'border-blue-200 bg-blue-50/80 dark:border-blue-800/50 dark:bg-blue-950/30',
          iconBg: 'bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300',
          href: '/orders',
        },
        {
          label: t('billsCollected'),
          value: numFinancial(financialSummary?.billCount ?? 0),
          icon: ReceiptText,
          color: 'border-violet-200 bg-violet-50/80 dark:border-violet-800/50 dark:bg-violet-950/30',
          iconBg: 'bg-violet-100 text-violet-700 dark:bg-violet-900/50 dark:text-violet-300',
          href: '/orders',
        },
        {
          label: t('refunds'),
          value: fmtFinancial(financialSummary?.refunded ?? 0),
          icon: RotateCcw,
          color: 'border-red-200 bg-red-50/80 dark:border-red-800/50 dark:bg-red-950/30',
          iconBg: 'bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300',
          href: '/orders',
        },
      ]
    : isToday
      ? [
          {
            label: t('todaySales'),
            value: fmtFinancial(financialSummary?.netCollected ?? 0),
            comparison: salesComparison,
            icon: Banknote,
            color: 'border-emerald-200 bg-emerald-50/80 dark:border-emerald-800/50 dark:bg-emerald-950/30',
            iconBg: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300',
            href: '/orders',
          },
          {
            label: t('runningOrders'),
            value: stats?.runningOrders ?? 0,
            meta: t('liveNow'),
            icon: ChefHat,
            color: 'border-blue-200 bg-blue-50/80 dark:border-blue-800/50 dark:bg-blue-950/30',
            iconBg: 'bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300',
            href: '/orders',
          },
          {
            label: t('pendingOrders'),
            value: stats?.pendingOrders ?? 0,
            meta: t('liveNow'),
            icon: Clock,
            color: 'border-amber-200 bg-amber-50/80 dark:border-amber-800/50 dark:bg-amber-950/30',
            iconBg: 'bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300',
            href: '/orders',
          },
          {
            label: t('tablesOccupied'),
            value: stats?.tablesOccupied ?? 0,
            meta: t('liveNow'),
            icon: LayoutGrid,
            color: 'border-violet-200 bg-violet-50/80 dark:border-violet-800/50 dark:bg-violet-950/30',
            iconBg: 'bg-violet-100 text-violet-700 dark:bg-violet-900/50 dark:text-violet-300',
            href: '/tables',
          },
        ]
      : [
          {
            label: t('sales'),
            value: fmtFinancial(financialSummary?.netCollected ?? 0),
            comparison: salesComparison,
            icon: Banknote,
            color: 'border-emerald-200 bg-emerald-50/80 dark:border-emerald-800/50 dark:bg-emerald-950/30',
            iconBg: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300',
            href: '/orders',
          },
          {
            label: t('orders'),
            value: daySummary?.orders.count ?? 0,
            icon: ClipboardList,
            color: 'border-blue-200 bg-blue-50/80 dark:border-blue-800/50 dark:bg-blue-950/30',
            iconBg: 'bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300',
            href: '/orders',
          },
          {
            label: t('newCustomers'),
            value: daySummary?.customers.new ?? 0,
            icon: Trophy,
            color: 'border-amber-200 bg-amber-50/80 dark:border-amber-800/50 dark:bg-amber-950/30',
            iconBg: 'bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300',
            href: '/customers',
          },
          {
            label: t('billsCollected'),
            value: numFinancial(financialSummary?.billCount ?? 0),
            icon: ReceiptText,
            color: 'border-violet-200 bg-violet-50/80 dark:border-violet-800/50 dark:bg-violet-950/30',
            iconBg: 'bg-violet-100 text-violet-700 dark:bg-violet-900/50 dark:text-violet-300',
            href: '/orders',
          },
        ];

  const secondaryMetrics: DashboardMetric[] = periodMode === 'day' && isToday
    ? [
        {
          label: t('avgTableTurn'),
          value: stats?.avgTableTurnMinutes != null
            ? (() => {
                const { h, m } = splitHoursMinutes(stats.avgTableTurnMinutes);
                return h > 0 ? tCommon('timeHoursMinutes', { h, m }) : tCommon('timeMinutes', { m });
              })()
            : '—',
          icon: Hourglass,
          iconBg: 'bg-sky-100 text-sky-700 dark:bg-sky-900/50 dark:text-sky-300',
        },
        {
          label: t('aov'),
          value: fmtFinancial(financialSummary?.averageOrderValue ?? 0),
          comparison: aovComparison,
          icon: TrendingUp,
          iconBg: 'bg-teal-100 text-teal-700 dark:bg-teal-900/50 dark:text-teal-300',
        },
        {
          label: t('avgPrepTime'),
          value: insights?.avgPrepTimeMinutes != null ? t('minutesValue', { minutes: insights.avgPrepTimeMinutes }) : '—',
          icon: Timer,
          iconBg: 'bg-orange-100 text-orange-700 dark:bg-orange-900/50 dark:text-orange-300',
        },
      ]
    : [];

  return (
    <div className="min-h-full bg-background p-4 sm:p-6 lg:p-7">
      <div className="mb-7 flex flex-col gap-4 xl:flex-row xl:items-end xl:justify-between">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">
            {t('title')}
          </h1>
          <p className="mt-1 text-sm text-muted-foreground">
            {periodMode === 'month' ? t('selectMonth') : t('selectDate')}
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-start gap-2 xl:justify-end">
          {periodMode === 'day' ? (
            <div className="relative">
              <input
                ref={dayInputRef}
                type="date"
                value={selectedDate}
                max={todayLocal}
                onChange={(e) => e.target.value && setSelectedDate(e.target.value)}
                className="h-10 appearance-none rounded-xl border border-border bg-card ps-3 pe-10 text-sm text-foreground shadow-sm [color-scheme:light] focus:outline-none focus:ring-2 focus:ring-brand/30 dark:[color-scheme:dark] [&::-webkit-calendar-picker-indicator]:pointer-events-none [&::-webkit-calendar-picker-indicator]:opacity-0"
                aria-label={t('selectDate')}
              />
              <button
                type="button"
                onClick={() => openPicker(dayInputRef.current)}
                className="absolute inset-y-0 end-0 z-10 flex w-9 items-center justify-center rounded-e-xl text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                aria-label={t('openDatePicker')}
              >
                <CalendarDays size={16} />
              </button>
            </div>
          ) : (
            <div className="relative">
              <input
                ref={monthInputRef}
                type="month"
                value={selectedMonth}
                max={todayLocal.slice(0, 7)}
                onChange={(e) => e.target.value && setSelectedMonth(e.target.value)}
                className="h-10 appearance-none rounded-xl border border-border bg-card ps-3 pe-10 text-sm text-foreground shadow-sm [color-scheme:light] focus:outline-none focus:ring-2 focus:ring-brand/30 dark:[color-scheme:dark] [&::-webkit-calendar-picker-indicator]:pointer-events-none [&::-webkit-calendar-picker-indicator]:opacity-0"
                aria-label={t('selectMonth')}
              />
              <button
                type="button"
                onClick={() => openPicker(monthInputRef.current)}
                className="absolute inset-y-0 end-0 z-10 flex w-9 items-center justify-center rounded-e-xl text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
                aria-label={t('openMonthPicker')}
              >
                <CalendarDays size={16} />
              </button>
            </div>
          )}

          <div className="flex h-10 rounded-xl border border-border bg-card p-1 shadow-sm" role="group" aria-label={t('periodView')}>
            {(['day', 'month'] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setPeriodMode(mode)}
                className={`min-w-16 rounded-lg px-3 text-sm font-medium transition-colors ${periodMode === mode ? 'bg-foreground text-background shadow-sm' : 'text-muted-foreground hover:bg-muted'}`}
                aria-pressed={periodMode === mode}
              >
                {t(mode)}
              </button>
            ))}
          </div>

          <span className="mx-1 hidden h-7 w-px bg-border xl:block" aria-hidden="true" />

          <Button
            type="button"
            onClick={() => cashClose.openCloseModal()}
            className="h-10 rounded-xl bg-brand px-4 text-white shadow-sm hover:bg-brand-hover"
          >
            <Lock size={14} />
            {t('closeShift')}
          </Button>
          {canExportSales && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  type="button"
                  variant="outline"
                  disabled={isExporting}
                  className="h-10 rounded-xl bg-card px-4 shadow-sm"
                  title={t('exportSales')}
                >
                  <Download size={14} />
                  {t('exportSales')}
                  <ChevronDown size={14} />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuItem onSelect={() => exportGstInvoices(range.startDate, range.endDate, 'xlsx')}>
                  <FileSpreadsheet size={14} />
                  {t('exportGstInvoicesXlsx')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => exportGstInvoices(range.startDate, range.endDate, 'csv', 'invoices')}>
                  <FileText size={14} />
                  {t('exportGstInvoicesCsv')}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={openGstExportModal}>
                  <CalendarDays size={14} />
                  {t('exportCustomRange')}
                </DropdownMenuItem>
                {periodMode === 'day' && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onSelect={() => exportDailySales('xlsx')}>
                      <FileSpreadsheet size={14} />
                      {t('exportXlsx')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => exportDailySales('csv')}>
                      <FileText size={14} />
                      {t('exportCsv')}
                    </DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </div>
      </div>

      <CashCloseModal model={cashClose} />

      <Dialog open={showGstExportModal} onOpenChange={setShowGstExportModal}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>{t('exportModalTitle')}</DialogTitle>
            <DialogDescription>{t('exportModalSubtitle')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  setGstExportStart(range.startDate);
                  setGstExportEnd(range.endDate);
                }}
                className="rounded-lg border border-border bg-muted/50 px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted cursor-pointer"
              >
                {t('exportPresetCurrent')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setGstExportStart(shiftMonths(todayLocal, -2));
                  setGstExportEnd(todayLocal);
                }}
                className="rounded-lg border border-border bg-muted/50 px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted cursor-pointer"
              >
                {t('exportPresetLast2Months')}
              </button>
              <button
                type="button"
                onClick={() => {
                  setGstExportStart(shiftMonths(todayLocal, -3));
                  setGstExportEnd(todayLocal);
                }}
                className="rounded-lg border border-border bg-muted/50 px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted cursor-pointer"
              >
                {t('exportPresetLast3Months')}
              </button>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-medium text-muted-foreground">
                  {t('periodStart')}
                </label>
                <input
                  type="date"
                  value={gstExportStart}
                  max={todayLocal}
                  onChange={(e) => setGstExportStart(e.target.value)}
                  className="h-10 w-full rounded-xl border border-border bg-background px-3 text-sm text-foreground [color-scheme:light] dark:[color-scheme:dark]"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-medium text-muted-foreground">
                  {t('periodEnd')}
                </label>
                <input
                  type="date"
                  value={gstExportEnd}
                  max={todayLocal}
                  onChange={(e) => setGstExportEnd(e.target.value)}
                  className="h-10 w-full rounded-xl border border-border bg-background px-3 text-sm text-foreground [color-scheme:light] dark:[color-scheme:dark]"
                />
              </div>
            </div>

            <label className="inline-flex cursor-pointer items-center gap-2 text-xs font-medium text-foreground select-none">
              <input
                type="checkbox"
                checked={gstIncludeUnpaid}
                onChange={(e) => setGstIncludeUnpaid(e.target.checked)}
                className="h-3.5 w-3.5 accent-brand"
              />
              {t('exportIncludeUnpaid')}
            </label>

            <div className="flex flex-col gap-2 pt-2 sm:flex-row sm:flex-wrap">
              <Button
                type="button"
                disabled={isExporting}
                onClick={() => exportGstInvoices(gstExportStart, gstExportEnd, 'xlsx', 'invoices', gstIncludeUnpaid)}
                className="flex-1 rounded-xl bg-brand text-white hover:bg-brand-hover"
              >
                <FileSpreadsheet size={14} />
                {t('exportDownloadWorkbook')}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={isExporting}
                onClick={() => exportGstInvoices(gstExportStart, gstExportEnd, 'csv', 'invoices', gstIncludeUnpaid)}
                className="rounded-xl"
              >
                <FileText size={14} />
                {t('exportDownloadInvoicesCsv')}
              </Button>
              <Button
                type="button"
                variant="outline"
                disabled={isExporting}
                onClick={() => exportGstInvoices(gstExportStart, gstExportEnd, 'csv', 'items', gstIncludeUnpaid)}
                className="rounded-xl"
              >
                <FileText size={14} />
                {t('exportDownloadItemsCsv')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>

      {loading ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4" role="status" aria-live="polite">
          <span className="sr-only">{tCommon('loading')}</span>
          {[0, 1, 2, 3].map((item) => (
            <div key={item} aria-hidden="true" className="h-36 animate-pulse rounded-2xl border border-border bg-card/70" />
          ))}
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {primaryTiles.map((tile) => (
              <Link
                key={tile.label}
                href={tile.href}
                className={`group rounded-2xl border p-5 shadow-sm transition-all hover:-translate-y-0.5 hover:shadow-md ${tile.color}`}
              >
                <div className="flex items-start justify-between gap-3">
                  <span className="text-sm font-medium text-muted-foreground">{tile.label}</span>
                  <span className={`flex size-10 shrink-0 items-center justify-center rounded-xl ${tile.iconBg}`}>
                    <tile.icon size={19} />
                  </span>
                </div>
                <p className="mt-5 text-3xl font-bold tracking-tight text-foreground">
                  {tile.value}
                </p>
                <div className="mt-3 min-h-6">
                  {tile.comparison || (tile.meta && <span className="text-xs font-medium text-muted-foreground">{tile.meta}</span>)}
                </div>
              </Link>
            ))}
          </div>

          {secondaryMetrics.length > 0 && (
            <div className="mt-5 grid grid-cols-1 overflow-hidden rounded-2xl border border-border bg-card shadow-sm sm:grid-cols-3">
              {secondaryMetrics.map((metric, index) => (
                <div key={metric.label} className={`flex items-center gap-3 p-4 sm:p-5 ${index > 0 ? 'border-t border-border sm:border-s-0 sm:border-t-0 sm:border-s' : ''}`}>
                  <span className={`flex size-10 shrink-0 items-center justify-center rounded-xl ${metric.iconBg}`}>
                    <metric.icon size={18} />
                  </span>
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-muted-foreground">{metric.label}</p>
                    <div className="mt-1 flex flex-wrap items-center gap-2">
                      <p className="text-lg font-semibold text-foreground">{metric.value}</p>
                      {metric.comparison}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}

          {canViewFinancials && financialSummary && (
            <div className="mt-5 rounded-2xl border border-border bg-card p-5 shadow-sm">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between border-b border-border pb-4 mb-4">
                <div className="flex items-center gap-2.5">
                  <span className="flex size-9 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300">
                    <Banknote size={17} />
                  </span>
                  <div>
                    <h2 className="font-semibold text-foreground text-sm sm:text-base">Revenue & Order Charges Breakdown</h2>
                    <p className="text-xs text-muted-foreground">Itemized food subtotal vs extra fees (convenience fee, delivery, taxes)</p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-xs text-muted-foreground">Net Collections:</span>
                  <span className="text-base font-bold text-emerald-600 dark:text-emerald-400 font-mono">
                    {fmtFinancial(financialSummary.netCollected)}
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 lg:grid-cols-5">
                <div className="rounded-xl border border-border bg-muted/40 p-3">
                  <p className="text-xs text-muted-foreground font-medium">Food Subtotal</p>
                  <p className="mt-1 text-base font-bold text-foreground font-mono">
                    {fmtFinancial(financialSummary.foodSales ?? 0)}
                  </p>
                  <span className="text-[11px] text-muted-foreground">Actual order items</span>
                </div>

                <div className="rounded-xl border border-blue-200/60 bg-blue-50/50 dark:border-blue-900/40 dark:bg-blue-950/20 p-3">
                  <p className="text-xs text-blue-700 dark:text-blue-300 font-medium">Extra Charges</p>
                  <p className="mt-1 text-base font-bold text-blue-800 dark:text-blue-200 font-mono">
                    {fmtFinancial(financialSummary.serviceCharges ?? 0)}
                  </p>
                  <span className="text-[11px] text-blue-600/80 dark:text-blue-400">Online convenience fee</span>
                </div>

                <div className="rounded-xl border border-border bg-muted/40 p-3">
                  <p className="text-xs text-muted-foreground font-medium">Delivery Charges</p>
                  <p className="mt-1 text-base font-bold text-foreground font-mono">
                    {fmtFinancial(financialSummary.deliveryCharges ?? 0)}
                  </p>
                  <span className="text-[11px] text-muted-foreground">Fulfillment fee</span>
                </div>

                <div className="rounded-xl border border-border bg-muted/40 p-3">
                  <p className="text-xs text-muted-foreground font-medium">Taxes (GST)</p>
                  <p className="mt-1 text-base font-bold text-foreground font-mono">
                    {fmtFinancial(financialSummary.taxes ?? 0)}
                  </p>
                  <span className="text-[11px] text-muted-foreground">Included GST</span>
                </div>

                <div className="rounded-xl border border-border bg-muted/40 p-3 col-span-2 sm:col-span-4 lg:col-span-1">
                  <p className="text-xs text-muted-foreground font-medium">Gross Collections</p>
                  <p className="mt-1 text-base font-bold text-foreground font-mono">
                    {fmtFinancial(financialSummary.grossCollected ?? 0)}
                  </p>
                  <span className="text-[11px] text-muted-foreground">
                    {financialSummary.billCount} settled {financialSummary.billCount === 1 ? 'bill' : 'bills'}
                  </span>
                </div>
              </div>
            </div>
          )}

          <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* Recent Orders */}
            <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
              <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
                <div className="flex items-center gap-3">
                  <span className="flex size-9 items-center justify-center rounded-xl bg-blue-100 text-blue-700 dark:bg-blue-900/50 dark:text-blue-300">
                    <ClipboardList size={16} />
                  </span>
                  <h2 className="font-semibold text-foreground">
                    {isToday ? t('recentOrders') : periodMode === 'month' ? t('monthOrders') : t('orders')}
                  </h2>
                </div>
                <Link href="/orders" className="flex items-center gap-1 text-xs text-brand hover:text-brand-hover font-medium">
                  {t('viewAll')} <ArrowRight size={12} className="rtl-flip" />
                </Link>
              </div>
              {recentOrders.length === 0 ? (
                <div className="flex min-h-48 flex-col items-center justify-center px-6 py-10 text-center">
                  <span className="mb-3 flex size-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                    <ClipboardList size={23} />
                  </span>
                  <p className="text-sm font-medium text-foreground">{t('noOrdersYet')}</p>
                </div>
              ) : (
                <div className="divide-y divide-border">
                  {recentOrders.map((order) => (
                    <Link
                      key={order.id}
                      href="/orders"
                      className="flex items-center justify-between px-5 py-3 transition-colors hover:bg-muted/60"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-foreground">#<Ltr>{order.order_number}</Ltr></span>
                          <span className={`text-xs font-medium ${orderStatusColor[order.status] || 'text-muted-foreground'}`}>
                            {(() => { const k = (ORDER_STATUS_LABEL_KEYS as Record<string, OrdersKey | undefined>)[order.status]; return k ? tOrders(k) : order.status; })()}
                          </span>
                        </div>
                        <p className="text-xs text-muted-foreground truncate">
                          {order.customer_name || order.table_name || t('walkIn')}
                        </p>
                      </div>
                      <span className="text-sm font-semibold text-foreground shrink-0">
                        {fmt(Number(order.total))}
                      </span>
                    </Link>
                  ))}
                </div>
              )}
            </div>

            {/* Top Products Today */}
            <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
              <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
                <div className="flex items-center gap-3">
                  <span className="flex size-9 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300">
                    <TrendingUp size={16} />
                  </span>
                  <h2 className="font-semibold text-foreground">
                    {periodMode === 'month' ? t('topProductsMonth') : isToday ? t('topProductsToday') : t('topProducts')}
                  </h2>
                </div>
                <button
                  type="button"
                  onClick={scrollToItemSales}
                  className="flex items-center gap-1 text-xs text-brand hover:text-brand-hover font-medium cursor-pointer"
                >
                  {t('viewAll')} <ArrowRight size={12} className="rtl-flip" />
                </button>
              </div>
              {topProducts.length === 0 ? (
                <div className="flex min-h-48 flex-col items-center justify-center px-6 py-10 text-center">
                  <span className="mb-3 flex size-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                    <TrendingUp size={23} />
                  </span>
                  <p className="text-sm font-medium text-foreground">{t('noSalesYet')}</p>
                </div>
              ) : (
                <div className="divide-y divide-border">
                  {topProducts.map((product) => (
                    <div key={product.product_id} className="flex items-center justify-between px-5 py-3">
                      <div className="min-w-0">
                        <span className="text-sm font-medium text-foreground">{product.product_name}</span>
                        <p className="text-xs text-muted-foreground">{t('productSoldOrders', { quantity: product.total_quantity, orders: product.order_count })}</p>
                      </div>
                      <span className="text-sm font-semibold text-foreground shrink-0">
                        {fmtFinancial(Number(product.total_revenue))}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* All Items Sold Breakdown */}
          <section
            id="item-sales-breakdown"
            ref={itemSalesSectionRef}
            className="mt-5 overflow-hidden rounded-2xl border border-border bg-card shadow-sm"
          >
            <div className="flex flex-col gap-3 border-b border-border px-5 py-4 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex items-center gap-3">
                <span className="flex size-9 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300">
                  <Package size={16} />
                </span>
                <div>
                  <h2 className="font-semibold text-foreground">
                    {periodMode === 'month' ? t('itemSalesMonth') : isToday ? t('itemSalesToday') : t('itemSales')}
                  </h2>
                  <p className="text-xs text-muted-foreground mt-0.5">
                    {t('itemSalesSummary', { items: itemSales.length, quantity: itemSalesTotalQuantity })}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2.5">
                <div className="relative flex-1 min-w-48 sm:w-64 sm:flex-none">
                  <Search size={15} className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
                  <input
                    ref={itemSalesSearchRef}
                    type="text"
                    value={itemSalesSearch}
                    onChange={(e) => setItemSalesSearch(e.target.value)}
                    placeholder={t('itemSalesSearchPlaceholder')}
                    className="h-9 w-full rounded-xl border border-border bg-background ps-9 pe-3 text-sm text-foreground outline-none transition-colors focus:border-brand"
                  />
                </div>
                <label className="inline-flex h-9 cursor-pointer items-center gap-2 rounded-xl border border-border bg-background px-3 text-xs font-medium text-foreground hover:bg-muted/60 select-none">
                  <input
                    type="checkbox"
                    checked={includeUnsoldItems}
                    onChange={(e) => setIncludeUnsoldItems(e.target.checked)}
                    className="h-3.5 w-3.5 accent-brand"
                  />
                  {t('itemSalesIncludeUnsold')}
                </label>
              </div>
            </div>

            {itemSalesLoading ? (
              <div className="p-6 space-y-2.5">
                {[1, 2, 3, 4].map((i) => (
                  <div key={i} className="h-10 rounded-lg bg-muted animate-pulse" />
                ))}
              </div>
            ) : filteredItemSales.length === 0 ? (
              <div className="flex min-h-40 flex-col items-center justify-center px-6 py-10 text-center">
                <span className="mb-3 flex size-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                  <Package size={23} />
                </span>
                <p className="text-sm font-medium text-foreground">
                  {itemSalesSearch.trim() ? t('itemSalesNoMatch') : t('noSalesYet')}
                </p>
              </div>
            ) : (
              <div className="max-h-[440px] overflow-auto">
                <table className="w-full text-sm border-collapse">
                  <thead className="sticky top-0 z-10 bg-muted/85 backdrop-blur-sm border-b border-border text-xs font-semibold text-muted-foreground">
                    <tr>
                      <th className="px-4 py-2.5 text-start w-12">#</th>
                      <th className="px-4 py-2.5 text-start">
                        <button
                          type="button"
                          onClick={() => toggleItemSalesSort('name')}
                          className="inline-flex items-center gap-1 hover:text-foreground cursor-pointer"
                        >
                          {t('itemSalesColItem')}
                          <ArrowUpDown size={12} className={itemSalesSort === 'name' ? 'text-brand' : 'opacity-50'} />
                        </button>
                      </th>
                      <th className="px-4 py-2.5 text-end">
                        <button
                          type="button"
                          onClick={() => toggleItemSalesSort('quantity')}
                          className="inline-flex items-center gap-1 hover:text-foreground cursor-pointer"
                        >
                          {t('itemSalesColSold')}
                          <ArrowUpDown size={12} className={itemSalesSort === 'quantity' ? 'text-brand' : 'opacity-50'} />
                        </button>
                      </th>
                      <th className="px-4 py-2.5 text-end hidden sm:table-cell">{t('itemSalesColOrders')}</th>
                      <th className="px-4 py-2.5 text-end">
                        <button
                          type="button"
                          onClick={() => toggleItemSalesSort('revenue')}
                          className="inline-flex items-center gap-1 hover:text-foreground cursor-pointer"
                        >
                          {t('itemSalesColRevenue')}
                          <ArrowUpDown size={12} className={itemSalesSort === 'revenue' ? 'text-brand' : 'opacity-50'} />
                        </button>
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-border">
                    {filteredItemSales.map((item, idx) => (
                      <tr key={String(item.product_id)} className="transition-colors hover:bg-muted/40">
                        <td className="px-4 py-2.5 text-xs text-muted-foreground font-mono">{idx + 1}</td>
                        <td className="px-4 py-2.5 min-w-0">
                          <div className="font-medium text-foreground truncate">{item.product_name}</div>
                          {(item.category_name || item.product_sku) && (
                            <div className="text-xs text-muted-foreground truncate">
                              {[item.category_name, item.product_sku].filter(Boolean).join(' · ')}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-2.5 text-end">
                          <span
                            className={`inline-flex items-center justify-center min-w-9 rounded-full px-2.5 py-0.5 text-xs font-bold font-mono ${
                              Number(item.total_quantity) > 0
                                ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                                : 'bg-muted text-muted-foreground'
                            }`}
                          >
                            {item.total_quantity}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-end text-muted-foreground font-mono hidden sm:table-cell">
                          {item.order_count}
                        </td>
                        <td className="px-4 py-2.5 text-end font-semibold text-foreground font-mono">
                          {fmtFinancial(Number(item.total_revenue))}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* Top Staff */}
            <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
              <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
                <div className="flex items-center gap-3">
                  <span className="flex size-9 items-center justify-center rounded-xl bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300">
                    <Trophy size={16} />
                  </span>
                  <h2 className="font-semibold text-foreground">{t('topStaff')}</h2>
                </div>
                <Link href="/staff" className="flex items-center gap-1 text-xs text-brand hover:text-brand-hover font-medium">
                  {t('viewAll')} <ArrowRight size={12} className="rtl-flip" />
                </Link>
              </div>
              {(insights?.topStaff.length ?? 0) === 0 ? (
                <div className="flex min-h-48 flex-col items-center justify-center px-6 py-10 text-center">
                  <span className="mb-3 flex size-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                    <Trophy size={23} />
                  </span>
                  <p className="text-sm font-medium text-foreground">{t('noSalesYet')}</p>
                </div>
              ) : (
                <div className="divide-y divide-border">
                  {insights!.topStaff.map((staff) => (
                    <div key={staff.user_id} className="flex items-center justify-between px-5 py-3">
                      <div className="min-w-0">
                        <span className="text-sm font-medium text-foreground">{staff.name}</span>
                        <p className="text-xs text-muted-foreground">{t('staffOrderCount', { orders: staff.orderCount })}</p>
                      </div>
                      <span className="text-sm font-semibold text-foreground shrink-0">
                        {fmt(Number(staff.revenue))}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Top Categories */}
            <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
              <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
                <div className="flex items-center gap-3">
                  <span className="flex size-9 items-center justify-center rounded-xl bg-violet-100 text-violet-700 dark:bg-violet-900/50 dark:text-violet-300">
                    <Tags size={16} />
                  </span>
                  <h2 className="font-semibold text-foreground">{t('topCategories')}</h2>
                </div>
                <Link href="/products" className="flex items-center gap-1 text-xs text-brand hover:text-brand-hover font-medium">
                  {t('viewAll')} <ArrowRight size={12} className="rtl-flip" />
                </Link>
              </div>
              {(insights?.topCategories.length ?? 0) === 0 ? (
                <div className="flex min-h-48 flex-col items-center justify-center px-6 py-10 text-center">
                  <span className="mb-3 flex size-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                    <Tags size={23} />
                  </span>
                  <p className="text-sm font-medium text-foreground">{t('noSalesYet')}</p>
                </div>
              ) : (
                <div className="divide-y divide-border">
                  {insights!.topCategories.map((category) => (
                    <div key={category.category_id ?? category.name} className="flex items-center justify-between px-5 py-3">
                      <div className="min-w-0">
                        <span className="text-sm font-medium text-foreground">{category.name}</span>
                        <p className="text-xs text-muted-foreground">{t('categoryQuantitySold', { quantity: category.quantity })}</p>
                      </div>
                      <span className="text-sm font-semibold text-foreground shrink-0">
                        {fmt(Number(category.revenue))}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

          {periodMode === 'month' && canViewFinancials && (
            <section className="mt-5 overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
              <div className="flex items-center justify-between gap-3 border-b border-border px-5 py-4">
                <div>
                  <h2 className="flex items-center gap-2 font-semibold text-foreground">
                    <span className="flex size-9 items-center justify-center rounded-xl bg-red-100 text-red-700 dark:bg-red-900/50 dark:text-red-300">
                      <RotateCcw size={16} />
                    </span>
                    {t('refundActivity')}
                  </h2>
                  <p className="text-xs text-muted-foreground mt-0.5">{t('refundActivityHint')}</p>
                </div>
                <span className="text-sm font-semibold text-red-600">{fmt(financialSummary?.refunded ?? 0)}</span>
              </div>
              {(financialSummary?.refunds.length ?? 0) === 0 ? (
                <p className="px-6 py-10 text-center text-sm text-muted-foreground">{t('noRefunds')}</p>
              ) : (
                <div className="divide-y divide-border">
                  {financialSummary!.refunds.map((refund) => (
                    <div key={refund.id} className="grid grid-cols-1 gap-2 px-5 py-3 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                          <span className="text-sm font-semibold text-foreground">
                            {t('refundReference', { bill: refund.bill_number, order: refund.order_number })}
                          </span>
                          <span className="text-xs text-muted-foreground">{refund.method}</span>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">
                          {t('refundApproved', { name: refund.approved_by_name })}
                          {' · '}
                          {t('refundedAt', { date: formatDateTime(refund.created_at) })}
                          {' · '}
                          {t('collectedAt', { date: formatDateTime(refund.paid_at) })}
                        </p>
                        {refund.reason && <p className="mt-1 text-xs text-muted-foreground truncate">{refund.reason}</p>}
                      </div>
                      <span className="text-base font-bold text-red-600 sm:text-end">{fmt(-Number(refund.amount))}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          <div className="mt-5 grid grid-cols-1 gap-5 lg:grid-cols-2">
            {/* Payment Methods */}
            <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
              <div className="flex items-center gap-3 border-b border-border px-5 py-4">
                <span className="flex size-9 items-center justify-center rounded-xl bg-sky-100 text-sky-700 dark:bg-sky-900/50 dark:text-sky-300">
                  <Wallet size={16} />
                </span>
                <h2 className="font-semibold text-foreground">{t('paymentMethods')}</h2>
              </div>
              <div className="p-5">
                {paymentMethods.length === 0 ? (
                  <div className="flex min-h-40 flex-col items-center justify-center text-center">
                    <span className="mb-3 flex size-12 items-center justify-center rounded-2xl bg-muted text-muted-foreground">
                      <Wallet size={23} />
                    </span>
                    <p className="text-sm font-medium text-foreground">{t('noPaymentsYet')}</p>
                  </div>
                ) : (
                  <div className="space-y-4">
                    {paymentMethods.map((pm) => {
                      const meta = PAYMENT_METHODS.find((m) => m.key === pm.method);
                      const Icon = meta?.icon ?? Wallet;
                      const label = meta ? tPos(BUILT_IN_PAYMENT_KEYS[meta.key]) : pm.method === 'wallet' ? tPos('methodWallet') : String(pm.method || tCommon('unknown'));
                      const percent = paymentMethodsTotal > 0
                        ? Math.max(0, Math.min(100, Math.round((Number(pm.total) / paymentMethodsTotal) * 100)))
                        : 0;
                      return (
                        <div key={pm.method ?? 'unknown'}>
                          <div className="mb-1.5 flex items-center justify-between gap-3">
                            <div className="flex min-w-0 items-center gap-2">
                              <Icon size={14} className="text-muted-foreground" />
                              <span className="truncate text-sm font-medium text-foreground">{label}</span>
                            </div>
                            <span className="shrink-0 text-sm font-semibold text-foreground">{fmt(Number(pm.total))}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted">
                              <div className="h-full rounded-full bg-brand transition-all" style={{ width: `${percent}%` }} />
                            </div>
                            <span className="shrink-0 text-xs text-muted-foreground">
                              {t('paymentMethodCount', { count: pm.count, percent })}
                            </span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

            {/* Business Patterns */}
            <div className="overflow-hidden rounded-2xl border border-border bg-card shadow-sm">
              <div className="border-b border-border px-5 py-4">
                <div className="flex items-center gap-3">
                  <span className="flex size-9 items-center justify-center rounded-xl bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-900/50 dark:text-fuchsia-300">
                    <BarChart3 size={16} />
                  </span>
                  <div>
                    <h2 className="font-semibold text-foreground">{t('businessPatterns')}</h2>
                    <p className="mt-0.5 text-xs text-muted-foreground">{t('businessPatternsHint', { days: insights?.windowDays ?? 30 })}</p>
                  </div>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-px bg-border lg:grid-cols-4">
                <div className="bg-card p-4">
                  <p className="text-xs text-muted-foreground">{t('busiestHour')}</p>
                  <p className="mt-2 text-lg font-bold text-foreground">
                    {insights?.busiestHour ? formatHourLabel(insights.busiestHour.hour, locale) : t('notEnoughData')}
                  </p>
                  {insights?.busiestHour && <p className="mt-1 text-xs text-muted-foreground">{t('ordersCount', { count: insights.busiestHour.orderCount })}</p>}
                </div>
                <div className="bg-card p-4">
                  <p className="text-xs text-muted-foreground">{t('idlestHour')}</p>
                  <p className="mt-2 text-lg font-bold text-foreground">
                    {insights?.idlestHour ? formatHourLabel(insights.idlestHour.hour, locale) : t('notEnoughData')}
                  </p>
                  {insights?.idlestHour && <p className="mt-1 text-xs text-muted-foreground">{t('ordersCount', { count: insights.idlestHour.orderCount })}</p>}
                </div>
                <div className="bg-card p-4">
                  <p className="text-xs text-muted-foreground">{t('busiestDay')}</p>
                  <p className="mt-2 text-lg font-bold text-foreground">
                    {insights?.busiestDayOfWeek ? formatWeekdayLabel(insights.busiestDayOfWeek.dayIndex, locale) : t('notEnoughData')}
                  </p>
                  {insights?.busiestDayOfWeek && <p className="mt-1 text-xs text-muted-foreground">{t('ordersCount', { count: insights.busiestDayOfWeek.orderCount })}</p>}
                </div>
                <div className="bg-card p-4">
                  <p className="text-xs text-muted-foreground">{t('idlestDay')}</p>
                  <p className="mt-2 text-lg font-bold text-foreground">
                    {insights?.idlestDayOfWeek ? formatWeekdayLabel(insights.idlestDayOfWeek.dayIndex, locale) : t('notEnoughData')}
                  </p>
                  {insights?.idlestDayOfWeek && <p className="mt-1 text-xs text-muted-foreground">{t('ordersCount', { count: insights.idlestDayOfWeek.orderCount })}</p>}
                </div>
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
