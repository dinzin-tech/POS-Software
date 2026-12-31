<?php
/**
 * DinZin POS - Webhook Sync Receiver Endpoint
 * Receives live POS updates and saves them atomically for the mobile dashboard.
 */

declare(strict_types=1);

// Disable error display in production to avoid corrupting JSON output
ini_set('display_errors', '0');
error_reporting(E_ALL);

// Load configuration
$configFile = __DIR__ . '/config.php';
if (!file_exists($configFile)) {
    http_response_code(500);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode(['ok' => false, 'error' => 'config.php not found']);
    exit;
}

$config = require $configFile;

// CORS headers
header('Access-Control-Allow-Origin: *');
header('Access-Control-Allow-Methods: POST, OPTIONS, GET');
header('Access-Control-Allow-Headers: Content-Type, X-API-Key, Authorization');

if ($_SERVER['REQUEST_METHOD'] === 'OPTIONS') {
    http_response_code(204);
    exit;
}

header('Content-Type: application/json; charset=utf-8');

// Allow GET for ping / health-check or order polling if API key matches
$action = $_GET['action'] ?? ($_POST['action'] ?? '');

// Multi-source API Key extraction (handles Apache, FastCGI, suPHP, mod_rewrite REDIRECT_ prefixes)
$providedKey = $_SERVER['HTTP_X_API_KEY']
    ?? ($_SERVER['REDIRECT_HTTP_X_API_KEY']
    ?? ($_GET['key']
    ?? ($_POST['key'] ?? '')));

if (empty($providedKey) && !empty($_SERVER['HTTP_AUTHORIZATION'])) {
    $authHeader = (string)$_SERVER['HTTP_AUTHORIZATION'];
    if (stripos($authHeader, 'Bearer ') === 0) {
        $providedKey = trim(substr($authHeader, 7));
    }
}
if (empty($providedKey) && !empty($_SERVER['REDIRECT_HTTP_AUTHORIZATION'])) {
    $authHeader = (string)$_SERVER['REDIRECT_HTTP_AUTHORIZATION'];
    if (stripos($authHeader, 'Bearer ') === 0) {
        $providedKey = trim(substr($authHeader, 7));
    }
}

if (empty($providedKey) && function_exists('getallheaders')) {
    $allH = getallheaders();
    foreach ($allH as $hK => $hV) {
        if (strcasecmp($hK, 'X-API-Key') === 0) {
            $providedKey = (string)$hV;
            break;
        }
        if (strcasecmp($hK, 'Authorization') === 0 && stripos((string)$hV, 'Bearer ') === 0) {
            $providedKey = trim(substr((string)$hV, 7));
            break;
        }
    }
}

// Fallback to JSON payload api_key if sent via POST
$rawInputCached = null;
if (empty($providedKey) && $_SERVER['REQUEST_METHOD'] === 'POST') {
    $rawInputCached = file_get_contents('php://input');
    if (!empty($rawInputCached)) {
        $parsedBody = json_decode($rawInputCached, true);
        if (is_array($parsedBody) && !empty($parsedBody['api_key'])) {
            $providedKey = (string)$parsedBody['api_key'];
        }
    }
}

// Authenticate API Key
if (empty($config['api_key']) || !hash_equals((string)$config['api_key'], (string)$providedKey)) {
    http_response_code(401);
    echo json_encode(['ok' => false, 'error' => 'Unauthorized: Invalid or missing API Key']);
    exit;
}

$dataDir = __DIR__ . '/data';
if (!is_dir($dataDir)) {
    @mkdir($dataDir, 0755, true);
}
$pendingOrdersFile = $dataDir . '/pending_orders.json';
$completedOrdersFile = $dataDir . '/completed_orders.json';
$heartbeatFile = $dataDir . '/pos_heartbeat.json';

