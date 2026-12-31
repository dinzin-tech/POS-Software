/**
 * Integration and contract tests for WhatyPie WhatsApp API platform.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-whatypie-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb, createApp, startServer, seedOwnerUser,
  api, assertEqual, assertOrThrow, getResults, closeDatabase,
} = require('./helpers/test-setup');
const { whatsappRoutes } = require('../main/routes/whatsapp');
const {
  cleanPhoneNumber,
  getWhatyPieConfig,
  updateWhatyPieConfig,
  testWhatyPieConnection,
  resolveTemplateVariables,
} = require('../main/services/whatypie');

async function main() {
  const db = initTestDb();
  const { authHeader } = seedOwnerUser(db);
  const app = createApp({ '/api/whatsapp': whatsappRoutes });
  const { baseUrl, server } = await startServer(app);

  try {
    // 1. Phone number cleaning tests
    assertEqual(cleanPhoneNumber('9876543210'), '919876543210', '10-digit Indian numbers auto-prefix country code 91');
    assertEqual(cleanPhoneNumber('+91 98765 43210'), '919876543210', 'formatted Indian numbers strip spaces and symbols');
    assertEqual(cleanPhoneNumber('15555550100'), '15555550100', '11-digit numbers retain full digits');

    // 2. Default seeded config
    const initialConfig = getWhatyPieConfig();
    assertEqual(initialConfig.provider, 'whatypie', 'default WhatsApp provider is whatypie');
    assertEqual(initialConfig.apiUrl, 'https://api.whatypie.in', 'default WhatyPie API URL is set');
    assertEqual(initialConfig.enabled, false, 'WhatyPie is initially disabled until configured');

    // 3. Update config in database
    const updated = updateWhatyPieConfig({
      enabled: true,
      apiUrl: 'https://custom-api.whatypie.in',
      apiKey: 'test-wpy-key-12345',
      senderPhone: '919876543210',
      sendOnBill: true,
      sendOnOrderStatus: true,
      templateOrderStatus: 'custom_order_status',
    });

    assertEqual(updated.enabled, true, 'updated config reflects enabled state');
    assertEqual(updated.apiUrl, 'https://custom-api.whatypie.in', 'updated API URL is saved');
    assertEqual(updated.apiKey, 'test-wpy-key-12345', 'updated API key is saved');
    assertEqual(updated.senderPhone, '919876543210', 'updated sender phone is saved');
    assertEqual(updated.templateOrderStatus, 'custom_order_status', 'updated template name is saved');

    // Verify persistence across read
    const reloaded = getWhatyPieConfig();
    assertEqual(reloaded.apiKey, 'test-wpy-key-12345', 'config persists in SQLite database');
    assertEqual(reloaded.apiUrl, 'https://custom-api.whatypie.in', 'API URL persists in SQLite database');

    // 4. API Endpoints
    // GET /api/whatsapp/whatypie/config
    const getRes = await api(baseUrl, '/api/whatsapp/whatypie/config', { headers: authHeader });
    assertEqual(getRes.status, 200, 'GET /api/whatsapp/whatypie/config succeeds with auth');
    assertEqual(getRes.data.config.apiKey, 'test-wpy-key-12345', 'API returns current WhatyPie config');

    // POST /api/whatsapp/whatypie/config
    const postRes = await api(baseUrl, '/api/whatsapp/whatypie/config', {
      method: 'POST',
      headers: authHeader,
      body: {
        apiUrl: 'https://api.whatypie.in',
        apiKey: 'new-key-67890',
        sendOnBill: false,
      },
    });
    assertEqual(postRes.status, 200, 'POST /api/whatsapp/whatypie/config updates configuration');
    assertEqual(postRes.data.config.apiKey, 'new-key-67890', 'POST returned updated key');
    assertEqual(postRes.data.config.sendOnBill, false, 'POST returned updated sendOnBill flag');

    // POST /api/whatsapp/whatypie/test with missing API key
    const testEmptyRes = await api(baseUrl, '/api/whatsapp/whatypie/test', {
      method: 'POST',
      headers: authHeader,
      body: { apiKey: '' },
    });
    assertEqual(testEmptyRes.data.ok, false, 'test endpoint rejects empty API key');
    assertOrThrow(Boolean(testEmptyRes.data.error), 'test endpoint returns error description');

    // Direct service probe test with empty key
    const directTestRes = await testWhatyPieConnection('https://api.whatypie.in', '');
    assertEqual(directTestRes.ok, false, 'direct testWhatyPieConnection rejects empty key');

    // 5. Template variables resolution and count matching (Meta #132000 prevention)
    const mockFiveStarTemplate = {
      name: 'five_start_bill_receipt',
      language: 'en_US',
      category: 'UTILITY',
      status: 'approved',
      bodyVariables: [{ key: '1' }, { key: '2' }, { key: '3' }, { key: '4' }],
      body: '🧾 *BILL RECEIPT - {{1}}* *Bill #:* {{2}} *Total Paid:* {{3}} {{4}} Thanks for dining with us! Hope you enjoyed your meal. Visit us again soon for more delicious food! 🍽️🙏',
    };

    const resolved = resolveTemplateVariables(
      mockFiveStarTemplate,
      {
        businessName: 'Five Star',
        orderNumber: 'TOK-0001',
        billNumber: 'TOK-0001',
        totalAmount: '225.00',
        currency: 'INR',
        currencySymbol: '₹',
        customerName: 'Charan',
        stageLabel: 'Confirmed',
      },
      ['TOK-0001', 'Confirmed', 'Five Star'],
    );

    assertEqual(resolved.length, 4, 'five_start_bill_receipt always resolves exactly 4 variables');
    assertEqual(resolved[0], 'Five Star', 'variable 1 maps to business name');
    assertEqual(resolved[1], 'TOK-0001', 'variable 2 maps to bill or order number');
    assertEqual(resolved[2], '225.00', 'variable 3 maps to total amount');
    assertEqual(resolved[3], 'INR', 'variable 4 maps to currency');

    // 6. Test approved fivestar_bill_receipt with 10 variables in Meta parameter order:
    // {{1}}: businessName, {{2}}: orderNumber, {{3}}: billNumber, {{4}}: customerName, {{5}}: orderType,
    // {{6}}: totalAmount, {{7}}: paymentStatus, {{8}}: receiptUrl, {{9}}: storePhone, {{10}}: itemsSummary
    const mockFivestar10VarTemplate = {
      name: 'fivestar_bill_receipt',
      language: 'en_US',
      category: 'UTILITY',
      status: 'approved',
      bodyVariables: [
        { key: '1' }, { key: '2' }, { key: '3' }, { key: '4' }, { key: '5' },
        { key: '6' }, { key: '7' }, { key: '8' }, { key: '9' }, { key: '10' },
      ],
      body: '🍗 *{{1}}* – Thank you for your order! 🙏\n\n📋 *Order Summary*\nOrder No: *{{2}}*\nInvoice: {{3}}\nCustomer: {{4}}\nType: {{5}}\n\n🛒 *Items Ordered:*\n{{10}}\n\n💰 *Total: ₹{{6}}*\nPayment: {{7}}\n\n📄 *View your digital bill receipt:*\n{{8}}\n\n📞 Need help? Call us: {{9}}\n\nThank you for choosing Five Star Chicken Restaurant! ✨',
    };

    const resolved10 = resolveTemplateVariables(
      mockFivestar10VarTemplate,
      {
        businessName: 'Five Star Chicken Restaurant',
        orderNumber: 'TOK-0003',
        billNumber: 'INVOICE-0051',
        customerName: 'Charan',
        orderType: 'Dine-In',
        totalAmount: '199.00',
        paymentStatus: 'PAID (ONLINE)',
        receiptUrl: 'https://fivestarnelamangala.in/bill.php?id=INVOICE-0051',
        storePhone: '+91 93533 33945',
        itemsSummary: '1. Hot Crispy Chicken Burger x 1 = ₹139\n2. Kadak Masala Chai x 1 = ₹69',
      },
    );

    assertEqual(resolved10.length, 10, 'fivestar_bill_receipt resolves all 10 variables');
    assertEqual(resolved10[0], 'Five Star Chicken Restaurant', '{{1}} is businessName');
    assertEqual(resolved10[1], 'TOK-0003', '{{2}} is orderNumber');
    assertEqual(resolved10[2], 'INVOICE-0051', '{{3}} is billNumber');
    assertEqual(resolved10[3], 'Charan', '{{4}} is customerName');
    assertEqual(resolved10[4], 'Dine-In', '{{5}} is orderType');
    assertEqual(resolved10[5], '199.00', '{{6}} is totalAmount');
    assertEqual(resolved10[6], 'PAID (ONLINE)', '{{7}} is paymentStatus');
    assertEqual(resolved10[7], 'https://fivestarnelamangala.in/bill.php?id=INVOICE-0051', '{{8}} is receiptUrl');
    assertEqual(resolved10[8], '+91 93533 33945', '{{9}} is storePhone');
    assertEqual(resolved10[9], '1. Hot Crispy Chicken Burger x 1 = ₹139\n2. Kadak Masala Chai x 1 = ₹69', '{{10}} is itemsSummary');

    // 7. Test approved fivestar_bill_v1 template explicitly
    const mockFivestarV1Template = {
      name: 'fivestar_bill_v1',
      language: 'en_US',
      category: 'UTILITY',
      status: 'approved',
      bodyVariables: [
        { key: '1' }, { key: '2' }, { key: '3' }, { key: '4' }, { key: '5' },
        { key: '6' }, { key: '7' }, { key: '8' }, { key: '9' }, { key: '10' },
      ],
      body: '🍗 *{{1}}* – Thank you for your order! 🙏\n\n📋 *Order Summary*\nOrder No: *{{2}}*\nInvoice: {{3}}\nCustomer: {{4}}\nType: {{5}}\n\n🛒 *Items Ordered:*\n{{10}}\n\n💰 *Total: ₹{{6}}*\nPayment: {{7}}\n\n📄 *View your digital bill receipt:*\n{{8}}\n\n📞 Need help? Call us: {{9}}\n\nThank you for choosing Five Star Chicken Restaurant! ✨',
    };

    const resolvedV1 = resolveTemplateVariables(
      mockFivestarV1Template,
      {
        businessName: 'Five Star',
        orderNumber: 'TOK-0005',
        billNumber: 'INV-0052',
        customerName: 'Charan',
        orderType: 'Takeaway',
        totalAmount: '170.00',
        paymentStatus: 'PAID',
        receiptUrl: 'https://fivestarnelamangala.in/bill.php?id=INV-0052',
        storePhone: '+919886426278',
        itemsSummary: '1. Meal x 1 = ₹170',
      },
    );

    assertEqual(resolvedV1.length, 10, 'fivestar_bill_v1 resolves all 10 variables');
    assertEqual(resolvedV1[0], 'Five Star', 'v1 {{1}} is businessName');
    assertEqual(resolvedV1[1], 'TOK-0005', 'v1 {{2}} is orderNumber');
    assertEqual(resolvedV1[2], 'INV-0052', 'v1 {{3}} is billNumber');
    assertEqual(resolvedV1[3], 'Charan', 'v1 {{4}} is customerName');
    assertEqual(resolvedV1[4], 'Takeaway', 'v1 {{5}} is orderType');
    assertEqual(resolvedV1[5], '170.00', 'v1 {{6}} is totalAmount');
    assertEqual(resolvedV1[6], 'PAID', 'v1 {{7}} is paymentStatus');
    assertEqual(resolvedV1[7], 'https://fivestarnelamangala.in/bill.php?id=INV-0052', 'v1 {{8}} is receiptUrl');
    assertEqual(resolvedV1[8], '+919886426278', 'v1 {{9}} is storePhone');
    assertEqual(resolvedV1[9], '1. Meal x 1 = ₹170', 'v1 {{10}} is itemsSummary');

    // Test padding when template expects more variables than provided
    const padded = resolveTemplateVariables(
      {
        name: 'custom_status',
        language: 'en',
        category: 'UTILITY',
        status: 'approved',
        bodyVariables: [{ key: '1' }, { key: '2' }, { key: '3' }],
        body: 'Update: {{1}} {{2}} {{3}}',
      },
      { businessName: 'Five Star', orderNumber: 'TOK-0001' },
      ['TOK-0001'],
    );
    assertEqual(padded.length, 3, 'under-specified parameters are padded to expected count to prevent #132000');
    assertOrThrow(padded.every((v: string) => Boolean(v && v.trim())), 'all resolved variables are non-empty strings');

    // Test fivestar_lucky_draw_coupon preserves exact Meta {{1}}..{{6}} positional order
    const couponResolved = resolveTemplateVariables(
      {
        name: 'fivestar_lucky_draw_coupon',
        language: 'en_US',
        category: 'MARKETING',
        status: 'approved',
        bodyVariables: [{ key: '1' }, { key: '2' }, { key: '3' }, { key: '4' }, { key: '5' }, { key: '6' }],
        body: '🎟️ *LUCKY DRAW COUPON - {{6}}*\n\nHi {{1}}, thank you for your order! Your Bill #{{3}} ({{4}}) has qualified for our Lucky Draw.\n\n*Your Coupon Code:* {{2}}\n*Points Earned:* {{5}} pts',
      },
      { businessName: 'Five Star Chicken', customerName: 'Arjun Rao', billNumber: 'INV-0014', totalAmount: '₹750.00' },
      ['Arjun Rao', 'FS-48291A', 'INV-0014', '₹750.00', '750', 'Five Star Chicken'],
    );
    assertEqual(couponResolved.length, 6, 'fivestar_lucky_draw_coupon resolves all 6 variables');
    assertEqual(couponResolved[0], 'Arjun Rao', 'coupon {{1}} is customerName');
    assertEqual(couponResolved[1], 'FS-48291A', 'coupon {{2}} is couponCode');
    assertEqual(couponResolved[2], 'INV-0014', 'coupon {{3}} is billNumber');
    assertEqual(couponResolved[3], '₹750.00', 'coupon {{4}} is totalAmount');
    assertEqual(couponResolved[4], '750', 'coupon {{5}} is points');
    assertEqual(couponResolved[5], 'Five Star Chicken', 'coupon {{6}} is businessName');
  } finally {
    server.close();
    closeDatabase();
    fs.rmSync(testDir, { recursive: true, force: true });
    Module._load = originalLoad;
  }

  const results = getResults();
  if (results.failed > 0) process.exit(1);
}

main().catch((error: any) => {
  console.error(error);
  Module._load = originalLoad;
  fs.rmSync(testDir, { recursive: true, force: true });
  process.exit(1);
});
