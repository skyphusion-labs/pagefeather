<?php
$results = [];
foreach ([465, 587] as $port) {
    $errno = 0;
    try {
        $stream = @stream_socket_client('tcp://mail.smtp2go.com:' . $port, $errno, $error, 0.2);
        $connected = is_resource($stream);
        if ($connected) {
            fclose($stream);
        }
    } catch (Throwable $failure) {
        $connected = false;
    }
    $results[(string) $port] = ['connected' => $connected, 'errno' => $errno];
}
echo json_encode(['tcp_transport' => in_array('tcp', stream_get_transports(), true), 'ports' => $results], JSON_THROW_ON_ERROR);
