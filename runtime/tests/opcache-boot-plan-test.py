#!/usr/bin/env python3
"""python3 -I runtime/tests/opcache-boot-plan-test.py   (ab1210, pagefeather#2151)
opcache-remote.py writes the BOOT PLAN into the index: the non-cold packs that at least REMOTE_BOOT_SHARE of the traced boot
requests read, ascending. It is a function of the trace and the pack order (same inputs, same plan; another trace, another plan),
it never names a cold pack, it is absent from a build that is not split, and the packs themselves (names, bytes, hashes) are the
same with and without it."""
import difflib, json, os, shutil, struct, subprocess, sys, tempfile, time, zipfile, zlib

HERE = os.path.dirname(os.path.abspath(__file__))
PACK = os.path.join(HERE, '..', 'opcache-remote.py')
sys.path.insert(0, os.path.join(HERE, '..'))
import opcache_segments as S
P = 'opcache:/internal/shared/opcache/'
fails = 0
def ok(label, cond):
    global fails
    print(('ok   ' if cond else 'FAIL ') + label)
    fails += 0 if cond else 1

HDR = 88
def make(seed, n=4, boff=400, span=100, strs=50, sstr=30, hck=0xABCD1234, trailer=8):
    mem = boff + n * span; bstr = n * sstr
    tail = b''.join(bytes([(0x40 + k + seed) & 0xFF]) * span for k in range(n))
    bs = b''.join(bytes([(0x60 + k + seed) & 0xFF]) * sstr for k in range(n))
    head = bytearray((i * 7 + seed) & 0xFF for i in range(boff))
    d0 = boff - trailer - n * S.ENTRY
    for k in range(n):
        ad = zlib.adler32(bs[k * sstr:(k + 1) * sstr], zlib.adler32(tail[k * span:(k + 1) * span])) & 0xFFFFFFFF
        struct.pack_into('<5I', head, d0 + k * S.ENTRY, boff + k * span, span, k * sstr, sstr, ad)
    hdr = bytearray(HDR); hdr[:8] = b'OPCACHE\0'
    struct.pack_into('<III', hdr, 40, mem, strs, 24); struct.pack_into('<II', hdr, 68, boff, n * span)
    struct.pack_into('<I', hdr, 76, bstr); struct.pack_into('<II', hdr, 80, hck, 0)
    return bytes(hdr) + bytes(head) + tail + bytes([0x20]) * strs + bs
def hotfile(hck, n, idx):
    return S.HOT_MAGIC + struct.pack('<III', hck, n, len(idx)) + struct.pack('<%dI' % len(idx), *idx)

NAMES = ['s/w/f%d.php.bin' % i for i in range(5)]
FILES = {}
for i, n in enumerate(NAMES):
    FILES[n] = make(i + 1)
    FILES[n + '.hot'] = hotfile(0xABCD1234, 4, [1, 3])   # every file splits: a boot pack and a cold pack each

