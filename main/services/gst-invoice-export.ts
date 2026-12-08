import type { Database } from 'better-sqlite3';
import Decimal from 'decimal.js';
import {
  dayBoundsInTimezone,
  getDatabase,
  getSettingValue,
  localDateInTimezone,
  parseDbTimestamp,
  tenantBusinessDayStartTime,
} from '../db';
import { getCurrencyMinorUnitFactor, resolveRegionalSnapshot } from '../countries';
import { getTenantCurrency } from './refund';
import { aggregateTaxComponents, type DisplayTaxComponent } from './tax-components';
import { getOrdersWithItemsForBills } from '../routes/bills';
import { paymentMethodBreakdown } from '../routes/cash-closures';
import { isTerminalItemStatus } from '../../shared/order-item-status';
import { dailySalesPaymentMetricKey } from './daily-sales-export';

export interface GstTaxColumn {
  key: string;
  header: string;
  title: string;
  rate: number | null;
}

export interface GstInvoiceRow {
  bill_id: number;
  invoice_number: string;
  business_date: string;
  invoice_datetime: string;
  order_number: string;
  order_type: string;
  payment_status: string;
  payment_methods: string;
  customer_name: string;
  customer_phone: string;
  subtotal: number;
  discount_amount: number;
  taxable_value: number;
  service_charge: number;
  packaging_charge: number;
  delivery_charge: number;
  round_off: number;
  tax_total: number;
  tax_by_column: Record<string, number>;
  invoice_total: number;
  paid_amount: number;
  refunded_amount: number;
  net_amount: number;
}

export interface GstInvoiceLineItemRow {
  invoice_number: string;
  business_date: string;
  order_number: string;
  product_id: string;
  product_name: string;
  product_sku: string;
  quantity: number;
  unit_price: number;
  discount_amount: number;
  net_sales: number;
  tax_amount: number;
  line_total: number;
}

export interface GstItemSummaryRow {
  product_id: string;
  product_name: string;
  product_sku: string;
  quantity: number;
  gross_item_sales: number;
  item_discounts: number;
  net_item_sales: number;
  tax_amount: number;
}

export interface GstRefundRow {
  refund_id: number;
  refund_datetime: string;
  business_date: string;
  invoice_number: string;
  order_number: string;
  method: string;
  amount: number;
  reason: string;
  approved_by: string;
}

export interface GstInvoiceExportSummary {
  store_name: string;
  tax_registration_number: string;
  state_code: string;
  business_address: string;
  start_date: string;
  end_date: string;
  timezone: string;
  business_day_start: string;
  currency: string;
  include_unpaid: boolean;
  invoice_count: number;
  order_count: number;
  subtotal_total: number;
  discount_total: number;
  taxable_value_total: number;
  tax_total: number;
  tax_components: DisplayTaxComponent[];
  service_charge_total: number;
  packaging_charge_total: number;
  delivery_charge_total: number;
  round_off_total: number;
  invoice_total: number;
  paid_total: number;
  refunds_issued: number;
  net_collected: number;
  payment_methods: Array<{ method: string; total: number }>;
}

export interface GstInvoiceExportDataset {
  summary: GstInvoiceExportSummary;
  taxColumns: GstTaxColumn[];
  invoices: GstInvoiceRow[];
  invoiceItems: GstInvoiceLineItemRow[];
  itemSummary: GstItemSummaryRow[];
  refunds: GstRefundRow[];
}

function resolveExportTimezone(db: Database): string {
  const row = db.prepare(`SELECT key, value FROM settings WHERE key IN ('country', 'currency', 'timezone')`).all() as Array<{
    key: string;
    value: string | null;
  }>;
  const map = new Map(row.map((r) => [r.key, r.value ?? undefined]));
  return resolveRegionalSnapshot({
    country: map.get('country') ?? getSettingValue('country') ?? undefined,
    currency: map.get('currency') ?? getSettingValue('currency') ?? undefined,
    timezone: map.get('timezone') ?? getSettingValue('timezone') ?? undefined,
  }).timezone;
}

function readSetting(db: Database, key: string): string {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string | null } | undefined;
  return String(row?.value ?? '');
}

