<?php
declare(strict_types=1);

// Only the fingerprinted theme_json group crosses requests. The transport
// receives a Redis command, never a caller-selected URL or credentials.
final class PF_Theme_Redis {
    private string $key;
    private bool $failed = false;

    public function __construct(string $site, private Closure $send) {
        $this->key = 'pagefeather:theme-json:v1:' . hash('sha256', $site);
    }

    private static function allowed($field): bool {
        return is_string($field) && preg_match('/^theme_json\x00[a-f0-9]{32}\x00[^\x00]{1,512}$/D', $field) === 1;
    }

    public function call(string $message): string {
        $op = json_decode($message, true)['oc'] ?? [];
        $action = $op['op'] ?? '';
        $fields = $op['k'] ?? null;
        if ($this->failed && in_array($action, ['get', 'set'], true)) return '';
        if ($action === 'get' || $action === 'del') {
            if (!is_array($fields) || !$fields || count($fields) > 64 || !array_is_list($fields)) return '';
            foreach ($fields as $field) {
                if (!self::allowed($field)) return '';
            }
            $args = [$action === 'get' ? 'HMGET' : 'HDEL', $this->key, ...$fields];
        } elseif ($action === 'set' && self::allowed($fields)) {
            $value = $op['v'] ?? null;
            if (!is_string($value) || strlen($value) > 250000) return '';
            $ttl = (int) ($op['ttl'] ?? 0);
            $args = ['HSETEX', $this->key, 'EX', $ttl > 0 ? min($ttl, 300) : 300, 'FIELDS', 1, $fields, $value];
        } elseif ($action === 'flush' || ($action === 'flush_group' && ($op['g'] ?? '') === "theme_json\0")) {
            $args = ['DEL', $this->key];
        } else {
            return '';
        }
        $request = json_encode($args, JSON_UNESCAPED_SLASHES);
        $response = $request ? ($this->send)($request) : '';
        $result = json_decode($response, true)['result'] ?? null;
        if ($action === 'get' && is_array($result) && array_is_list($result) && count($result) === count($fields)) {
            foreach ($result as $entry) {
                if ($entry !== null && (!is_string($entry) || strlen($entry) > 250000)) return '';
            }
            return json_encode(['v' => $result]);
        }
        if ($action !== 'get' && is_int($result)) {
            return json_encode($action === 'del' ? ['n' => $result] : ['ok' => $action !== 'set' || $result === 1]);
        }
        // Avoid repeated timeouts during this request. Still try invalidations.
        $this->failed = true;
        return '';
    }
}
