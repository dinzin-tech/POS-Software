/**
 * Verification test for online order ingestion, idempotency, and sequence synchronization.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-online-orders-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const net = require('net');
const http = require('http');
const {
  initTestDb, seedOwnerUser,
  assertEqual, assertOrThrow, getResults, closeDatabase,
} = require('./helpers/test-setup');
const {
  ingestOnlineOrder,
  pollOnlineOrders,
  addOrderIngestedListener,
  resetOnlineOrdersPollingCaches,
} = require('../main/services/online-orders');

async function main() {
  const db = initTestDb();
  seedOwnerUser(db);

  try {
    // 1. Simulate an old historical order with order_number 'TOK-0002' from 3 days ago (like Order #56)
    db.prepare(`
      INSERT INTO orders (
        order_number, external_order_id, special_instructions, status,
        subtotal, tax_amount, delivery_charge, total, online_platform,
        created_at, updated_at
      ) VALUES (
        'TOK-0002', 'TOK-0002', '[Online: TOK-0002] Takeaway [PAID: online - Ref: pay_old]',
        'completed', 100, 5, 0, 105, 'website',
        datetime('now', '-3 days'), datetime('now', '-3 days')
      )
    `).run();

    // 2. Ingest a brand new order from website with globally unique order_id and order_number 'TOK-0002'
    const newOrder1 = {
      order_id: 'WEB-261120-110509-0002',
      order_number: 'TOK-0002',
      source: 'website',
      customer: {
        name: 'Charan Test',
        phone: '9353333945',
        address: 'Nelamangala',
      },
      order_type: 'takeaway',
      items: [
        { id: 'item-1', name: 'Hot Crispy Chicken', price: 150, quantity: 2, total: 300 },
      ],
      total: 300,
      payment_status: 'paid',
      payment_method: 'online',
      payment_id: 'pay_test_12345',
    };

    const res1 = await ingestOnlineOrder(newOrder1);
    assertOrThrow(res1.ok === true, 'Order 1 ingestion should succeed');
    assertOrThrow(typeof res1.orderId === 'number', 'Order 1 got valid orderId');
    assertEqual(res1.orderNumber, 'TOK-0002', 'Order 1 kept candidate token TOK-0002 because old TOK-0002 is historical');

    const createdOrder1 = db.prepare('SELECT * FROM orders WHERE id = ?').get(res1.orderId);
    assertEqual(createdOrder1.external_order_id, 'WEB-261120-110509-0002', 'External order id matches unique WEB id');
    assertEqual(createdOrder1.order_number, 'TOK-0002', 'Order number in DB matches TOK-0002');
    assertEqual(createdOrder1.status, 'pending', 'New order is marked pending');

    // 3. Test Idempotency: Attempting to ingest the EXACT same order_id again should NOT duplicate
    const resDuplicate = await ingestOnlineOrder(newOrder1);
    assertEqual(resDuplicate.ok, true, 'Duplicate ingestion returns ok=true');
    assertEqual(resDuplicate.orderId, res1.orderId, 'Duplicate ingestion returns same orderId');
    const countOrders = db.prepare('SELECT count(*) as count FROM orders WHERE external_order_id = ?').get('WEB-261120-110509-0002').count;
    assertEqual(countOrders, 1, 'Duplicate ingestion did not insert another row');

    // 4. Test Token Collision Prevention on SAME day:
    // If another order arrives today also asking for 'TOK-0002', it should get the NEXT sequence number
    const newOrder2 = {
      order_id: 'WEB-261120-110610-0002',
      order_number: 'TOK-0002',
      source: 'website',
      customer: {
        name: 'Another Customer',
        phone: '9886426278',
      },
      order_type: 'takeaway',
      items: [
        { id: 'item-2', name: 'Rolls', price: 100, quantity: 1, total: 100 },
      ],
      total: 100,
      payment_status: 'unpaid',
      payment_method: 'cash',
    };

    const res2 = await ingestOnlineOrder(newOrder2);
    assertOrThrow(res2.ok === true, 'Order 2 ingestion should succeed');
    assertOrThrow(res2.orderNumber !== 'TOK-0002', 'Order 2 generated a fresh token number to prevent same-day collision');
    assertOrThrow(res2.orderId !== res1.orderId, 'Order 2 created a distinct order');

    // 5. Test Backward Compatibility: An older legacy order with short token 'TOK-0003'
    const legacyOrder = {
      order_id: 'TOK-0003',
      order_number: 'TOK-0003',
      source: 'website',
      customer: {
        name: 'Legacy Token Customer',
        phone: '9123456789',
      },
      order_type: 'takeaway',
      items: [
        { id: 'item-3', name: 'Burger', price: 90, quantity: 1, total: 90 },
      ],
      total: 90,
      payment_status: 'paid',
      payment_method: 'online',
    };

    const res3 = await ingestOnlineOrder(legacyOrder);
    assertEqual(res3.ok, true, 'Legacy token order ingested successfully');
    assertEqual(res3.orderNumber, 'TOK-0003', 'Legacy token order assigned TOK-0003');

    // Legacy duplicate within same day is caught
    const res3Dup = await ingestOnlineOrder(legacyOrder);
    assertEqual(res3Dup.ok, true, 'Legacy duplicate ingestion returns ok=true');
    assertEqual(res3Dup.orderId, res3.orderId, 'Legacy duplicate matches existing order');

    // 6. Test Online Convenience Fee (2% extra charges for Razorpay payments)
    const feeOrder = {
      order_id: 'WEB-261120-153000-0004',
      order_number: 'TOK-0004',
      source: 'website',
      customer: {
        name: 'Razorpay Online Customer',
        phone: '9886426278',
      },
      order_type: 'takeaway',
      items: [
        { id: 'item-4', name: 'Fried Chicken Large', price: 250, quantity: 2, total: 500 },
      ],
      subtotal: 500,
      convenience_fee: 10,
      service_charge: 10,
      total: 510,
      payment_status: 'paid',
      payment_method: 'online',
      payment_id: 'pay_rzp_test_123',
    };

    const res4 = await ingestOnlineOrder(feeOrder);
    assertEqual(res4.ok, true, 'Online convenience fee order ingested successfully');

    const savedOrder = db.prepare('SELECT * FROM orders WHERE id = ?').get(res4.orderId) as any;
    assertEqual(Number(savedOrder.subtotal), 500, 'Order subtotal matches food total');
    assertEqual(Number(savedOrder.service_charge), 10, 'Order service_charge matches 2% convenience fee');
    assertEqual(Number(savedOrder.total), 510, 'Order grand total includes convenience fee');

    const savedBill = db.prepare('SELECT * FROM bills WHERE order_id = ?').get(res4.orderId) as any;
    assertEqual(Number(savedBill.subtotal), 500, 'Bill subtotal matches food total');
    assertEqual(Number(savedBill.service_charge), 10, 'Bill service_charge matches 2% convenience fee');
    assertEqual(Number(savedBill.total), 510, 'Bill total matches grand total');
    assertEqual(Number(savedBill.paid_amount), 510, 'Bill paid_amount matches Razorpay paid total');

    // 7. Test sequential multi-station KOT printing & serialized printer dispatch (never concurrent sockets)
    let activeSockets = 0;
    let maxConcurrentSockets = 0;
    const receivedKotChunks: string[] = [];
    const mockPrinterServer = net.createServer((socket: any) => {
      activeSockets += 1;
      maxConcurrentSockets = Math.max(maxConcurrentSockets, activeSockets);
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => {
        receivedKotChunks.push(Buffer.concat(chunks).toString('latin1'));
        activeSockets -= 1;
      });
    });
    await new Promise<void>((resolve) => mockPrinterServer.listen(0, '127.0.0.1', () => resolve()));
    const printerPort = (mockPrinterServer.address() as any).port;

    try {
      db.prepare(`
        INSERT INTO printers (id, name, connection_type, ip_address, port, paper_width, is_default, created_at, updated_at)
        VALUES ('prt-net-1', 'Kitchen Net', 'network', '127.0.0.1', ?, 'cols-42', 1, datetime('now'), datetime('now'))
      `).run(printerPort);
      db.prepare(`
        INSERT INTO categories (id, name, is_active, created_at, updated_at)
        VALUES ('cat-grill', 'Grill', 1, datetime('now'), datetime('now')),
               ('cat-bev', 'Beverages', 1, datetime('now'), datetime('now'))
      `).run();
      db.prepare(`
        INSERT INTO products (id, category_id, name, price, is_active, created_at, updated_at)
        VALUES ('prod-grill-1', 'cat-grill', 'Peri Chicken', 220, 1, datetime('now'), datetime('now')),
               ('prod-bev-1', 'cat-bev', 'Mint Mojito', 110, 1, datetime('now'), datetime('now'))
      `).run();
      db.prepare(`
        INSERT INTO kitchen_stations (id, name, printer_id, category_ids, is_active, created_at, updated_at)
        VALUES ('st-grill', 'Grill Station', 'prt-net-1', '["cat-grill"]', 1, datetime('now'), datetime('now')),
               ('st-bev', 'Bar Station', 'prt-net-1', '["cat-bev"]', 1, datetime('now'), datetime('now'))
      `).run();

      const listenerEvents: any[] = [];
      const removeListener = addOrderIngestedListener((evt: any) => listenerEvents.push(evt));
      try {
        const multiStationOrder = {
          order_id: 'WEB-261203-210000-0010-aa11',
          order_number: 'TOK-0010',
          source: 'website',
          customer: { name: 'Multi Station Customer', phone: '9886426278' },
          order_type: 'takeaway',
          items: [
            { id: 'prod-grill-1', name: 'Peri Chicken', price: 220, quantity: 1, total: 220 },
            { id: 'prod-bev-1', name: 'Mint Mojito', price: 110, quantity: 1, total: 110 },
          ],
          total: 330,
          payment_status: 'paid',
          payment_method: 'online',
        };
        const resMulti = await ingestOnlineOrder(multiStationOrder);
        await new Promise((resolve) => setTimeout(resolve, 60));
        assertEqual(resMulti.ok, true, 'Multi-station order ingested');
        assertEqual(resMulti.kotPrinted, true, 'Multi-station KOT printed sequentially');
        assertEqual(maxConcurrentSockets, 1, 'Thermal printer never received concurrent sockets for multi-station KOT');
        assertEqual(receivedKotChunks.length, 2, 'Two station KOT tickets were dispatched');
        assertEqual(listenerEvents.length, 1, 'Order ingested listener fired once after KOT print');
        assertEqual(listenerEvents[0].kotPrinted, true, 'Listener payload indicates kotPrinted=true');

        // 8. When printer is removed, ingestOnlineOrder reports kotPrinted=false & kotError
        db.prepare('DELETE FROM kitchen_stations').run();
        db.prepare('DELETE FROM printers').run();
        const noPrinterOrder = {
          order_id: 'WEB-261203-210100-0011-bb22',
          order_number: 'TOK-0011',
          source: 'website',
          customer: { name: 'No Printer Customer', phone: '9886426278' },
          order_type: 'takeaway',
          items: [{ id: 'prod-grill-1', name: 'Peri Chicken', price: 220, quantity: 1, total: 220 }],
          total: 220,
          payment_status: 'paid',
          payment_method: 'online',
        };
        const resNoPrinter = await ingestOnlineOrder(noPrinterOrder);
        assertEqual(resNoPrinter.ok, true, 'Order still ingested even when printer missing');
        assertEqual(resNoPrinter.kotPrinted, false, 'kotPrinted=false when printer missing');
        assertOrThrow(Boolean(resNoPrinter.kotError), 'kotError populated when printer missing');
        assertEqual(listenerEvents[1].kotPrinted, false, 'Listener receives kotPrinted=false on printer failure');
      } finally {
        removeListener();
      }
    } finally {
      mockPrinterServer.close();
    }

    // 9. Verify pollOnlineOrders clears ETag when an order fails ingestion (no stale 304)
    resetOnlineOrdersPollingCaches();
    let pollAttempt = 0;
    const pollIfNoneMatchHeaders: Array<string | undefined> = [];
    const mockPollServer = http.createServer((req: any, res: any) => {
      let body = '';
      req.on('data', (chunk: Buffer) => { body += chunk.toString(); });
      req.on('end', () => {
        if (req.url.includes('action=get_orders')) {
          pollAttempt += 1;
          pollIfNoneMatchHeaders.push(req.headers['if-none-match']);
          res.writeHead(200, { 'Content-Type': 'application/json', 'ETag': '"same-etag"' });
          // Malformed order (missing customer object) causes ingestOnlineOrder transaction failure
          res.end(JSON.stringify({
            ok: true,
            orders: [{ order_id: 'WEB-BAD-1', order_type: 'takeaway', items: [], total: 100 }],
          }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    await new Promise<void>((resolve) => mockPollServer.listen(0, '127.0.0.1', () => resolve()));
    const pollPort = (mockPollServer.address() as any).port;
    try {
      const count1 = await pollOnlineOrders(`http://127.0.0.1:${pollPort}/sync.php`, 'test-key');
      const count2 = await pollOnlineOrders(`http://127.0.0.1:${pollPort}/sync.php`, 'test-key');
      assertEqual(count1, 0, 'Failed ingestion returns 0 acked orders');
      assertEqual(count2, 0, 'Second poll also retries failed order');
      assertEqual(pollAttempt, 2, 'Second poll hit server');
      assertEqual(pollIfNoneMatchHeaders[1], undefined, 'Failed ingestion cleared ETag so second poll does not send If-None-Match');
    } finally {
      mockPollServer.close();
    }

    console.log('All online order ingestion and idempotency tests passed successfully!');
  } finally {
    closeDatabase();
    try {
      fs.rmSync(testDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  const results = getResults();
  if (results.failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Test run failed:', err);
  process.exit(1);
});

