/**
 * Integration tests for the Lucky Draw Coupon Campaign system:
 * - Eligibility rules (min_amount, phone required, active & date window, ended campaign)
 * - Coupon format (FS-XXXXXX), 1 pt per ₹1, idempotency per bill
 * - Multi-visit aggregation by phone (single row per person)
 * - CSV & Excel (.xlsx) export
 * - Live draw with preset default coupons from Admin Panel + weighted random selection
 * - Single-slot Retry keeping other prizes untouched & excluding skipped coupon
 * - Thermal receipt output with and without coupon
 */
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-coupon-campaign-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb,
  createApp,
  startServer,
  seedOwnerUser,
  api,
  assertOrThrow,
  closeDatabase,
} = require('./helpers/test-setup');
const { campaignRoutes } = require('../main/routes/campaign');
const {
  getCampaignConfig,
  updateCampaignConfig,
  issueCouponForBill,
  getEligibleMembers,
  buildEligibleMembersCsv,
  buildEligibleMembersXlsx,
  runLiveDraw,
  retryDrawSlot,
  finalizeLiveDraw,
} = require('../main/services/campaign');
const { renderClassicReceiptViaDocument } = require('../main/printers/document-classic');

function insertOrderAndBill(
  db: any,
  opts: {
    orderNumber: string;
    billNumber: string;
    customerId: string | null;
    total: number;
  },
): { orderId: number; billId: number } {
  const ordRes = db.prepare(`
    INSERT INTO orders (order_number, customer_id, type, status, subtotal, total, created_at, updated_at)
    VALUES (?, ?, 'takeaway', 'completed', ?, ?, datetime('now'), datetime('now'))
  `).run(opts.orderNumber, opts.customerId, opts.total, opts.total);
  const orderId = Number(ordRes.lastInsertRowid);

  const billRes = db.prepare(`
    INSERT INTO bills (bill_number, order_id, customer_id, subtotal, total, paid_amount, balance, payment_status, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, 'paid', datetime('now'), datetime('now'))
  `).run(opts.billNumber, orderId, opts.customerId, opts.total, opts.total, opts.total);
  const billId = Number(billRes.lastInsertRowid);
  return { orderId, billId };
}

