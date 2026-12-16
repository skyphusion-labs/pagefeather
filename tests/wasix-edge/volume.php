<?php
declare(strict_types=1);
$secret = getenv('PF_PROBE_TOKEN');
if (!$secret || !hash_equals($secret, $_SERVER['HTTP_X_PAGEFEATHER_PROBE'] ?? '')) {
    http_response_code(404);
    return;
}
header('Content-Type: application/json');
header('Cache-Control: no-store');
$release = trim(file_get_contents('/app/release'));
$path = '/app/wp-content/uploads/pf-persistence.txt';
$verb = $_SERVER['REQUEST_METHOD'];
if ($verb === 'POST') {
    $input = json_decode(file_get_contents('php://input'), true);
    $value = $input['value'] ?? '';
    if (!is_string($value) || !preg_match('/^[a-f0-9]{32}$/D', $value)) {
        http_response_code(400);
        return;
    }
    if (file_put_contents($path, $value, LOCK_EX) !== strlen($value)) {
        http_response_code(500);
        return;
    }
}
echo json_encode(['release' => $release, 'stored' => is_file($path) ? file_get_contents($path) : null]);
