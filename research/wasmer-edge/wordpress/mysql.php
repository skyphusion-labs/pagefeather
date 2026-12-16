<?php
declare(strict_types=1);

function pf_mysql(): mysqli {
    mysqli_report(MYSQLI_REPORT_ERROR | MYSQLI_REPORT_STRICT);
    $db = mysqli_init();
    $db->options(MYSQLI_OPT_CONNECT_TIMEOUT, 6);
    $db->options(MYSQLI_OPT_SSL_VERIFY_SERVER_CERT, true);
    $db->ssl_set(null, null, '/certs/mysql.pem', null, null);
    $db->real_connect(getenv('PF_AZ_HOST'), getenv('PF_AZ_USER'), getenv('PF_AZ_PASSWORD'),
        getenv('PF_AZ_DATABASE'), (int) getenv('PF_AZ_PORT'), null, MYSQLI_CLIENT_SSL);
    return $db;
}

function pf_azure_check(): array {
    $db = pf_mysql();
    $version = $db->query('SELECT VERSION()')->fetch_row()[0];
    $cipher = $db->query("SHOW SESSION STATUS LIKE 'Ssl_cipher'")->fetch_row()[1];
    $db->close();
    if (!$cipher) {
        throw new RuntimeException('Azure MySQL TLS is required');
    }
    return ['version' => $version, 'cipher' => $cipher];
}