async function main() {
  const db = initTestDb();
  const { authHeader } = seedOwnerUser(db);
  const app = createApp({ '/api/campaign': campaignRoutes });
  const { baseUrl, server } = await startServer(app);

  try {
    // Ensure regional timezone exists for localDateInTimezone
    db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('country', 'IN'), ('currency', 'INR'), ('timezone', 'Asia/Kolkata')`).run();

    // Seed customers
    db.prepare(`INSERT INTO customers (id, name, phone, created_at, updated_at) VALUES ('c-1', 'Arjun Rao', '+919876543210', datetime('now'), datetime('now'))`).run();
    db.prepare(`INSERT INTO customers (id, name, phone, created_at, updated_at) VALUES ('c-2', 'Priya Nair', '9876500002', datetime('now'), datetime('now'))`).run();
    db.prepare(`INSERT INTO customers (id, name, phone, created_at, updated_at) VALUES ('c-3', 'Kiran Shetty', '9876500003', datetime('now'), datetime('now'))`).run();
    db.prepare(`INSERT INTO customers (id, name, phone, created_at, updated_at) VALUES ('c-4', 'Deepa Gowda', '9876500004', datetime('now'), datetime('now'))`).run();

    // 1. Inactive campaign issues no coupons
    const b0 = insertOrderAndBill(db, { orderNumber: 'ORD-100', billNumber: 'INV-100', customerId: 'c-1', total: 900 });
    const c0 = issueCouponForBill({
      billId: b0.billId,
      orderId: b0.orderId,
      billNumber: 'INV-100',
      orderNumber: 'ORD-100',
      customerId: 'c-1',
      customerName: 'Arjun Rao',
      customerPhone: '+919876543210',
      billTotal: 900,
    });
    assert.equal(c0, null, 'No coupon issued while campaign is inactive');

    // 2. Activate campaign with min_amount = 699 and date window covering today
    const today = new Date().toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    const cfg = updateCampaignConfig({
      name: 'New Year Lucky Draw',
      is_active: true,
      min_amount: 699,
      start_date: yesterday,
      end_date: tomorrow,
      ended_at: null,
    });
    assertOrThrow(cfg.currently_running, 'Campaign should be currently running');

    // 3. Below 699 -> not eligible
    const bLow = insertOrderAndBill(db, { orderNumber: 'ORD-101', billNumber: 'INV-101', customerId: 'c-1', total: 698 });
    const cLow = issueCouponForBill({
      billId: bLow.billId,
      orderId: bLow.orderId,
      billNumber: 'INV-101',
      customerName: 'Arjun Rao',
      customerPhone: '9876543210',
      billTotal: 698,
    });
    assert.equal(cLow, null, 'Bill below minimum eligible amount receives no coupon');

    // 4. Walk-in without phone -> not eligible
    const bWalkIn = insertOrderAndBill(db, { orderNumber: 'ORD-102', billNumber: 'INV-102', customerId: null, total: 1200 });
    const cWalkIn = issueCouponForBill({
      billId: bWalkIn.billId,
      orderId: bWalkIn.orderId,
      billNumber: 'INV-102',
      customerName: 'Walk-in',
      customerPhone: '',
      billTotal: 1200,
    });
    assert.equal(cWalkIn, null, 'Walk-in without phone receives no coupon');

    // 5. Eligible bills: Arjun visits twice with +919876543210 and 9876543210
    const b1 = insertOrderAndBill(db, { orderNumber: 'ORD-103', billNumber: 'INV-103', customerId: 'c-1', total: 699 });
    const c1 = issueCouponForBill({
      billId: b1.billId,
      orderId: b1.orderId,
      billNumber: 'INV-103',
      orderNumber: 'ORD-103',
      customerId: 'c-1',
      customerName: 'Arjun Rao',
      customerPhone: '+919876543210',
      billTotal: 699,
    });
    assertOrThrow(Boolean(c1 && /^FS-[A-Z0-9]{6}$/.test(c1.coupon_code)), 'Coupon matches FS-XXXXXX format');
    assert.equal(c1!.points, 699, 'Points equal 1 pt per ₹1');

    // Idempotent repeat call for same billId
    const c1Dup = issueCouponForBill({
      billId: b1.billId,
      orderId: b1.orderId,
      billNumber: 'INV-103',
      customerName: 'Arjun Rao',
      customerPhone: '9876543210',
      billTotal: 699,
    });
    assert.equal(c1Dup!.coupon_code, c1!.coupon_code, 'Coupon issuance is idempotent per bill');

    const b2 = insertOrderAndBill(db, { orderNumber: 'ORD-104', billNumber: 'INV-104', customerId: 'c-1', total: 1001 });
    const c2 = issueCouponForBill({
      billId: b2.billId,
      orderId: b2.orderId,
      billNumber: 'INV-104',
      orderNumber: 'ORD-104',
      source: 'website',
      customerId: 'c-1',
      customerName: 'Arjun Rao',
      customerPhone: '9876543210',
      billTotal: 1001,
    });
    assertOrThrow(Boolean(c2 && c2.coupon_code !== c1!.coupon_code), 'Second visit gets distinct coupon code');

    // Add 3 more distinct customers for draw + retry testing
    const b3 = insertOrderAndBill(db, { orderNumber: 'ORD-105', billNumber: 'INV-105', customerId: 'c-2', total: 850 });
    const c3 = issueCouponForBill({
      billId: b3.billId, orderId: b3.orderId, billNumber: 'INV-105',
      customerName: 'Priya Nair', customerPhone: '9876500002', billTotal: 850,
    })!;
    const b4 = insertOrderAndBill(db, { orderNumber: 'ORD-106', billNumber: 'INV-106', customerId: 'c-3', total: 1500 });
    const c4 = issueCouponForBill({
      billId: b4.billId, orderId: b4.orderId, billNumber: 'INV-106',
      customerName: 'Kiran Shetty', customerPhone: '9876500003', billTotal: 1500,
    })!;
    const b5 = insertOrderAndBill(db, { orderNumber: 'ORD-107', billNumber: 'INV-107', customerId: 'c-4', total: 750 });
    const c5 = issueCouponForBill({
      billId: b5.billId, orderId: b5.orderId, billNumber: 'INV-107',
      customerName: 'Deepa Gowda', customerPhone: '9876500004', billTotal: 750,
    })!;
    assertOrThrow(Boolean(c3 && c4 && c5), 'All 3 additional customers receive coupons');

    // 6. Verify merged member aggregation
    const members = getEligibleMembers();
    assert.equal(members.length, 4, 'Merged into 4 unique members by normalized phone');
    const arjun = members.find((m: any) => m.customerPhone === '9876543210');
    assertOrThrow(Boolean(arjun), 'Arjun merged row exists');
    assert.equal(arjun.totalVisits, 2, 'Arjun has 2 visits merged in one row');
    assert.equal(arjun.totalOrderValue, 1700, 'Arjun totalOrderValue = 699 + 1001');
    assert.equal(arjun.totalPoints, 1700, 'Arjun totalPoints = 1700');
    assert.equal(arjun.couponCodes.length, 2, 'Arjun row contains both coupon codes');

    // 7. Export CSV & XLSX
    const csv = buildEligibleMembersCsv(members);
    assertOrThrow(csv.includes(c1!.coupon_code) && csv.includes(c2!.coupon_code), 'CSV contains member coupons');
    const xlsx = await buildEligibleMembersXlsx(members);
    assertOrThrow(Buffer.isBuffer(xlsx) && xlsx.slice(0, 2).toString('utf8') === 'PK', 'XLSX buffer is a valid ZIP/Workbook');

    // 8. Live Draw with preset default_coupon_1 from admin panel
    updateCampaignConfig({ default_coupon_1: c3.coupon_code, default_coupon_2: '', default_coupon_3: '' });
    const draw1 = runLiveDraw({ drawnByUserId: 'owner-1' });
    assert.equal(draw1.prizes[1]?.couponCode, c3.coupon_code, '1st prize honors admin preset default coupon');
    assert.equal(draw1.prizes[1]?.selectionMode, 'preset', '1st prize marked preset');
    assertOrThrow(Boolean(draw1.prizes[2] && draw1.prizes[3]), '2nd and 3rd prizes auto-selected');

    const winnerPhones = new Set([
      draw1.prizes[1]!.customerPhoneMasked,
      draw1.prizes[2]!.customerPhoneMasked,
      draw1.prizes[3]!.customerPhoneMasked,
    ]);
    assert.equal(winnerPhones.size, 3, 'No customer wins two prizes in the same draw');
    assertOrThrow(draw1.prizes[1]!.customerPhoneMasked.startsWith('******'), 'Phone number is masked for YouTube stream');

    // 9. Retry 1st prize only -> keeps 2nd & 3rd untouched, disqualifies previous 1st prize
    const retried = retryDrawSlot({ drawId: draw1.drawId, slot: 1, drawnByUserId: 'owner-1' });
    assert.notEqual(retried.prizes[1]?.couponCode, c3.coupon_code, 'Retried 1st prize picks a new coupon');
    assert.equal(retried.prizes[2]?.couponCode, draw1.prizes[2]?.couponCode, '2nd prize remains unchanged on 1st prize retry');
    assert.equal(retried.prizes[3]?.couponCode, draw1.prizes[3]?.couponCode, '3rd prize remains unchanged on 1st prize retry');
    assertOrThrow(retried.excludedCoupons.includes(c3.coupon_code), 'Skipped coupon is excluded from re-draw');

    const finalized = finalizeLiveDraw(retried.drawId);
    assert.equal(finalized.status, 'finalized', 'Draw finalized cleanly');

    // 10. End campaign -> stops issuing coupons immediately
    updateCampaignConfig({ is_active: false, ended_at: new Date().toISOString() });
    assert.equal(getCampaignConfig().currently_running, false, 'Ended campaign is no longer running');
    const bAfterEnd = insertOrderAndBill(db, { orderNumber: 'ORD-108', billNumber: 'INV-108', customerId: 'c-2', total: 1000 });
    const cAfterEnd = issueCouponForBill({
      billId: bAfterEnd.billId, orderId: bAfterEnd.orderId, billNumber: 'INV-108',
      customerName: 'Priya Nair', customerPhone: '9876500002', billTotal: 1000,
    });
    assert.equal(cAfterEnd, null, 'No coupon issued after campaign ended');

    // 11. Thermal receipt formatting includes coupon only when present
    const sampleOrder = {
      order_number: 'ORD-103',
      created_at: `${today}T10:00:00.000Z`,
      items: [{ product_name: 'Crispy Chicken Bucket', quantity: 1, unit_price: 699, total: 699, addons: [], special_instructions: '' }],
    };
    const sampleBiz = {
      name: 'Five Star Chicken',
      address: 'BH Rd, Nelamangala',
      phone: '+919886426278',
      country: 'IN',
      currency: 'INR',
      customer_name: 'Arjun Rao',
      customer_phone: '9876543210',
    };
    const withoutCoupon = renderClassicReceiptViaDocument(
      sampleOrder,
      { bill_number: 'INV-103', subtotal: 699, discount_amount: 0, tax_amount: 0, total: 699, payment_details: [] },
      sampleBiz,
      { columns: 48, language: 'en', isReprint: false, useUnicode: false, arabicShaping: false, cutMode: 'full' },
    );
    assertOrThrow(!withoutCoupon.lines.some((l: string) => l.includes('LUCKY DRAW')), 'Receipt without coupon omits coupon section');

    const withCoupon = renderClassicReceiptViaDocument(
      sampleOrder,
      { bill_number: 'INV-103', subtotal: 699, discount_amount: 0, tax_amount: 0, total: 699, payment_details: [], coupon_code: c1!.coupon_code, coupon_points: 699 },
      sampleBiz,
      { columns: 48, language: 'en', isReprint: false, useUnicode: false, arabicShaping: false, cutMode: 'full' },
    );
    assertOrThrow(withCoupon.lines.some((l: string) => l.includes(c1!.coupon_code)), 'Receipt with coupon renders coupon code');

    // 12. HTTP API verification
    const membersRes = await api(baseUrl, '/api/campaign/members', { method: 'GET', headers: authHeader });
    assert.equal(membersRes.status, 200, 'GET /api/campaign/members returns 200');
    assert.equal(membersRes.data.members.length, 4, 'API returns 4 merged members');

    const drawRunRes = await api(baseUrl, '/api/campaign/draw/run', { method: 'POST', headers: authHeader });
    assert.equal(drawRunRes.status, 200, 'POST /api/campaign/draw/run returns 200');
    assertOrThrow(Boolean(drawRunRes.data.draw?.drawId), 'Draw ID returned from API');

    const retryApiRes = await api(baseUrl, '/api/campaign/draw/retry', {
      method: 'POST',
      headers: authHeader,
      body: { drawId: drawRunRes.data.draw.drawId, slot: 2 },
    });
    assert.equal(retryApiRes.status, 200, 'POST /api/campaign/draw/retry returns 200');
    assert.equal(retryApiRes.data.draw.prizes['1']?.couponCode, drawRunRes.data.draw.prizes['1']?.couponCode, 'Slot 1 untouched by API retry of slot 2');

    console.log('✓ All coupon campaign tests passed');
  } finally {
    server.close();
    closeDatabase();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
