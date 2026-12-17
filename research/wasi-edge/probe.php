<?php
// Serve only the fixed core files embedded by the local build.
final class PagefeatherWasiProbeFiles {
    public $context;
    private string $data;
    private int $offset = 0;

    private function contents(string $path): ?string {
        return $GLOBALS['pf_core'][substr($path, strlen('pf-core://bundle/'))] ?? null;
    }

    public function stream_open(string $path, string $mode, int $options, ?string &$opened_path): bool {
        $data = $this->contents($path);
        if ($mode !== 'rb' || $data === null) {
            return false;
        }
        $this->data = $data;
        $opened_path = $path;
        return true;
    }

    public function stream_read(int $count): string {
        $bytes = substr($this->data, $this->offset, $count);
        $this->offset += strlen($bytes);
        return $bytes;
    }

    public function stream_eof(): bool {
        return $this->offset >= strlen($this->data);
    }

    public function stream_stat(): array {
        return ['size' => strlen($this->data)];
    }

    public function url_stat(string $path, int $flags): array|false {
        $data = $this->contents($path);
        return $data === null ? false : ['size' => strlen($data), 'mode' => 0100444];
    }

    public function stream_set_option(int $option, int $arg1, int $arg2): bool {
        return false;
    }
}

stream_wrapper_register('pf-core', PagefeatherWasiProbeFiles::class);
require 'pf-core://bundle/version.php';
require 'pf-core://bundle/plugin.php';
add_filter('pagefeather_wasi_probe', static fn (int $n): int => $n + 1);

$db = new PDO('sqlite::memory:');
$db->exec('CREATE TABLE proof (value INTEGER NOT NULL)');
$db->exec('INSERT INTO proof VALUES (17 * 19)');
$result = (int) $db->query('SELECT value FROM proof')->fetchColumn();
echo json_encode([
    'php' => PHP_VERSION,
    'wordpress' => $wp_version,
    'sqlite_result' => $result,
    'wordpress_filter_result' => apply_filters('pagefeather_wasi_probe', $result),
], JSON_THROW_ON_ERROR);
