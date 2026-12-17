<?php
declare(strict_types=1);

function pf_db_value(string $local, string $managed): string {
    return (string) getenv(getenv('PF_MANAGED_MYSQL') === '1' ? $managed : 'PF_AZ_' . $local);
}

function pf_mysql(): mysqli {
    mysqli_report(MYSQLI_REPORT_ERROR | MYSQLI_REPORT_STRICT);
    $db = mysqli_init();
    $db->options(MYSQLI_OPT_CONNECT_TIMEOUT, 6);
    $managed = getenv('PF_MANAGED_MYSQL') === '1';
    $flags = MYSQLI_CLIENT_SSL;
    $db->options(MYSQLI_OPT_SSL_VERIFY_SERVER_CERT, !$managed);
    if ($managed) {
        $flags |= MYSQLI_CLIENT_SSL_DONT_VERIFY_SERVER_CERT;
    } else {
        $db->ssl_set(null, null, '/certs/mysql.pem', null, null);
    }
    $db->real_connect(pf_db_value('HOST', 'DB_HOST'), pf_db_value('USER', 'DB_USERNAME'),
        pf_db_value('PASSWORD', 'DB_PASSWORD'), pf_db_value('DATABASE', 'DB_NAME'),
        (int) pf_db_value('PORT', 'DB_PORT'), null, $flags);
    return $db;
}

function pf_azure_check(): array {
    $db = pf_mysql();
    $version = $db->query('SELECT VERSION()')->fetch_row()[0];
    $cipher = $db->query("SHOW SESSION STATUS LIKE 'Ssl_cipher'")->fetch_row()[1] ?? null;
    $db->close();
    if ($cipher) {
        return ['version' => $version, 'cipher' => $cipher];
    }
    // PlanetScale requires TLS at its verified endpoints and Vitess leaves Ssl_cipher empty.
    $host = pf_db_value('HOST', 'DB_HOST');
    if (getenv('PF_MANAGED_MYSQL') !== '1' && str_ends_with($version, '-Vitess')
        && preg_match('/^[a-z0-9-]+\.connect\.psdb\.cloud$/D', $host)) {
        return ['version' => $version, 'cipher' => null, 'tls_verification' => 'planetscale-required'];
    }
    throw new RuntimeException('MySQL TLS is required');
}
