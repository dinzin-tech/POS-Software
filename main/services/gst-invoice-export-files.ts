import ExcelJS from 'exceljs';
import { toCsvRow } from '../lib/csv';
import {
  gstInvoiceSummaryMetricRows,
  type GstInvoiceExportDataset,
} from './gst-invoice-export';

export type GstInvoiceExportFormat = 'xlsx' | 'csv';
export type GstInvoiceExportCsvPart = 'invoices' | 'summary' | 'items' | 'invoice-items' | 'refunds';

export function gstInvoiceExportFilename(
  startDate: string,
  endDate: string,
  format: GstInvoiceExportFormat,
  part?: GstInvoiceExportCsvPart,
): string {
  const period = startDate === endDate ? startDate : `${startDate}-to-${endDate}`;
  if (format === 'xlsx') return `gst-invoices-${period}.xlsx`;
  const resolvedPart = part ?? 'invoices';
  return `gst-invoices-${period}-${resolvedPart}.csv`;
}

function moneyNumFmt(fractionDigits: number): string {
  const zeros = '0'.repeat(Math.max(0, fractionDigits));
  return fractionDigits > 0 ? `#,##0.${zeros}` : '#,##0';
}

export async function serializeGstInvoiceExportXlsx(
  dataset: GstInvoiceExportDataset,
  options: { fractionDigits: number },
): Promise<Buffer> {
  const workbook = new ExcelJS.Workbook();
  const moneyFmt = moneyNumFmt(options.fractionDigits);

  // 1. Summary sheet
  const summarySheet = workbook.addWorksheet('Summary');
  summarySheet.columns = [
    { header: 'metric', key: 'metric', width: 38 },
    { header: 'value', key: 'value', width: 38 },
  ];
  summarySheet.getRow(1).font = { bold: true };
  summarySheet.views = [{ state: 'frozen', ySplit: 1 }];

  for (const row of gstInvoiceSummaryMetricRows(dataset.summary)) {
    const entry = summarySheet.addRow({ metric: row.metric, value: row.value });
    if (typeof row.value === 'number' && !row.metric.endsWith('_count')) {
      entry.getCell('value').numFmt = moneyFmt;
    }
  }

  // 2. Invoices (All bills with invoice number & GST breakdown)
  const invoicesSheet = workbook.addWorksheet('Invoices');
  const invoiceCols: Array<{ header: string; key: string; width: number; isMoney?: boolean }> = [
    { header: 'invoice_number', key: 'invoice_number', width: 22 },
    { header: 'business_date', key: 'business_date', width: 14 },
    { header: 'invoice_datetime', key: 'invoice_datetime', width: 20 },
    { header: 'order_number', key: 'order_number', width: 20 },
    { header: 'order_type', key: 'order_type', width: 14 },
    { header: 'payment_status', key: 'payment_status', width: 16 },
    { header: 'payment_methods', key: 'payment_methods', width: 18 },
    { header: 'customer_name', key: 'customer_name', width: 22 },
    { header: 'customer_phone', key: 'customer_phone', width: 18 },
    { header: 'subtotal', key: 'subtotal', width: 14, isMoney: true },
    { header: 'discount_amount', key: 'discount_amount', width: 16, isMoney: true },
    { header: 'taxable_value', key: 'taxable_value', width: 16, isMoney: true },
    ...dataset.taxColumns.map((col) => ({
      header: col.header,
      key: col.key,
      width: 16,
      isMoney: true,
    })),
    { header: 'tax_total', key: 'tax_total', width: 14, isMoney: true },
    { header: 'service_charge', key: 'service_charge', width: 15, isMoney: true },
    { header: 'packaging_charge', key: 'packaging_charge', width: 16, isMoney: true },
    { header: 'delivery_charge', key: 'delivery_charge', width: 15, isMoney: true },
    { header: 'round_off', key: 'round_off', width: 12, isMoney: true },
    { header: 'invoice_total', key: 'invoice_total', width: 16, isMoney: true },
    { header: 'paid_amount', key: 'paid_amount', width: 15, isMoney: true },
    { header: 'refunded_amount', key: 'refunded_amount', width: 16, isMoney: true },
    { header: 'net_amount', key: 'net_amount', width: 15, isMoney: true },
  ];
  invoicesSheet.columns = invoiceCols.map(({ header, key, width }) => ({ header, key, width }));
  invoicesSheet.getRow(1).font = { bold: true };
  invoicesSheet.views = [{ state: 'frozen', ySplit: 1 }];

  const moneyInvoiceKeys = invoiceCols.filter((c) => c.isMoney).map((c) => c.key);
  for (const inv of dataset.invoices) {
    const rowData: Record<string, string | number> = {
      invoice_number: inv.invoice_number,
      business_date: inv.business_date,
      invoice_datetime: inv.invoice_datetime,
      order_number: inv.order_number,
      order_type: inv.order_type,
      payment_status: inv.payment_status,
      payment_methods: inv.payment_methods,
      customer_name: inv.customer_name,
      customer_phone: inv.customer_phone,
      subtotal: inv.subtotal,
      discount_amount: inv.discount_amount,
      taxable_value: inv.taxable_value,
      tax_total: inv.tax_total,
      service_charge: inv.service_charge,
      packaging_charge: inv.packaging_charge,
      delivery_charge: inv.delivery_charge,
      round_off: inv.round_off,
      invoice_total: inv.invoice_total,
      paid_amount: inv.paid_amount,
      refunded_amount: inv.refunded_amount,
      net_amount: inv.net_amount,
    };
    for (const col of dataset.taxColumns) {
      rowData[col.key] = inv.tax_by_column[col.key] ?? 0;
    }
    const entry = invoicesSheet.addRow(rowData);
    for (const key of moneyInvoiceKeys) {
      entry.getCell(key).numFmt = moneyFmt;
    }
  }

  // 3. Invoice Items sheet
  const invoiceItemsSheet = workbook.addWorksheet('Invoice Items');
  invoiceItemsSheet.columns = [
    { header: 'invoice_number', key: 'invoice_number', width: 22 },
    { header: 'business_date', key: 'business_date', width: 14 },
    { header: 'order_number', key: 'order_number', width: 20 },
    { header: 'product_id', key: 'product_id', width: 18 },
    { header: 'product_name', key: 'product_name', width: 32 },
    { header: 'product_sku', key: 'product_sku', width: 16 },
    { header: 'quantity', key: 'quantity', width: 12 },
    { header: 'unit_price', key: 'unit_price', width: 14 },
    { header: 'discount_amount', key: 'discount_amount', width: 16 },
    { header: 'net_sales', key: 'net_sales', width: 14 },
    { header: 'tax_amount', key: 'tax_amount', width: 14 },
    { header: 'line_total', key: 'line_total', width: 14 },
  ];
  invoiceItemsSheet.getRow(1).font = { bold: true };
  invoiceItemsSheet.views = [{ state: 'frozen', ySplit: 1 }];

  for (const item of dataset.invoiceItems) {
    const entry = invoiceItemsSheet.addRow(item);
    entry.getCell('quantity').numFmt = '#,##0.###';
    for (const col of ['unit_price', 'discount_amount', 'net_sales', 'tax_amount', 'line_total'] as const) {
      entry.getCell(col).numFmt = moneyFmt;
    }
  }

  // 4. Item Summary sheet
  const itemSummarySheet = workbook.addWorksheet('Item Summary');
  itemSummarySheet.columns = [
    { header: 'product_id', key: 'product_id', width: 18 },
    { header: 'product_name', key: 'product_name', width: 32 },
    { header: 'product_sku', key: 'product_sku', width: 16 },
    { header: 'quantity', key: 'quantity', width: 12 },
    { header: 'gross_item_sales', key: 'gross_item_sales', width: 18 },
    { header: 'item_discounts', key: 'item_discounts', width: 16 },
    { header: 'net_item_sales', key: 'net_item_sales', width: 16 },
    { header: 'tax_amount', key: 'tax_amount', width: 14 },
  ];
  itemSummarySheet.getRow(1).font = { bold: true };
  itemSummarySheet.views = [{ state: 'frozen', ySplit: 1 }];

  for (const item of dataset.itemSummary) {
    const entry = itemSummarySheet.addRow(item);
    entry.getCell('quantity').numFmt = '#,##0.###';
    for (const col of ['gross_item_sales', 'item_discounts', 'net_item_sales', 'tax_amount'] as const) {
      entry.getCell(col).numFmt = moneyFmt;
    }
  }

  // 5. Refunds sheet
  const refundsSheet = workbook.addWorksheet('Refunds');
  refundsSheet.columns = [
    { header: 'refund_id', key: 'refund_id', width: 12 },
    { header: 'business_date', key: 'business_date', width: 14 },
    { header: 'refund_datetime', key: 'refund_datetime', width: 20 },
    { header: 'invoice_number', key: 'invoice_number', width: 22 },
    { header: 'order_number', key: 'order_number', width: 20 },
    { header: 'method', key: 'method', width: 14 },
    { header: 'amount', key: 'amount', width: 14 },
    { header: 'reason', key: 'reason', width: 28 },
    { header: 'approved_by', key: 'approved_by', width: 20 },
  ];
  refundsSheet.getRow(1).font = { bold: true };
  refundsSheet.views = [{ state: 'frozen', ySplit: 1 }];

  for (const refund of dataset.refunds) {
    const entry = refundsSheet.addRow(refund);
    entry.getCell('amount').numFmt = moneyFmt;
  }

  const buffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(buffer);
}

