<?php
/**
 * Five Star Chicken - Standalone Lucky Draw & Coupon Campaign Admin Panel
 * Separate from /dashboard/ with its own dedicated Admin PIN/Password.
 */

declare(strict_types=1);

ini_set('display_errors', '0');
error_reporting(E_ALL);
date_default_timezone_set('Asia/Kolkata');

$configFile = __DIR__ . '/config.php';
$config = file_exists($configFile) ? require $configFile : [];

$dataDir = __DIR__ . '/data';
if (!is_dir($dataDir)) {
    @mkdir($dataDir, 0755, true);
}

function caGetCandidateDataDirs(string $dataDir): array {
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

$candidateDirs = caGetCandidateDataDirs($dataDir);

$lifetime = (int)($config['session_lifetime'] ?? 2592000);
if (session_status() === PHP_SESSION_NONE) {
    session_name('FIVESTAR_CAMPAIGN_ADMIN');
    session_set_cookie_params([
        'lifetime' => $lifetime,
        'path' => '/',
        'secure' => isset($_SERVER['HTTPS']) && $_SERVER['HTTPS'] === 'on',
        'httponly' => true,
        'samesite' => 'Lax',
    ]);
    session_start();
}

function caVerifyAdminPin(string $submitted, array $candidateDirs, array $config): bool {
    foreach ($candidateDirs as $cDir) {
        $authFile = $cDir . '/campaign_admin_auth.json';
        if (file_exists($authFile)) {
            $auth = json_decode(@file_get_contents($authFile) ?: '[]', true);
            if (is_array($auth) && !empty($auth['pin_hash'])) {
                return password_verify($submitted, (string)$auth['pin_hash']);
            }
        }
    }
    $configuredPin = trim((string)($config['campaign_admin_pin'] ?? '2026'));
    if ($configuredPin === '') {
        $configuredPin = '2026';
    }
    return hash_equals($configuredPin, $submitted);
}

function caSaveAdminPin(string $newPin, array $candidateDirs): void {
    $payload = json_encode([
        'pin_hash' => password_hash($newPin, PASSWORD_DEFAULT),
        'updated_at' => date('c'),
    ], JSON_UNESCAPED_SLASHES);
    foreach ($candidateDirs as $cDir) {
        if (is_dir($cDir)) {
            @file_put_contents($cDir . '/campaign_admin_auth.json', $payload, LOCK_EX);
        }
    }
}

function caLoadCampaignConfig(array $candidateDirs): array {
    $defaults = [
        'id' => 'default',
        'name' => 'Five Star Lucky Draw Campaign',
        'is_active' => false,
        'min_amount' => 699,
        'start_date' => date('Y-m-d'),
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

function caSaveCampaignConfig(array $cfg, array $candidateDirs): void {
    $cfg['updated_at'] = date('c');
    $encoded = json_encode($cfg, JSON_PRETTY_PRINT | JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE);
    foreach ($candidateDirs as $cDir) {
        if (is_dir($cDir)) {
            @file_put_contents($cDir . '/campaign_config.json', $encoded, LOCK_EX);
        }
    }
}

function caLoadCoupons(array $candidateDirs): array {
    $byCode = [];
    foreach ($candidateDirs as $cDir) {
        // Legacy monolithic file support
        $legacyFile = $cDir . '/campaign_coupons.json';
        if (file_exists($legacyFile)) {
            $decoded = json_decode(@file_get_contents($legacyFile) ?: '[]', true);
            if (is_array($decoded)) {
                foreach ($decoded as $row) {
                    if (!empty($row['coupon_code'])) {
                        $byCode[strtoupper((string)$row['coupon_code'])] = $row;
                    }
                }
            }
        }
        // Daily shard files (campaign_coupons/YYYY-MM-DD.json)
        $shardsDir = $cDir . '/campaign_coupons';
        if (is_dir($shardsDir)) {
            $files = glob($shardsDir . '/*.json') ?: [];
            foreach ($files as $file) {
                $decoded = json_decode(@file_get_contents($file) ?: '[]', true);
                if (is_array($decoded)) {
                    foreach ($decoded as $row) {
                        if (!empty($row['coupon_code'])) {
                            $byCode[strtoupper((string)$row['coupon_code'])] = $row;
                        }
                    }
                }
            }
        }
    }
    $list = array_values($byCode);
    usort($list, static function ($a, $b) {
        return strcmp((string)($b['issued_at'] ?? ''), (string)($a['issued_at'] ?? ''));
    });
    return $list;
}

function caLoadLatestDraw(array $candidateDirs): ?array {
    $best = null;
    $bestTime = 0;
    foreach ($candidateDirs as $cDir) {
        $file = $cDir . '/campaign_draw.json';
        if (file_exists($file)) {
            $decoded = json_decode(@file_get_contents($file) ?: '[]', true);
            if (is_array($decoded) && !empty($decoded)) {
                $t = (int)@filemtime($file);
                if ($best === null || $t >= $bestTime) {
                    $bestTime = $t;
                    $best = $decoded;
                }
            }
        }
    }
    return $best;
}

function caComputeCampaignStatus(array $cfg): array {
    $today = date('Y-m-d');
    if (!empty($cfg['ended_at'])) {
        return ['code' => 'ENDED', 'label' => 'Campaign Ended', 'color' => 'rose'];
    }
    if (empty($cfg['is_active'])) {
        return ['code' => 'INACTIVE', 'label' => 'Paused / Inactive', 'color' => 'slate'];
    }
    $start = trim((string)($cfg['start_date'] ?? ''));
    $end = trim((string)($cfg['end_date'] ?? ''));
    if ($start !== '' && $today < $start) {
        return ['code' => 'SCHEDULED', 'label' => 'Scheduled (Starts ' . $start . ')', 'color' => 'amber'];
    }
    if ($end !== '' && $today > $end) {
        return ['code' => 'EXPIRED', 'label' => 'Ended (End Date Passed)', 'color' => 'rose'];
    }
    return ['code' => 'ACTIVE', 'label' => 'Live & Issuing Coupons', 'color' => 'emerald'];
}

$flashSuccess = '';
$flashError = '';
$isAuthenticated = !empty($_SESSION['campaign_admin_auth']);

if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    $postAction = $_POST['action'] ?? '';
    if ($postAction === 'login') {
        $pin = trim((string)($_POST['pin'] ?? ''));
        if (caVerifyAdminPin($pin, $candidateDirs, $config)) {
            $_SESSION['campaign_admin_auth'] = true;
            $isAuthenticated = true;
        } else {
            $flashError = 'Incorrect Admin PIN/Password.';
        }
    } elseif ($postAction === 'logout') {
        $_SESSION['campaign_admin_auth'] = false;
        session_destroy();
        $isAuthenticated = false;
    } elseif ($isAuthenticated) {
        $cfg = caLoadCampaignConfig($candidateDirs);

        if ($postAction === 'save_campaign') {
            $name = trim((string)($_POST['name'] ?? 'Five Star Lucky Draw Campaign'));
            $minAmount = max(0, (float)($_POST['min_amount'] ?? 699));
            $startDate = trim((string)($_POST['start_date'] ?? ''));
            $endDate = trim((string)($_POST['end_date'] ?? ''));
            $p1Label = trim((string)($_POST['prize_1_label'] ?? '1st Prize')) ?: '1st Prize';
            $p2Label = trim((string)($_POST['prize_2_label'] ?? '2nd Prize')) ?: '2nd Prize';
            $p3Label = trim((string)($_POST['prize_3_label'] ?? '3rd Prize')) ?: '3rd Prize';
            $d1 = strtoupper(trim((string)($_POST['default_coupon_1'] ?? '')));
            $d2 = strtoupper(trim((string)($_POST['default_coupon_2'] ?? '')));
            $d3 = strtoupper(trim((string)($_POST['default_coupon_3'] ?? '')));
            $wantActive = !empty($_POST['is_active']);

            $nonEmptyPresets = array_filter([$d1, $d2, $d3], static fn($v) => $v !== '');
            if (count($nonEmptyPresets) !== count(array_unique($nonEmptyPresets))) {
                $flashError = 'Default preset coupon codes for 1st, 2nd, and 3rd prize cannot be duplicates.';
            } elseif ($startDate !== '' && $endDate !== '' && $endDate < $startDate) {
                $flashError = 'End Date cannot be earlier than Start Date.';
            } else {
                $cfg['name'] = $name ?: 'Five Star Lucky Draw Campaign';
                $cfg['min_amount'] = $minAmount;
                $cfg['start_date'] = $startDate;
                $cfg['end_date'] = $endDate;
                $cfg['is_active'] = $wantActive;
                $cfg['ended_at'] = $wantActive ? null : ($cfg['ended_at'] ?? date('c'));
                $cfg['prize_1_label'] = $p1Label;
                $cfg['prize_2_label'] = $p2Label;
                $cfg['prize_3_label'] = $p3Label;
                $cfg['default_coupon_1'] = $d1;
                $cfg['default_coupon_2'] = $d2;
                $cfg['default_coupon_3'] = $d3;
                caSaveCampaignConfig($cfg, $candidateDirs);
                $flashSuccess = 'Campaign settings saved and synced for POS & Website.';
            }
        } elseif ($postAction === 'end_campaign') {
            $cfg['is_active'] = false;
            $cfg['ended_at'] = date('c');
            caSaveCampaignConfig($cfg, $candidateDirs);
            $flashSuccess = 'Campaign ended. Coupons will no longer be issued and bills/WhatsApp return to normal.';
        } elseif ($postAction === 'start_campaign') {
            $cfg['is_active'] = true;
            $cfg['ended_at'] = null;
            if (empty($cfg['start_date'])) {
                $cfg['start_date'] = date('Y-m-d');
            }
            caSaveCampaignConfig($cfg, $candidateDirs);
            $flashSuccess = 'Campaign activated! Eligible orders will now receive Lucky Draw coupons.';
        } elseif ($postAction === 'change_pin') {
            $newPin = trim((string)($_POST['new_pin'] ?? ''));
            $confirmPin = trim((string)($_POST['confirm_pin'] ?? ''));
            if (strlen($newPin) < 4) {
                $flashError = 'New Admin PIN/Password must be at least 4 characters.';
            } elseif (!hash_equals($newPin, $confirmPin)) {
                $flashError = 'New PIN and confirmation do not match.';
            } else {
                caSaveAdminPin($newPin, $candidateDirs);
                $flashSuccess = 'Admin PIN updated successfully.';
            }
        }
    }
}

$cfg = caLoadCampaignConfig($candidateDirs);
$status = caComputeCampaignStatus($cfg);
$coupons = $isAuthenticated ? caLoadCoupons($candidateDirs) : [];
$latestDraw = $isAuthenticated ? caLoadLatestDraw($candidateDirs) : null;

// Filter coupons within campaign dates when set
$startD = trim((string)($cfg['start_date'] ?? ''));
$endD = trim((string)($cfg['end_date'] ?? ''));
$filteredCoupons = array_values(array_filter($coupons, static function ($c) use ($startD, $endD) {
    $issuedDay = substr((string)($c['issued_at'] ?? ''), 0, 10);
    if ($issuedDay === '') return true;
    if ($startD !== '' && $issuedDay < $startD) return false;
    if ($endD !== '' && $issuedDay > $endD) return false;
    return true;
}));

$couponIndex = [];
foreach ($filteredCoupons as $c) {
    $couponIndex[strtoupper((string)$c['coupon_code'])] = $c;
}

// Aggregate members by phone number
$membersMap = [];
foreach ($filteredCoupons as $c) {
    $phone = (string)($c['customer_phone'] ?? '');
    if ($phone === '') continue;
    if (!isset($membersMap[$phone])) {
        $membersMap[$phone] = [
            'phone' => $phone,
            'name' => (string)($c['customer_name'] ?? 'Valued Customer'),
            'visits' => 0,
            'total_value' => 0.0,
            'total_points' => 0,
            'coupons' => [],
            'latest_at' => (string)($c['issued_at'] ?? ''),
        ];
    }
    $membersMap[$phone]['visits'] += 1;
    $membersMap[$phone]['total_value'] += (float)($c['bill_total'] ?? 0);
    $membersMap[$phone]['total_points'] += (int)($c['points'] ?? 0);
    $membersMap[$phone]['coupons'][] = (string)$c['coupon_code'];
    if ((string)($c['issued_at'] ?? '') > $membersMap[$phone]['latest_at']) {
        $membersMap[$phone]['latest_at'] = (string)$c['issued_at'];
        if (!empty($c['customer_name']) && $c['customer_name'] !== 'Valued Customer') {
            $membersMap[$phone]['name'] = (string)$c['customer_name'];
        }
    }
}
$members = array_values($membersMap);
usort($members, static fn($a, $b) => $b['total_points'] <=> $a['total_points']);

$searchQuery = trim((string)($_GET['q'] ?? ''));
if ($searchQuery !== '') {
    $qLower = strtolower($searchQuery);
    $members = array_values(array_filter($members, static function ($m) use ($qLower) {
        $hay = strtolower($m['name'] . ' ' . $m['phone'] . ' ' . implode(' ', $m['coupons']));
        return strpos($hay, $qLower) !== false;
    }));
}

$totalRevenue = array_reduce($filteredCoupons, static fn($acc, $c) => $acc + (float)($c['bill_total'] ?? 0), 0.0);
$totalPointsAll = array_reduce($filteredCoupons, static fn($acc, $c) => $acc + (int)($c['points'] ?? 0), 0);

// Handle CSV Export on Admin Panel
if ($isAuthenticated && ($_GET['export'] ?? '') === 'csv') {
    header('Content-Type: text/csv; charset=utf-8');
    header('Content-Disposition: attachment; filename="campaign-members-' . date('Y-m-d') . '.csv"');
    echo "\xEF\xBB\xBF";
    $out = fopen('php://output', 'w');
    fputcsv($out, ['Customer Name', 'Phone Number', 'Total Visits', 'Total Order Value', 'Total Points', 'Coupon Codes']);
    $neutralize = static function (string $val): string {
        return preg_match('/^[=+\-@\t\r]/', $val) ? "'" . $val : $val;
    };
    foreach ($members as $m) {
        fputcsv($out, [
            $neutralize((string)$m['name']),
            $neutralize((string)$m['phone']),
            (int)$m['visits'],
            number_format((float)$m['total_value'], 2, '.', ''),
            (int)$m['total_points'],
            $neutralize(implode(' | ', $m['coupons'])),
        ]);
    }
    fclose($out);
    exit;
}

// Paginate members table (50 per page) so 90-day / 18,000-coupon campaigns load fast on mobile
$perPage = 50;
$totalFilteredMembers = count($members);
$totalPages = max(1, (int)ceil($totalFilteredMembers / $perPage));
$currentPage = max(1, min($totalPages, (int)($_GET['page'] ?? 1)));
$pagedMembers = array_slice($members, ($currentPage - 1) * $perPage, $perPage);

?><!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Five Star Campaign Admin Panel</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700;800&family=JetBrains+Mono:wght@500;700&display=swap" rel="stylesheet">
  <style>
    :root {
      --bg: #0b0d13;
      --surface: #131722;
      --surface-2: #1a2030;
      --border: rgba(255,255,255,0.09);
      --text: #f8fafc;
      --muted: #94a3b8;
      --gold: #f59e0b;
      --gold-soft: rgba(245,158,11,0.14);
      --emerald: #10b981;
      --emerald-soft: rgba(16,185,129,0.14);
      --rose: #ef4444;
      --rose-soft: rgba(239,68,68,0.14);
      --slate-soft: rgba(148,163,184,0.14);
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Inter', system-ui, sans-serif;
      background: var(--bg);
      color: var(--text);
      min-height: 100vh;
      line-height: 1.5;
      padding: 24px 16px 64px;
    }
    .container { max-width: 1100px; margin: 0 auto; }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      margin-bottom: 24px;
      padding-bottom: 18px;
      border-bottom: 1px solid var(--border);
    }
    .brand { display: flex; align-items: center; gap: 12px; }
    .brand-badge {
      width: 44px; height: 44px; border-radius: 12px;
      background: linear-gradient(135deg, #f59e0b, #d97706);
      color: #111; font-weight: 800; font-size: 18px;
      display: flex; align-items: center; justify-content: center;
    }
    .brand h1 { font-size: 20px; font-weight: 700; }
    .brand p { font-size: 12px; color: var(--muted); }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 20px;
      margin-bottom: 20px;
    }
    .card-title { font-size: 16px; font-weight: 700; margin-bottom: 4px; }
    .card-sub { font-size: 13px; color: var(--muted); margin-bottom: 16px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
    .grid-4 { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 14px; margin-bottom: 20px; }
    .stat-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
    }
    .stat-label { font-size: 12px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
    .stat-val { font-size: 24px; font-weight: 800; margin-top: 6px; font-family: 'JetBrains Mono', monospace; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 5px 12px; border-radius: 999px; font-size: 12px; font-weight: 700;
    }
    .pill-emerald { background: var(--emerald-soft); color: #34d399; border: 1px solid rgba(16,185,129,0.3); }
    .pill-rose { background: var(--rose-soft); color: #f87171; border: 1px solid rgba(239,68,68,0.3); }
    .pill-amber { background: var(--gold-soft); color: #fbbf24; border: 1px solid rgba(245,158,11,0.3); }
    .pill-slate { background: var(--slate-soft); color: #cbd5e1; border: 1px solid rgba(148,163,184,0.3); }
    label { display: block; font-size: 12px; font-weight: 600; color: #cbd5e1; margin-bottom: 6px; }
    input[type="text"], input[type="number"], input[type="date"], input[type="password"] {
      width: 100%;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      color: var(--text);
      font-size: 14px;
      font-family: inherit;
      outline: none;
    }
    input:focus { border-color: var(--gold); }
    .mono { font-family: 'JetBrains Mono', monospace; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; gap: 8px;
      padding: 10px 16px; border-radius: 10px; font-size: 13px; font-weight: 600;
      border: none; cursor: pointer; text-decoration: none;
    }
    .btn-gold { background: #f59e0b; color: #111827; }
    .btn-gold:hover { background: #fbbf24; }
    .btn-emerald { background: #10b981; color: #052e16; }
    .btn-emerald:hover { background: #34d399; }
    .btn-rose { background: rgba(239,68,68,0.18); color: #fca5a5; border: 1px solid rgba(239,68,68,0.35); }
    .btn-rose:hover { background: rgba(239,68,68,0.28); }
    .btn-ghost { background: var(--surface-2); color: var(--text); border: 1px solid var(--border); }
    .btn-ghost:hover { background: #232a3e; }
    .alert {
      padding: 12px 16px; border-radius: 12px; margin-bottom: 18px; font-size: 13px; font-weight: 500;
    }
    .alert-ok { background: var(--emerald-soft); color: #6ee7b7; border: 1px solid rgba(16,185,129,0.3); }
    .alert-err { background: var(--rose-soft); color: #fca5a5; border: 1px solid rgba(239,68,68,0.3); }
    .table-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 11px 12px; text-align: left; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); font-weight: 700; }
    .coupon-chip {
      display: inline-block; font-family: 'JetBrains Mono', monospace; font-size: 11px; font-weight: 700;
      padding: 3px 8px; border-radius: 6px; margin: 2px 4px 2px 0;
      background: var(--gold-soft); color: #fbbf24; border: 1px solid rgba(245,158,11,0.3);
    }
    .coupon-chip.won { background: var(--emerald-soft); color: #34d399; border-color: rgba(16,185,129,0.4); }
    .hint { font-size: 11px; color: var(--muted); margin-top: 5px; }
    .login-box { max-width: 400px; margin: 60px auto; }
    .row-actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
    .checkbox-row { display: flex; align-items: center; gap: 10px; margin-top: 8px; }
    .checkbox-row input { width: 18px; height: 18px; accent-color: var(--gold); }
  </style>
</head>
<body>
<div class="container">

<?php if (!$isAuthenticated): ?>
  <div class="card login-box">
    <div class="brand" style="margin-bottom: 18px;">
      <div class="brand-badge">5★</div>
      <div>
        <h1>Campaign Admin Panel</h1>
        <p>Separate Admin Access (Not Dashboard)</p>
      </div>
    </div>
    <?php if ($flashError !== ''): ?>
      <div class="alert alert-err"><?= htmlspecialchars($flashError) ?></div>
    <?php endif; ?>
    <form method="POST">
      <input type="hidden" name="action" value="login">
      <label for="pin">Admin PIN / Password</label>
      <input type="password" id="pin" name="pin" placeholder="Enter Campaign Admin PIN" required autofocus style="margin-bottom: 14px;">
      <button type="submit" class="btn btn-gold" style="width: 100%;">Unlock Campaign Admin</button>
    </form>
  </div>
<?php else: ?>

  <div class="topbar">
    <div class="brand">
      <div class="brand-badge">5★</div>
      <div>
        <h1>Lucky Draw &amp; Coupon Campaign Admin</h1>
        <p>Production Rules • Syncs directly with Local POS &amp; Website Orders</p>
      </div>
    </div>
    <div class="row-actions">
      <span class="pill pill-<?= htmlspecialchars($status['color']) ?>"><?= htmlspecialchars($status['label']) ?></span>
      <form method="POST" style="display:inline;">
        <input type="hidden" name="action" value="logout">
        <button type="submit" class="btn btn-ghost">Logout</button>
      </form>
    </div>
  </div>

  <?php if ($flashSuccess !== ''): ?>
    <div class="alert alert-ok"><?= htmlspecialchars($flashSuccess) ?></div>
  <?php endif; ?>
  <?php if ($flashError !== ''): ?>
    <div class="alert alert-err"><?= htmlspecialchars($flashError) ?></div>
  <?php endif; ?>

  <!-- Quick Stats -->
  <div class="grid-4">
    <div class="stat-card">
      <div class="stat-label">Minimum Eligible Bill</div>
      <div class="stat-val">₹<?= number_format((float)$cfg['min_amount'], 0) ?></div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Eligible Members</div>
      <div class="stat-val"><?= number_format(count($members)) ?></div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Issued Coupons</div>
      <div class="stat-val"><?= number_format(count($filteredCoupons)) ?></div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Total Campaign Value</div>
      <div class="stat-val">₹<?= number_format($totalRevenue, 0) ?></div>
    </div>
  </div>

  <!-- Campaign Control Banner -->
  <div class="card" style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:14px;">
    <div>
      <div class="card-title">Campaign Lifecycle Control</div>
      <div class="card-sub" style="margin-bottom:0;">
        When ended, coupon generation stops immediately on both website &amp; POS, and bills/WhatsApp return to normal.
      </div>
    </div>
    <div class="row-actions">
      <?php if ($status['code'] !== 'ACTIVE'): ?>
        <form method="POST" style="display:inline;">
          <input type="hidden" name="action" value="start_campaign">
          <button type="submit" class="btn btn-emerald">▶ Start / Activate Campaign</button>
        </form>
      <?php endif; ?>
      <?php if (!empty($cfg['is_active']) && empty($cfg['ended_at'])): ?>
        <form method="POST" style="display:inline;" onsubmit="return confirm('End this campaign now? No further coupons will be sent.');">
          <input type="hidden" name="action" value="end_campaign">
          <button type="submit" class="btn btn-rose">■ End Campaign Now</button>
        </form>
      <?php endif; ?>
    </div>
  </div>

  <!-- Campaign Configuration & Default Preset Prize Coupons -->
  <div class="card">
    <div class="card-title">Campaign Rules &amp; Live Draw Preset Coupons</div>
    <div class="card-sub">
      Customers spending at or above the Minimum Eligible Amount (with a phone number) receive a <span class="mono">FS-XXXXXX</span> coupon code and 1 point per ₹1.
    </div>

    <form method="POST">
      <input type="hidden" name="action" value="save_campaign">

      <div class="grid-2" style="margin-bottom: 16px;">
        <div>
          <label for="name">Campaign Name</label>
          <input type="text" id="name" name="name" value="<?= htmlspecialchars((string)$cfg['name']) ?>" required>
        </div>
        <div>
          <label for="min_amount">Minimum Eligible Bill Amount (₹)</label>
          <input type="number" id="min_amount" name="min_amount" min="0" step="1" value="<?= htmlspecialchars((string)$cfg['min_amount']) ?>" required>
          <div class="hint">Bills ≥ this amount receive a coupon. Bills below this amount do not.</div>
        </div>
      </div>

      <div class="grid-2" style="margin-bottom: 16px;">
        <div>
          <label for="start_date">Campaign Start Date</label>
          <input type="date" id="start_date" name="start_date" value="<?= htmlspecialchars((string)$cfg['start_date']) ?>">
        </div>
        <div>
          <label for="end_date">Campaign End Date</label>
          <input type="date" id="end_date" name="end_date" value="<?= htmlspecialchars((string)$cfg['end_date']) ?>">
          <div class="hint">After End Date passes, coupon issuance stops automatically.</div>
        </div>
      </div>

      <div style="margin: 18px 0 12px; padding-top: 16px; border-top: 1px solid var(--border);">
        <div class="card-title" style="font-size:14px;">Default / Preset Prize Coupons (Optional — Connected to POS Live Draw)</div>
        <div class="card-sub">
          If you enter a coupon code below, clicking <strong>Run</strong> in the POS Live Draw will select that coupon for that prize. Leave blank for automatic weighted random draw (higher total points = higher chance).
        </div>

        <div class="grid-3">
          <?php foreach ([1 => '1st Prize', 2 => '2nd Prize', 3 => '3rd Prize'] as $slot => $defaultTitle):
            $lblKey = "prize_{$slot}_label";
            $codeKey = "default_coupon_{$slot}";
            $valCode = strtoupper(trim((string)($cfg[$codeKey] ?? '')));
            $matchedCoupon = $valCode !== '' ? ($couponIndex[$valCode] ?? null) : null;
          ?>
            <div style="background: var(--surface-2); border: 1px solid var(--border); border-radius: 12px; padding: 14px;">
              <label for="<?= $lblKey ?>"><?= $defaultTitle ?> Title</label>
              <input type="text" id="<?= $lblKey ?>" name="<?= $lblKey ?>" value="<?= htmlspecialchars((string)($cfg[$lblKey] ?? $defaultTitle)) ?>" style="margin-bottom:10px;">
              <label for="<?= $codeKey ?>">Default Coupon Code (Optional)</label>
              <input type="text" id="<?= $codeKey ?>" name="<?= $codeKey ?>" class="mono" placeholder="Leave blank for auto" value="<?= htmlspecialchars($valCode) ?>" style="text-transform:uppercase;">
              <?php if ($valCode !== ''): ?>
                <div class="hint" style="color: <?= $matchedCoupon ? '#34d399' : '#fbbf24' ?>;">
                  <?php if ($matchedCoupon): ?>
                    ✓ Valid coupon (<?= htmlspecialchars((string)$matchedCoupon['customer_name']) ?> • <?= (int)$matchedCoupon['points'] ?> pts)
                  <?php else: ?>
                    ⚠ Not yet found in synced campaign coupons
                  <?php endif; ?>
                </div>
              <?php else: ?>
                <div class="hint">Auto-selected by weighted random draw</div>
              <?php endif; ?>
            </div>
          <?php endforeach; ?>
        </div>
      </div>

      <div class="checkbox-row" style="margin-bottom: 18px;">
        <input type="checkbox" id="is_active" name="is_active" value="1" <?= !empty($cfg['is_active']) && empty($cfg['ended_at']) ? 'checked' : '' ?>>
        <label for="is_active" style="margin-bottom:0;cursor:pointer;">Campaign Active (issue coupons for eligible orders within start/end dates)</label>
      </div>

      <button type="submit" class="btn btn-gold">Save Campaign Settings</button>
    </form>
  </div>

  <?php if (!empty($latestDraw) && !empty($latestDraw['prizes'])): ?>
    <div class="card">
      <div class="card-title">Latest POS Live Draw Results</div>
      <div class="card-sub">Synced from Local POS Live Draw Screen (Status: <?= htmlspecialchars((string)($latestDraw['status'] ?? 'in_progress')) ?>)</div>
      <div class="grid-3">
        <?php foreach ([1, 2, 3] as $slot):
          $p = $latestDraw['prizes'][(string)$slot] ?? ($latestDraw['prizes'][$slot] ?? null);
        ?>
          <div style="background: var(--surface-2); border: 1px solid var(--border); border-radius: 12px; padding: 14px;">
            <div style="font-size:12px;color:var(--gold);font-weight:700;"><?= htmlspecialchars((string)($p['prizeLabel'] ?? "{$slot} Prize")) ?></div>
            <?php if ($p): ?>
              <div class="mono" style="font-size:20px;font-weight:800;margin:6px 0;"><?= htmlspecialchars((string)$p['couponCode']) ?></div>
              <div style="font-size:13px;font-weight:600;"><?= htmlspecialchars((string)$p['customerName']) ?></div>
              <div style="font-size:12px;color:var(--muted);"><?= htmlspecialchars((string)$p['customerPhoneMasked']) ?> • <?= (int)$p['memberTotalPoints'] ?> pts</div>
            <?php else: ?>
              <div style="font-size:13px;color:var(--muted);margin-top:8px;">Not drawn yet</div>
            <?php endif; ?>
          </div>
        <?php endforeach; ?>
      </div>
    </div>
  <?php endif; ?>

  <!-- Eligible Members Summary (Merged by Phone) -->
  <div class="card">
    <div style="display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;margin-bottom:14px;">
      <div>
        <div class="card-title">Eligible Campaign Members (Synced from POS &amp; Website)</div>
        <div class="card-sub" style="margin-bottom:0;">Repeat customers with the same phone number are merged into one row. Total Points = 1 pt per ₹1.</div>
      </div>
      <form method="GET" style="display:flex;flex-wrap:wrap;gap:8px;">
        <input type="text" name="q" value="<?= htmlspecialchars($searchQuery) ?>" placeholder="Search phone, name, coupon..." style="width:230px;">
        <button type="submit" class="btn btn-ghost">Search</button>
        <a href="?export=csv<?= $searchQuery !== '' ? '&q=' . urlencode($searchQuery) : '' ?>" class="btn btn-ghost">Export CSV</a>
      </form>
    </div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Customer Name</th>
            <th>Phone</th>
            <th>Visits</th>
            <th>Total Order Value</th>
            <th>Points</th>
            <th>Coupon Codes</th>
          </tr>
        </thead>
        <tbody>
          <?php if (empty($pagedMembers)): ?>
            <tr>
              <td colspan="6" style="text-align:center;color:var(--muted);padding:28px;">
                No eligible campaign members synced yet.
              </td>
            </tr>
          <?php else: ?>
            <?php foreach ($pagedMembers as $m): ?>
              <tr>
                <td style="font-weight:600;"><?= htmlspecialchars($m['name']) ?></td>
                <td class="mono"><?= htmlspecialchars($m['phone']) ?></td>
                <td class="mono"><?= (int)$m['visits'] ?></td>
                <td class="mono">₹<?= number_format((float)$m['total_value'], 2) ?></td>
                <td class="mono" style="color:#34d399;font-weight:700;"><?= number_format((int)$m['total_points']) ?> pts</td>
                <td>
                  <?php foreach ($m['coupons'] as $code):
                    $cInfo = $couponIndex[strtoupper($code)] ?? null;
                    $isWon = ($cInfo['status'] ?? '') === 'won';
                  ?>
                    <span class="coupon-chip <?= $isWon ? 'won' : '' ?>"><?= htmlspecialchars($code) ?></span>
                  <?php endforeach; ?>
                </td>
              </tr>
            <?php endforeach; ?>
          <?php endif; ?>
        </tbody>
      </table>
    </div>
    <?php if ($totalPages > 1): ?>
      <div style="display:flex;justify-content:space-between;align-items:center;margin-top:14px;font-size:12px;color:var(--muted);">
        <span>Showing page <?= $currentPage ?> of <?= $totalPages ?> (<?= number_format($totalFilteredMembers) ?> members)</span>
        <div class="row-actions">
          <?php if ($currentPage > 1): ?>
            <a class="btn btn-ghost" href="?page=<?= $currentPage - 1 ?><?= $searchQuery !== '' ? '&q=' . urlencode($searchQuery) : '' ?>">← Prev</a>
          <?php endif; ?>
          <?php if ($currentPage < $totalPages): ?>
            <a class="btn btn-ghost" href="?page=<?= $currentPage + 1 ?><?= $searchQuery !== '' ? '&q=' . urlencode($searchQuery) : '' ?>">Next →</a>
          <?php endif; ?>
        </div>
      </div>
    <?php endif; ?>
  </div>

  <!-- Admin Security -->
  <div class="card">
    <div class="card-title">Campaign Admin Security</div>
    <div class="card-sub">Change the standalone Admin PIN for <span class="mono">/campaign-admin.php</span> (separate from Dashboard).</div>
    <form method="POST" class="grid-3" style="align-items:end;">
      <input type="hidden" name="action" value="change_pin">
      <div>
        <label for="new_pin">New Admin PIN / Password</label>
        <input type="password" id="new_pin" name="new_pin" minlength="4" placeholder="Min 4 characters" required>
      </div>
      <div>
        <label for="confirm_pin">Confirm New PIN / Password</label>
        <input type="password" id="confirm_pin" name="confirm_pin" minlength="4" placeholder="Re-enter PIN" required>
      </div>
      <div>
        <button type="submit" class="btn btn-ghost">Update Admin PIN</button>
      </div>
    </form>
  </div>

<?php endif; ?>

</div>
</body>
</html>
