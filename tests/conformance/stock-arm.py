#!/usr/bin/env python3
"""The arm of a stock wc-api baseline (#5068): which WooCommerce is mounted, and with which object cache.

    stock-arm.py prepare --suite-dir <plugins/woocommerce> --work <dir> --woo-version <x.y.z or empty> --object-cache none|persistent
    stock-arm.py verify  --work <dir> --run-dir <dir>

prepare edits the suite's .wp-env.e2e.json in a throwaway checkout, before wp-env starts. With a version, the release
package of wordpress.org is the plugin under test (the suite stays at WC_SHA). stock-arm-hook.sh records what the web
server says before and after the tests, and verify refuses a run that does not show the arm that was asked for."""
import argparse, hashlib, io, json, os, re, sys, urllib.request, zipfile

# wordpress.org publishes no checksum for plugin zips, so each version is pinned here. 11.4.2 is the pin of runtime/build.sh (#5061).
WOO_SHA256 = {"11.4.2": "33b13884501c8365cbb413b7071604e2f0fa7e0bf9de7054b567f4e440498a79"}
# The object cache of the persistent arm: the drop-in of the redis-cache plugin, with its bundled Predis client.
REDIS_CACHE = ("3.1.2", "3bb0655d810ade7d9f09bc5c59ba790ad9bc16619a042b5b97036d7747a9d26b")
URL = "https://downloads.wordpress.org/plugin/%s.%s.zip"
# Read by a request to the web server, never by wp-cli: the tests talk to the web server. "seen" counts the earlier
# requests that wrote the same cache key, so it can grow only when the cache outlives a request.
FACTS_PHP = """<?php
require __DIR__ . '/wp-load.php';
require_once ABSPATH . 'wp-admin/includes/plugin.php';
global $wp_object_cache;
$seen = (int) wp_cache_get( 'n', 'pf_arm' );
wp_cache_set( 'n', $seen + 1, 'pf_arm' );
$woo = get_plugin_data( WP_PLUGIN_DIR . '/woocommerce/woocommerce.php', false, false );
header( 'Content-Type: application/json' );
header( 'Cache-Control: no-store' );
echo wp_json_encode( array(
	'wp'         => get_bloginfo( 'version' ),
	'woo'        => $woo['Version'],
	'woo_loaded' => defined( 'WC_VERSION' ) ? WC_VERSION : null,
	'ext_cache'  => (bool) wp_using_ext_object_cache(),
	'redis'      => is_object( $wp_object_cache ) && method_exists( $wp_object_cache, 'redis_status' ) && (bool) $wp_object_cache->redis_status(),
	'seen'       => $seen,
) );
"""


class Stop(Exception):
    pass


def fetch(url):
    with urllib.request.urlopen(url, timeout=300) as r:
        return r.read()


def unpack(slug, version, sha256, dest):
    """Download one pinned plugin zip and unpack it. The hash is checked before the archive is opened."""
    data = fetch(URL % (slug, version))
    got = hashlib.sha256(data).hexdigest()
    if got != sha256:
        raise Stop("%s %s: sha256 %s is not the pin %s" % (slug, version, got, sha256))
    zipfile.ZipFile(io.BytesIO(data)).extractall(dest)
    folder = os.path.join(dest, slug)
    if not os.path.isdir(folder):
        raise Stop("%s %s: the archive holds no folder %s" % (slug, version, slug))
    return folder


def source_version(suite_dir):
    with open(os.path.join(suite_dir, "woocommerce.php")) as f:
        m = re.search(r"^ \* Version: *([0-9][0-9A-Za-z.+-]*) *$", f.read(), re.M)
    if not m:
        raise Stop("woocommerce.php of the source has no Version header")
    return m.group(1)


