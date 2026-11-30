#!/usr/bin/env python3
"""python3 -I spikes/b2-wordpress/tests/opcache-remote-split-test.py   (#582 E2)
opcache-remote.py with lazy-body files: the head and the hot bodies of a script go in the BOOT pack, its cold bodies in a
COLD pack that comes after every boot pack; the index gives the ranges; joining the pieces by those ranges gives the file
back, byte for byte; a file the plan cannot read stays whole; REMOTE_SPLIT=off keeps every file whole."""
import hashlib, json, os, struct, subprocess, sys, tempfile, zipfile, zlib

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

FILES = {
    's/w/a.php.bin': make(1), 's/w/a.php.bin.hot': hotfile(0xABCD1234, 4, [1, 3]),   # split, with a hot set
    's/w/b.php.bin': make(2),                                                          # split, no profile: all bodies cold
    's/w/c.php.bin': make(3), 's/w/c.php.bin.hot': hotfile(0x1, 4, [0]),               # a profile of another file: stays whole
    's/w/d.php.bin': b'D' * 3000,                                                      # not a lazy file
    's/w/e.php.bin': make(5), 's/w/e.php.bin.hot': hotfile(0xABCD1234, 4, [0, 1, 2, 3]),  # every body hot: no cold entry
}
ORDER = ['s/w/a.php.bin', 's/w/b.php.bin', 's/w/c.php.bin', 's/w/d.php.bin', 's/w/e.php.bin']

