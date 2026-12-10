"""Refuse a code redeploy unless the LIVE Worker matches its site file (fleet-chezmoi#2620).

    F=deploy/live-sites/<name>.env WORKER=<name> ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \\
      python3 deploy/live-sites/check_live.py

Reads the Worker's settings (bindings only) and checks: the MEDIA bucket (when MEDIA=1), the
SITE_ORIGIN var, and the PHP_RUNTIME Durable Object binding. MODE=domains instead prints the Worker's
Custom Domains, which the workflow reads before and after a deploy (a code redeploy must not move them). Exit 0 on a match; any other outcome,
including a Worker that cannot be read, exits non-zero. SETTINGS (a path to a settings JSON) replaces
the API read in tests/live-sites-check-test.py. It never prints a secret: secret bindings carry no value.
"""
import json
import os
import re
import datetime
import sys
import urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
import cf_retry  # noqa: E402  (#2078: one retrying way to call the Cloudflare API)


def site_file(path):
    return dict(line.split("=", 1) for line in open(path).read().splitlines() if re.match(r"^[A-Z_]+=", line))


def _get(path):
    url = "https://api.cloudflare.com/client/v4/accounts/%s/workers/scripts/%s%s" % (os.environ["ACCOUNT_ID"], os.environ["WORKER"], path)
    req = urllib.request.Request(url, headers={
        "Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"], "User-Agent": "wp-deploy-workers"})
    return json.load(cf_retry.urlopen(req, timeout=30))


def live_bindings():
    """The live Worker's bindings, from its ACTIVE version (#1063): the newest deployment's version at 100%, then that
    version's resources. GET .../settings can answer an older version's bindings for a while after a deploy, so it is
    never the read. SETTINGS=<file> (tests) is a bindings document, {"result": {"bindings": [...]}}."""
    if os.environ.get("SETTINGS"):
        return {b["name"]: b for b in json.load(open(os.environ["SETTINGS"]))["result"]["bindings"]}
    deps = (_get("/deployments").get("result") or {}).get("deployments") or []
    # The newest deployment by created_on, compared as times: the API's list order is not trusted (the lead's review).
    def when(d):
        try:
            # The API's fraction has 1 to 9 digits (19:44:07.92125Z, measured); fromisoformat before 3.11 takes 3 or 6 only.
            t = re.sub(r"\.(\d+)", lambda m: "." + (m.group(1) + "000000")[:6], str(d.get("created_on")).replace("Z", "+00:00"))
            return datetime.datetime.fromisoformat(t)
        except ValueError:
            raise SystemExit("check_live: a deployment of %s has no readable created_on" % os.environ["WORKER"])
    latest = max(deps, key=when) if deps else None
    v = next((x for x in (latest.get("versions") or []) if float(x.get("percentage") or 0) == 100), None) if latest else None
    if not v or not v.get("version_id"):
        raise SystemExit("check_live: %s has no active version at 100%% in its newest deployment" % os.environ["WORKER"])
    ver = _get("/versions/%s" % v["version_id"]).get("result") or {}
    return {b["name"]: b for b in (ver.get("resources") or {}).get("bindings") or []}


def problems(kv, b):
    bad = []
    if kv.get("MEDIA") == "1":
        live = (b.get("MEDIA") or {}).get("bucket_name")
        if live != kv.get("MEDIA_BUCKET"):
            bad.append("MEDIA bucket live=%r file=%r" % (live, kv.get("MEDIA_BUCKET")))
    origin = (b.get("SITE_ORIGIN") or {}).get("text")
    if origin != kv.get("SITE_ORIGIN"):
        bad.append("SITE_ORIGIN live=%r file=%r" % (origin, kv.get("SITE_ORIGIN")))
    if (b.get("PHP_RUNTIME") or {}).get("type") != "durable_object_namespace":
        bad.append("no PHP_RUNTIME Durable Object binding on the live Worker")
    return bad


def custom_domains():
    """Sorted hostnames of the Worker's Custom Domains (MODE=domains). DOMAINS replaces the read in tests."""
    if os.environ.get("DOMAINS"):
        data = json.load(open(os.environ["DOMAINS"]))
    else:
        url = ("https://api.cloudflare.com/client/v4/accounts/%s/workers/domains?service=%s"
               % (os.environ["ACCOUNT_ID"], os.environ["WORKER"]))
        req = urllib.request.Request(url, headers={
            "Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"], "User-Agent": "wp-deploy-workers"})
        data = json.load(cf_retry.urlopen(req, timeout=30))
    if not data.get("success", True):
        raise RuntimeError("domains read did not succeed")
    return sorted(d["hostname"] for d in data["result"] if d.get("service", os.environ["WORKER"]) == os.environ["WORKER"])


def main():
    if os.environ.get("MODE") == "domains":
        try:
            print(",".join(custom_domains()) or "-")
        except Exception as e:  # noqa: BLE001 -- an unread domain list is never "none"
            print("::error::could not read the Custom Domains of %s (%s)" % (os.environ.get("WORKER"), type(e).__name__))
            return 1
        return 0
    kv = site_file(os.environ["F"])
    try:
        b = live_bindings()
    except Exception as e:  # noqa: BLE001 -- any failure to read is a refusal, never a pass
        print("::error::could not read the live Worker %s (%s); refusing" % (os.environ.get("WORKER"), type(e).__name__))
        return 1
    bad = problems(kv, b)
    if bad:
        print("::error::the live Worker does not match %s: %s" % (os.environ["F"], "; ".join(bad)))
        return 1
    print("live %s matches %s" % (os.environ.get("WORKER"), os.environ["F"]))
    return 0


if __name__ == "__main__":
    sys.exit(main())
