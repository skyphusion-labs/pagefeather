"""Stage the three arms outside the checkout after a clean ENGINE=a WOO=0 build."""
import json,sys,shutil
from pathlib import Path
base=Path(__file__).resolve().parent
dest=Path(sys.argv[1]).resolve()
dest.mkdir()
shutil.copy(base/'harness.mjs',dest)
shutil.copytree(base/'../../runtime',dest/'runtime',symlinks=True,ignore=shutil.ignore_patterns('.wrangler','cache','public','wordpress'))
(dest/'deploy').symlink_to((base/'../../deploy').resolve())
p=dest/'runtime/index/php-request.mjs'
source=p.read_text()
anchor="out.set('x-perf-worker',"
start="if (booted && workerState.dbHandler && typeof workerState.dbHandler.prefetchStart"
assert source.count(anchor)==source.count(start)==1
p.write_text(source.replace(start,start.replace('booted',"(booted || env.TRIAL_WARM === 'on')")).replace(anchor,
    """const pf = workerState.dbHandler?.prefetchStats?.();
				out.set('x-trial',JSON.stringify({boot:+booted,served:pf && pf0 ? pf.served-pf0.served : 0,started:pf?.started,db:d.ms,n:d.calls,lock:workerState.runLockWaitMs,php:phpOnlyMs}));
				"""+anchor))
for arm in ('base','cold','warm'):
    cfg=dict(name=sys.argv[2]+'-'+arm,main='harness.mjs',compatibility_date='2026-07-01',
        compatibility_flags=['nodejs_compat','enable_request_signal'],workers_dev=True,preview_urls=False,
        placement=dict(region='aws:us-east-1'),hyperdrive=[dict(binding='HYPERDRIVE',id=sys.argv[3])],
        rules=[dict(type='Data',globs=['**/*.zip'],fallthrough=False)],limits=dict(cpu_ms=30000),
        vars=dict(PHP_ENV='{"USE_ZEND_ALLOC":"0"}',OBJECT_CACHE='off',SITE_ORIGIN='https://site.invalid',
            PAGE_CACHE_TTL='0',BOOT_SQL_PREFETCH='off' if arm=='base' else 'on',TRIAL_WARM='on' if arm=='warm' else 'off'))
    (dest/(arm+'.jsonc')).write_text(json.dumps(cfg))
