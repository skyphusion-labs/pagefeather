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

function pf_wasi_prepare_site_font(WP_REST_Request $request): void
{
    if ($request->get_method() !== 'POST' || $request->get_header('Content-Type') !== 'font/woff2'
        || !preg_match('~^/wp/v2/font-families/[1-9][0-9]*/font-faces$~D', $request->get_route())) {
        return;
    }
    $request->set_file_params(['file-0' => ['type' => 'font/woff2', 'data' => $request->get_body()]]);
    add_filter('rest_endpoints', static function (array $endpoints): array {
        foreach ($endpoints as &$route) {
            foreach ($route as &$endpoint) {
                $callback = $endpoint['callback'] ?? null;
                if (!is_array($callback) || $callback[1] !== 'create_item'
                    || !$callback[0] instanceof WP_REST_Font_Faces_Controller) {
                    continue;
                }
                $controller = new class ('wp_font_face') extends WP_REST_Font_Faces_Controller {
                    protected function handle_font_file_upload($file)
                    {
                        $bytes = $file['data'];
                        if (!pf_wasi_valid_woff2($bytes)) {
                            return new WP_Error('rest_font_upload_invalid_file_type', 'Supply a WOFF2 file.', ['status' => 400]);
                        }
                        $digest = hash('sha256', $bytes);
                        if (!pf_wasi_site_asset($digest, $bytes)) {
                            return new WP_Error('rest_upload_storage', 'Could not save the font.', ['status' => 502]);
                        }
                        $dir = wp_get_font_dir();
                        return [
                            'file' => $dir['path'] . '/' . $digest . '.woff2',
                            'url' => $dir['url'] . '/' . $digest . '.woff2',
                            'type' => 'font/woff2',
                        ];
                    }
                };
                $endpoint['callback'] = [$controller, 'create_item'];
            }
            unset($endpoint);
        }
        return $endpoints;
    });
}

function pf_wasi_site_media_download(string $path): void
{
    if (preg_match('~^/site/wp-content/uploads/((?:[0-9]{4}/[0-9]{2}/)?([0-9a-f]{64})[.]png)$~D', $path, $matches)) {
        $type = 'attachment';
        $meta_key = '_wp_attached_file';
        $filename = $matches[1];
        $digest = $matches[2];
        $mime = 'image/png';
        $status = 'inherit';
    } elseif (preg_match('~^/site/wp-content/uploads/fonts/(([0-9a-f]{64})[.]woff2)$~D', $path, $matches)) {
        $type = 'wp_font_face';
        $meta_key = '_wp_font_face_file';
        $filename = $matches[1];
        $digest = $matches[2];
        $mime = 'font/woff2';
        $status = 'publish';
    } else {
        http_response_code(404);
        echo 'Upload not found.';
        return;
    }
    $files = get_posts([
        'post_type' => $type,
        'post_status' => $status,
        'meta_key' => $meta_key,
        'meta_value' => $filename,
        'numberposts' => 1,
    ]);
    if (!$files || !is_user_logged_in() || !current_user_can('read_post', $files[0]->ID)) {
        http_response_code(404);
        echo 'Upload not found.';
        return;
    }
    $bytes = pf_wasi_site_asset($digest);
    if ($bytes === false) {
        http_response_code(502);
        echo 'Upload unavailable.';
        return;
    }
    header('Content-Type: ' . $mime);
    echo $bytes;
}
