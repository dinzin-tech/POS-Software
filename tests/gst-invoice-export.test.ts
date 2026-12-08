/**
 * Owner-only GST / Auditor invoice register & full sales export — GET /api/reports/gst-invoices/export.
 *
 * Covers:
 *  - Role gating: unauthenticated 401, manager 403, owner 200.
 *  - Validation: bad format / dates / range / part → 400.
 *  - Multi-month historical range (e.g. 2 months of past invoices) with invoice_number,
 *    taxable_value, CGST/SGST component columns, invoice_total, paid/refunded/net amounts.
 *  - Cancelled orders excluded; unpaid bills excluded unless include_unpaid=true.
 *  - XLSX workbook has Summary, Invoices, Invoice Items, Item Summary, Refunds sheets.
 *  - CSV output neutralizes formula triggers (CWE-1236) and supports all parts.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/gst-invoice-export.test.ts
 */

const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-gst-invoice-export-'));

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb,
  createApp,
  startServer,
  seedOwnerUser,
  seedManagerUser,
  seedCategory,
  seedProduct,
  assertOrThrow,
  assertEqualOrThrow,
  assertIncludesOrThrow,
  getResults,
  closeDatabase,
} = require('./helpers/test-setup');
const { reportRoutes } = require('../main/routes/reports');
const ExcelJS = require('exceljs');

function dbTimestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').replace(/\..*$/, '');
}

