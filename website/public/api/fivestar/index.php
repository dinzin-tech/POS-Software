<?php
declare(strict_types=1);

$requestUri = $_SERVER['REQUEST_URI'] ?? '';

if (preg_match('#^/api/fivestar(?:/|\?|$)#', $requestUri) !== 1) {
    http_response_code(404);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode(['error' => 'Not found']);
    exit;
}

if (!function_exists('curl_init')) {
    http_response_code(502);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode(['error' => 'Bad Gateway']);
    exit;
}

$upstreamBase = 'https://api.whatypie.in';
$targetUrl = $upstreamBase . $requestUri;
$method = strtoupper($_SERVER['REQUEST_METHOD'] ?? 'GET');

$rawBody = file_get_contents('php://input');
if ($rawBody === false) {
    $rawBody = '';
}

$requestHeaders = ['Expect:'];
$contentType = $_SERVER['CONTENT_TYPE'] ?? ($_SERVER['HTTP_CONTENT_TYPE'] ?? '');
if ($contentType !== '') {
    $requestHeaders[] = 'Content-Type: ' . str_replace(["\r", "\n"], '', $contentType);
}

$forwardRequestHeaders = [
    'HTTP_ACCEPT' => 'Accept',
    'HTTP_AUTHORIZATION' => 'Authorization',
    'HTTP_ORIGIN' => 'Origin',
    'HTTP_IF_NONE_MATCH' => 'If-None-Match',
    'HTTP_IF_MODIFIED_SINCE' => 'If-Modified-Since',
    'HTTP_ACCESS_CONTROL_REQUEST_METHOD' => 'Access-Control-Request-Method',
    'HTTP_ACCESS_CONTROL_REQUEST_HEADERS' => 'Access-Control-Request-Headers',
];
foreach ($forwardRequestHeaders as $serverKey => $headerName) {
    if (!empty($_SERVER[$serverKey])) {
        $requestHeaders[] = $headerName . ': ' . str_replace(["\r", "\n"], '', (string) $_SERVER[$serverKey]);
    }
}

$allowedResponseHeaders = [
    'content-type' => 'Content-Type',
    'cache-control' => 'Cache-Control',
    'etag' => 'ETag',
    'last-modified' => 'Last-Modified',
    'location' => 'Location',
    'vary' => 'Vary',
    'access-control-allow-origin' => 'Access-Control-Allow-Origin',
    'access-control-allow-methods' => 'Access-Control-Allow-Methods',
    'access-control-allow-headers' => 'Access-Control-Allow-Headers',
];

$responseHeaders = [];

$ch = curl_init($targetUrl);
curl_setopt_array($ch, [
    CURLOPT_CUSTOMREQUEST => $method,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_HEADER => false,
    CURLOPT_FOLLOWLOCATION => false,
    CURLOPT_CONNECTTIMEOUT => 10,
    CURLOPT_TIMEOUT => 30,
    CURLOPT_SSL_VERIFYPEER => true,
    CURLOPT_SSL_VERIFYHOST => 2,
    CURLOPT_ENCODING => '',
    CURLOPT_HTTPHEADER => $requestHeaders,
    CURLOPT_HEADERFUNCTION => static function ($curlHandle, string $headerLine) use (&$responseHeaders, $allowedResponseHeaders): int {
        $len = strlen($headerLine);
        $trimmed = trim($headerLine);
        if ($trimmed === '') {
            return $len;
        }

        $colonPos = strpos($trimmed, ':');
        if ($colonPos === false) {
            if (stripos($trimmed, 'HTTP/') === 0) {
                $responseHeaders = [];
            }
            return $len;
        }

        $name = strtolower(trim(substr($trimmed, 0, $colonPos)));
        if (!isset($allowedResponseHeaders[$name])) {
            return $len;
        }

        $value = str_replace(["\r", "\n"], '', trim(substr($trimmed, $colonPos + 1)));
        $responseHeaders[$allowedResponseHeaders[$name]] = $value;
        return $len;
    },
]);

if ($method === 'HEAD') {
    curl_setopt($ch, CURLOPT_NOBODY, true);
} elseif ($rawBody !== '' || in_array($method, ['POST', 'PUT', 'PATCH'], true)) {
    curl_setopt($ch, CURLOPT_POSTFIELDS, $rawBody);
}

$responseBody = curl_exec($ch);
$curlErrNo = curl_errno($ch);
$curlError = curl_error($ch);
$statusCode = (int) curl_getinfo($ch, CURLINFO_HTTP_CODE);

if (PHP_VERSION_ID < 80000) {
    curl_close($ch);
}

if ($responseBody === false || $curlErrNo !== 0 || $statusCode <= 0) {
    error_log(sprintf('[fivestar-proxy] cURL error (%d) for %s: %s', $curlErrNo, $targetUrl, $curlError));
    http_response_code(502);
    header('Content-Type: application/json; charset=utf-8');
    echo json_encode([
        'error' => 'Bad Gateway',
        'message' => 'Upstream request failed',
    ]);
    exit;
}

http_response_code($statusCode);
foreach ($responseHeaders as $headerName => $headerValue) {
    header($headerName . ': ' . $headerValue, true);
}

if ($method !== 'HEAD') {
    echo $responseBody;
}
