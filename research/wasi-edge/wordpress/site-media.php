<?php

function pf_wasi_register_site_media(): void
{
    add_filter('rest_endpoints', static function (array $endpoints): array {
        $controller = new class ('attachment') extends WP_REST_Attachments_Controller {
            protected function upload_from_data($data, $headers, $time = null)
            {
                $filename = self::get_filename_from_disposition($headers['content_disposition'] ?? []);
                $dimensions = $data ? @getimagesizefromstring($data) : false;
                if (!$filename || strtolower(pathinfo($filename, PATHINFO_EXTENSION)) !== 'png'
                    || ($headers['content_type'][0] ?? '') !== 'image/png'
                    || !$dimensions || $dimensions[2] !== IMAGETYPE_PNG) {
                    return new WP_Error('rest_upload_invalid_file', 'Supply a PNG file and its filename.', ['status' => 400]);
                }
                if (isset($headers['content_md5'][0]) && trim($headers['content_md5'][0]) !== md5($data)) {
                    return new WP_Error('rest_upload_hash_mismatch', 'The uploaded bytes do not match the content hash.', ['status' => 412]);
                }
                $digest = hash('sha256', $data);
                if (!pf_wasi_site_asset($digest, $data)) {
                    return new WP_Error('rest_upload_storage', 'Could not save the upload.', ['status' => 502]);
                }
                $name = $digest . '.png';
                $dir = wp_get_upload_dir();
                $relative = ltrim($dir['subdir'] . '/' . $name, '/');
                add_filter('wp_generate_attachment_metadata', static function (array $meta) use ($relative, $dimensions): array {
                    return $meta + ['file' => $relative, 'width' => $dimensions[0], 'height' => $dimensions[1]];
                });
                return [
                    'file' => $dir['path'] . '/' . $name,
                    'url' => $dir['url'] . '/' . $name,
                    'type' => 'image/png',
                ];
            }
        };
        foreach ($endpoints['/wp/v2/media'] as &$endpoint) {
            if (($endpoint['callback'][1] ?? null) === 'create_item') {
                $endpoint['callback'] = [$controller, 'create_item'];
            }
        }
        return $endpoints;
    });
}

function pf_wasi_site_media_download(string $path): void
{
    if (!preg_match('~^/site/wp-content/uploads/((?:[0-9]{4}/[0-9]{2}/)?([0-9a-f]{64})[.]png)$~D', $path, $matches)) {
        http_response_code(404);
        echo 'Upload not found.';
        return;
    }
    $attachments = get_posts([
        'post_type' => 'attachment',
        'post_status' => 'inherit',
        'meta_key' => '_wp_attached_file',
        'meta_value' => $matches[1],
        'numberposts' => 1,
    ]);
    if (!$attachments || !current_user_can('read_post', $attachments[0]->ID)) {
        http_response_code(404);
        echo 'Upload not found.';
        return;
    }
    $bytes = pf_wasi_site_asset($matches[2]);
    if ($bytes === false) {
        http_response_code(502);
        echo 'Upload unavailable.';
        return;
    }
    header('Content-Type: image/png');
    echo $bytes;
}
