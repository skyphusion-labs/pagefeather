#!/usr/bin/env python3
"""Refuse a source WordPress that is newer than the build's (issue #2215).

  version-check.py REPORT.json WP_DIR ZIP PIN

REPORT.json is the report of dump-to-sqlite.php or sqlite-source.php (every
input form of import.sh makes one); its site.db_version is the source's
database version, the option WordPress itself compares to the code's
$wp_db_version. The build's value is read from the build's own
wp-includes/version.php: WP_DIR/wp-includes (the built tree), else the same
file inside ZIP (the cached wordpress-<pin>.zip). PIN is the WP_VERSION of the
build script, for the messages only.

Exit 0: the source is the build's or older. Exit 1: newer, unreadable, or the
build's value cannot be found (never a pass by default).
"""
import json
import os
import re
import sys
import zipfile


def die(msg):
    print("version check: " + msg, file=sys.stderr)
    sys.exit(1)


def build_version_php(wp_dir, zip_path):
    path = os.path.join(wp_dir, "wp-includes", "version.php")
    if os.path.isfile(path):
        return open(path, encoding="utf-8", errors="replace").read(), path
    if zip_path and os.path.isfile(zip_path):
        with zipfile.ZipFile(zip_path) as z:
            try:
                return z.read("wordpress/wp-includes/version.php").decode("utf-8", "replace"), zip_path
            except KeyError:
                pass
    return None, None


def main():
    report, wp_dir, zip_path, pin = sys.argv[1:5]
    site = json.load(open(report))["site"]
    src_raw = site.get("db_version")
    if not (isinstance(src_raw, str) and src_raw.strip().isdigit()) and not isinstance(src_raw, int):
        die("the source has no usable db_version option (got %r); it is not a WordPress database this build can check" % (src_raw,))
    src = int(src_raw)
    text, where = build_version_php(wp_dir, zip_path)
    if text is None:
        die("cannot read the build's wp-includes/version.php (looked in %s and %s); run runtime/build.sh first" % (wp_dir, zip_path))
    m = re.search(r"\$wp_db_version\s*=\s*(\d+)\s*;", text)
    if not m:
        die("no $wp_db_version in " + where)
    built = int(m.group(1))
    if src > built:
        die("the source's db_version %d is newer than the build's %d (WordPress %s, %s). The new site's wp-admin would send every page to upgrade.php. Install the source at WordPress %s or older, or build a newer WordPress, then import again." % (src, built, pin, where, pin))
    print("source db_version %d, build's %d (WordPress %s): not newer" % (src, built, pin))


main()