export function serializeGstInvoiceExportCsv(
  dataset: GstInvoiceExportDataset,
  part: GstInvoiceExportCsvPart = 'invoices',
): string {
  const lines: string[] = [];

  if (part === 'summary') {
    lines.push(toCsvRow(['metric', 'value']));
    for (const row of gstInvoiceSummaryMetricRows(dataset.summary)) {
      lines.push(toCsvRow([row.metric, row.value]));
    }
    return lines.join('\n') + '\n';
  }

  if (part === 'items') {
    lines.push(toCsvRow([
      'product_id',
      'product_name',
      'product_sku',
      'quantity',
      'gross_item_sales',
      'item_discounts',
      'net_item_sales',
      'tax_amount',
    ]));
    for (const item of dataset.itemSummary) {
      lines.push(toCsvRow([
        item.product_id,
        item.product_name,
        item.product_sku,
        item.quantity,
        item.gross_item_sales,
        item.item_discounts,
        item.net_item_sales,
        item.tax_amount,
      ]));
    }
    return lines.join('\n') + '\n';
  }

  if (part === 'invoice-items') {
    lines.push(toCsvRow([
      'invoice_number',
      'business_date',
      'order_number',
      'product_id',
      'product_name',
      'product_sku',
      'quantity',
      'unit_price',
      'discount_amount',
      'net_sales',
      'tax_amount',
      'line_total',
    ]));
    for (const item of dataset.invoiceItems) {
      lines.push(toCsvRow([
        item.invoice_number,
        item.business_date,
        item.order_number,
        item.product_id,
        item.product_name,
        item.product_sku,
        item.quantity,
        item.unit_price,
        item.discount_amount,
        item.net_sales,
        item.tax_amount,
        item.line_total,
      ]));
    }
    return lines.join('\n') + '\n';
  }

  if (part === 'refunds') {
    lines.push(toCsvRow([
      'refund_id',
      'business_date',
      'refund_datetime',
      'invoice_number',
      'order_number',
      'method',
      'amount',
      'reason',
      'approved_by',
    ]));
    for (const refund of dataset.refunds) {
      lines.push(toCsvRow([
        refund.refund_id,
        refund.business_date,
        refund.refund_datetime,
        refund.invoice_number,
        refund.order_number,
        refund.method,
        refund.amount,
        refund.reason,
        refund.approved_by,
      ]));
    }
    return lines.join('\n') + '\n';
  }

  // Default: 'invoices' register (every bill with invoice number, GST breakdown, and totals).
  lines.push(toCsvRow([
    'invoice_number',
    'business_date',
    'invoice_datetime',
    'order_number',
    'order_type',
    'payment_status',
    'payment_methods',
    'customer_name',
    'customer_phone',
    'subtotal',
    'discount_amount',
    'taxable_value',
    ...dataset.taxColumns.map((col) => col.header),
    'tax_total',
    'service_charge',
    'packaging_charge',
    'delivery_charge',
    'round_off',
    'invoice_total',
    'paid_amount',
    'refunded_amount',
    'net_amount',
  ]));

  for (const inv of dataset.invoices) {
    lines.push(toCsvRow([
      inv.invoice_number,
      inv.business_date,
      inv.invoice_datetime,
      inv.order_number,
      inv.order_type,
      inv.payment_status,
      inv.payment_methods,
      inv.customer_name,
      inv.customer_phone,
      inv.subtotal,
      inv.discount_amount,
      inv.taxable_value,
      ...dataset.taxColumns.map((col) => inv.tax_by_column[col.key] ?? 0),
      inv.tax_total,
      inv.service_charge,
      inv.packaging_charge,
      inv.delivery_charge,
      inv.round_off,
      inv.invoice_total,
      inv.paid_amount,
      inv.refunded_amount,
      inv.net_amount,
    ]));
  }

  return lines.join('\n') + '\n';
}
