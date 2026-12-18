#!/usr/bin/env python3
"""Diff a rendered wrangler config against the live Worker's active-version bindings (#3003). Read only.

  python3 -I deploy/live-bindings-diff.py <name> [--toml FILE] [--live-json FILE]

Reads runtime/wrangler.deploy.<name>.toml (deploy.sh writes it; DRY_RUN=1 stops after the render) and the live bindings:
GET /accounts/{CLOUDFLARE_ACCOUNT_ID}/workers/scripts/{name}/deployments (the first deployment's first version), then
GET .../versions/{id}, result.resources.bindings, with CLOUDFLARE_API_TOKEN from the environment. --live-json FILE reads
the same bindings from a saved response (the whole API body, its result, or the bindings list), offline.

Compares binding names and types both ways, and the value of every plain var (plain_text and json). A secret (secret_text)
is compared by NAME only; this script never prints a secret value or the token. A secret that exists live but not in the
toml is expected (CODE_ONLY keeps it) and is listed as "secret kept", not as a difference.

Exit 0 match, 1 difference (each printed), 2 could not measure (no input, API error, a toml section this script does
not know). A section it does not know is never skipped silently.
"""
import json
import os
import sys
import tomllib
import urllib.error
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "lib"))
import cf_retry  # noqa: E402  (#2078: one retrying way to call the Cloudflare API)

# toml section -> API binding type, and the key that holds the binding's name.
# Each entry: section, api type, name key.
LIST_SECTIONS = {
    "send_email": ("send_email", "name"),
    "r2_buckets": ("r2_bucket", "binding"),
    "kv_namespaces": ("kv_namespace", "binding"),
    "d1_databases": ("d1", "binding"),
    "services": ("service", "binding"),
    "hyperdrive": ("hyperdrive", "binding"),
    "analytics_engine_datasets": ("analytics_engine", "binding"),
    "vectorize": ("vectorize", "binding"),
    "ratelimits": ("ratelimit", "name"),
    "dispatch_namespaces": ("dispatch_namespace", "binding"),
    "mtls_certificates": ("mtls_certificate", "binding"),
    "secrets_store_secrets": ("secrets_store_secret", "binding"),
}
TABLE_SECTIONS = {  # one table: [assets], [ai], ...
    "assets": ("assets", "binding"),
    "ai": ("ai", "binding"),
    "browser": ("browser", "binding"),
    "images": ("images", "binding"),
    "version_metadata": ("version_metadata", "binding"),
}
# Config that is not a binding of the Worker. Anything not here and not above is unknown (exit 2).
NON_BINDING = {
    "name", "main", "compatibility_date", "compatibility_flags", "rules", "workers_dev", "preview_urls", "routes",
    "route", "cache", "exports", "observability", "limits", "placement", "triggers", "migrations", "containers",
    "account_id", "build", "minify", "upload_source_maps", "keep_vars", "no_bundle", "find_additional_modules",
    "base_dir", "logpush", "tsconfig", "define", "alias", "site", "send_metrics", "dev", "legacy_env",
}


class Unmeasured(Exception):
    pass


def expected_from_toml(conf):
    """{name: (api type, plain value or None)}. Raises Unmeasured on an unknown section."""
    exp = {}

    def put(name, typ, val=None):
        if not isinstance(name, str) or not name:
            raise Unmeasured("a %s entry has no name" % typ)
        if name in exp:
            raise Unmeasured("binding name %s is declared twice in the toml" % name)
        exp[name] = (typ, val)

    for key, val in conf.items():
        if key == "vars":
            if not isinstance(val, dict):
                raise Unmeasured("[vars] is not a table")
            for k, v in val.items():
                if isinstance(v, str):
                    put(k, "plain_text", v)
                else:
                    put(k, "json", v)
        elif key in LIST_SECTIONS:
            typ, nk = LIST_SECTIONS[key]
            if not isinstance(val, list):
                raise Unmeasured("%s is not an array of tables" % key)
            for e in val:
                put(e.get(nk), typ)
        elif key in TABLE_SECTIONS:
            typ, nk = TABLE_SECTIONS[key]
            if not isinstance(val, dict):
                raise Unmeasured("[%s] is not a table" % key)
            if nk in val:  # [assets] with no binding is config only, no binding
                put(val[nk], typ)
        elif key == "durable_objects":
            for e in (val.get("bindings") or []) if isinstance(val, dict) else []:
                put(e.get("name"), "durable_object_namespace")
            extra = set(val) - {"bindings"} if isinstance(val, dict) else set()
            if extra:
                raise Unmeasured("durable_objects has an unknown key: %s" % ", ".join(sorted(extra)))
        elif key == "queues":
            if not isinstance(val, dict):
                raise Unmeasured("queues is not a table")
            for e in val.get("producers") or []:
                put(e.get("binding"), "queue")
            extra = set(val) - {"producers", "consumers"}
            if extra:
                raise Unmeasured("queues has an unknown key: %s" % ", ".join(sorted(extra)))
        elif key in NON_BINDING:
            continue
        else:
            raise Unmeasured("toml section %r is not one this script knows how to map to a binding type" % key)
    return exp


