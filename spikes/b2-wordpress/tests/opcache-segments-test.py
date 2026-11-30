#!/usr/bin/env python3
"""python3 -I spikes/b2-wordpress/tests/opcache-segments-test.py   (#582 E2)
The byte ranges of a lazy-body .bin, from synthetic files in the engine's wasm32 layout (88-byte header, the body
directory at the end of the head, the tail of spans, the string section, the body-string section)."""
import os, struct, sys, zlib
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import opcache_segments as S

fail = 0
def check(label, cond):
    global fail
    print(('ok   ' if cond else 'FAIL ') + label)
    fail += 0 if cond else 1

HDR = 88
def make(n=4, boff=400, span=100, strs=50, sstr=30, hck=0xABCD1234, trailer=0):
    """A synthetic file. Body k: span at tail + k * span, strings at k * sstr in the body-string section. The directory is
    followed by `trailer` bytes inside the head (the real files have 8), and every entry carries the real adler32."""
    mem = boff + n * span
    bstr = n * sstr
    tail = b''.join(bytes([0x40 + k]) * span for k in range(n))
    bs = b''.join(bytes([0x60 + k]) * sstr for k in range(n))
    head = bytearray(boff)
    for i in range(boff):
        head[i] = (i * 7 + 1) & 0xFF
    d0 = boff - trailer - n * S.ENTRY
    for k in range(n):
        ad = zlib.adler32(bs[k * sstr:(k + 1) * sstr], zlib.adler32(tail[k * span:(k + 1) * span])) & 0xFFFFFFFF
        struct.pack_into('<5I', head, d0 + k * S.ENTRY, boff + k * span, span, k * sstr, sstr, ad)
    hdr = bytearray(HDR)
    hdr[:8] = b'OPCACHE\0'
    struct.pack_into('<III', hdr, 40, mem, strs, 24)
    struct.pack_into('<II', hdr, 68, boff, n * span)
    struct.pack_into('<I', hdr, 76, bstr)
    struct.pack_into('<II', hdr, 80, hck, 0)
    sec = bytes([0x20]) * strs
    return bytes(hdr) + bytes(head) + tail + sec + bs

def hotfile(hck, n, idx):
    return S.HOT_MAGIC + struct.pack('<III', hck, n, len(idx)) + struct.pack('<%dI' % len(idx), *idx)

b = make()
size = len(b)
p = S.plan(b, hotfile(0xABCD1234, 4, [1, 3]))
check('a lazy file with a profile plans', p is not None)
head, hot, cold = p['head'], p['hot'], p['cold']
mem, boff, strs, bstr = 800, 400, 50, 120
check('head = header + head, and the string section', head == [(0, HDR + boff), (HDR + mem, strs)])
span = lambda k: (HDR + boff + k * 100, 100)
strk = lambda k: (HDR + mem + strs + k * 30, 30)
check('hot = the spans and strings of bodies 1 and 3 only', hot == S.merge([span(1), strk(1), span(3), strk(3)]))
check('the three parts are exactly the file, no byte twice, none missing',
      sum(n for _, n in head + hot + cold) == size and S.merge(head + hot + cold) == [(0, size)])
check('cold = the spans and strings of bodies 0 and 2', cold == S.merge([span(0), strk(0), span(2), strk(2)]))
joined = S.cut(b, head) + S.cut(b, hot) + S.cut(b, cold)
check('the cut bytes are the file bytes (reordered, none lost)', sorted(joined) == sorted(b))

p0 = S.plan(b, None)
check('no profile: no hot range, every body byte is cold', p0 is not None and p0['hot'] == [] and sum(n for _, n in p0['cold']) == 4 * 100 + 4 * 30)
check('a profile for another head checksum is refused (None), never guessed', S.plan(b, hotfile(1, 4, [1])) is None)
check('a profile with another directory size is refused', S.plan(b, hotfile(0xABCD1234, 5, [1])) is None)
pi = S.plan(b, hotfile(0xABCD1234, 4, [1, 9]))  # the engine ignores an index >= n (k < s->n)
check('a profile naming an index past the directory: that index is ignored, as the engine does', pi is not None and pi['hot'] == S.merge([span(1), strk(1)]))

bad = bytearray(b); bad[HDR + 400 + 150] ^= 1  # one byte of body 1: its adler32 no longer matches the directory
w = []
check('a body whose bytes do not match its directory adler32 is refused, the file stays whole', S.plan(bytes(bad), hotfile(0xABCD1234, 4, [1]), w) is None and w == ['dir-not-found'])
t8 = make(trailer=8)
pt = S.plan(t8, hotfile(0xABCD1234, 4, [1, 3]))
check('a directory followed by 8 bytes inside the head (as on load.php.bin) is found, not assumed', pt is not None and pt['hot'] == S.merge([span(1), strk(1), span(3), strk(3)]))
t40 = make(trailer=40)
check('and by 40 bytes', S.plan(t40, hotfile(0xABCD1234, 4, [1])) is not None)
nodir = bytearray(b); nodir[HDR + 400 - 4 * S.ENTRY - 2000 if False else HDR + 400 - 4 * S.ENTRY] ^= 0xFF
check('a head whose directory is not there at all is refused with a reason', (lambda w: S.plan(bytes(nodir), hotfile(0xABCD1234, 4, [1]), w) is None and bool(w))([]))
trunc = b[:-1]
check('a file whose length is not header + mem + strs + bstr is refused', S.plan(trunc, hotfile(0xABCD1234, 4, [1])) is None)
check('not an OPcache file is refused', S.plan(b'x' * 200, None) is None)
nobody = make(n=1)
nb = bytearray(nobody); struct.pack_into('<II', nb, 68, 400, 0)
check('a file with no body bytes is not split', S.plan(bytes(nb), None) is None)
adj = make(n=4)
pa = S.plan(adj, hotfile(0xABCD1234, 4, [0, 1, 2, 3]))
check('every body hot: nothing is cold', pa is not None and pa['cold'] == [] )
check('adjacent hot spans merge into one range', len([r for r in pa['hot'] if r[0] < HDR + 800]) == 1)
sys.exit(1 if fail else 0)
