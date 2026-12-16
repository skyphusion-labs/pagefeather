<?php
ini_set('display_errors', '0');
ini_set('log_errors', '1');
require __DIR__ . '/request.php';
require __DIR__ . '/snapshot.php';
define('WP_HOME', PF_WASI_ORIGIN);
require __DIR__ . '/wordpress/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/file.php';

final class PagefeatherFixtureFile
{
    public mixed $context;
    public static string $bytes = '';
    public static string $path = 'pfasset://input';
    private int $position = 0;

    public function stream_open(string $path, string $mode, int $options, ?string &$openedPath): bool
    {
        return $path === self::$path && in_array($mode, ['r', 'rb'], true);
    }

    public function stream_read(int $length): string
    {
        $read = substr(self::$bytes, $this->position, $length);
        $this->position += strlen($read);
        return $read;
    }

    public function stream_eof(): bool
    {
        return $this->position >= strlen(self::$bytes);
    }

    public function stream_stat(): array
    {
        return ['mode' => 0100644, 'size' => strlen(self::$bytes)];
    }

    public function url_stat(string $path, int $flags): array|false
    {
        return match ($path) {
            self::$path => $this->stream_stat(),
            'pfasset://uploads', 'pfasset://uploads/fonts' => ['mode' => 0040755, 'size' => 0],
            default => false,
        };
    }

    public function stream_metadata(string $path, int $option, mixed $value): bool
    {
        // WordPress sets the permissions after a custom move. The snapshot store
        // has no POSIX file permissions.
        return $option === STREAM_META_ACCESS && str_starts_with($path, 'pfasset://uploads/');
    }
}

function pf_wasi_asset_request(string $method, string $path, array $params = []): array
{
    $request = new WP_REST_Request($method, $path);
    $request->set_body_params($params);
    $response = rest_do_request($request);
    $expected = $method === 'POST' ? 201 : 200;
    if ($response->get_status() !== $expected) {
        $code = $response->get_data()['code'] ?? 'unknown';
        throw new RuntimeException('Asset REST request failed: ' . $code);
    }
    return $response->get_data();
}

$font = $pf_upload_kind === 'font';
$option = $font ? 'pf_wasi_font' : 'pf_wasi_media';
$record = get_option($option, null);
if ($pf_upload_action === 'download') {
    if ($record) {
        echo base64_decode($record['bytes'], true);
    }
    return;
}

$base_url = WP_HOME . '/wordpress/uploads/content';
add_filter('upload_dir', static fn () => [
    'path' => 'pfasset://uploads',
    'basedir' => 'pfasset://uploads',
    'url' => $base_url,
    'baseurl' => $base_url,
    'subdir' => '',
    'error' => false,
]);
wp_set_current_user(1);

