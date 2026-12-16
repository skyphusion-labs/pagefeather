<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');
// Fixed public endpoint for the disposable deploy. Request data never selects a URL.
$context = stream_context_create(['http' => ['timeout' => 0.7, 'follow_location' => 0]]);
$body = @file_get_contents('https://wordpress.org/robots.txt', false, $context, 0, 4096);
echo json_encode([
    'https_stream' => in_array('https', stream_get_wrappers(), true),
    'origin_content_verified' => is_string($body) && str_contains($body, 'User-agent:'),
    'pdo_drivers' => PDO::getAvailableDrivers(),
    'gd' => extension_loaded('gd'),
], JSON_THROW_ON_ERROR);
