#!/usr/bin/env python3
"""ALL of the OPcache file cache as static-asset packs, fetched while PHP pauses in open() (#563).

#394 Gate 1, the variant the 2026-11-13 ruling allows (#394 issuecomment-6862048364, item 3): no
split, no boot pack, nothing held across the boot. Design: #394 issuecomment-6878206213.

  python3 opcache-remote.py build/opcache.zip build/file-trace.json build/build-id.js

Reads the primed build/opcache.zip and the trace file-trace.sh recorded on it (FILE_TRACE=on).
Writes:
  build/public/_pf/<build-id>/oc-<n>.zip   EVERY OPcache file, in packs of about REMOTE_PACK_KIB
                                           deflated (default 1024), as static assets
  build/opcache.zip                        EMPTY (no OPcache file stays in the bundle)
  build/opcache-boot-index.js              export default null (no boot pack)
  build/opcache-remote-index.js            export default { id, packs: [{ name, bytes, sha256 }],
                                           files: { name: [pack, size] } }
The order is the order a cold boot reads the files, so a boot streams through the packs under a
small held budget (remote-packs.mjs): first the BOOT requests' first reads in trace order, then the
files first read by later requests, then the files the trace never saw, by path.
"""
import hashlib, io, json, os, re, sys, zipfile

PREFIX = 'opcache:/internal/shared/opcache/'


def boot_share():
    try:
        v = float(os.environ.get('REMOTE_BOOT_SHARE', '0.5'))
    except ValueError:
        sys.exit('opcache-remote: REMOTE_BOOT_SHARE is not a number')
    if not 0 < v <= 1:
        sys.exit('opcache-remote: REMOTE_BOOT_SHARE must be above 0 and at most 1')
    return v


def boot_plan(reqs, files, packs):
    """Pack numbers (ascending, never a cold pack) that at least boot_share() of the traced boot requests read a file of."""
    boots = [r for r in reqs if r.get('boot')]
    if not boots:
        return []
    seen = {}
    for r in boots:
        mine = set()
        for k, _ in r.get('reads', []):
            if not k.startswith(PREFIX):
                continue
            f = files.get(k[len(PREFIX):])
            if f is not None and not packs[f[0]].get('cold'):
                mine.add(f[0])
        for p in mine:
            seen[p] = seen.get(p, 0) + 1
    need = boot_share() * len(boots)
    return sorted(p for p, c in seen.items() if c >= need)