function parseJsonSafe(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function extractPaymentMethods(paymentDetails: unknown): string {
  const parsed = parseJsonSafe(paymentDetails);
  const entries = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : [];
  const methods: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const raw = String((entry as Record<string, unknown>).method ?? '').trim();
    if (raw && !seen.has(raw)) {
      seen.add(raw);
      methods.push(raw);
    }
  }
  return methods.join(', ');
}

function taxColumnKey(component: DisplayTaxComponent): string {
  const slug = component.title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '') || 'tax';
  return component.rate != null ? `tax_${slug}_${component.rate}` : `tax_${slug}`;
}

function taxColumnHeader(component: DisplayTaxComponent): string {
  return component.rate != null ? `${component.title} (${component.rate}%)` : component.title;
}

function formatLocalDateTime(ts: string | null | undefined, timeZone: string): string {
  if (!ts) return '';
  const parsed = parseDbTimestamp(ts);
  if (Number.isNaN(parsed.getTime())) return String(ts);
  // Format as YYYY-MM-DD HH:mm:ss in tenant local timezone for auditor readability.
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(parsed);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

function extractSnapshotTaxableBase(snapshotValue: unknown): number | null {
  const parsed = parseJsonSafe(snapshotValue);
  if (!parsed) return null;
  const snapshots = Array.isArray(parsed) ? parsed : [parsed];
  let found = false;
  let total = new Decimal(0);
  for (const snap of snapshots) {
    if (!snap || typeof snap !== 'object') continue;
    const lines = (snap as Record<string, unknown>).lines;
    if (!Array.isArray(lines)) continue;
    for (const line of lines) {
      if (!line || typeof line !== 'object') continue;
      const base = (line as Record<string, unknown>).taxableBase;
      if (typeof base === 'string' || typeof base === 'number') {
        try {
          const d = new Decimal(base);
          if (d.isFinite()) {
            total = total.plus(d);
            found = true;
          }
        } catch {
          // ignore malformed line
        }
      }
    }
  }
  return found ? total.toNumber() : null;
}

function roundNum(value: Decimal): number {
  return Number(value.toDecimalPlaces(4, Decimal.ROUND_HALF_UP).toFixed(4));
}

function safeDecimal(value: unknown): Decimal {
  if (value instanceof Decimal) return value.isFinite() ? value : new Decimal(0);
  if (value === null || value === undefined || value === '') return new Decimal(0);
  try {
    const d = new Decimal(value as Decimal.Value);
    return d.isFinite() ? d : new Decimal(0);
  } catch {
    return new Decimal(0);
  }
}

interface BillExportQueryRow {
  id: number;
  bill_number: string | null;
  order_id: number | null;
  subtotal: number | null;
  tax_amount: number | null;
  tax_breakdown: unknown;
  tax_snapshot: unknown;
  discount_amount: number | null;
  service_charge: number | null;
  packaging_charge: number | null;
  delivery_charge: number | null;
  round_off: number | null;
  total: number | null;
  paid_amount: number | null;
  payment_status: string | null;
  payment_details: unknown;
  paid_at: string | null;
  created_at: string | null;
  order_number: string | null;
  order_type: string | null;
  order_status: string | null;
  customer_name: string | null;
  customer_phone: string | null;
}

interface ProjectedBillOrderItem {
  product_id?: string | number | null;
  product_name?: string | null;
  product_sku?: string | null;
  quantity?: number | null;
  unit_price?: number | null;
  discount_amount?: number | null;
  subtotal?: number | null;
  tax_amount?: number | null;
  total?: number | null;
  status?: string | null;
}

export function buildGstInvoiceExportDataset(
  options: { startDate: string; endDate: string; includeUnpaid?: boolean },
  db: Database = getDatabase(),
): GstInvoiceExportDataset {
  const { startDate, endDate, includeUnpaid = false } = options;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate) || !/^\d{4}-\d{2}-\d{2}$/.test(endDate) || startDate > endDate) {
    const err = new Error('start_date must be on or before end_date (YYYY-MM-DD)') as Error & { statusCode?: number };
    err.statusCode = 400;
    throw err;
  }

  const timezone = resolveExportTimezone(db);
  const businessDayStart = tenantBusinessDayStartTime(db);
  const [windowStart] = dayBoundsInTimezone(startDate, timezone, businessDayStart);
  const [, windowEnd] = dayBoundsInTimezone(endDate, timezone, businessDayStart);
  const currency = getTenantCurrency(db);
  const minorFactor = getCurrencyMinorUnitFactor(currency);

  const timeColumnSql = includeUnpaid
    ? `COALESCE(NULLIF(b.paid_at, ''), b.created_at)`
    : `b.paid_at`;

  const bills = db.prepare(`
    SELECT
      b.*,
      o.order_number AS order_number,
      o.type AS order_type,
      o.status AS order_status,
      COALESCE(c.name, '') AS customer_name,
      COALESCE(c.phone, '') AS customer_phone
    FROM bills b
    LEFT JOIN orders o ON o.id = b.order_id
    LEFT JOIN customers c ON c.id = COALESCE(b.customer_id, o.customer_id)
    WHERE ${timeColumnSql} >= ? AND ${timeColumnSql} < ?
      AND (o.status IS NULL OR o.status != 'cancelled')
    ORDER BY ${timeColumnSql} ASC, b.id ASC
  `).all(windowStart, windowEnd) as BillExportQueryRow[];

  const ordersByBill = getOrdersWithItemsForBills(db, bills);

  // Sum total refunded amount per bill (all refunds tied to each exported bill).
  const billIds = bills.map((b) => Number(b.id));
  const refundedByBill = new Map<number, number>();
  if (billIds.length > 0) {
    const chunkSize = 500;
    for (let i = 0; i < billIds.length; i += chunkSize) {
      const chunk = billIds.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db.prepare(`
        SELECT bill_id, COALESCE(SUM(CAST(amount_cents AS REAL)) / ?, 0) AS refunded_amount
        FROM refunds
        WHERE bill_id IN (${placeholders})
        GROUP BY bill_id
      `).all(minorFactor, ...chunk) as Array<{ bill_id: number; refunded_amount: number }>;
      for (const r of rows) {
        refundedByBill.set(Number(r.bill_id), Number(r.refunded_amount || 0));
      }
    }
  }

  // Period refunds (attributed by refunds.created_at, matching daily-sales-export & Z-report).
  const periodRefundRows = db.prepare(`
    SELECT
      r.id AS refund_id,
      r.created_at AS created_at,
      b.bill_number AS invoice_number,
      COALESCE(o.order_number, '') AS order_number,
      r.method AS method,
      CAST(r.amount_cents AS REAL) / ? AS amount,
      COALESCE(r.reason, '') AS reason,
      COALESCE(u.name, r.approved_by) AS approved_by
    FROM refunds r
    JOIN bills b ON b.id = r.bill_id
    LEFT JOIN orders o ON o.id = b.order_id
    LEFT JOIN users u ON u.id = r.approved_by
    WHERE r.created_at >= ? AND r.created_at < ?
    ORDER BY r.created_at ASC, r.id ASC
  `).all(minorFactor, windowStart, windowEnd) as Array<{
    refund_id: number;
    created_at: string;
    invoice_number: string;
    order_number: string;
    method: string;
    amount: number;
    reason: string;
    approved_by: string;
  }>;

  const refunds: GstRefundRow[] = periodRefundRows.map((r) => {
    const parsed = parseDbTimestamp(r.created_at);
    return {
      refund_id: Number(r.refund_id),
      refund_datetime: formatLocalDateTime(r.created_at, timezone),
      business_date: Number.isNaN(parsed.getTime()) ? '' : localDateInTimezone(parsed, timezone, businessDayStart),
      invoice_number: String(r.invoice_number),
      order_number: String(r.order_number),
      method: String(r.method),
      amount: Number(r.amount || 0),
      reason: String(r.reason || ''),
      approved_by: String(r.approved_by || ''),
    };
  });

  // Discover all tax components across exported bills to form stable tax columns.
  const allTaxDocuments = bills.map((bill) => ({
    tax_amount: bill.tax_amount,
    tax_snapshot: bill.tax_snapshot,
    tax_breakdown: bill.tax_breakdown,
    items: ordersByBill.get(Number(bill.id))?.items || [],
  }));
  const periodTaxComponents = aggregateTaxComponents(allTaxDocuments);
  const taxColumnMap = new Map<string, GstTaxColumn>();
  for (const component of periodTaxComponents) {
    const key = taxColumnKey(component);
    if (!taxColumnMap.has(key)) {
      taxColumnMap.set(key, {
        key,
        header: taxColumnHeader(component),
        title: component.title,
        rate: component.rate,
      });
    }
  }
  const taxColumns = Array.from(taxColumnMap.values());

  const invoices: GstInvoiceRow[] = [];
  const invoiceItems: GstInvoiceLineItemRow[] = [];
  const itemSummaryMap = new Map<string, {
    product_id: string;
    product_name: string;
    product_sku: string;
    quantity: Decimal;
    gross_item_sales: Decimal;
    item_discounts: Decimal;
    net_item_sales: Decimal;
    tax_amount: Decimal;
  }>();

  const orderIds = new Set<number>();
  let subtotalTotal = new Decimal(0);
  let discountTotal = new Decimal(0);
  let taxableValueTotal = new Decimal(0);
  let taxTotal = new Decimal(0);
  let serviceChargeTotal = new Decimal(0);
  let packagingChargeTotal = new Decimal(0);
  let deliveryChargeTotal = new Decimal(0);
  let roundOffTotal = new Decimal(0);
  let invoiceTotalSum = new Decimal(0);
  let paidTotal = new Decimal(0);

  for (const bill of bills) {
    const billId = Number(bill.id);
    if (bill.order_id != null) orderIds.add(Number(bill.order_id));

    const ts = (bill.paid_at || bill.created_at) as string;
    const parsedTs = parseDbTimestamp(ts);
    const businessDate = Number.isNaN(parsedTs.getTime()) ? '' : localDateInTimezone(parsedTs, timezone, businessDayStart);
    const invoiceDatetime = formatLocalDateTime(ts, timezone);

    const orderItems = (ordersByBill.get(billId)?.items || []) as ProjectedBillOrderItem[];
    const billTaxDoc = {
      tax_amount: bill.tax_amount,
      tax_snapshot: bill.tax_snapshot,
      tax_breakdown: bill.tax_breakdown,
      items: orderItems,
    };
    const billTaxComponents = aggregateTaxComponents([billTaxDoc]);
    const taxByColumn: Record<string, number> = {};
    for (const col of taxColumns) {
      taxByColumn[col.key] = 0;
    }
    let billComponentTaxSum = new Decimal(0);
    for (const comp of billTaxComponents) {
      const key = taxColumnKey(comp);
      if (taxByColumn[key] === undefined) {
        taxByColumn[key] = 0;
        taxColumns.push({
          key,
          header: taxColumnHeader(comp),
          title: comp.title,
          rate: comp.rate,
        });
      }
      taxByColumn[key] = roundNum(new Decimal(taxByColumn[key]).plus(comp.amount));
      billComponentTaxSum = billComponentTaxSum.plus(comp.amount);
    }

    const subtotal = safeDecimal(bill.subtotal);
    const billDiscount = safeDecimal(bill.discount_amount);
    const serviceCharge = safeDecimal(bill.service_charge);
    const packagingCharge = safeDecimal(bill.packaging_charge);
    const deliveryCharge = safeDecimal(bill.delivery_charge);
    const roundOff = safeDecimal(bill.round_off);
    const invoiceTotal = safeDecimal(bill.total);
    const paidAmount = safeDecimal(bill.paid_amount);
    const refundedAmount = safeDecimal(refundedByBill.get(billId) || 0);
    const netAmount = paidAmount.minus(refundedAmount);

    const billTaxAmount = billTaxComponents.length > 0
      ? billComponentTaxSum
      : safeDecimal(bill.tax_amount);

    const snapshotTaxable = extractSnapshotTaxableBase(bill.tax_snapshot);
    const taxableValue = snapshotTaxable !== null
      ? new Decimal(snapshotTaxable)
      : Decimal.max(0, invoiceTotal.minus(roundOff).minus(billTaxAmount));

    invoices.push({
      bill_id: billId,
      invoice_number: String(bill.bill_number || ''),
      business_date: businessDate,
      invoice_datetime: invoiceDatetime,
      order_number: String(bill.order_number || ''),
      order_type: String(bill.order_type || ''),
      payment_status: String(bill.payment_status || ''),
      payment_methods: extractPaymentMethods(bill.payment_details),
      customer_name: String(bill.customer_name || ''),
      customer_phone: String(bill.customer_phone || ''),
      subtotal: roundNum(subtotal),
      discount_amount: roundNum(billDiscount),
      taxable_value: roundNum(taxableValue),
      service_charge: roundNum(serviceCharge),
      packaging_charge: roundNum(packagingCharge),
      delivery_charge: roundNum(deliveryCharge),
      round_off: roundNum(roundOff),
      tax_total: roundNum(billTaxAmount),
      tax_by_column: taxByColumn,
      invoice_total: roundNum(invoiceTotal),
      paid_amount: roundNum(paidAmount),
      refunded_amount: roundNum(refundedAmount),
      net_amount: roundNum(netAmount),
    });

    subtotalTotal = subtotalTotal.plus(subtotal);
    discountTotal = discountTotal.plus(billDiscount);
    taxableValueTotal = taxableValueTotal.plus(taxableValue);
    taxTotal = taxTotal.plus(billTaxAmount);
    serviceChargeTotal = serviceChargeTotal.plus(serviceCharge);
    packagingChargeTotal = packagingChargeTotal.plus(packagingCharge);
    deliveryChargeTotal = deliveryChargeTotal.plus(deliveryCharge);
    roundOffTotal = roundOffTotal.plus(roundOff);
    invoiceTotalSum = invoiceTotalSum.plus(invoiceTotal);
    paidTotal = paidTotal.plus(paidAmount);

    for (const item of orderItems) {
      if (isTerminalItemStatus(item.status)) continue;
      const qty = safeDecimal(item.quantity);
      const unitPrice = safeDecimal(item.unit_price);
      const itemDisc = safeDecimal(item.discount_amount);
      const netSales = safeDecimal(item.subtotal);
      const grossSales = netSales.plus(itemDisc);
      const itemTax = safeDecimal(item.tax_amount);
      const lineTotal = item.total != null ? safeDecimal(item.total) : netSales.plus(itemTax);

      invoiceItems.push({
        invoice_number: String(bill.bill_number || ''),
        business_date: businessDate,
        order_number: String(bill.order_number || ''),
        product_id: String(item.product_id || ''),
        product_name: String(item.product_name || ''),
        product_sku: String(item.product_sku || ''),
        quantity: roundNum(qty),
        unit_price: roundNum(unitPrice),
        discount_amount: roundNum(itemDisc),
        net_sales: roundNum(netSales),
        tax_amount: roundNum(itemTax),
        line_total: roundNum(lineTotal),
      });

      const key = `${item.product_id || ''}::${item.product_name || ''}::${item.product_sku || ''}`;
      const existing = itemSummaryMap.get(key);
      if (existing) {
        existing.quantity = existing.quantity.plus(qty);
        existing.gross_item_sales = existing.gross_item_sales.plus(grossSales);
        existing.item_discounts = existing.item_discounts.plus(itemDisc);
        existing.net_item_sales = existing.net_item_sales.plus(netSales);
        existing.tax_amount = existing.tax_amount.plus(itemTax);
      } else {
        itemSummaryMap.set(key, {
          product_id: String(item.product_id || ''),
          product_name: String(item.product_name || ''),
          product_sku: String(item.product_sku || ''),
          quantity: qty,
          gross_item_sales: grossSales,
          item_discounts: itemDisc,
          net_item_sales: netSales,
          tax_amount: itemTax,
        });
      }
    }
  }

  const itemSummary: GstItemSummaryRow[] = Array.from(itemSummaryMap.values())
    .map((entry) => ({
      product_id: entry.product_id,
      product_name: entry.product_name,
      product_sku: entry.product_sku,
      quantity: roundNum(entry.quantity),
      gross_item_sales: roundNum(entry.gross_item_sales),
      item_discounts: roundNum(entry.item_discounts),
      net_item_sales: roundNum(entry.net_item_sales),
      tax_amount: roundNum(entry.tax_amount),
    }))
    .sort((a, b) => b.net_item_sales - a.net_item_sales || a.product_name.localeCompare(b.product_name));

  const refundsIssued = refunds.reduce((sum, r) => sum.plus(r.amount), new Decimal(0));
  const paymentMethods = paymentMethodBreakdown(db, {
    startDate,
    endDate,
    paidOnly: true,
    attributeRefundsToBillDate: false,
    keyByPaidAt: true,
  }).map((row) => ({
    method: String(row.method || 'unknown'),
    total: Number(row.total || 0),
  }));

  return {
    summary: {
      store_name: readSetting(db, 'restaurant_name'),
      tax_registration_number: readSetting(db, 'tax_registration_number'),
      state_code: readSetting(db, 'state_code'),
      business_address: readSetting(db, 'business_address'),
      start_date: startDate,
      end_date: endDate,
      timezone,
      business_day_start: businessDayStart,
      currency,
      include_unpaid: includeUnpaid,
      invoice_count: invoices.length,
      order_count: orderIds.size,
      subtotal_total: roundNum(subtotalTotal),
      discount_total: roundNum(discountTotal),
      taxable_value_total: roundNum(taxableValueTotal),
      tax_total: roundNum(taxTotal),
      tax_components: periodTaxComponents,
      service_charge_total: roundNum(serviceChargeTotal),
      packaging_charge_total: roundNum(packagingChargeTotal),
      delivery_charge_total: roundNum(deliveryChargeTotal),
      round_off_total: roundNum(roundOffTotal),
      invoice_total: roundNum(invoiceTotalSum),
      paid_total: roundNum(paidTotal),
      refunds_issued: roundNum(refundsIssued),
      net_collected: roundNum(paidTotal.minus(refundsIssued)),
      payment_methods: paymentMethods,
    },
    taxColumns,
    invoices,
    invoiceItems,
    itemSummary,
    refunds,
  };
}