/** Existing valid data directories across root, dashboard, and sharedhost-mobile deployments (never creates bogus nested dirs) */
function getCandidateDataDirs(string $dataDir): array {
    $parent = dirname($dataDir);
    $baseName = basename($parent);
    $dirs = [$dataDir];
    if ($baseName === 'dashboard' || $baseName === 'sharedhost-mobile') {
        $webRoot = dirname($parent);
        foreach ([$webRoot . '/data', $webRoot . '/dashboard/data', $webRoot . '/sharedhost-mobile/data'] as $cand) {
            if ($cand !== $dataDir && is_dir($cand)) {
                $dirs[] = $cand;
            }
        }
    } else {
        foreach ([$parent . '/dashboard/data', $parent . '/sharedhost-mobile/data'] as $cand) {
            if ($cand !== $dataDir && is_dir($cand)) {
                $dirs[] = $cand;
            }
        }
    }
    $unique = [];
    $seenReal = [];
    foreach ($dirs as $d) {
        $rp = @realpath($d);
        $key = $rp !== false ? $rp : $d;
        if (!isset($seenReal[$key])) {
            $seenReal[$key] = true;
            $unique[] = $d;
        }
    }
    return $unique;
}

/** Extract If-None-Match header across Apache/LiteSpeed/FastCGI variants, normalized without W/ or -gzip */
function extractNormalizedIfNoneMatch(): string {
    $raw = $_SERVER['HTTP_IF_NONE_MATCH']
        ?? ($_SERVER['REDIRECT_HTTP_IF_NONE_MATCH'] ?? '');
    if ($raw === '' && function_exists('getallheaders')) {
        foreach (getallheaders() as $hK => $hV) {
            if (strcasecmp($hK, 'If-None-Match') === 0) {
                $raw = (string)$hV;
                break;
            }
        }
    }
    $raw = trim((string)$raw);
    if ($raw === '') return '';
    // Strip weak prefix W/ and optional Apache -gzip suffix
    $raw = preg_replace('/^W\//i', '', $raw) ?? $raw;
    $raw = trim($raw, "\"' \t\r\n");
    $raw = preg_replace('/-gzip$/i', '', $raw) ?? $raw;
    return $raw;
}

$candidateDirs = getCandidateDataDirs($dataDir);

// Record live POS heartbeat whenever authenticated request reaches sync endpoint
// Throttle disk writes to once every 30 seconds to minimize shared-host disk IOPS
$nowTime = time();
$hbFile = $dataDir . '/pos_heartbeat.json';
clearstatcache(true, $hbFile);
$lastHbWrite = file_exists($hbFile) ? (int)@filemtime($hbFile) : 0;

if (($nowTime - $lastHbWrite) >= 30 || $action === 'set_store_status') {
    $hbPayload = json_encode([
        'last_seen' => $nowTime,
        'last_seen_iso' => date('c', $nowTime),
        'action' => $action ?: 'push_sync',
        'ip' => $_SERVER['REMOTE_ADDR'] ?? '',
    ], JSON_UNESCAPED_SLASHES);

    @file_put_contents($hbFile, $hbPayload, LOCK_EX);
    foreach ($candidateDirs as $cDir) {
        if ($cDir !== $dataDir && is_dir($cDir)) {
            @file_put_contents($cDir . '/pos_heartbeat.json', $hbPayload, LOCK_EX);
        }
    }
}

// Action: SET STORE STATUS (POS explicitly toggles open/closed or notifies shutdown)
if ($action === 'set_store_status') {
    $rawInput = $rawInputCached ?? file_get_contents('php://input');
    $payload = json_decode($rawInput ?: '[]', true) ?: $_POST;

    $isOpen = !empty($payload['is_open']);
    $statusText = $payload['status_text'] ?? ($isOpen ? 'Open Now' : 'Currently Closed');
    $message = $payload['message'] ?? ($isOpen ? 'Kitchen Active & Accepting Orders' : 'Restaurant POS is closed.');

    $storeStatus = [
        'synced_at' => date('c'),
        'last_heartbeat' => $isOpen ? time() : 0,
        'is_open' => $isOpen,
        'status_text' => $statusText,
        'message' => $message,
        'opening_hours' => $payload['opening_hours'] ?? null,
    ];

    foreach ($candidateDirs as $cDir) {
        if (!is_dir($cDir)) continue;
        @file_put_contents($cDir . '/store_status.json', json_encode($storeStatus, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), LOCK_EX);
        if (!$isOpen) {
            @file_put_contents($cDir . '/pos_heartbeat.json', json_encode(['last_seen' => 0, 'last_seen_iso' => null, 'action' => 'closed'], JSON_UNESCAPED_SLASHES), LOCK_EX);
        } else {
            @file_put_contents($cDir . '/pos_heartbeat.json', json_encode(['last_seen' => time(), 'last_seen_iso' => date('c'), 'action' => 'open'], JSON_UNESCAPED_SLASHES), LOCK_EX);
        }
    }

    echo json_encode([
        'ok' => true,
        'is_open' => $isOpen,
        'status_text' => $statusText,
        'message' => $message,
    ]);
    exit;
}