def build(d, split=None):
    b = os.path.join(d, 'build'); os.makedirs(os.path.join(b, 'public', '_pf', 'bid'), exist_ok=True)
    with zipfile.ZipFile(os.path.join(b, 'opcache.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
        for n, data in FILES.items(): z.writestr(n, data)
    reads = [[P + n, 1] for n in ORDER]
    json.dump({'on': True, 'dropped': 0, 'requests': [{'cls': 'front', 'boot': 1, 'reads': reads}]}, open(os.path.join(b, 'file-trace.json'), 'w'))
    open(os.path.join(b, 'build-id.js'), 'w').write('export default "bid";\n')
    env = dict(os.environ)
    if split: env['REMOTE_SPLIT'] = split
    r = subprocess.run([sys.executable, '-I', PACK, os.path.join(b, 'opcache.zip'), os.path.join(b, 'file-trace.json'), os.path.join(b, 'build-id.js')], capture_output=True, text=True, env=env)
    idx = json.loads(open(os.path.join(b, 'opcache-remote-index.js')).read()[len('export default '):].rstrip(';\n')) if r.returncode == 0 else None
    return b, r, idx
def pack(b, idx, i):
    return zipfile.ZipFile(os.path.join(b, 'public', '_pf', 'bid', idx['packs'][i]['name']))
def pairs(flat): return [(flat[i], flat[i + 1]) for i in range(0, len(flat), 2)]

with tempfile.TemporaryDirectory() as d:
    b, r, idx = build(d)
    ok('the build with split files exits 0 and says what it split: ' + r.stdout.strip().splitlines()[0][:90], r.returncode == 0 and 'files split' in r.stdout)
    f = idx['files']
    a = f['s/w/a.php.bin']; bb = f['s/w/b.php.bin']; c = f['s/w/c.php.bin']; dd = f['s/w/d.php.bin']; e = f['s/w/e.php.bin']
    ok('a split file has [bootPack, size, seg]; a whole file keeps [pack, size]', len(a) == 3 and len(dd) == 2 and len(c) == 2 and len(f['s/w/c.php.bin.hot']) == 2)
    ok('a profile of another .bin (head checksum differs) leaves the file whole, never guessed', len(c) == 2)
    names = [p['name'] for p in idx['packs']]
    boot_n = [i for i, n in enumerate(names) if n.startswith('oc-')]; cold_n = [i for i, n in enumerate(names) if n.startswith('ocold-')]
    ok('every boot pack comes before every cold pack, and there is at least one of each', boot_n and cold_n and max(boot_n) < min(cold_n))
    def piece(pk, name): return pack(b, idx, pk).read(name)
    def rebuild(n):
        fe = f[n]; seg = fe[2]; out = bytearray(fe[1])
        def put(rs, blob):
            at = 0
            for s, ln in pairs(rs):
                out[s:s + ln] = blob[at:at + ln]; at += ln
            return at == len(blob)
        good = put(seg['h'], piece(fe[0], n))
        if seg['t']: good &= put(seg['t'], piece(fe[0], n + '#h'))
        if 'c' in seg: good &= put(seg['c'][1], piece(seg['c'][0], n + '#c'))
        return bytes(out), good
    for n in ('s/w/a.php.bin', 's/w/b.php.bin', 's/w/e.php.bin'):
        got, good = rebuild(n)
        ok('%s: the pieces joined by the index ranges are the file, byte for byte' % n, good and got == FILES[n])
    ok('a: hot ranges are the spans and strings of bodies 1 and 3 only (not the other two)', a[2]['t'] and sum(x for _, x in pairs(a[2]['t'])) == 2 * (100 + 30))
    ok('b (no profile): no hot entry, every body byte is cold', bb[2]['t'] == [] and ('s/w/b.php.bin#h' not in pack(b, idx, bb[0]).namelist()) and sum(x for _, x in pairs(bb[2]['c'][1])) == 4 * 130)
    ok('e (every body hot): no cold entry and no cold range', 'c' not in e[2] and 's/w/e.php.bin#c' not in [x for i in cold_n for x in pack(b, idx, i).namelist()])
    ok('the head and the hot entry of a script are in the same boot pack', 's/w/a.php.bin#h' in pack(b, idx, a[0]).namelist())
    ok('a .bin.hot is in the pack of its .bin (the engine opens it when it loads the .bin), split or kept whole', all(f[n + '.hot'][0] == f[n][0] for n in ('s/w/a.php.bin', 's/w/c.php.bin', 's/w/e.php.bin')))
    ok('each pack length and SHA-256 match the index', all(hashlib.sha256(open(os.path.join(b, 'public', '_pf', 'bid', p['name']), 'rb').read()).hexdigest() == p['sha256'] and os.path.getsize(os.path.join(b, 'public', '_pf', 'bid', p['name'])) == p['bytes'] for p in idx['packs']))
    boot_bytes = sum(len(piece(f[n][0], n)) for n in ORDER if len(f[n]) == 3)
    ok('the split leaves the boot entries smaller than the files they came from', boot_bytes < sum(len(FILES[n]) for n in ORDER if len(f[n]) == 3))

with tempfile.TemporaryDirectory() as d:
    b, r, idx = build(d, split='off')
    ok('REMOTE_SPLIT=off: every file whole, no cold pack, [pack, size] everywhere', r.returncode == 0 and all(len(v) == 2 for v in idx['files'].values()) and not any(p['name'].startswith('ocold-') for p in idx['packs']))
with tempfile.TemporaryDirectory() as d:
    b, r, idx = build(d, split=None)
with tempfile.TemporaryDirectory() as d:
    # REMOTE_COLD_PACK_KIB=0: every script's cold entry gets its own cold pack (a miss costs one script's cold bytes, not a megabyte)
    env0 = dict(os.environ); os.environ['REMOTE_COLD_PACK_KIB'] = '0'
    try:
        b, r, idx = build(d)
    finally:
        os.environ.clear(); os.environ.update(env0)
    ncold = sum(1 for p in idx['packs'] if p['name'].startswith('ocold-'))
    nscripts_with_cold = sum(1 for n, f in idx['files'].items() if len(f) == 3 and 'c' in f[2])
    ok('REMOTE_COLD_PACK_KIB=0: one cold pack per script that has cold bodies (%d packs for %d scripts)' % (ncold, nscripts_with_cold), ncold == nscripts_with_cold and ncold >= 2)
sys.exit(1 if fails else 0)
