<?php
require __DIR__ . '/../theme-redis.php';
function check_cache($condition) {
    if (!$condition) throw new RuntimeException('Unexpected Redis adapter result');
}
$calls = [];
$send = function ($request) use (&$calls) {
    $args = json_decode($request, true);
    $calls[] = $args;
    return json_encode(['result' => $args[0] === 'HMGET' ? ['cached', null] : 1]);
};
$cache = new PF_Theme_Redis('sample', $send);
$key = "theme_json\0" . str_repeat('a', 32) . "\0stylesheet";
$call = fn($op) => json_decode($cache->call(json_encode(['oc' => $op])), true);
check_cache($call(['op'=>'set', 'k'=>$key, 'v'=>'value', 'ttl'=>500])['ok']);
check_cache($calls[0][0] === 'HSETEX' && $calls[0][3] === 300);
check_cache($call(['op'=>'get', 'k'=>[$key, $key.'2']])['v'] === ['cached', null]);
check_cache($call(['op'=>'del', 'k'=>[$key]])['n'] === 1);
check_cache($call(['op'=>'flush_group', 'g'=>"theme_json\0"])['ok']);
check_cache($calls[3] === ['DEL', $calls[0][1]]);
$call(['op'=>'get', 'k'=>["options\0alloptions"]]);
$call(['op'=>'flush_group', 'g'=>"options\0"]);
check_cache(count($calls) === 4);
$other = new PF_Theme_Redis('other', $send);
$other->call('{"oc":{"op":"flush"}}');
check_cache($calls[4][1] !== $calls[0][1]);
$errors = 0;
$down = new PF_Theme_Redis('down', function () use (&$errors) { ++$errors; return ''; });
foreach (['get', 'get', 'del'] as $op) {
    check_cache($down->call(json_encode(['oc'=>['op'=>$op,'k'=>[$key]]])) === '');
}
check_cache($errors === 2);
echo "Redis theme scope, expiry, invalidation, isolation and fallback passed\n";
