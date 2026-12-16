<?php

function pf_wasi_valid_woff2(string $bytes): bool
{
    $length = strlen($bytes);
    if ($length < 48) {
        return false;
    }
    $header = unpack('a4signature/Nflavor/Nlength/ntables/nreserved/Nsfnt/Ncompressed', $bytes);
    return $header['signature'] === 'wOF2' && $header['length'] === $length
        && $header['tables'] > 0 && $header['reserved'] === 0
        && $header['sfnt'] > 0 && $header['compressed'] > 0
        && $header['compressed'] <= $length - 48;
}