if ($pf_upload_action === 'write') {
    if ($record) {
        echo 'null';
        return;
    }
    try {
        if ($font) {
            $mime = WP_Font_Utils::get_allowed_font_mime_types()['woff2'];
            $length = strlen(PF_WASI_UPLOAD);
            $header = $length >= 48
                ? unpack('a4signature/Nflavor/Nlength/ntables/nreserved/Nsfnt/Ncompressed', PF_WASI_UPLOAD)
                : null;
            if (!$header || $header['signature'] !== 'wOF2' || $header['length'] !== $length
                || $header['tables'] === 0 || $header['reserved'] !== 0
                || $header['sfnt'] === 0 || $header['compressed'] === 0
                || $header['compressed'] > $length - 48) {
                throw new RuntimeException('Invalid fixture WOFF2 file');
            }
            $directory = wp_get_font_dir();
            $font_url = $directory['url'] . '/fixture.woff2';
            $family = pf_wasi_asset_request('POST', '/wp/v2/font-families', [
                'font_family_settings' => wp_json_encode([
                    'name' => 'Pagefeather Fixture', 'slug' => 'pagefeather-fixture', 'fontFamily' => 'Pagefeather Fixture',
                ], JSON_THROW_ON_ERROR),
            ]);
            $family_id = $family['id'];
            $face = pf_wasi_asset_request('POST', '/wp/v2/font-families/' . $family_id . '/font-faces', [
                'font_face_settings' => wp_json_encode([
                    'fontFamily' => 'Pagefeather Fixture', 'fontStyle' => 'normal', 'fontWeight' => '400',
                    'src' => [$font_url],
                ], JSON_THROW_ON_ERROR),
            ]);
            $id = $face['id'];
        } else {
            $mime = 'image/png';
            $filename = 'fixture.png';
            $dimensions = @getimagesizefromstring(PF_WASI_UPLOAD);
            if (!$dimensions || $dimensions[2] !== IMAGETYPE_PNG) {
                throw new RuntimeException('Invalid fixture PNG file');
            }
            PagefeatherFixtureFile::$bytes = PF_WASI_UPLOAD;
            stream_wrapper_register('pfasset', PagefeatherFixtureFile::class);
            add_filter('pre_move_uploaded_file', static function ($move, array $file, string $path, string $type) {
                if ($file['tmp_name'] !== 'pfasset://input' || $path !== 'pfasset://uploads/fixture.png' || $type !== 'image/png') {
                    throw new RuntimeException('Unexpected fixture upload destination');
                }
                return true;
            }, 10, 4);
            $input = ['name' => $filename, 'tmp_name' => 'pfasset://input', 'type' => $mime,
                      'error' => UPLOAD_ERR_OK, 'size' => strlen(PF_WASI_UPLOAD)];
            $asset = wp_handle_sideload($input, [
                'test_form' => false,
                'mimes' => ['png' => 'image/png'],
                'unique_filename_callback' => static fn () => $filename,
            ]);
            if (isset($asset['error']) || $asset['type'] !== $mime) {
                throw new RuntimeException('WordPress rejected the fixture PNG sideload');
            }
            $family_id = null;
            $id = wp_insert_attachment([
                'post_title' => 'Pagefeather fixture image', 'post_mime_type' => $mime, 'guid' => $asset['url'],
            ], $asset['file'], 0, true);
            if (is_wp_error($id)) {
                throw new RuntimeException('WordPress could not create the attachment');
            }
            [$width, $height] = $dimensions;
            wp_update_attachment_metadata($id, ['width' => $width, 'height' => $height, 'file' => $filename]);
        }
        if (!add_option($option, [
            'id' => $id, 'family_id' => $family_id, 'bytes' => base64_encode(PF_WASI_UPLOAD),
            'size' => strlen(PF_WASI_UPLOAD), 'mime' => $mime,
        ], '', false)) {
            throw new RuntimeException('WordPress could not save the fixture bytes');
        }
        echo pf_wasi_export_snapshot($GLOBALS['@pdo']);
    } catch (Throwable $failure) {
        echo wp_json_encode(['error' => $failure instanceof RuntimeException
            ? $failure->getMessage() : 'WordPress upload raised ' . get_class($failure)], JSON_THROW_ON_ERROR);
    }
    return;
}

if (!$record) {
    echo '{"asset":null}';
    return;
}
PagefeatherFixtureFile::$bytes = base64_decode($record['bytes'], true);
PagefeatherFixtureFile::$path = $font ? 'pfasset://uploads/fonts/fixture.woff2' : 'pfasset://uploads/fixture.png';
stream_wrapper_register('pfasset', PagefeatherFixtureFile::class);
$id = $record['id'];
if ($font) {
    $path = '/wp/v2/font-families/' . $record['family_id'] . '/font-faces/' . $id;
    $asset = pf_wasi_asset_request('GET', $path);
    $src = $asset['font_face_settings']['src'];
    $url = is_array($src) ? $src[0] : $src;
} else {
    $asset = pf_wasi_asset_request('GET', '/wp/v2/media/' . $id);
    $url = $asset['source_url'];
}
echo wp_json_encode(['asset' => [
    'id' => $asset['id'], 'url' => $url, 'size' => $record['size'], 'mime' => $record['mime'],
], 'rest_status' => 200], JSON_THROW_ON_ERROR);
