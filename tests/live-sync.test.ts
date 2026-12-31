/**
 * Integration and contract tests for DinZin Live Sync to Shared Hosting.
 */
const Module = require('module');
const originalLoad = Module._load;
const fs = require('fs');
const os = require('os');
const path = require('path');
const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-livesync-'));
Module._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === 'electron') return { app: { isPackaged: true, getPath: () => testDir, getVersion: () => 'test' } };
  return originalLoad.apply(this, arguments as any);
};

const {
  initTestDb, createApp, startServer, seedOwnerUser,
  api, assertEqual, assertOrThrow, getResults, closeDatabase,
} = require('./helpers/test-setup');
const { liveSyncRoutes } = require('../main/routes/live-sync');
const {
  getLiveSyncConfig,
  updateLiveSyncConfig,
  buildLiveSyncPayload,
  pushLiveSync,
  resetLiveSyncCaches,
  testLiveSyncConnection,
  stopLiveSync,
} = require('../main/services/live-sync');
const { buildMenuCatalog, pollOnlineOrders, getLastOnlineOrderPollState, resetOnlineOrdersPollingCaches } = require('../main/services/online-orders');
const http = require('http');
const { execFileSync, spawn } = require('child_process');

async function main() {
  const db = initTestDb();
  const { authHeader } = seedOwnerUser(db);
  const app = createApp({ '/api/live-sync': liveSyncRoutes });
  const { baseUrl, server } = await startServer(app);

  try {
    // 1. Initial config defaults
    const initialConfig = getLiveSyncConfig();
    assertEqual(initialConfig.enabled, false, 'Live sync is initially disabled');
    assertEqual(initialConfig.syncUrl, '', 'Live sync URL is initially empty');
    assertEqual(initialConfig.apiKey, '', 'Live sync API key is initially empty');
    assertEqual(initialConfig.intervalSeconds, 30, 'Live sync default interval is 30s');

    // 2. Update config in database
    const updated = updateLiveSyncConfig({
      enabled: true,
      syncUrl: 'https://example.com/dashboard/sync.php',
      apiKey: 'test_secret_key_9988',
      intervalSeconds: 15,
    });
    assertEqual(updated.enabled, true, 'Updated config has enabled=true');
    assertEqual(updated.syncUrl, 'https://example.com/dashboard/sync.php', 'Updated sync URL saved');
    assertEqual(updated.apiKey, 'test_secret_key_9988', 'Updated API key saved');
    assertEqual(updated.intervalSeconds, 15, 'Updated interval saved');

    // 3. Verify persistence
    const reloaded = getLiveSyncConfig();
    assertEqual(reloaded.enabled, true, 'Config persists enabled status');
    assertEqual(reloaded.apiKey, 'test_secret_key_9988', 'Config persists API key');

    // 4. Test snapshot payload generation
    const payload = buildLiveSyncPayload();
    assertOrThrow(payload !== null && typeof payload === 'object', 'Payload is non-null object');
    assertOrThrow(payload.store && typeof payload.store.name === 'string', 'Payload contains store info');
    assertOrThrow(payload.today && typeof payload.today.net_sales === 'number', 'Payload contains today sales');
    assertOrThrow(payload.comparison && typeof payload.comparison.yesterday === 'object', 'Payload contains comparison metrics');
    assertOrThrow(payload.operations && typeof payload.operations.peak_hour === 'object', 'Payload contains operations & peak hour');
    assertOrThrow(Array.isArray(payload.categories), 'Payload categories is an array');
    assertOrThrow(Array.isArray(payload.staff_sales), 'Payload staff_sales is an array');
    assertOrThrow(Array.isArray(payload.recent_bills), 'Payload recent_bills is an array');
    assertOrThrow(Array.isArray(payload.active_orders), 'Payload active_orders is an array');
    assertOrThrow(Array.isArray(payload.payment_methods), 'Payload payment_methods is an array');
    assertOrThrow(Array.isArray(payload.hourly_sales), 'Payload hourly_sales is an array');
    assertEqual(payload.hourly_sales.length, 24, 'Payload hourly_sales has 24 hours');
    assertOrThrow(typeof payload.menu_hash === 'string' && payload.menu_hash.length === 64, 'Payload contains SHA-256 menu_hash');
    assertOrThrow(payload.menu_catalog && typeof payload.menu_catalog === 'object', 'Payload includes menu_catalog initially');

    // 4a. Verify buildMenuCatalog strips inline Base64 data URIs while keeping normal image paths
    db.prepare(`
      INSERT INTO categories (id, name, slug, image_url, is_active, sort_order)
      VALUES ('cat-test-b64', 'Test B64', 'test-b64', 'data:image/png;base64,AAAA', 1, 1)
    `).run();
    db.prepare(`
      INSERT INTO products (id, category_id, name, price, image_url, is_active, sort_order)
      VALUES ('prod-b64', 'cat-test-b64', 'Base64 Burger', 199, 'data:image/webp;base64,BBBB', 1, 1),
             ('prod-url', 'cat-test-b64', 'Path Burger', 249, '/images/menu/path-burger.jpg', 1, 2)
    `).run();
    const catalog = buildMenuCatalog(db);
    const catB64 = catalog.categories.find((c: any) => c.id === 'cat-test-b64');
    const prodB64 = catalog.items.find((i: any) => i.id === 'prod-b64');
    const prodUrl = catalog.items.find((i: any) => i.id === 'prod-url');
    assertEqual(catB64?.image_url, null, 'buildMenuCatalog strips base64 data URI from category image_url');
    assertEqual(prodB64?.image, '', 'buildMenuCatalog strips base64 data URI from product image');
    assertEqual(prodUrl?.image, '/images/menu/path-burger.jpg', 'buildMenuCatalog preserves relative/URL product image path');

    // 4b. Test menu_catalog deduplication, header auth (no ?key= in URL), and 304 polling
    const capturedRequests: { method: string; url: string; headers: Record<string, unknown>; body: any }[] = [];
    let pollCount = 0;
    const mockSyncServer = http.createServer((req: any, res: any) => {
      let rawBody = '';
      req.on('data', (chunk: Buffer) => { rawBody += chunk.toString(); });
      req.on('end', () => {
        const parsed = rawBody ? JSON.parse(rawBody) : null;
        capturedRequests.push({ method: req.method, url: req.url, headers: req.headers, body: parsed });

        if (req.url.includes('action=get_orders')) {
          pollCount += 1;
          if (pollCount === 1) {
            res.writeHead(200, { 'Content-Type': 'application/json', 'ETag': '"orders-v1"' });
            res.end(JSON.stringify({ ok: true, count: 0, orders: [] }));
          } else {
            res.writeHead(304);
            res.end();
          }
          return;
        }

        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, message: 'Synced successfully' }));
      });
    });

    await new Promise<void>((resolve) => mockSyncServer.listen(0, '127.0.0.1', () => resolve()));
    const mockPort = (mockSyncServer.address() as any).port;
    const mockSyncUrl = `http://127.0.0.1:${mockPort}/sync.php`;

    try {
      resetLiveSyncCaches();
      updateLiveSyncConfig({ enabled: true, syncUrl: mockSyncUrl, apiKey: 'header_only_secret' });

      const push1 = await pushLiveSync();
      assertEqual(push1.ok, true, 'First pushLiveSync succeeds');
      assertEqual(capturedRequests[0].url.includes('key='), false, 'pushLiveSync does not leak API key in URL query string');
      assertEqual(capturedRequests[0].headers['x-api-key'], 'header_only_secret', 'pushLiveSync sends X-API-Key header');
      assertOrThrow(Boolean(capturedRequests[0].body.menu_catalog), 'First push includes menu_catalog');

      const push2 = await pushLiveSync();
      assertEqual(push2.ok, true, 'Second pushLiveSync succeeds');
      assertEqual(capturedRequests[1].body.menu_catalog, undefined, 'Second push omits unchanged menu_catalog');
      assertEqual(capturedRequests[1].body.menu_hash, capturedRequests[0].body.menu_hash, 'Second push still sends menu_hash');

      const pushForced = await pushLiveSync({ force: true });
      assertEqual(pushForced.ok, true, 'Forced pushLiveSync succeeds');
      assertOrThrow(Boolean(capturedRequests[2].body.menu_catalog), 'Forced push includes menu_catalog');

      const p1 = await pollOnlineOrders(mockSyncUrl, 'header_only_secret');
      assertEqual(p1, 0, 'First poll returns 0 orders');
      assertEqual(capturedRequests[3].url.includes('key='), false, 'pollOnlineOrders does not leak API key in URL query string');
      assertEqual(capturedRequests[3].headers['x-api-key'], 'header_only_secret', 'pollOnlineOrders sends X-API-Key header');

      const p2 = await pollOnlineOrders(mockSyncUrl, 'header_only_secret');
      assertEqual(p2, 0, 'Second poll handles 304 Not Modified cleanly');
      assertEqual(capturedRequests[4].headers['if-none-match'], '"orders-v1"', 'Second poll sends If-None-Match ETag header');

      // 4c. Test HTTP 508 backoff and forced recovery
      let return508 = true;
      const backoffRequests: string[] = [];
      const mock508Server = http.createServer((req: any, res: any) => {
        req.resume();
        req.on('end', () => {
          backoffRequests.push(req.url || '');
          if (return508) {
            res.writeHead(508, { 'Content-Type': 'text/plain' });
            res.end('Resource Limit Is Reached');
            return;
          }
          if ((req.url || '').includes('action=get_orders')) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, count: 0, orders: [] }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, message: 'Synced successfully' }));
        });
      });
      await new Promise<void>((resolve) => mock508Server.listen(0, '127.0.0.1', () => resolve()));
      const port508 = (mock508Server.address() as any).port;
      const url508 = `http://127.0.0.1:${port508}/sync.php`;
      try {
        resetLiveSyncCaches();
        resetOnlineOrdersPollingCaches();
        updateLiveSyncConfig({ enabled: true, syncUrl: url508, apiKey: 'key_508' });

        const fail508 = await pushLiveSync();
        assertEqual(fail508.ok, false, 'HTTP 508 push returns ok=false');
        assertOrThrow(fail508.message.includes('508'), 'HTTP 508 push surfaces 508 error');

        const reqCountAfterFail = backoffRequests.length;
        const skippedDuringBackoff = await pushLiveSync();
        assertEqual(skippedDuringBackoff.ok, false, 'Non-forced push during backoff returns ok=false');
        assertEqual(backoffRequests.length, reqCountAfterFail, 'Backoff skips redundant HTTP call to overloaded server');

        await pollOnlineOrders(url508, 'key_508');
        assertEqual(getLastOnlineOrderPollState().ok, false, 'pollOnlineOrders records failed state on HTTP 508');
        assertEqual(getLastOnlineOrderPollState().status, 508, 'pollOnlineOrders records HTTP 508 status');

        return508 = false;
        const forcedOk = await pushLiveSync({ force: true });
        assertEqual(forcedOk.ok, true, 'Forced push bypasses backoff and clears error on 200');
        await pollOnlineOrders(url508, 'key_508');
        assertEqual(getLastOnlineOrderPollState().ok, true, 'pollOnlineOrders resets state on 200');
      } finally {
        mock508Server.close();
      }

      // 4c-2. Test HTTP 413 recovery: fallback without menu_catalog + backoff when 413 persists
      let rejectAll413 = false;
      const push413Requests: { hasMenu: boolean }[] = [];
      const mock413Server = http.createServer((req: any, res: any) => {
        let rawBody = '';
        req.on('data', (chunk: Buffer) => { rawBody += chunk.toString(); });
        req.on('end', () => {
          const parsed = rawBody ? JSON.parse(rawBody) : {};
          const hasMenu = Boolean(parsed.menu_catalog);
          push413Requests.push({ hasMenu });
          if (rejectAll413 || hasMenu) {
            res.writeHead(413, { 'Content-Type': 'text/plain' });
            res.end('Payload Too Large');
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, message: 'Synced successfully' }));
        });
      });
      await new Promise<void>((resolve) => mock413Server.listen(0, '127.0.0.1', () => resolve()));
      const port413 = (mock413Server.address() as any).port;
      const url413 = `http://127.0.0.1:${port413}/sync.php`;
      try {
        resetLiveSyncCaches();
        updateLiveSyncConfig({ enabled: true, syncUrl: url413, apiKey: 'key_413' });

        const recovered = await pushLiveSync();
        assertEqual(recovered.ok, true, 'HTTP 413 with menu_catalog immediately retries without menu_catalog and succeeds');
        assertEqual(push413Requests.length, 2, 'HTTP 413 fallback performs initial push plus one sales-only retry');
        assertEqual(push413Requests[0].hasMenu, true, 'First attempt included menu_catalog');
        assertEqual(push413Requests[1].hasMenu, false, 'Retry omitted menu_catalog');

        const subsequent = await pushLiveSync();
        assertEqual(subsequent.ok, true, 'Subsequent non-forced push succeeds');
        assertEqual(push413Requests.length, 3, 'Subsequent push skips rejected menu_catalog');
        assertEqual(push413Requests[2].hasMenu, false, 'Subsequent push does not re-trigger 413 with rejected menu_catalog');

        rejectAll413 = true;
        const hardFail413 = await pushLiveSync();
        assertEqual(hardFail413.ok, false, 'Persistent HTTP 413 without menu_catalog returns ok=false');
        assertOrThrow(hardFail413.message.includes('413'), 'Persistent HTTP 413 surfaces 413 error');
        const reqsBeforeBackoff = push413Requests.length;
        const backedOff = await pushLiveSync();
        assertEqual(backedOff.ok, false, 'Non-forced push during 413 backoff returns ok=false');
        assertEqual(push413Requests.length, reqsBeforeBackoff, '413 backoff prevents hammering server');
      } finally {
        mock413Server.close();
      }

      // 4d. Real PHP bridge integration test (sync.php + api.php) when php CLI is available
      let phpAvailable = false;
      try {
        execFileSync('php', ['-v'], { stdio: 'ignore' });
        phpAvailable = true;
      } catch {
        phpAvailable = false;
      }
      if (phpAvailable) {
        const phpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'flo-php-bridge-'));
        const dashDir = path.join(phpRoot, 'dashboard');
        const dataDir = path.join(dashDir, 'data');
        fs.mkdirSync(dataDir, { recursive: true });
        const srcBridge = path.resolve(__dirname, '../sharedhost-mobile');
        fs.copyFileSync(path.join(srcBridge, 'sync.php'), path.join(dashDir, 'sync.php'));
        fs.copyFileSync(path.join(srcBridge, 'api.php'), path.join(dashDir, 'api.php'));
        fs.writeFileSync(
          path.join(dashDir, 'config.php'),
          `<?php return ['api_key' => 'php_test_key', 'dashboard_pin' => '', 'store_name' => 'Test Store', 'data_file' => __DIR__ . '/data/live_data.json', 'razorpay_enabled' => true, 'razorpay_key_id' => 'rzp_test_123'];`,
        );

        const net = require('net');
        const freePort: number = await new Promise((resolve, reject) => {
          const srv = net.createServer();
          srv.listen(0, '127.0.0.1', () => {
            const addr = srv.address();
            srv.close(() => resolve(addr.port));
          });
          srv.on('error', reject);
        });

        const phpProc = spawn('php', ['-S', `127.0.0.1:${freePort}`, '-t', phpRoot], { stdio: 'ignore' });
        const phpSyncUrl = `http://127.0.0.1:${freePort}/dashboard/sync.php`;
        const phpApiUrl = `http://127.0.0.1:${freePort}/dashboard/api.php`;
        try {
          // Wait for PHP server readiness
          let ready = false;
          for (let attempt = 0; attempt < 25; attempt++) {
            try {
              const r = await fetch(`${phpApiUrl}?action=payment_config`);
              if (r.ok) { ready = true; break; }
            } catch {
              // retry
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          assertOrThrow(ready, 'PHP bridge test server started');

          const preCfg = await (await fetch(`${phpApiUrl}?action=payment_config`)).json() as any;
          assertEqual(preCfg.pos_online, false, 'PHP bridge reports pos_online=false before POS sync');

          resetLiveSyncCaches();
          resetOnlineOrdersPollingCaches();
          updateLiveSyncConfig({ enabled: true, syncUrl: phpSyncUrl, apiKey: 'php_test_key' });
          const phpPush = await pushLiveSync({ force: true });
          assertEqual(phpPush.ok, true, 'POS pushLiveSync succeeds against real sync.php');
          assertEqual(fs.existsSync(path.join(dashDir, 'dashboard', 'data')), false, 'sync.php never creates bogus nested dashboard/dashboard/data directory');
          assertEqual(fs.existsSync(path.join(dashDir, 'sharedhost-mobile', 'data')), false, 'sync.php never creates bogus nested dashboard/sharedhost-mobile/data directory');

          const postCfg = await (await fetch(`${phpApiUrl}?action=payment_config`)).json() as any;
          assertEqual(postCfg.pos_online, true, 'PHP bridge reports pos_online=true after POS sync');
          assertEqual(postCfg.store_open, true, 'PHP bridge reports store_open=true after POS sync');

          const liveDataRes = await (await fetch(`${phpApiUrl}?action=data`)).json() as any;
          assertEqual(liveDataRes.menu_catalog, undefined, 'sync.php strips menu_catalog before writing live_data.json');
          assertEqual(liveDataRes.api_key, undefined, 'sync.php strips api_key before writing live_data.json');
          const menuRes = await (await fetch(`${phpApiUrl}?action=menu`)).json() as any;
          assertOrThrow(Array.isArray(menuRes.items) && menuRes.items.length >= 2, 'api.php?action=menu still serves menu_catalog.json');

          const submitRes = await fetch(`${phpApiUrl}?action=submit_order`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              customer_name: 'PHP Bridge Customer',
              customer_phone: '9886426278',
              order_type: 'takeaway',
              items: [{ id: 'item-1', name: 'Test Coffee', price: 120, quantity: 1 }],
              total: 120,
              payment_status: 'paid',
              payment_method: 'online',
              payment_id: 'pay_php_test_1',
            }),
          });
          const submitJson = await submitRes.json() as any;
          assertEqual(submitJson.ok, true, 'api.php submit_order succeeds');

          const ingestedCount = await pollOnlineOrders(phpSyncUrl, 'php_test_key');
          assertEqual(ingestedCount, 1, 'POS pollOnlineOrders ingests and acknowledges 1 order from real sync.php');

          const afterAckPoll = await pollOnlineOrders(phpSyncUrl, 'php_test_key');
          assertEqual(afterAckPoll, 0, 'Subsequent poll returns 0 pending orders after ack_orders');

          // Verify Apache-style -gzip ETag still triggers 304 Not Modified on sync.php
          const firstGet = await fetch(`${phpSyncUrl}?action=get_orders`, { headers: { 'X-API-Key': 'php_test_key' } });
          const rawEtag = firstGet.headers.get('etag') || '';
          const gzipEtag = rawEtag.replace(/"$/, '-gzip"');
          const secondGet = await fetch(`${phpSyncUrl}?action=get_orders`, {
            headers: { 'X-API-Key': 'php_test_key', 'If-None-Match': gzipEtag },
          });
          assertEqual(secondGet.status, 304, 'sync.php honors If-None-Match even with -gzip ETag suffix');
        } finally {
          phpProc.kill();
          try { fs.rmSync(phpRoot, { recursive: true, force: true }); } catch {}
        }
      }
    } finally {
      mockSyncServer.close();
    }

    // 5. Test Live Sync API: GET /api/live-sync/config
    const resGet = await api(baseUrl, '/api/live-sync/config', {
      headers: authHeader,
    });
    assertEqual(resGet.status, 200, 'GET /api/live-sync/config returns 200 with auth');
    assertEqual(resGet.data.config.enabled, true, 'GET /api/live-sync/config returns current config');

    // 6. Test Live Sync API: POST /api/live-sync/config
    const resPost = await api(baseUrl, '/api/live-sync/config', {
      method: 'POST',
      headers: authHeader,
      body: { intervalSeconds: 45 },
    });
    assertEqual(resPost.status, 200, 'POST /api/live-sync/config returns 200');
    assertEqual(resPost.data.config.intervalSeconds, 45, 'POST updated interval to 45');

    // 7. Connection test rejects empty URL
    const testResult = await testLiveSyncConnection('', '');
    assertEqual(testResult.ok, false, 'testLiveSyncConnection rejects empty URL');

    const resTest = await api(baseUrl, '/api/live-sync/test', {
      method: 'POST',
      headers: authHeader,
      body: { syncUrl: '', apiKey: '' },
    });
    assertEqual(resTest.status, 200, 'POST /api/live-sync/test returns 200 response envelope');
    assertEqual(resTest.data.ok, false, 'POST /api/live-sync/test indicates failure for empty params');

    // 8. Test unauthenticated request rejection
    const unauth = await api(baseUrl, '/api/live-sync/config');
    assertEqual(unauth.status, 401, 'Unauthenticated GET /api/live-sync/config returns 401');

  } finally {
    stopLiveSync();
    server.close();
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