def prepare(suite_dir, work, woo_version, object_cache):
    if object_cache not in ("none", "persistent"):
        raise Stop("object cache must be none or persistent")
    if woo_version and not re.fullmatch(r"[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}", woo_version):
        raise Stop("woo version must be x.y.z")
    if woo_version and woo_version not in WOO_SHA256:
        raise Stop("woo version %s has no pinned sha256 in stock-arm.py" % woo_version)
    suite_dir, work = os.path.abspath(suite_dir), os.path.abspath(work)
    path = os.path.join(suite_dir, ".wp-env.e2e.json")
    with open(path) as f:
        cfg = json.load(f)
    plugins, mappings = cfg.get("plugins"), cfg.get("mappings")
    if not isinstance(plugins, list) or "." not in plugins or not isinstance(mappings, dict):
        raise Stop('.wp-env.e2e.json has no plugin "." or no mappings; upstream changed how it mounts WooCommerce')
    os.makedirs(work, exist_ok=True)
    facts = os.path.join(work, "pf-arm.php")
    with open(facts, "w") as f:
        f.write(FACTS_PHP)
    mappings["pf-arm.php"] = facts
    expected = woo_version or source_version(suite_dir)
    if woo_version:
        # As upstream mounts a release build: a mapping under the canonical folder name (test-env-setup.sh activates it).
        plugins.remove(".")
        mappings["wp-content/plugins/woocommerce"] = unpack("woocommerce", woo_version, WOO_SHA256[woo_version], os.path.join(work, "release"))
        # The release has its own languages, and no tests/ folder. The setup script copies one CSV out of tests/.
        mappings.pop("wp-content/plugins/woocommerce/i18n/languages", None)
        importer = "tests/legacy/unit-tests/importer"
        if not os.path.isfile(os.path.join(suite_dir, importer, "sample.csv")):
            raise Stop("the source has no %s/sample.csv" % importer)
        mappings["wp-content/plugins/woocommerce/" + importer] = os.path.join(suite_dir, importer)
    if object_cache == "persistent":
        mappings["wp-content/plugins/redis-cache"] = unpack("redis-cache", REDIS_CACHE[0], REDIS_CACHE[1], os.path.join(work, "drop-in"))
        cfg.setdefault("config", {})["WP_REDIS_HOST"] = "pf-redis"
    with open(path, "w") as f:
        json.dump(cfg, f, indent="\t")
    with open(os.path.join(work, "arm.json"), "w") as f:
        json.dump({"woo": expected, "object_cache": object_cache, "release": bool(woo_version)}, f)
    print("stock-arm: WooCommerce %s from %s, object cache %s" % (expected, "the release package" if woo_version else "the source", object_cache))


def verify(work, run_dir):
    with open(os.path.join(work, "arm.json")) as f:
        arm = json.load(f)
    persistent = arm["object_cache"] == "persistent"
    for when in ("before", "after"):
        name = "arm-%s.json" % when
        try:
            with open(os.path.join(run_dir, name)) as f:
                rec = json.load(f)
            first, second = rec["first"], rec["second"]
            for one in (first, second):
                for key in ("woo", "woo_loaded"):
                    if one[key] != arm["woo"]:
                        raise Stop("%s: %s is %r, not %s" % (name, key, one[key], arm["woo"]))
                for key in ("ext_cache", "redis"):
                    if one[key] is not persistent:
                        raise Stop("%s: %s is %r for object cache %s" % (name, key, one[key], arm["object_cache"]))
            grown = second["seen"] - first["seen"]
            if grown != (1 if persistent else 0):
                raise Stop("%s: the cache key grew by %d between two requests (object cache %s)" % (name, grown, arm["object_cache"]))
        except (OSError, ValueError, KeyError, TypeError) as e:
            raise Stop("%s: no readable facts (%s)" % (name, type(e).__name__))
        print("stock-arm: %s the tests: WordPress %s, WooCommerce %s, wp_using_ext_object_cache() %s" % (when, second["wp"], second["woo"], str(second["ext_cache"]).lower()))


def main(argv=None):
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("prepare")
    p.add_argument("--suite-dir", required=True)
    p.add_argument("--work", required=True)
    p.add_argument("--woo-version", default="")
    p.add_argument("--object-cache", default="none")
    v = sub.add_parser("verify")
    v.add_argument("--work", required=True)
    v.add_argument("--run-dir", required=True)
    a = ap.parse_args(argv)
    try:
        if a.cmd == "prepare":
            prepare(a.suite_dir, a.work, a.woo_version, a.object_cache)
        else:
            verify(a.work, a.run_dir)
    except Stop as e:
        print("stock-arm: STOP: %s" % e, file=sys.stderr)
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main())
