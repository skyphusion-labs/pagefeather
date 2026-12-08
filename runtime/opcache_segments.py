"""#582 E2: split one lazy-body OPcache file (.bin) into byte ranges by who reads them.

The file layout is the engine's (engine/README.md "OPcache lazy function bodies", tools/bin-split.py):
  [0, 88)                         the file cache header (metainfo, 88 bytes with the lazy-body patch)
  [88, 88 + boff)                 the head of the block (script, op_arrays of the main script, the body directory at its end)
  [88 + boff, 88 + mem)           the body tail: every lazy function body, each one span [88 + span_off, + span_len)
  [88 + mem, 88 + mem + strs)     the string section
  [88 + mem + strs, + bstr)       the body-string section: each body's own strings [.. + str_off, + str_len)
The engine reads, with preads: the header, the head, the string section (at the script's load); then, per hot body and
per called body, its span and its own strings. Nothing else. So a byte is one of:
  head  the header, the head and the string section: read when the script loads;
  hot   the span and the strings of a body the profile (<bin>.hot) names: read at the first call into the script;
  cold  everything else: read only when a body that is not hot is called (or never).
The body directory is in the head, NEAR its end (a few bytes of other data can follow it: measured 8 on load.php.bin): n
entries of five uint32 (span_off, span_len, str_off, str_len, adler), n taken from the .hot file. Its place is FOUND, not
assumed: the position at which the adler32 of the first bodies' [span | strings] equals their entries' adler, and then EVERY
entry with a span is verified the same way. So a hot range is only ever cut from a directory whose checksums the file itself
proves. A file this module cannot read with every check passing returns None: the caller keeps that file whole and says so.
It never guesses a range.
"""
import struct
import zlib

HDR = 88
ENTRY = 20
HOT_MAGIC = b'PFHOT1\0\0'


def merge(ranges):
    """Sorted, with touching or overlapping ranges joined. A range is (start, length)."""
    out = []
    for s, n in sorted(r for r in ranges if r[1] > 0):
        if out and s <= out[-1][0] + out[-1][1]:
            end = max(out[-1][0] + out[-1][1], s + n)
            out[-1] = (out[-1][0], end - out[-1][0])
        else:
            out.append((s, n))
    return out


def complement(ranges, size):
    """The parts of [0, size) that the (merged) ranges do not cover."""
    out, at = [], 0
    for s, n in ranges:
        if s > at:
            out.append((at, s - at))
        at = max(at, s + n)
    if at < size:
        out.append((at, size - at))
    return out


def entry_ok(b, e, boff, mem, strs, bstr):
    """One directory entry is in range, and (when it has a span) its bytes match its adler32."""
    span_off, span_len, str_off, str_len, adler = e
    if span_len == 0:
        return str_off + str_len <= bstr
    if span_off < boff or span_off + span_len > mem or str_off + str_len > bstr:
        return False
    sb = HDR + span_off
    tb = HDR + mem + strs + str_off
    return zlib.adler32(b[tb:tb + str_len], zlib.adler32(b[sb:sb + span_len])) & 0xFFFFFFFF == adler


def find_dir(b, n, boff, mem, strs, bstr, window=4096):
    """The byte offset of the body directory (n entries) inside the head, or None. Tried from the end of the head backwards."""
    head_end = HDR + boff
    last = head_end - n * ENTRY
    for back in range(0, window + 1, 4):
        d0 = last - back
        if d0 < HDR:
            return None
        ent = struct.unpack_from('<5I', b, d0)
        if not entry_ok(b, ent, boff, mem, strs, bstr):
            continue
        # the first entries with a span must all match before the whole directory is checked
        good = 0
        for k in range(min(n, 8)):
            e = struct.unpack_from('<5I', b, d0 + k * ENTRY)
            if not entry_ok(b, e, boff, mem, strs, bstr):
                good = -1
                break
            good += 1 if e[1] else 0
        if good > 0 or (good == 0 and n <= 8):
            if all(entry_ok(b, struct.unpack_from('<5I', b, d0 + k * ENTRY), boff, mem, strs, bstr) for k in range(n)):
                return d0
    return None


def read_hot(hot, head_checksum, n_dir):
    """The directory indices of a .hot file, or None when it is not the profile of this .bin."""
    if hot is None or len(hot) < 8 + 12 or hot[:8] != HOT_MAGIC:
        return None
    hck, n, count = struct.unpack_from('<III', hot, 8)
    if hck != head_checksum or n != n_dir or count > n or len(hot) != 20 + 4 * count:
        return None
    idx = struct.unpack_from('<%dI' % count, hot, 20)
    return sorted(set(i for i in idx if i < n))


def plan(b, hot=None, why=None):
    """The ranges of one .bin: {'head': [...], 'hot': [...], 'cold': [...]}, merged and sorted, each (start, length),
    together exactly [0, len(b)). None when the file is not a split lazy file or fails a check."""
    size = len(b)

    def no(reason):
        if why is not None:
            why.append(reason)
        return None
    if size < HDR or b[:8] != b'OPCACHE\0':
        return no('not-a-lazy-header')
    mem, strs, _soff = struct.unpack_from('<III', b, 40)
    boff, bsize = struct.unpack_from('<II', b, 68)
    bstr = struct.unpack_from('<I', b, 76)[0]
    hck, _xref = struct.unpack_from('<II', b, 80)
    if HDR + mem + strs + bstr != size or boff + bsize != mem or boff > mem:
        return no('layout-lengths')
    if bsize == 0:
        return no('no-bodies')
    head = merge([(0, HDR + boff), (HDR + mem, strs)])
    hot_idx = []
    n_dir = 0
    if hot is not None:
        if len(hot) < 20 or hot[:8] != HOT_MAGIC:
            return no('hot-magic')
        n_dir = struct.unpack_from('<I', hot, 12)[0]
        if n_dir == 0 or n_dir * ENTRY > boff or n_dir > 1 << 20:
            return no('dir-size')
        hot_idx = read_hot(hot, hck, n_dir)
        if hot_idx is None:
            return no('hot-checksum-or-count')
    hot_ranges = []
    if hot_idx:
        d0 = find_dir(b, n_dir, boff, mem, strs, bstr)
        if d0 is None:
            return no('dir-not-found')
        ent = struct.unpack_from('<%dI' % (5 * n_dir), b, d0)
        for k in hot_idx:
            span_off, span_len, str_off, str_len, _ad = ent[5 * k:5 * k + 5]
            if span_len == 0:
                continue  # a directory slot with no lazy body: nothing to read
            hot_ranges += [(HDR + span_off, span_len), (HDR + mem + strs + str_off, str_len)]
    hot_ranges = merge(hot_ranges)
    # a hot range inside the head would be a bug in the directory: refuse rather than read a byte twice
    for s, n in hot_ranges:
        for hs, hn in head:
            if s < hs + hn and hs < s + n:
                return no('hot-inside-head')
    covered = merge(head + hot_ranges)
    cold = complement(covered, size)
    total = sum(n for _, n in head) + sum(n for _, n in hot_ranges) + sum(n for _, n in cold)
    if total != size:
        return no('not-a-tiling')
    return {'head': head, 'hot': hot_ranges, 'cold': cold}


def cut(b, ranges):
    """The bytes of the ranges, joined in order."""
    return b''.join(b[s:s + n] for s, n in ranges)