def main():
    if len(sys.argv) != 4:
        sys.exit('usage: opcache-remote.py <opcache.zip> <file-trace.json> <build-id.js>')
    zpath, tpath, idpath = sys.argv[1:4]
    m = re.search(r'"([^"]+)"', open(idpath).read())
    if not m:
        sys.exit('opcache-remote: no build id in %s' % idpath)
    build_id = m.group(1)
    if not re.fullmatch(r'[A-Za-z0-9._-]{1,80}', build_id) or '..' in build_id:
        sys.exit('opcache-remote: build id %r is not safe as a path' % build_id)
    trace = json.load(open(tpath))
    if not trace.get('on'):
        sys.exit('opcache-remote: the trace was not recorded with FILE_TRACE=on')
    reqs = trace.get('requests') or []
    if not any(r.get('boot') for r in reqs):
        sys.exit('opcache-remote: the trace has no booting request, so there is no cold-boot order to follow')
    src = zipfile.ZipFile(zpath)
    entries = {i.filename: i for i in src.infolist() if not i.is_dir()}
    order, seen = [], set()
    # Boot requests first, then the rest, each in trace order; within a request, first-read order.
    for r in sorted(reqs, key=lambda r: 0 if r.get('boot') else 1):
        for k, _ in r.get('reads', []):
            if not k.startswith(PREFIX):
                continue
            n = k[len(PREFIX):]
            if n not in entries:
                sys.exit('opcache-remote: the traced file %s is not in %s (another build?)' % (n, zpath))
            if n not in seen:
                seen.add(n)
                order.append(n)
    traced = len(order)
    order += sorted(set(entries) - seen)
    out_dir = os.path.join(os.path.dirname(zpath), 'public', '_pf', build_id)
    os.makedirs(out_dir, exist_ok=True)
    for f in os.listdir(out_dir):
        os.remove(os.path.join(out_dir, f))
    limit = int(os.environ.get('REMOTE_PACK_KIB', '1024')) * 1024
    packs, files = [], {}

    class Packer:
        """Zip packs of about `limit` bytes, named <prefix>-<n>.zip, numbered on in the shared packs list."""
        def __init__(self, prefix, size=None):
            self.prefix, self.cur, self.curz, self.size = prefix, None, None, size if size is not None else limit

        def close(self):
            if self.curz is not None:
                self.curz.close()
                data = self.cur.getvalue()
                name = '%s-%d.zip' % (self.prefix, len(packs))
                if len(data) > 25 * 1048576:
                    sys.exit('opcache-remote: %s is over the 25 MiB static asset limit' % name)
                open(os.path.join(out_dir, name), 'wb').write(data)
                rec = {'name': name, 'bytes': len(data), 'sha256': hashlib.sha256(data).hexdigest()}
                if self.prefix == 'ocold':
                    rec['cold'] = True  # the loader never reads ahead into a cold pack (remote-packs.mjs)
                packs.append(rec)
                self.cur = self.curz = None

        def group(self):
            """A new group of entries (one script's) goes into one pack: the pack is closed first when it is full."""
            if self.curz is None or self.cur.tell() >= self.size:
                self.close()
                self.cur = io.BytesIO()
                self.curz = zipfile.ZipFile(self.cur, 'w', zipfile.ZIP_DEFLATED, compresslevel=6)
            return len(packs)  # the number this pack will have

        def add(self, name, data):
            # bq1211 (#2224): a FIXED entry time. writestr(name, data) stamps the wall clock (DOS time, 2 s steps), so two builds from
            # one trace gave different pack bytes, so different sha256 in the index, whenever the clock crossed a 2 s step between them.
            zi = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            zi.external_attr = 0o600 << 16
            self.curz.writestr(zi, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=6)

    # #582 E2: with REMOTE_SPLIT (default on) a lazy-body .bin is cut by byte range: the head and the hot bodies go in the
    # boot pack, in the cold-boot order; the cold bodies go in cold packs (ocold-<n>.zip) that only a call of a body that is
    # not hot fetches. The ranges of every file are in the index (files[name][2]); a file the plan cannot read stays whole.
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))  # python3 -I does not put the script's directory on the path
    import opcache_segments as SEG
    split_on = os.environ.get('REMOTE_SPLIT', 'on') != 'off'
    # The cold packs are SMALL (REMOTE_COLD_PACK_KIB, default 128): a cold body is called rarely and a call fetches its whole pack, so
    # the pack size is the cost of one miss. Measured on pfbwk (2026-11-29): 5.5 cold packs of about 1 MiB per boot, every cold pack
    # touched by almost every boot, from misses scattered over many scripts.
    cold_limit = int(os.environ.get('REMOTE_COLD_PACK_KIB', '128')) * 1024
    boot, cold = Packer('oc'), Packer('ocold', cold_limit)
    cold_jobs = []  # (name, bytes) in script order
    n_split = n_whole = hot_bytes = cold_bytes = head_bytes = 0
    reasons = {}
    emitted = set()  # a .bin.hot goes into the pack of its .bin (below), so it is not placed again by path
    for n in order:
        if n in emitted:
            continue
        data = src.read(entries[n])
        plan = None
        if split_on and n.endswith('.bin'):
            hot = src.read(entries[n + '.hot']) if (n + '.hot') in entries else None
            why = []
            plan = SEG.plan(data, hot, why)
            if plan is None and why:
                reasons[why[0]] = reasons.get(why[0], 0) + 1
        pk = boot.group()
        # #582 E2: the engine opens <bin>.hot when it loads the .bin. Left to the by-path order it sat at the end of the packs, so
        # EVERY script load fetched another pack (measured on pfbwk: oc-10 to oc-14 fetched 3 to 5 times in one boot). It goes in the
        # pack of its .bin, in the same group.
        hot_name = n + '.hot'
        if n.endswith('.bin') and hot_name in entries and hot_name not in emitted:
            emitted.add(hot_name)
            boot_hot = src.read(entries[hot_name])
        else:
            hot_name = None
        if plan is None:
            boot.add(n, data)
            files[n] = [pk, len(data)]
            if hot_name:
                boot.add(hot_name, boot_hot)
                files[hot_name] = [pk, len(boot_hot)]
            if split_on and n.endswith('.bin') and len(data) >= 88 and data[:8] == b'OPCACHE\0':
                n_whole += 1
            continue
        boot.add(n, SEG.cut(data, plan['head']))
        if plan['hot']:
            boot.add(n + '#h', SEG.cut(data, plan['hot']))
        seg = {'h': [v for r in plan['head'] for v in r], 't': [v for r in plan['hot'] for v in r]}
        if plan['cold']:
            cold_jobs.append((n, SEG.cut(data, plan['cold'])))
            seg['c'] = [None, [v for r in plan['cold'] for v in r]]
        files[n] = [pk, len(data), seg]
        if hot_name:
            boot.add(hot_name, boot_hot)
            files[hot_name] = [pk, len(boot_hot)]
        n_split += 1
        head_bytes += sum(x for _, x in plan['head'])
        hot_bytes += sum(x for _, x in plan['hot'])
        cold_bytes += sum(x for _, x in plan['cold'])
    boot.close()
    for n, blob in cold_jobs:
        files[n][2]['c'][0] = cold.group()
        cold.add(n + '#c', blob)
    cold.close()
    if n_split:
        print('opcache split (#582 E2): %d files split (head %.2f MiB, hot %.2f MiB, cold %.2f MiB uncompressed), %d kept whole%s' % (
            n_split, head_bytes / 1048576, hot_bytes / 1048576, cold_bytes / 1048576, n_whole,
            (' (' + ', '.join('%s: %d' % kv for kv in sorted(reasons.items())) + ')') if reasons else ''))
    d = os.path.dirname(zpath)
    idx = {'id': build_id, 'packs': packs, 'files': files}
    # ab1210 (#2151): the BOOT PLAN. The non-cold packs that at least REMOTE_BOOT_SHARE (default 0.5) of the traced boot requests read
    # at least one file of, in pack order (the order a cold boot reads them). The runtime reads ahead along it and starts its head at
    # boot (remote-packs.mjs kick). Only for a split build (a whole-pack build keeps its pack-number read-ahead). Derived from the
    # same trace and the same order as the packs, in this one run, so it cannot name a pack another build holds.
    plan = boot_plan(reqs, files, packs) if n_split else []
    if plan:
        idx['boot'] = plan
    zipfile.ZipFile(zpath, 'w').close()
    open(os.path.join(d, 'opcache-boot-index.js'), 'w').write('export default null;\n')
    stale = os.path.join(d, 'opcache-boot.zip')
    if os.path.exists(stale):
        os.remove(stale)
    open(os.path.join(d, 'opcache-remote-index.js'), 'w').write('export default %s;\n' % json.dumps(idx, separators=(',', ':')))
    total = sum(p['bytes'] for p in packs)
    print('opcache remote (#563): %d files (%d traced, from %d boot request(s) first) in %d pack(s), %.2f MiB, under _pf/%s; opcache.zip empty, no boot pack' % (
        len(files), traced, sum(1 for r in reqs if r.get('boot')), len(packs), total / 1048576, build_id))
    if plan:
        print('opcache boot plan (ab1210 #2151): %d of %d non-cold pack(s) read by at least %.0f%% of %d traced boot request(s)' % (
            len(plan), sum(1 for p in packs if not p.get('cold')), 100 * boot_share(), sum(1 for r in reqs if r.get('boot'))))
    if os.environ.get('REMOTE_SPLIT_REPORT'):
        bb = sum(p['bytes'] for p in packs if p['name'].startswith('oc-'))
        cb = sum(p['bytes'] for p in packs if p['name'].startswith('ocold-'))
        print('opcache packs: boot %.2f MiB, cold %.2f MiB' % (bb / 1048576, cb / 1048576))


if __name__ == '__main__':
    main()