export function gstInvoiceSummaryMetricRows(
  summary: GstInvoiceExportSummary,
): Array<{ metric: string; value: string | number }> {
  const rows: Array<{ metric: string; value: string | number }> = [
    { metric: 'store_name', value: summary.store_name },
    { metric: 'tax_registration_number', value: summary.tax_registration_number },
    { metric: 'state_code', value: summary.state_code },
    { metric: 'business_address', value: summary.business_address },
    { metric: 'start_date', value: summary.start_date },
    { metric: 'end_date', value: summary.end_date },
    { metric: 'timezone', value: summary.timezone },
    { metric: 'business_day_start', value: summary.business_day_start },
    { metric: 'currency', value: summary.currency },
    { metric: 'include_unpaid', value: summary.include_unpaid ? 'true' : 'false' },
    { metric: 'invoice_count', value: summary.invoice_count },
    { metric: 'order_count', value: summary.order_count },
    { metric: 'subtotal_total', value: summary.subtotal_total },
    { metric: 'discount_total', value: summary.discount_total },
    { metric: 'taxable_value_total', value: summary.taxable_value_total },
    { metric: 'tax_total', value: summary.tax_total },
  ];

  for (const comp of summary.tax_components) {
    rows.push({
      metric: `tax_component_${taxColumnKey(comp)} (${taxColumnHeader(comp)})`,
      value: comp.amount,
    });
  }

  rows.push(
    { metric: 'service_charge_total', value: summary.service_charge_total },
    { metric: 'packaging_charge_total', value: summary.packaging_charge_total },
    { metric: 'delivery_charge_total', value: summary.delivery_charge_total },
    { metric: 'round_off_total', value: summary.round_off_total },
    { metric: 'invoice_total', value: summary.invoice_total },
    { metric: 'paid_total', value: summary.paid_total },
    { metric: 'refunds_issued', value: summary.refunds_issued },
    { metric: 'net_collected', value: summary.net_collected },
  );

  for (const payment of summary.payment_methods) {
    rows.push({
      metric: `payment_${dailySalesPaymentMetricKey(payment.method)}`,
      value: payment.total,
    });
  }

  return rows;
}