// Action: GET ORDERS (Local POS polls for new online orders)
if ($action === 'get_orders') {
    $candidateFiles = [];
    foreach ($candidateDirs as $cDir) {
        $candidateFiles[] = $cDir . '/pending_orders.json';
    }
    $candidateFiles = array_unique($candidateFiles);

    // Lightweight conditional check before reading/decoding JSON
    $latestMtime = 0;
    $fingerprintParts = [];
    foreach ($candidateFiles as $filePath) {
        clearstatcache(true, $filePath);
        if (file_exists($filePath)) {
            $mtime = (int)@filemtime($filePath);
            $size = (int)@filesize($filePath);
            if ($mtime > $latestMtime) {
                $latestMtime = $mtime;
            }
            $fingerprintParts[] = $filePath . ':' . $mtime . ':' . $size;
        }
    }
    $etagHash = md5(implode('|', $fingerprintParts));
    $etag = '"' . $etagHash . '"';
    header('Cache-Control: no-store, no-cache, must-revalidate');
    header('ETag: ' . $etag);
    if ($latestMtime > 0) {
        header('Last-Modified: ' . gmdate('D, d M Y H:i:s', $latestMtime) . ' GMT');
    }

    $ifNoneMatch = extractNormalizedIfNoneMatch();
    if ($ifNoneMatch !== '' && $ifNoneMatch === $etagHash) {
        http_response_code(304);
        exit;
    }
    $ifModifiedSince = trim((string)($_SERVER['HTTP_IF_MODIFIED_SINCE'] ?? ($_SERVER['REDIRECT_HTTP_IF_MODIFIED_SINCE'] ?? '')));
    if ($ifNoneMatch === '' && $ifModifiedSince !== '' && $latestMtime > 0) {
        $imsTime = strtotime($ifModifiedSince);
        if ($imsTime !== false && $imsTime >= $latestMtime) {
            http_response_code(304);
            exit;
        }
    }

    $orders = [];
    $seen = [];
    foreach ($candidateFiles as $filePath) {
        clearstatcache(true, $filePath);
        if (file_exists($filePath)) {
            $raw = '';
            $fp = @fopen($filePath, 'r');
            if ($fp) {
                if (@flock($fp, LOCK_SH)) {
                    $raw = stream_get_contents($fp) ?: '';
                    @flock($fp, LOCK_UN);
                }
                @fclose($fp);
            }
            $decoded = json_decode($raw ?: '[]', true);
            if (is_array($decoded)) {
                foreach ($decoded as $ord) {
                    $id = $ord['order_id'] ?? ($ord['id'] ?? '');
                    if ($id !== '' && !isset($seen[$id])) {
                        $seen[$id] = true;
                        $orders[] = $ord;
                    }
                }
            }
        }
    }

    echo json_encode([
        'ok' => true,
        'count' => count($orders),
        'orders' => $orders,
        'server_time' => date('c'),
    ]);
    exit;
}