def norm_live(bindings):
    """{name: (type, value)} from the API list; plain_text carries its text, json its parsed value."""
    out = {}
    for b in bindings:
        n, t = b.get("name"), b.get("type")
        if not n or not t:
            raise Unmeasured("a live binding has no name or type")
        if t == "plain_text":
            out[n] = (t, b.get("text"))
        elif t == "json":
            v = b.get("json")
            if isinstance(v, str):
                try:
                    v = json.loads(v)
                except ValueError:
                    pass
            out[n] = (t, v)
        else:
            out[n] = (t, None)
    return out


def bindings_from_body(body):
    if isinstance(body, list):
        return body
    for path in (("result", "resources", "bindings"), ("resources", "bindings"), ("result", "bindings"), ("bindings",)):
        cur = body
        for p in path:
            cur = cur.get(p) if isinstance(cur, dict) else None
        if isinstance(cur, list):
            return cur
    raise Unmeasured("no bindings list found in the live JSON")


def api(path):
    token = os.environ.get("CLOUDFLARE_API_TOKEN")
    if not token:
        raise Unmeasured("CLOUDFLARE_API_TOKEN is not set (or pass --live-json FILE)")
    req = urllib.request.Request("https://api.cloudflare.com/client/v4" + path, headers={"Authorization": "Bearer " + token})
    try:
        with cf_retry.urlopen(req, timeout=30) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        raise Unmeasured("Cloudflare API GET %s answered HTTP %s" % (path, e.code))
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise Unmeasured("Cloudflare API GET %s failed: %s" % (path, type(e).__name__))


def live_from_api(script):
    acct = os.environ.get("CLOUDFLARE_ACCOUNT_ID")
    if not acct:
        raise Unmeasured("CLOUDFLARE_ACCOUNT_ID is not set (or pass --live-json FILE)")
    base = "/accounts/%s/workers/scripts/%s" % (acct, script)
    dep = api(base + "/deployments")
    try:
        first = dep["result"]["deployments"][0]
        versions = first["versions"]
        vid = versions[0]["version_id"]
    except (KeyError, IndexError, TypeError):
        raise Unmeasured("the deployments answer has no deployment with a version")
    if len(versions) > 1:
        raise Unmeasured("the active deployment splits traffic over %d versions; finish the rollout first" % len(versions))
    return bindings_from_body(api(base + "/versions/" + vid))


def short(v):
    s = json.dumps(v, sort_keys=True) if not isinstance(v, str) else v
    return repr(s if len(s) <= 80 else s[:77] + "...")


def diff(exp, live):
    diffs, kept = [], []
    for n in sorted(exp):
        t, v = exp[n]
        if n not in live:
            diffs.append("missing live: %s (%s) is in the toml, not on the live Worker" % (n, t))
            continue
        lt, lv = live[n]
        if lt != t:
            diffs.append("type differs: %s is %s in the toml, %s live" % (n, t, lt))
        elif t in ("plain_text", "json") and lv != v:
            diffs.append("var differs: %s toml %s, live %s" % (n, short(v), short(lv)))
    for n in sorted(live):
        if n in exp:
            continue
        if live[n][0] == "secret_text":
            kept.append(n)
        else:
            diffs.append("extra live: %s (%s) is on the live Worker, not in the toml" % (n, live[n][0]))
    return diffs, kept


def main(argv):
    toml_path = live_path = name = None
    args = list(argv)
    while args:
        a = args.pop(0)
        if a in ("--toml", "--live-json") and args:
            if a == "--toml":
                toml_path = args.pop(0)
            else:
                live_path = args.pop(0)
        elif a.startswith("-") or name:
            print("usage: live-bindings-diff.py <name> [--toml FILE] [--live-json FILE]", file=sys.stderr)
            return 2
        else:
            name = a
    if not name and not toml_path:
        print("usage: live-bindings-diff.py <name> [--toml FILE] [--live-json FILE]", file=sys.stderr)
        return 2
    if not toml_path:
        here = os.path.dirname(os.path.abspath(__file__))
        toml_path = os.path.join(here, "..", "runtime", "wrangler.deploy.%s.toml" % name)
    try:
        try:
            with open(toml_path, "rb") as f:
                conf = tomllib.load(f)
        except (OSError, tomllib.TOMLDecodeError) as e:
            raise Unmeasured("cannot read %s: %s" % (toml_path, type(e).__name__))
        tname = conf.get("name")
        if name and isinstance(tname, str) and tname != name:
            raise Unmeasured("argument names %s, the toml names %s" % (name, tname))
        exp = expected_from_toml(conf)
        if live_path:
            try:
                with open(live_path, "rb") as f:
                    body = json.load(f)
            except (OSError, ValueError) as e:
                raise Unmeasured("cannot read %s: %s" % (live_path, type(e).__name__))
            bindings = bindings_from_body(body)
        else:
            script = conf.get("name")
            if not isinstance(script, str) or not script:
                raise Unmeasured("the toml has no name, so the live Worker is unknown")
            bindings = live_from_api(script)
        live = norm_live(bindings)
    except Unmeasured as e:
        print("could not measure: %s" % e, file=sys.stderr)
        return 2
    diffs, kept = diff(exp, live)
    for n in kept:
        print("secret kept: %s (live only, expected under CODE_ONLY)" % n)
    for d in diffs:
        print("DIFF " + d)
    print("%d toml binding(s), %d live, %d difference(s), %d secret(s) kept" % (len(exp), len(live), len(diffs), len(kept)))
    return 1 if diffs else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