async function main() {
  console.log('Integration Test: GST / Auditor invoice export (xlsx + csv)');
  console.log('='.repeat(64));

  const db = initTestDb();
  const { authHeader } = seedOwnerUser(db);
  const manager = seedManagerUser(db);
  seedCategory(db, 'cat-gst', 'GST Menu');
  seedProduct(db, 'prod-gst-1', 'cat-gst', 'Crispy Bucket', 200);
  seedProduct(db, 'prod-gst-2', 'cat-gst', 'Cold Coffee', 100);

  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('restaurant_name', 'Five Star Cafe', datetime('now')) ON CONFLICT(key) DO UPDATE SET value='Five Star Cafe'`).run();
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('tax_registration_number', '29ABCDE1234F1Z5', datetime('now')) ON CONFLICT(key) DO UPDATE SET value='29ABCDE1234F1Z5'`).run();
  db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('state_code', 'KA', datetime('now')) ON CONFLICT(key) DO UPDATE SET value='KA'`).run();

  // Seed customer with formula-trigger name to verify CSV injection neutralization.
  db.prepare(`
    INSERT INTO customers (id, name, phone, created_at, updated_at)
    VALUES ('cust-gst-1', '=SUM(1+1)', '+919800000001', datetime('now'), datetime('now'))
  `).run();

  // Two bills separated by ~60 days (2 months history) + 1 unpaid + 1 cancelled
  const dateMonthAgo2 = '2026-07-10';
  const dateRecent = '2026-09-05';
  const paidAtOld = dbTimestamp(new Date(`${dateMonthAgo2}T10:00:00Z`));
  const paidAtRecent = dbTimestamp(new Date(`${dateRecent}T12:00:00Z`));

  const gstSnapshot = (base: number, cgst: number, sgst: number) => JSON.stringify({
    lines: [{
      lineId: 'line-1',
      taxBehavior: 'exclusive',
      taxableBase: String(base),
      taxAmount: String(cgst + sgst),
      components: [
        { ruleId: 'cgst', label: 'CGST', rate: '2.5', amount: String(cgst) },
        { ruleId: 'sgst', label: 'SGST', rate: '2.5', amount: String(sgst) },
      ],
    }],
  });

  function seedBill(opts: {
    billNumber: string;
    orderNumber: string;
    paidAt: string | null;
    createdAt: string;
    subtotal: number;
    taxAmount: number;
    total: number;
    paidAmount: number;
    paymentStatus: string;
    orderStatus?: string;
    method?: string;
    customerId?: string | null;
    snapshot?: string | null;
  }): number {
    const orderInfo = db.prepare(`
      INSERT INTO orders (order_number, user_id, customer_id, type, status, subtotal, tax_amount, total, created_at, updated_at)
      VALUES (?, 'owner-test-001', ?, 'dine_in', ?, ?, ?, ?, ?, ?)
    `).run(
      opts.orderNumber,
      opts.customerId ?? null,
      opts.orderStatus ?? 'completed',
      opts.subtotal,
      opts.taxAmount,
      opts.total,
      opts.createdAt,
      opts.createdAt,
    );
    const orderId = Number(orderInfo.lastInsertRowid);
    db.prepare(`
      INSERT INTO order_items (order_id, product_id, product_name, product_sku, quantity, unit_price, subtotal, tax_amount, total, status, created_at, updated_at)
      VALUES (?, 'prod-gst-1', 'Crispy Bucket', 'SKU-CB1', 1, ?, ?, ?, ?, 'completed', ?, ?)
    `).run(orderId, opts.subtotal, opts.subtotal, opts.taxAmount, opts.total, opts.createdAt, opts.createdAt);

    const paymentDetails = opts.method
      ? JSON.stringify([{ method: opts.method, amount: opts.paidAmount, timestamp: opts.paidAt || opts.createdAt }])
      : null;

    const billInfo = db.prepare(`
      INSERT INTO bills (bill_number, order_id, customer_id, subtotal, tax_amount, tax_snapshot, total, paid_amount, balance, payment_status, payment_details, paid_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      opts.billNumber,
      orderId,
      opts.customerId ?? null,
      opts.subtotal,
      opts.taxAmount,
      opts.snapshot ?? null,
      opts.total,
      opts.paidAmount,
      Math.max(0, opts.total - opts.paidAmount),
      opts.paymentStatus,
      paymentDetails,
      opts.paidAt,
      opts.createdAt,
      opts.createdAt,
    );
    return Number(billInfo.lastInsertRowid);
  }

  // Old invoice (2 months ago)
  const billOldId = seedBill({
    billNumber: 'INV-20260710-0001',
    orderNumber: 'ORD-GST-1',
    paidAt: paidAtOld,
    createdAt: paidAtOld,
    subtotal: 200,
    taxAmount: 10,
    total: 210,
    paidAmount: 210,
    paymentStatus: 'paid',
    method: 'cash',
    customerId: 'cust-gst-1',
    snapshot: gstSnapshot(200, 5, 5),
  });

  // Recent invoice with a partial refund
  const billRecentId = seedBill({
    billNumber: 'INV-20260905-0002',
    orderNumber: 'ORD-GST-2',
    paidAt: paidAtRecent,
    createdAt: paidAtRecent,
    subtotal: 400,
    taxAmount: 20,
    total: 420,
    paidAmount: 420,
    paymentStatus: 'partially_refunded',
    method: 'upi',
    snapshot: gstSnapshot(400, 10, 10),
  });

  db.prepare(`
    INSERT INTO refunds (bill_id, amount_cents, method, reason, approved_by, created_by, created_at)
    VALUES (?, 2000, 'cash', 'Drink spilled', 'owner-test-001', 'owner-test-001', ?)
  `).run(billRecentId, paidAtRecent);

  // Unpaid bill in range (should be excluded by default, included when include_unpaid=true)
  seedBill({
    billNumber: 'INV-20260905-UNPAID',
    orderNumber: 'ORD-GST-UNPAID',
    paidAt: null,
    createdAt: paidAtRecent,
    subtotal: 100,
    taxAmount: 5,
    total: 105,
    paidAmount: 0,
    paymentStatus: 'unpaid',
  });

  // Cancelled order's bill (always excluded)
  seedBill({
    billNumber: 'INV-20260905-CANCEL',
    orderNumber: 'ORD-GST-CANCEL',
    paidAt: paidAtRecent,
    createdAt: paidAtRecent,
    subtotal: 999,
    taxAmount: 50,
    total: 1049,
    paidAmount: 1049,
    paymentStatus: 'paid',
    orderStatus: 'cancelled',
    method: 'cash',
  });

  // Out-of-range old bill (before 2-month window)
  const tooOldTs = dbTimestamp(new Date('2026-06-01T10:00:00Z'));
  seedBill({
    billNumber: 'INV-20260601-OLD',
    orderNumber: 'ORD-GST-OLD',
    paidAt: tooOldTs,
    createdAt: tooOldTs,
    subtotal: 300,
    taxAmount: 15,
    total: 315,
    paidAmount: 315,
    paymentStatus: 'paid',
    method: 'cash',
  });
  void billOldId;

  const app = createApp({ '/api/reports': reportRoutes });
  const { server, baseUrl } = await startServer(app);

  try {
    // 1. Auth & Role gating
    const unauth = await fetch(`${baseUrl}/api/reports/gst-invoices/export?start_date=${dateMonthAgo2}&end_date=${dateRecent}&format=xlsx`);
    assertEqualOrThrow(unauth.status, 401, 'unauthenticated request gets 401');

    const mgrRes = await fetch(`${baseUrl}/api/reports/gst-invoices/export?start_date=${dateMonthAgo2}&end_date=${dateRecent}&format=xlsx`, {
      headers: manager.authHeader,
    });
    assertEqualOrThrow(mgrRes.status, 403, 'manager without export permission gets 403');

    // 2. Validation
    const badFormat = await fetch(`${baseUrl}/api/reports/gst-invoices/export?start_date=${dateMonthAgo2}&end_date=${dateRecent}&format=pdf`, {
      headers: authHeader,
    });
    assertEqualOrThrow(badFormat.status, 400, 'bad format returns 400');

    const badRange = await fetch(`${baseUrl}/api/reports/gst-invoices/export?start_date=${dateRecent}&end_date=${dateMonthAgo2}&format=xlsx`, {
      headers: authHeader,
    });
    assertEqualOrThrow(badRange.status, 400, 'start_date > end_date returns 400');

    const badDate = await fetch(`${baseUrl}/api/reports/gst-invoices/export?start_date=bad&end_date=${dateRecent}&format=xlsx`, {
      headers: authHeader,
    });
    assertEqualOrThrow(badDate.status, 400, 'malformed start_date returns 400');

    const badPart = await fetch(`${baseUrl}/api/reports/gst-invoices/export?start_date=${dateMonthAgo2}&end_date=${dateRecent}&format=csv&part=bogus`, {
      headers: authHeader,
    });
    assertEqualOrThrow(badPart.status, 400, 'invalid csv part returns 400');

    // 3. XLSX export across 2-month window
    const xlsxRes = await fetch(`${baseUrl}/api/reports/gst-invoices/export?start_date=${dateMonthAgo2}&end_date=${dateRecent}&format=xlsx`, {
      headers: authHeader,
    });
    assertEqualOrThrow(xlsxRes.status, 200, 'owner gets 200 for XLSX export');
    assertIncludesOrThrow(
      xlsxRes.headers.get('content-disposition') || '',
      `gst-invoices-${dateMonthAgo2}-to-${dateRecent}.xlsx`,
      'Content-Disposition carries period filename',
    );

    const buf = Buffer.from(await xlsxRes.arrayBuffer());
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const sheetNames = wb.worksheets.map((ws: any) => ws.name);
    assertEqualOrThrow(
      JSON.stringify(sheetNames),
      JSON.stringify(['Summary', 'Invoices', 'Invoice Items', 'Item Summary', 'Refunds']),
      'XLSX workbook includes all 5 auditor sheets',
    );

    const summaryMap = new Map<string, any>();
    wb.getWorksheet('Summary')!.eachRow((row: any, rowNumber: number) => {
      if (rowNumber === 1) return;
      summaryMap.set(String(row.getCell(1).value), row.getCell(2).value);
    });
    assertEqualOrThrow(summaryMap.get('tax_registration_number'), '29ABCDE1234F1Z5', 'Summary includes store GSTIN');
    assertEqualOrThrow(summaryMap.get('invoice_count'), 2, 'Summary counts 2 paid invoices across 2 months');
    assertEqualOrThrow(summaryMap.get('taxable_value_total'), 600, 'Summary taxable_value_total is 200 + 400 = 600');
    assertEqualOrThrow(summaryMap.get('tax_total'), 30, 'Summary tax_total is 10 + 20 = 30');
    assertEqualOrThrow(summaryMap.get('invoice_total'), 630, 'Summary invoice_total is 210 + 420 = 630');
    assertEqualOrThrow(summaryMap.get('refunds_issued'), 20, 'Summary refunds_issued is 20');
    assertEqualOrThrow(summaryMap.get('net_collected'), 610, 'Summary net_collected is 630 - 20 = 610');

    const invoicesSheet = wb.getWorksheet('Invoices')!;
    const invHeaders: string[] = [];
    invoicesSheet.getRow(1).eachCell((cell: any) => invHeaders.push(String(cell.value)));
    assertOrThrow(invHeaders.includes('invoice_number'), 'Invoices sheet has invoice_number column');
    assertOrThrow(invHeaders.includes('CGST (2.5%)'), 'Invoices sheet expands CGST (2.5%) column');
    assertOrThrow(invHeaders.includes('SGST (2.5%)'), 'Invoices sheet expands SGST (2.5%) column');
    assertEqualOrThrow(invoicesSheet.rowCount, 3, 'Invoices sheet has header + 2 paid invoices (excludes unpaid, cancelled, out-of-range)');
    assertEqualOrThrow(invoicesSheet.getRow(2).getCell(1).value, 'INV-20260710-0001', 'First row is 2-month-old invoice');
    assertEqualOrThrow(invoicesSheet.getRow(3).getCell(1).value, 'INV-20260905-0002', 'Second row is recent invoice');

    // 4. CSV export + formula neutralization + include_unpaid=true
    const csvRes = await fetch(`${baseUrl}/api/reports/gst-invoices/export?start_date=${dateMonthAgo2}&end_date=${dateRecent}&format=csv`, {
      headers: authHeader,
    });
    assertEqualOrThrow(csvRes.status, 200, 'CSV export defaults to invoices register and returns 200');
    const csvText = await csvRes.text();
    assertIncludesOrThrow(csvText, 'INV-20260710-0001', 'CSV includes older invoice number');
    assertIncludesOrThrow(csvText, 'INV-20260905-0002', 'CSV includes recent invoice number');
    assertIncludesOrThrow(csvText, "'=SUM(1+1)", 'CSV neutralizes formula-trigger customer name');
    assertOrThrow(!csvText.includes('INV-20260905-UNPAID'), 'CSV excludes unpaid bill by default');
    assertOrThrow(!csvText.includes('INV-20260905-CANCEL'), 'CSV excludes cancelled bill');

    const unpaidCsvRes = await fetch(`${baseUrl}/api/reports/gst-invoices/export?start_date=${dateMonthAgo2}&end_date=${dateRecent}&format=csv&include_unpaid=true`, {
      headers: authHeader,
    });
    const unpaidCsvText = await unpaidCsvRes.text();
    assertIncludesOrThrow(unpaidCsvText, 'INV-20260905-UNPAID', 'include_unpaid=true includes unpaid bills');

    const { passed, failed, total } = getResults();
    console.log(`\n${passed}/${total} passed, ${failed} failed`);
    assertEqualOrThrow(failed, 0, 'all assertions passed');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