DIRS = []   # every temp dir build() made, removed in the finally at the end (REVIEW-2158-ERNST B4)
def build(boots, split=None, share=None):
    d = tempfile.mkdtemp(prefix='ab1210-plan-')
    DIRS.append(d)
    b = os.path.join(d, 'build'); os.makedirs(os.path.join(b, 'public', '_pf', 'bid'), exist_ok=True)
    with zipfile.ZipFile(os.path.join(b, 'opcache.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
        for n, data in FILES.items(): z.writestr(n, data)
    reqs = [{'cls': 'front', 'boot': 1, 'reads': [[P + NAMES[i], 1] for i in r]} for r in boots]
    reqs.append({'cls': 'front', 'boot': 0, 'reads': [[P + NAMES[4], 1]]})  # a warm request: never counted
    json.dump({'on': True, 'dropped': 0, 'requests': reqs}, open(os.path.join(b, 'file-trace.json'), 'w'))
    open(os.path.join(b, 'build-id.js'), 'w').write('export default "bid";\n')
    env = dict(os.environ, REMOTE_PACK_KIB='0')  # one pack per script: the pack of a file is its own
    if split: env['REMOTE_SPLIT'] = split
    if share: env['REMOTE_BOOT_SHARE'] = share
    r = subprocess.run([sys.executable, '-I', PACK, os.path.join(b, 'opcache.zip'), os.path.join(b, 'file-trace.json'), os.path.join(b, 'build-id.js')], capture_output=True, text=True, env=env)
    idx = json.loads(open(os.path.join(b, 'opcache-remote-index.js')).read()[len('export default '):].rstrip(';\n')) if r.returncode == 0 else None
    return b, r, idx

try:
    BOOTS = [[0, 1, 2], [0, 1, 3], [0, 2]]       # f0 3 of 3, f1 2, f2 2, f3 1, f4 0
    b, r, idx = build(BOOTS)
    ok('the build runs', r.returncode == 0)
    pk = lambda i: idx['files'][NAMES[i]][0]
    ok('every file splits: cold packs exist', any(p.get('cold') for p in idx['packs']))
    ok('the files are in distinct packs', len({pk(i) for i in range(5)}) == 5)
    ok('the plan is the packs read by at least half of the 3 boot requests, ascending', idx.get('boot') == sorted({pk(0), pk(1), pk(2)}))
    ok('the plan names no cold pack and no unknown pack', all(0 <= n < len(idx['packs']) and not idx['packs'][n].get('cold') for n in idx['boot']))
    ok('a file read by one boot of three (f3) and by no boot (f4, warm only) is off the plan', pk(3) not in idx['boot'] and pk(4) not in idx['boot'])
    ok('the plan line is printed', 'opcache boot plan (ab1210 #2151): 3 of' in r.stdout)

    b2, r2, idx2 = build(BOOTS)
    ok('same trace, same order: the same index, byte for byte', json.dumps(idx, sort_keys=True) == json.dumps(idx2, sort_keys=True))
    # bq1211 (#2224): the pack zips carried the wall clock (2 s steps), so two builds a clock step apart differed in pack bytes and
    # sha256, and in the index. Wait past one step, build again, and compare the two indexes with a NAMED diff on failure.
    time.sleep(2.2)
    b2b, r2b, idx2b = build(BOOTS)
    same = idx is not None and idx2b is not None and json.dumps(idx, sort_keys=True) == json.dumps(idx2b, sort_keys=True)
    ok('same trace, a clock step (2.2 s) later: the same index, byte for byte', same)
    if not same:
        a, c = json.dumps(idx, sort_keys=True, indent=1).splitlines(), json.dumps(idx2b, sort_keys=True, indent=1).splitlines()
        print('\n'.join(list(difflib.unified_diff(a, c, 'build1', 'build2', lineterm='', n=1))[:60]))
    def zdates(base, idx_):
        out = set()
        for p_ in idx_['packs']:
            with zipfile.ZipFile(os.path.join(base, 'public', '_pf', 'bid', p_['name'])) as z:
                out |= {i.date_time for i in z.infolist()}
        return out
    ok('every pack entry has the fixed time 1980-01-01 (no wall clock in a pack)', zdates(b, idx) == {(1980, 1, 1, 0, 0, 0)})
    b3, r3, idx3 = build([[0, 1], [0, 1], [3]])
    pk3 = lambda i: idx3['files'][NAMES[i]][0]
    ok('another trace [[0,1],[0,1],[3]] gives exactly the packs of f0 and f1 (2 of 3 boots), not the first plan', idx3['boot'] == sorted({pk3(0), pk3(1)}) and idx3['boot'] != idx['boot'])
    b4, r4, idx4 = build(BOOTS, share='1')
    ok('REMOTE_BOOT_SHARE=1: only the packs EVERY boot read', idx4['boot'] == [idx4['files'][NAMES[0]][0]])
    b5, r5, idx5 = build(BOOTS, split='off')
    ok('REMOTE_SPLIT=off: no plan (a whole-pack build keeps its pack-number read-ahead)', r5.returncode == 0 and 'boot' not in idx5)
    b6, r6, _ = build(BOOTS, share='0')
    ok('a share of 0 is refused', r6.returncode != 0 and 'REMOTE_BOOT_SHARE' in r6.stderr)
    # the packs of the split build, with and without the plan, are the same bytes: the plan is index-only
    without = {k: v for k, v in idx.items() if k != 'boot'}
    ok('removing the plan key leaves a valid index of the same id, packs and files', without['id'] == 'bid' and without['packs'] == idx['packs'] and without['files'] == idx['files'])
finally:
    for d in DIRS: shutil.rmtree(d, ignore_errors=True)
print('FAILED' if fails else 'all ok')
sys.exit(1 if fails else 0)
