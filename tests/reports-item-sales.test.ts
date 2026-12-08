/**
 * GET /api/reports/item-sales & /api/reports/topProducts
 *
 * Verifies per-item sold quantities across all sold items (no top-5 cap),
 * inclusion of active non-cancelled + completed orders, exclusion of cancelled
 * orders and cancelled/voided/void_adjustment/refunded items, business-day
 * range filtering, include_unsold=true catalog support, and reports.view authz.
 *
 * Usage: node tests/run-electron-node-test.cjs tests/reports-item-sales.test.ts
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const Module = require('module');
const originalLoad = Module._load;
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-reports-item-sales-'));

Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') {
    return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  }
  return originalLoad.apply(this, arguments as any);
};

process.env.JWT_SECRET = 'test-secret-reports-item-sales';

const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { initDatabase, getDatabase, closeDatabase, now, localDateInTimezone } = require('../main/db');
const { getJWTSecret } = require('../main/routes/auth');
const { reportRoutes } = require('../main/routes/reports');

let passed = 0;
let total = 0;

function assertOrThrow(condition: boolean, message: string): void {
  total++;
  if (!condition) {
    console.error(`  ✗ ${message}`);
    throw new Error(message);
  }
  passed++;
  console.log(`  ✓ ${message}`);
}

function assertEqualOrThrow(actual: unknown, expected: unknown, message: string): void {
  total++;
  if (actual !== expected) {
    const msg = `${message} — expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
    console.error(`  ✗ ${msg}`);
    throw new Error(msg);
  }
  passed++;
  console.log(`  ✓ ${message}`);
}

function isNativeAbiMismatch(error: any): boolean {
  return error?.code === 'ERR_DLOPEN_FAILED' && String(error?.message || '').includes('NODE_MODULE_VERSION');
}

function dbTimestamp(date: Date): string {
  return date.toISOString().replace('T', ' ').replace(/\..*$/, '');
}

async function main() {
  console.log('GET /api/reports/item-sales');
  console.log('='.repeat(50));

  try {
    initDatabase();
  } catch (error: any) {
    if (isNativeAbiMismatch(error)) {
      console.log('  ⚠ Skipping: better-sqlite3 ABI mismatch (run via Electron)');
      process.exit(77);
    }
    throw error;
  }

  const db = getDatabase();
  try {
    db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('timezone', 'Asia/Kolkata', ?) ON CONFLICT(key) DO UPDATE SET value='Asia/Kolkata', updated_at=excluded.updated_at`).run(now());
    db.prepare(`INSERT INTO settings (key, value, updated_at) VALUES ('country', 'IN', ?) ON CONFLICT(key) DO UPDATE SET value='IN', updated_at=excluded.updated_at`).run(now());

    const ownerId = 'owner-item-sales';
    const cashierId = 'cashier-item-sales';
    db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(ownerId, 'Owner', 'owner-items@test.local', bcrypt.hashSync('pw', 10), 'owner', now(), now());
    db.prepare(`INSERT INTO users (id, name, email, password, role, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
      .run(cashierId, 'Cashier', 'cashier-items@test.local', bcrypt.hashSync('pw', 10), 'cashier', now(), now());

    const catBurgers = 'cat-burgers';
    const catSides = 'cat-sides';
    db.prepare(`INSERT INTO categories (id, name, is_active, created_at, updated_at) VALUES (?, ?, 1, ?, ?)`).run(catBurgers, 'Burgers', now(), now());
    db.prepare(`INSERT INTO categories (id, name, is_active, created_at, updated_at) VALUES (?, ?, 1, ?, ?)`).run(catSides, 'Sides', now(), now());

    // Seed 12 active products + 1 inactive product
    for (let i = 1; i <= 12; i++) {
      const catId = i <= 6 ? catBurgers : catSides;
      db.prepare(`INSERT INTO products (id, category_id, name, sku, price, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`)
        .run(`prod-${i}`, catId, `Menu Item ${String(i).padStart(2, '0')}`, `SKU-${i}`, 100 + i * 10, now(), now());
    }
    db.prepare(`INSERT INTO products (id, category_id, name, sku, price, is_active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?)`)
      .run('prod-inactive', catSides, 'Archived Item', 'SKU-OLD', 50, now(), now());

    const todayDate = localDateInTimezone(new Date(), 'Asia/Kolkata');
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const yesterdayDate = localDateInTimezone(yesterday, 'Asia/Kolkata');
    const todayTs = now();
    const yesterdayTs = dbTimestamp(yesterday);

    const insertOrder = (orderNumber: string, status: string, createdAt: string, totalAmt: number): number => {
      const info = db.prepare(`
        INSERT INTO orders (order_number, user_id, type, status, subtotal, total, created_at, updated_at)
        VALUES (?, ?, 'dine_in', ?, ?, ?, ?, ?)
      `).run(orderNumber, ownerId, status, totalAmt, totalAmt, createdAt, createdAt);
      return Number(info.lastInsertRowid);
    };

    const insertOrderItem = (
      orderId: number,
      productId: string,
      productName: string,
      qty: number,
      unitPrice: number,
      status: string,
      createdAt: string,
    ) => {
      const subtotal = qty * unitPrice;
      db.prepare(`
        INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, subtotal, total, status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(orderId, productId, productName, unitPrice, qty, subtotal, subtotal, status, createdAt, createdAt);
    };

    // Completed order today with items 1..10 (1 unit each except item 1 = 4 units)
    const ord1 = insertOrder('ORD-IS-1', 'completed', todayTs, 1500);
    insertOrderItem(ord1, 'prod-1', 'Menu Item 01', 4, 110, 'completed', todayTs);
    for (let i = 2; i <= 10; i++) {
      insertOrderItem(ord1, `prod-${i}`, `Menu Item ${String(i).padStart(2, '0')}`, 1, 100 + i * 10, 'completed', todayTs);
    }

    // Active (pending) dine-in order today with item 1 (+3 => total 7) and item 11 (2)
    // Plus voided/cancelled/void_adjustment/refunded lines that MUST be excluded
    const ord2 = insertOrder('ORD-IS-2', 'pending', todayTs, 600);
    insertOrderItem(ord2, 'prod-1', 'Menu Item 01', 3, 110, 'pending', todayTs);
    insertOrderItem(ord2, 'prod-11', 'Menu Item 11', 2, 210, 'preparing', todayTs);
    insertOrderItem(ord2, 'prod-2', 'Menu Item 02', 5, 120, 'voided', todayTs);
    insertOrderItem(ord2, 'prod-3', 'Menu Item 03', 5, 130, 'cancelled', todayTs);
    insertOrderItem(ord2, 'prod-4', 'Menu Item 04', 5, 140, 'void_adjustment', todayTs);
    insertOrderItem(ord2, 'prod-5', 'Menu Item 05', 5, 150, 'refunded', todayTs);

    // Fully cancelled order today — MUST be excluded entirely
    const ordCancelled = insertOrder('ORD-IS-CANCEL', 'cancelled', todayTs, 999);
    insertOrderItem(ordCancelled, 'prod-1', 'Menu Item 01', 20, 110, 'completed', todayTs);
    insertOrderItem(ordCancelled, 'prod-12', 'Menu Item 12', 10, 220, 'completed', todayTs);

    // Yesterday's order for item 12 (tests date window filtering)
    const ordYesterday = insertOrder('ORD-IS-YEST', 'completed', yesterdayTs, 440);
    insertOrderItem(ordYesterday, 'prod-12', 'Menu Item 12', 2, 220, 'completed', yesterdayTs);

    const app = express();
    app.use(express.json());
    app.use((req: any, res: any, next: any) => {
      const authHeader = req.headers.authorization;
      if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ error: 'Authentication required' });
      try {
        req.user = jwt.verify(authHeader.split(' ')[1], getJWTSecret());
        next();
      } catch {
        res.status(401).json({ error: 'Invalid or expired token' });
      }
    });
    app.use('/api/reports', reportRoutes);

    const ownerToken = jwt.sign({ userId: ownerId, email: 'owner-items@test.local', role: 'owner' }, getJWTSecret(), { expiresIn: '1h' });
    const cashierToken = jwt.sign({ userId: cashierId, email: 'cashier-items@test.local', role: 'cashier' }, getJWTSecret(), { expiresIn: '1h' });

    // 1. Permission gate
    const forbidden = await request(app)
      .get(`/api/reports/item-sales?start_date=${todayDate}&end_date=${todayDate}`)
      .set('Authorization', `Bearer ${cashierToken}`);
    assertEqualOrThrow(forbidden.status, 403, 'cashier without reports.view gets 403');

    // 2. Date validation
    const invalidRange = await request(app)
      .get(`/api/reports/item-sales?start_date=${todayDate}&end_date=${yesterdayDate}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assertEqualOrThrow(invalidRange.status, 400, 'start_date > end_date returns 400');

    // 3. Today item sales (should return all 11 sold items today, excluding cancelled/voided and prod-12)
    const todayRes = await request(app)
      .get(`/api/reports/item-sales?start_date=${todayDate}&end_date=${todayDate}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assertEqualOrThrow(todayRes.status, 200, 'owner gets 200 for item-sales');
    assertEqualOrThrow(todayRes.body.itemCount, 11, 'returns all 11 sold items without top-5 cap');
    // 7 (prod-1) + 2 (prod-11) + 9*1 (prod-2..10) = 18
    assertEqualOrThrow(todayRes.body.totalQuantity, 18, 'totalQuantity sums only valid non-cancelled quantities');

    const prod1 = todayRes.body.items.find((r: any) => r.product_id === 'prod-1');
    assertOrThrow(Boolean(prod1), 'prod-1 is present');
    assertEqualOrThrow(prod1.total_quantity, 7, 'prod-1 aggregates completed + active orders and excludes cancelled order');
    assertEqualOrThrow(prod1.order_count, 2, 'prod-1 order_count counts 2 non-cancelled orders');
    assertEqualOrThrow(prod1.category_name, 'Burgers', 'prod-1 includes category_name');
    assertEqualOrThrow(prod1.product_sku, 'SKU-1', 'prod-1 includes product_sku');

    const prod2 = todayRes.body.items.find((r: any) => r.product_id === 'prod-2');
    assertEqualOrThrow(prod2.total_quantity, 1, 'prod-2 excludes voided item line');

    const prod12Today = todayRes.body.items.find((r: any) => r.product_id === 'prod-12');
    assertEqualOrThrow(prod12Today, undefined, 'prod-12 from cancelled order and yesterday is excluded today');

    // 4. Multi-day range includes yesterday's prod-12
    const rangeRes = await request(app)
      .get(`/api/reports/item-sales?start_date=${yesterdayDate}&end_date=${todayDate}`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assertEqualOrThrow(rangeRes.status, 200, 'multi-day range returns 200');
    assertEqualOrThrow(rangeRes.body.itemCount, 12, 'multi-day range includes all 12 sold items');
    assertEqualOrThrow(rangeRes.body.totalQuantity, 20, 'multi-day range totalQuantity is 20');

    // 5. include_unsold=true includes active unsold prod-12 today, not inactive prod-inactive
    const unsoldRes = await request(app)
      .get(`/api/reports/item-sales?start_date=${todayDate}&end_date=${todayDate}&include_unsold=true`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assertEqualOrThrow(unsoldRes.status, 200, 'include_unsold=true returns 200');
    assertEqualOrThrow(unsoldRes.body.itemCount, 12, 'include_unsold=true adds active unsold item');
    const prod12Unsold = unsoldRes.body.items.find((r: any) => r.product_id === 'prod-12');
    assertEqualOrThrow(prod12Unsold?.total_quantity, 0, 'unsold active item has total_quantity = 0');
    const inactiveItem = unsoldRes.body.items.find((r: any) => r.product_id === 'prod-inactive');
    assertEqualOrThrow(inactiveItem, undefined, 'inactive catalog item with 0 sales is not listed');

    // 6. topProducts also respects cancelled/voided exclusions
    const topRes = await request(app)
      .get(`/api/reports/topProducts?start_date=${todayDate}&end_date=${todayDate}&limit=5`)
      .set('Authorization', `Bearer ${ownerToken}`);
    assertEqualOrThrow(topRes.status, 200, 'topProducts returns 200');
    assertEqualOrThrow(topRes.body.topProducts.length, 5, 'topProducts respects limit=5');
    assertEqualOrThrow(topRes.body.topProducts[0].product_id, 'prod-1', 'topProducts ranks prod-1 first');
    assertEqualOrThrow(topRes.body.topProducts[0].total_quantity, 7, 'topProducts excludes cancelled orders');

    console.log(`\n${passed}/${total} passed`);
  } finally {
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error('Test failed:', err);
  process.exit(1);
});
