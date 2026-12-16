<?php
declare(strict_types=1);

header('Content-Type: application/json');
header('Cache-Control: no-store');

$request = $_GET['probe'] ?? '';
if (!is_string($request) || !preg_match('/^[a-f0-9]{24}$/D', $request)) {
    http_response_code(400);
    echo '{"error":"invalid probe"}';
    return;
}

try {
    $sqlite = new PDO('sqlite::memory:');
    $sqlite->exec('CREATE TABLE smoke (n INTEGER NOT NULL)');
    $sqlite->exec('INSERT INTO smoke VALUES (323)');
    $result = [
        'build' => '29856dd9',
        'php' => PHP_VERSION,
        'sapi' => PHP_SAPI,
        'probe' => $request,
        'sqlite' => (int) $sqlite->query('SELECT n FROM smoke')->fetchColumn(),
        'lazy_opcache' => ini_get('opcache.pagefeather_lazy_load') === '1',
        'mysql' => null,
    ];

    if (getenv('DB_HOST')) {
        mysqli_report(MYSQLI_REPORT_ERROR | MYSQLI_REPORT_STRICT);
        $mysql = new mysqli(
            getenv('DB_HOST'),
            getenv('DB_USERNAME'),
            getenv('DB_PASSWORD'),
            getenv('DB_NAME'),
            (int) getenv('DB_PORT'),
        );
        $mysql->query('CREATE TEMPORARY TABLE smoke (n INT NOT NULL)');
        $mysql->query('INSERT INTO smoke VALUES (323)');
        $result['mysql'] = (int) $mysql->query('SELECT n FROM smoke')->fetch_row()[0];
    }
    echo json_encode($result, JSON_THROW_ON_ERROR);
} catch (Throwable $error) {
    http_response_code(500);
    echo json_encode(['error' => $error::class, 'code' => $error->getCode()]);
}
