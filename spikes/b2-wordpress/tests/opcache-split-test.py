#!/usr/bin/env python3
"""python3 -I spikes/b2-wordpress/tests/opcache-split-test.py  (#394 L1)
opcache-split.py on a synthetic build: the warm files stay in opcache.zip, every other file goes to
the boot pack (module and asset chunk), nothing is lost or doubled, and a trace too thin to trust,
a trace from another build, or an unsafe build id is refused."""
import io, json, os, subprocess, sys, tempfile, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
SPLIT = os.path.join(HERE, '..', 'opcache-split.py')
fails = 0
def ok(label, cond):
    global fails
    print(('ok   ' if cond else 'FAIL ') + label)
    fails += 0 if cond else 1

def setup(d, files, warm_reads, nwarm=12, build_id='abc123-wooprimed', on=True):
    b = os.path.join(d, 'build'); os.makedirs(b, exist_ok=True)
    with zipfile.ZipFile(os.path.join(b, 'opcache.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
        for n, data in files.items(): z.writestr(n, data)
    reqs = [{'cls': 'front', 'boot': 1, 'reads': [['opcache:/internal/shared/opcache/' + n, 1] for n in files]}]
    for i in range(nwarm):
        reqs.append({'cls': 'front', 'boot': 0, 'reads': [['opcache:/internal/shared/opcache/' + n, 1] for n in warm_reads] + [['site:/wordpress/index.php', 1]]})
    json.dump({'on': on, 'dropped': 0, 'requests': reqs}, open(os.path.join(b, 'file-trace.json'), 'w'))
    open(os.path.join(b, 'build-id.js'), 'w').write('export default "%s";\n' % build_id)
    return b

ENG = tempfile.mkdtemp()  # a stand-in engine: the real vendor/php_8_3.wasm exists only after prepare.sh
LAZY_WASM = os.path.join(ENG, 'lazy.wasm'); open(LAZY_WASM, 'wb').write(b'\0asm\x01\0\0\0' + b'pagefeather_lazy_bodies')
EAGER_WASM = os.path.join(ENG, 'eager.wasm'); open(EAGER_WASM, 'wb').write(b'\0asm\x01\0\0\0' + b'opcache')
def run(b, wasm=LAZY_WASM, script=SPLIT):
    env = dict(os.environ)
    env.pop('PF_SPLIT_ENGINE_WASM', None)
    if wasm: env['PF_SPLIT_ENGINE_WASM'] = wasm
    return subprocess.run([sys.executable, '-I', script, os.path.join(b, 'opcache.zip'), os.path.join(b, 'file-trace.json'), os.path.join(b, 'build-id.js')], capture_output=True, text=True, env=env)

files = {'sys/wordpress/wp-settings.php.bin': b'A' * 5000, 'sys/wordpress/wp-includes/x.php.bin': b'B' * 7000, 'sys/wordpress/wp-admin/y.php.bin': b'C' * 9000, 'sys/wordpress/z.php.bin': os.urandom(3000)}
warm = ['sys/wordpress/wp-settings.php.bin', 'sys/wordpress/wp-includes/x.php.bin']
with tempfile.TemporaryDirectory() as d:
    b = setup(d, files, warm)
    r = run(b)
    ok('a good trace splits (exit 0): ' + r.stdout.strip()[:90], r.returncode == 0)
    w = zipfile.ZipFile(os.path.join(b, 'opcache.zip'))
    ok('opcache.zip holds exactly the warm files', sorted(w.namelist()) == sorted(warm))
    boot = sorted(set(files) - set(warm))
    ok('no fallback module is written (#411: a bundled module costs memory even unimported)', not os.path.exists(os.path.join(b, 'opcache-boot.zip')))
    chz = zipfile.ZipFile(os.path.join(b, 'public', '_pf', 'abc123-wooprimed', 'boot-0.zip'))
    ok('the bytes are unchanged', all(w.read(n) == files[n] for n in warm) and all(chz.read(n) == files[n] for n in boot))
    idx = json.loads(open(os.path.join(b, 'opcache-boot-index.js')).read()[len('export default '):].rstrip(';\n'))
    ok('the index names the build id, the chunk and the file count', idx['id'] == 'abc123-wooprimed' and idx['chunks'] == ['boot-0.zip'] and idx['files'] == len(boot))
    chunk = os.path.join(b, 'public', '_pf', 'abc123-wooprimed', 'boot-0.zip')
    ok('#801: the index records each chunk length, which the loader checks', idx.get('chunkBytes') == [os.path.getsize(chunk)])
    ok('the asset chunk holds the boot files', os.path.isfile(chunk) and sorted(zipfile.ZipFile(chunk).namelist()) == boot)
with tempfile.TemporaryDirectory() as d:
    r = run(setup(d, files, warm, nwarm=3))
    ok('a trace with too few warm requests is refused', r.returncode != 0 and 'not enough' in (r.stderr + r.stdout))
with tempfile.TemporaryDirectory() as d:
    r = run(setup(d, files, warm + ['sys/wordpress/other-build.php.bin']))
    ok('a trace from another build is refused', r.returncode != 0 and 'another build' in (r.stderr + r.stdout))
with tempfile.TemporaryDirectory() as d:
    r = run(setup(d, files, warm, build_id='../../evil'))
    ok('an unsafe build id is refused', r.returncode != 0 and 'not safe' in (r.stderr + r.stdout))
with tempfile.TemporaryDirectory() as d:
    r = run(setup(d, files, warm, on=False))
    ok('a trace recorded without FILE_TRACE=on is refused', r.returncode != 0)
with tempfile.TemporaryDirectory() as d:
    b = setup(d, files, warm)
    r = run(b)
    idx = json.loads(open(os.path.join(b, 'opcache-boot-index.js')).read()[len('export default '):].rstrip(';\n'))
    ok('#1556: an engine with the lazy-bodies marker is recorded as lazy in the boot index', r.returncode == 0 and idx.get('lazy') is True)
with tempfile.TemporaryDirectory() as d:
    b = setup(d, files, warm)
    r = run(b, EAGER_WASM)
    idx = json.loads(open(os.path.join(b, 'opcache-boot-index.js')).read()[len('export default '):].rstrip(';\n'))
    ok('#1556: an engine without the marker is recorded as not lazy', r.returncode == 0 and idx.get('lazy') is False)
with tempfile.TemporaryDirectory() as d:
    b = setup(d, files, warm)
    gone = os.path.join(d, 'no-such-engine.wasm')
    r = run(b, gone)
    ok('#1556: an engine path that does not exist stops the split and names the path (fail closed)',
       r.returncode != 0 and gone in (r.stderr + r.stdout) and not os.path.exists(os.path.join(b, 'opcache-boot-index.js')))
with tempfile.TemporaryDirectory() as d:
    b = setup(d, files, warm)
    lone = os.path.join(d, 'lone'); os.makedirs(lone)
    copy = os.path.join(lone, 'opcache-split.py'); open(copy, 'w').write(open(SPLIT).read())
    r = run(b, None, copy)
    ok('#1556: with no vendor/php_8_3.wasm beside the script the split stops and names that path',
       r.returncode != 0 and os.path.join(lone, 'vendor', 'php_8_3.wasm') in (r.stderr + r.stdout))
print('\n%d FAILED' % fails if fails else '\nALL PASS')
sys.exit(1 if fails else 0)
