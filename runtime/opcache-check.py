#!/usr/bin/env python3
"""opcache-check.py <opcache.zip> <woo_active 0|1>: the floor of a shipped OPcache dump (#313).

Exit 1 when the dump is far below what its build needs:
- fewer than OPCACHE_MIN_FILES files in all (default 400; e2e.sh alone compiles about 600);
- WOO_ACTIVE=1 and fewer than OPCACHE_WOO_MIN files under plugins/woocommerce/ (default 500;
  a primed store measured 1506 on 2026-11-12, an unprimed one 0).
Prints one line with the counts either way.

opcache-check.py --staged <build dir> <build id>: the counts of a STAGED build (#5225), for deploy/wfp. Its OPcache is
opcache.zip plus the OPcache packs of this build id under public/_pf/<id>/ (oc-, ocold-: opcache-remote.py; boot-:
opcache-split.py; not the site packs). The body ranges of one script (<name>#h, <name>#c) and its hot profile
(<name>.hot) are not counted again.
Prints "<files> <floor> <WooCommerce files> <WooCommerce floor>"; exit 3 when the cache is missing or cannot be read.
"""
import os, re, sys, zipfile

PACK = re.compile(r"(oc|ocold|boot)-[0-9]+\.zip")

def woo_files(names):
    return sum(1 for n in names if "/plugins/woocommerce/" in n)

def floors():
    return int(os.environ.get("OPCACHE_MIN_FILES") or 400), int(os.environ.get("OPCACHE_WOO_MIN") or 500)

def counts(path):
    names = zipfile.ZipFile(path).namelist()
    return len(names), woo_files(names)

def staged_names(build, build_id):
    zips = [os.path.join(build, "opcache.zip")]
    if build_id:
        if not re.fullmatch(r"[A-Za-z0-9._-]+", build_id) or build_id in (".", ".."):
            raise ValueError("the build id is not safe as a path")
        packs = os.path.join(build, "public", "_pf", build_id)
        if os.path.isdir(packs):
            zips += sorted(os.path.join(packs, f) for f in os.listdir(packs) if PACK.fullmatch(f))
    names = set()
    for z in zips:
        names.update(zipfile.ZipFile(z).namelist())
    return {n for n in names if not n.endswith(("#h", "#c", ".hot"))}

def staged(build, build_id):
    try:
        names = staged_names(build, build_id)
    except (OSError, ValueError, zipfile.BadZipFile) as e:
        print("opcache check: the staged OPcache in %s is missing or cannot be read, so it counts as not primed: %s" % (build, e), file=sys.stderr)
        return 3
    min_files, min_woo = floors()
    print(len(names), min_files, woo_files(names), min_woo)
    return 0

def main(argv):
    if len(argv) == 4 and argv[1] == "--staged":
        return staged(argv[2], argv[3])
    if len(argv) != 3 or argv[2] not in ("0", "1"):
        print("usage: opcache-check.py <opcache.zip> <woo_active 0|1>", file=sys.stderr); return 2
    total, woo = counts(argv[1])
    min_files, min_woo = floors()
    print("opcache check: %d files, %d WooCommerce, WOO_ACTIVE=%s" % (total, woo, argv[2]))
    bad = []
    if total < min_files:
        bad.append("%d files is under the %d floor" % (total, min_files))
    if argv[2] == "1" and woo < min_woo:
        bad.append("WOO_ACTIVE=1 but only %d WooCommerce files (floor %d): the store pages were not primed" % (woo, min_woo))
    for b in bad:
        print("opcache check FAILED: " + b)
    return 1 if bad else 0

if __name__ == "__main__":
    sys.exit(main(sys.argv))