// Action: ACKNOWLEDGE ORDERS (Local POS acknowledges orders have been processed, KOT printed)
if ($action === 'ack_orders') {
    $rawInput = file_get_contents('php://input');
    $payload = json_decode($rawInput ?: '[]', true) ?: $_POST;
    $ackIds = $payload['order_ids'] ?? [];
    if (!is_array($ackIds) && !empty($payload['order_id'])) {
        $ackIds = [$payload['order_id']];
    }

    if (empty($ackIds)) {
        echo json_encode(['ok' => true, 'message' => 'No order IDs to acknowledge']);
        exit;
    }

    $ackMap = array_flip($ackIds);
    $acknowledged = [];
    $remainingIds = [];

    $candidateFiles = [];
    foreach ($candidateDirs as $cDir) {
        $candidateFiles[] = $cDir . '/pending_orders.json';
    }
    $candidateFiles = array_unique($candidateFiles);

    foreach ($candidateFiles as $filePath) {
        if (!file_exists($filePath)) continue;
        $fp = fopen($filePath, 'c+');
        if ($fp && flock($fp, LOCK_EX)) {
            $raw = stream_get_contents($fp);
            $current = json_decode($raw ?: '[]', true);
            $pending = [];
            if (is_array($current)) {
                foreach ($current as $ord) {
                    $id = $ord['order_id'] ?? ($ord['id'] ?? '');
                    $num = $ord['order_number'] ?? '';
                    $isMatch = $id !== '' ? isset($ackMap[$id]) : (!empty($num) && isset($ackMap[$num]));
                    if ($isMatch) {
                        $ord['acknowledged_at'] = date('c');
                        $ord['status'] = 'synced';
                        $acknowledged[] = $ord;
                    } else {
                        $pending[] = $ord;
                        if ($id !== '') $remainingIds[$id] = true;
                    }
                }
            }
            ftruncate($fp, 0);
            rewind($fp);
            fwrite($fp, json_encode(array_values($pending), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
            fflush($fp);
            flock($fp, LOCK_UN);
            fclose($fp);
        }
    }

    // Append to completed orders log across candidate directories
    if (!empty($acknowledged)) {
        foreach ($candidateDirs as $cDir) {
            $cFile = $cDir . '/completed_orders.json';
            $fpC = fopen($cFile, 'c+');
            if ($fpC && flock($fpC, LOCK_EX)) {
                $rawC = stream_get_contents($fpC);
                $history = json_decode($rawC ?: '[]', true);
                if (!is_array($history)) $history = [];
                foreach ($acknowledged as $a) {
                    $history[] = $a;
                }
                // Keep last 500 completed orders
                if (count($history) > 500) {
                    $history = array_slice($history, -500);
                }
                ftruncate($fpC, 0);
                rewind($fpC);
                fwrite($fpC, json_encode($history, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
                fflush($fpC);
                flock($fpC, LOCK_UN);
                fclose($fpC);
            }
        }
    }

    echo json_encode([
        'ok' => true,
        'message' => 'Orders acknowledged successfully',
        'acknowledged_count' => count($acknowledged),
        'remaining_pending' => count($remainingIds),
    ]);
    exit;
}

// Action: PUBLISH RECEIPT (POS publishes official thermal bill receipt)
if ($action === 'publish_receipt') {
    $rawReceipt = $rawInputCached ?? file_get_contents('php://input');
    $payload = json_decode($rawReceipt ?: '[]', true) ?: $_POST;

    $receiptId = preg_replace('/[^a-zA-Z0-9_\-]/', '', (string)($payload['receipt_id'] ?? ($payload['order_id'] ?? '')));
    if ($receiptId === '') {
        $receiptId = 'REC-' . date('ymd-His') . '-' . mt_rand(100, 999);
    }

    $payload['receipt_id'] = $receiptId;
    $retentionSeconds = 4 * 86400;
    $payload['stored_at'] = time();
    $payload['expires_at'] = time() + $retentionSeconds;

    $aliasNum = !empty($payload['order_number']) ? preg_replace('/[^a-zA-Z0-9_\-]/', '', (string)$payload['order_number']) : '';
    $aliasBill = !empty($payload['bill_number']) ? preg_replace('/[^a-zA-Z0-9_\-]/', '', (string)$payload['bill_number']) : '';
    $aliasOriginal = !empty($payload['original_token']) ? preg_replace('/[^a-zA-Z0-9_\-]/', '', (string)$payload['original_token']) : '';

    $encodedReceipt = json_encode($payload, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    foreach ($candidateDirs as $cDir) {
        if (!is_dir($cDir)) continue;
        $rDir = $cDir . '/receipts';
        if (!is_dir($rDir)) {
            @mkdir($rDir, 0755, true);
        }
        @file_put_contents($rDir . '/' . $receiptId . '.json', $encodedReceipt, LOCK_EX);
        if ($aliasNum !== '' && $aliasNum !== $receiptId) {
            @file_put_contents($rDir . '/' . $aliasNum . '.json', $encodedReceipt, LOCK_EX);
        }
        if ($aliasBill !== '' && $aliasBill !== $receiptId) {
            @file_put_contents($rDir . '/' . $aliasBill . '.json', $encodedReceipt, LOCK_EX);
        }
        if ($aliasOriginal !== '' && $aliasOriginal !== $receiptId && $aliasOriginal !== $aliasNum) {
            @file_put_contents($rDir . '/' . $aliasOriginal . '.json', $encodedReceipt, LOCK_EX);
        }
    }

    $protocol = (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off') ? 'https://' : 'http://';
    $host = $_SERVER['HTTP_HOST'] ?? 'fivestarnelamangala.in';
    $billUrl = $protocol . $host . '/bill.php?id=' . urlencode($receiptId);

    echo json_encode([
        'ok' => true,
        'receipt_id' => $receiptId,
        'bill_url' => $billUrl,
        'expires_in_days' => 4,
    ]);
    exit;
}

function loadCampaignConfigFromDirs(array $candidateDirs): array {
    $defaults = [
        'id' => 'default',
        'name' => 'Five Star Lucky Draw Campaign',
        'is_active' => false,
        'min_amount' => 699,
        'start_date' => '',
        'end_date' => '',
        'ended_at' => null,
        'prize_1_label' => '1st Prize',
        'prize_2_label' => '2nd Prize',
        'prize_3_label' => '3rd Prize',
        'default_coupon_1' => '',
        'default_coupon_2' => '',
        'default_coupon_3' => '',
        'updated_at' => '',
    ];
    $best = null;
    $bestTime = 0;
    foreach ($candidateDirs as $cDir) {
        $file = $cDir . '/campaign_config.json';
        if (file_exists($file)) {
            $decoded = json_decode(@file_get_contents($file) ?: '[]', true);
            if (is_array($decoded) && !empty($decoded)) {
                $t = !empty($decoded['updated_at']) ? (strtotime((string)$decoded['updated_at']) ?: (int)@filemtime($file)) : (int)@filemtime($file);
                if ($best === null || $t >= $bestTime) {
                    $bestTime = $t;
                    $best = array_merge($defaults, $decoded);
                }
            }
        }
    }
    return $best ?? $defaults;
}

if ($action === 'get_campaign_config') {
    $cfg = loadCampaignConfigFromDirs($candidateDirs);
    echo json_encode([
        'ok' => true,
        'campaign_config' => $cfg,
        'server_time' => date('c'),
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

function resolveCanonicalCampaignDir(array $candidateDirs, string $fallbackDir): string {
    foreach ($candidateDirs as $cDir) {
        if (basename(dirname($cDir)) === 'dashboard' && is_dir($cDir)) {
            return $cDir;
        }
    }
    foreach ($candidateDirs as $cDir) {
        if (is_dir($cDir)) {
            return $cDir;
        }
    }
    return $fallbackDir;
}

if ($action === 'sync_campaign_coupons') {
    $rawInput = $rawInputCached ?? file_get_contents('php://input');
    $payload = json_decode($rawInput ?: '[]', true) ?: $_POST;
    $incomingCoupons = is_array($payload['coupons'] ?? null) ? $payload['coupons'] : [];
    $latestDraw = is_array($payload['latest_draw'] ?? null) ? $payload['latest_draw'] : null;

    $storeDir = resolveCanonicalCampaignDir($candidateDirs, $dataDir);
    $shardsDir = $storeDir . '/campaign_coupons';
    if (!is_dir($shardsDir)) {
        @mkdir($shardsDir, 0755, true);
    }

    // Group incoming coupons by date (YYYY-MM-DD) so we only read/write affected daily shards (~45KB max)
    $byDate = [];
    $newCodes = [];
    foreach ($incomingCoupons as $row) {
        if (!is_array($row) || empty($row['coupon_code'])) continue;
        $code = strtoupper(trim((string)$row['coupon_code']));
        $issuedAt = (string)($row['issued_at'] ?? date('c'));
        $dateKey = preg_match('/^\d{4}-\d{2}-\d{2}/', $issuedAt, $m) ? $m[0] : date('Y-m-d');
        $byDate[$dateKey][$code] = [
            'coupon_code' => $code,
            'bill_number' => $row['bill_number'] ?? null,
            'order_number' => $row['order_number'] ?? null,
            'source' => $row['source'] ?? 'pos',
            'customer_name' => $row['customer_name'] ?? 'Valued Customer',
            'customer_phone' => $row['customer_phone'] ?? '',
            'bill_total' => (float)($row['bill_total'] ?? 0),
            'points' => (int)($row['points'] ?? 0),
            'status' => $row['status'] ?? 'active',
            'prize_rank' => $row['prize_rank'] ?? null,
            'issued_at' => $issuedAt,
        ];
        $newCodes[$code] = true;
    }

    $syncedCount = 0;
    foreach ($byDate as $dateKey => $dayIncoming) {
        $shardFile = $shardsDir . '/' . $dateKey . '.json';
        $fp = @fopen($shardFile, 'c+');
        if ($fp && @flock($fp, LOCK_EX)) {
            $rawShard = stream_get_contents($fp);
            $decoded = json_decode($rawShard ?: '[]', true);
            $dayMap = [];
            if (is_array($decoded)) {
                foreach ($decoded as $existingRow) {
                    if (!empty($existingRow['coupon_code'])) {
                        $dayMap[strtoupper((string)$existingRow['coupon_code'])] = $existingRow;
                    }
                }
            }
            foreach ($dayIncoming as $code => $item) {
                $dayMap[$code] = $item;
                $syncedCount += 1;
            }
            ftruncate($fp, 0);
            rewind($fp);
            fwrite($fp, json_encode(array_values($dayMap), JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
            fflush($fp);
            flock($fp, LOCK_UN);
            fclose($fp);
        }
    }

    if (!empty($newCodes)) {
        $indexFile = $storeDir . '/campaign_codes.txt';
        $existingIdx = file_exists($indexFile) ? (@file_get_contents($indexFile) ?: '') : '';
        $toAppend = '';
        foreach (array_keys($newCodes) as $code) {
            if (strpos($existingIdx, $code . "\n") === false) {
                $toAppend .= $code . "\n";
            }
        }
        if ($toAppend !== '') {
            @file_put_contents($indexFile, $toAppend, FILE_APPEND | LOCK_EX);
        }
    }

    if ($latestDraw !== null) {
        $encodedDraw = json_encode($latestDraw, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
        @file_put_contents($storeDir . '/campaign_draw.json', $encodedDraw, LOCK_EX);
    }

    $cfg = loadCampaignConfigFromDirs($candidateDirs);
    echo json_encode([
        'ok' => true,
        'synced_coupons' => $syncedCount,
        'campaign_config' => $cfg,
    ], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] === 'GET') {
    echo json_encode([
        'ok' => true,
        'message' => 'DinZin live sync endpoint is online and authorized',
        'server_time' => date('c'),
    ]);
    exit;
}

if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    http_response_code(405);
    echo json_encode(['ok' => false, 'error' => 'Method Not Allowed. Use POST to push data.']);
    exit;
}

// 2. Read and Validate Payload
$rawInput = $rawInputCached ?? file_get_contents('php://input');
if ($rawInput === false || trim($rawInput) === '') {
    http_response_code(400);
    echo json_encode(['ok' => false, 'error' => 'Bad Request: Empty request payload']);
    exit;
}

$data = json_decode($rawInput, true);
if (!is_array($data)) {
    http_response_code(400);
    echo json_encode(['ok' => false, 'error' => 'Bad Request: Malformed JSON payload']);
    exit;
}

// Inject server received timestamp
$data['server_received_at'] = date('c');
$data['status'] = 'active';

// Save separate menu catalog if present (compact JSON, only to existing valid data dirs)
if (isset($data['menu_catalog']) && is_array($data['menu_catalog'])) {
    $menuCatalog = [
        'synced_at' => date('c'),
        'store_name' => $data['store']['name'] ?? $config['store_name'] ?? 'FloCafe',
        'categories' => $data['menu_catalog']['categories'] ?? [],
        'items' => $data['menu_catalog']['items'] ?? [],
    ];
    $menuEncoded = json_encode($menuCatalog, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    foreach ($candidateDirs as $cDir) {
        if (!is_dir($cDir)) continue;
        @file_put_contents($cDir . '/menu_catalog.json', $menuEncoded, LOCK_EX);
    }
}

// Save separate store status if present
if (isset($data['store_status']) && is_array($data['store_status'])) {
    $storeStatus = [
        'synced_at' => date('c'),
        'last_heartbeat' => time(),
        'is_open' => !empty($data['store_status']['is_open']),
        'status_text' => $data['store_status']['status_text'] ?? ($data['store_status']['is_open'] ? 'Open Now' : 'Currently Closed'),
        'message' => $data['store_status']['message'] ?? ($data['store_status']['is_open'] ? 'Kitchen Active & Accepting Orders' : 'Restaurant POS is closed.'),
        'opening_hours' => $data['store_status']['opening_hours'] ?? null,
    ];
    $statusEncoded = json_encode($storeStatus, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    foreach ($candidateDirs as $cDir) {
        if (!is_dir($cDir)) continue;
        @file_put_contents($cDir . '/store_status.json', $statusEncoded, LOCK_EX);
    }
}

// Synchronize order sequence counter from POS orders
$posMaxSeq = 0;
if (isset($data['order_sequence']) && (int)$data['order_sequence'] > 0) {
    $posMaxSeq = max($posMaxSeq, (int)$data['order_sequence']);
}
if (!empty($data['active_orders']) && is_array($data['active_orders'])) {
    foreach ($data['active_orders'] as $ao) {
        if (!empty($ao['order_number']) && preg_match('/^TOK-(\d+)$/i', (string)$ao['order_number'], $m)) {
            $posMaxSeq = max($posMaxSeq, (int)$m[1]);
        }
    }
}
if (!empty($data['recent_bills']) && is_array($data['recent_bills'])) {
    foreach ($data['recent_bills'] as $rb) {
        if (!empty($rb['order_number']) && preg_match('/^TOK-(\d+)$/i', (string)$rb['order_number'], $m)) {
            $posMaxSeq = max($posMaxSeq, (int)$m[1]);
        }
    }
}
if ($posMaxSeq > 0) {
    $today = date('Y-m-d');
    $seqLockFp = @fopen($dataDir . '/order_sequence.lock', 'c+');
    if ($seqLockFp) {
        @flock($seqLockFp, LOCK_EX);
    }
    try {
        foreach ($candidateDirs as $cDir) {
            if (!is_dir($cDir)) continue;
            $seqFile = $cDir . '/order_sequence.json';
            $currLast = 0;
            if (file_exists($seqFile)) {
                $sRaw = @file_get_contents($seqFile);
                $sData = json_decode($sRaw ?: '[]', true);
                $currLast = (($sData['date'] ?? '') === $today) ? (int)($sData['last_seq'] ?? 0) : 0;
            }
            $newLast = max($currLast, $posMaxSeq);
            if ($newLast !== $currLast) {
                @file_put_contents($seqFile, json_encode([
                    'date' => $today,
                    'last_seq' => $newLast,
                    'prefix' => 'TOK',
                    'updated_at' => date('c'),
                ]), LOCK_EX);
            }
        }
    } finally {
        if ($seqLockFp) {
            @flock($seqLockFp, LOCK_UN);
            @fclose($seqLockFp);
        }
    }
}

// 3. Atomically Write to Storage File (compact JSON, single write per unique path)
// Strip menu_catalog (already persisted to menu_catalog.json) and api_key before writing dashboard live_data.json
unset($data['api_key'], $data['menu_catalog']);
$dataFile = $config['data_file'] ?? ($dataDir . '/live_data.json');
$encoded = json_encode($data, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
if ($encoded === false) {
    http_response_code(500);
    echo json_encode(['ok' => false, 'error' => 'Failed to re-encode payload']);
    exit;
}

$bytesWritten = @file_put_contents($dataFile, $encoded, LOCK_EX);
$primaryReal = @realpath($dataFile);
foreach ($candidateDirs as $cDir) {
    if (!is_dir($cDir)) continue;
    $targetFile = $cDir . '/live_data.json';
    $targetReal = @realpath($targetFile);
    if ($targetFile === $dataFile || ($primaryReal !== false && $targetReal === $primaryReal)) {
        continue;
    }
    @file_put_contents($targetFile, $encoded, LOCK_EX);
}
if ($bytesWritten === false) {
    http_response_code(500);
    echo json_encode([
        'ok' => false,
        'error' => 'Failed to write data file. Please ensure data/ folder is writable (chmod 755 or 777).'
    ]);
    exit;
}

echo json_encode([
    'ok' => true,
    'message' => 'Synced successfully',
    'timestamp' => time(),
    'bytes_written' => $bytesWritten,
    'store_name' => $data['store']['name'] ?? $config['store_name'] ?? 'FloCafe',
    'campaign_config' => loadCampaignConfigFromDirs($candidateDirs),
]);

