#!/usr/bin/env python3
"""Redact the query string in a site's Workers Logs (#issue: privacy of the live store's logs).

    obs_settings.py redact <namespace> <script>    set redact_query_string = true, read it back
    obs_settings.py redact-or-off <namespace> <script>
                                                   the same; if it does not read back, turn the
                                                   script's observability OFF and read that back
                                                   (fail closed: never leave unredacted logs on)
    obs_settings.py show <namespace> <script>      print the script's observability settings
    obs_settings.py after-deploy <wrangler deploy argv...>
                                                   deploy/wr runs this after every successful
                                                   `wrangler deploy` (#1410): when the deployed config
                                                   turns logs on, redact-or-off for that script
A namespace of "-" means an ordinary Worker, not a dispatch-namespace script (approach A's
wp-a-lean, deployed with `wrangler deploy --env a-paid-lean`, #394).

OBSERVABILITY=1 (deploy/wfp/lib.sh) logs events only, but every event still carries the request's
URL, and a store's query strings hold order keys and logins. The pinned wrangler (4.107) has no
config key for it, so `site update` sets it through the script-settings API right after the upload,
then reads it back. The token comes from CLOUDFLARE_API_TOKEN in the environment, never argv.
"""
import json
import os
import sys
import http.client
import time
import urllib.error
import urllib.request
import uuid

API = os.environ.get("WFP_API") or "https://api.cloudflare.com/client/v4/accounts/%s" % os.environ.get("ACCOUNT_ID", os.environ.get("CLOUDFLARE_ACCOUNT_ID", ""))


def call(method, path, body=None, ctype=None):
    req = urllib.request.Request(API + path, data=body, method=method, headers={"Authorization": "Bearer " + os.environ["CLOUDFLARE_API_TOKEN"]})
    if ctype:
        req.add_header("Content-Type", ctype)
    try:
        d = json.load(urllib.request.urlopen(req, timeout=60))
    except urllib.error.HTTPError as e:
        return {"success": False, "status": e.code, "errors": [{"message": e.read()[:200].decode("utf-8", "replace")}]}
    except (urllib.error.URLError, OSError, http.client.HTTPException, ValueError) as e:
        # #1859 review: a dropped connection, a timeout or a body that is not JSON is a failed call, never a
        # traceback: a traceback skipped the logs-off fallback and left the logs on and unredacted.
        return {"success": False, "status": None, "errors": [{"message": ("%s: %s" % (type(e).__name__, e))[:200]}]}
    return d if isinstance(d, dict) else {"success": False, "status": None, "errors": [{"message": "the answer is not a JSON object"}]}


def settings_path(ns, script):
    if ns == "-":
        return "/workers/scripts/%s/settings" % script
    return "/workers/dispatch/namespaces/%s/scripts/%s/settings" % (ns, script)


def read_obs(ns, script):
    """(True, the observability settings or None) when the settings read; (False, None) when they did not.
    #1859 review: an unreadable settings GET (a 500, a 429, a dropped connection) is NOT "logs are off"."""
    d = call("GET", settings_path(ns, script))
    r = d.get("result") if d.get("success") else None
    if not isinstance(r, dict):
        return False, None
    obs = r.get("observability")
    return (True, obs) if obs is None or isinstance(obs, dict) else (False, None)


def show(ns, script):
    return read_obs(ns, script)[1]


def redact(ns, script):
    ok, obs = read_obs(ns, script)
    if not ok:
        print("obs settings: %s: its settings could not be read, so it is not known whether its logs are on: not redacted" % script, file=sys.stderr)
        return 1
    if not obs or not obs.get("enabled"):
        print("obs settings: %s has no observability on; nothing to redact" % script)
        return 0
    obs = dict(obs, redact_query_string=True)
    d = patch_obs(ns, script, obs)
    if not d.get("success"):
        print("obs settings: the PATCH of %s failed: %s" % (script, d.get("errors")), file=sys.stderr)
        return 1
    # The settings API can read back the old value right after a good PATCH (#481: false once,
    # true on a rerun two minutes later). Read back a few times with a short backoff before we
    # declare failure. If it still reads false, fail as before: the caller fails closed.
    delays = readback_delays()
    for n, wait in enumerate(delays, 1):
        if wait:
            time.sleep(wait)
        after = show(ns, script) or {}
        got = after.get("redact_query_string")
        print("obs settings: %s read-back %d/%d: redact_query_string=%r" % (script, n, len(delays), got), file=sys.stderr)
        if got is True:
            print("obs settings: %s query strings redacted in its logs (read back)" % script)
            return 0
    print("obs settings: %s reads back redact_query_string=%r after %d read-backs" % (script, got, len(delays)), file=sys.stderr)
    return 1


def readback_delays():
    """Seconds to wait before each read-back. Default 0,2,3,5: 4 attempts over about 10 s (#481).
    OBS_READBACK_DELAYS (comma list) overrides it, for the tests."""
    raw = os.environ.get("OBS_READBACK_DELAYS") or "0,2,3,5"
    try:
        d = [max(0.0, float(x)) for x in raw.split(",") if x.strip()]
    except ValueError:
        d = []
    return d or [0.0]


def live_exports(ns, script):
    """(True, exports) of the script as it serves now, or (False, None) when that cannot be read.
    exports is the per-entrypoint config ({"Pages": {"type": "worker", "cache": {"enabled": true}}, ...})
    that the page cache needs (#1778); None when the script has none (a dispatcher). A namespace script
    answers it on its script GET; an ordinary Worker on the version(s) of its latest deployment."""
    def shaped(holder):
        # #1859 review: a wrong or changed answer shape is unreadable, not "no exports".
        if not isinstance(holder, dict):
            return False, None
        ex = holder.get("exports")
        return (True, ex or None) if ex is None or isinstance(ex, dict) else (False, None)
    if ns != "-":
        d = call("GET", "/workers/dispatch/namespaces/%s/scripts/%s" % (ns, script))
        if not d.get("success") or not isinstance(d.get("result"), dict):
            return False, None
        return shaped(d["result"].get("script"))
    d = call("GET", "/workers/scripts/%s/deployments" % script)
    # #1859 review: every level is type-checked; a wrong type is unreadable, never a crash.
    r = d.get("result") if d.get("success") else None
    deps = r.get("deployments") if isinstance(r, dict) else None
    first = deps[0] if isinstance(deps, list) and deps else None
    versions = first.get("versions") if isinstance(first, dict) else None
    if not isinstance(versions, list) or not all(isinstance(v, dict) for v in versions):
        return False, None
    vids = [v.get("version_id") for v in versions if isinstance(v.get("version_id"), str) and v.get("version_id")]
    if not vids:
        return False, None
    seen = []
    for vid in vids:
        v = call("GET", "/workers/scripts/%s/versions/%s" % (script, vid))
        res = v.get("result") if v.get("success") else None
        if not isinstance(res, dict) or not isinstance(res.get("resources"), dict):
            return False, None
        ok, ex = shaped(res["resources"].get("script_runtime"))
        if not ok:
            return False, None
        seen.append(ex)
    if any(x != seen[0] for x in seen):
        return False, None  # a split deployment whose versions differ: no one value to keep
    return True, seen[0]


def patch_obs(ns, script, obs, keep_required=True):
    """PATCH the script's observability settings, and keep its exports (#1859).
    A settings PATCH makes a new version, and that version has NO exports unless the PATCH sends
    them (measured 2026-12-08 on account 32ce15b8, an ordinary Worker and a namespace script alike):
    the Pages entrypoint loses its cache config, cache_options still reads enabled, and every guest
    page answers MISS, then EXPIRED. So this reads the live exports first, sends them back in the
    same PATCH, and reads them back after. keep_required=False (turning logs OFF when the redaction
    failed) still PATCHes when the exports cannot be read: unredacted logs are worse than no cache."""
    ok, exports = live_exports(ns, script)
    if not ok and keep_required:
        return {"success": False, "errors": [{"message": "cannot read the live exports of %s, so a settings PATCH would drop its page cache (#1859); nothing was changed" % script}]}
    settings = {"observability": obs}
    if exports:
        settings["exports"] = exports
    b = "----wfp" + uuid.uuid4().hex
    body = ("--%s\r\nContent-Disposition: form-data; name=\"settings\"; filename=\"settings.json\"\r\nContent-Type: application/json\r\n\r\n%s\r\n--%s--\r\n" % (b, json.dumps(settings), b)).encode()
    d = call("PATCH", settings_path(ns, script), body, "multipart/form-data; boundary=" + b)
    if not d.get("success"):
        return d
    if not ok:
        print("obs settings: %s: its exports could not be read, so this PATCH may have dropped its page cache config (#1859): deploy again" % script, file=sys.stderr)
        return d
    ok2, after = live_exports(ns, script)
    if not ok2 or (after or None) != (exports or None):
        return {"success": False, "errors": [{"message": "%s: its exports did not read back after the settings PATCH (%r, was %r): the page cache is off (#1859)" % (script, after, exports)}]}
    if exports:
        print("obs settings: %s exports kept (page cache config read back, #1859)" % script, file=sys.stderr)
    return d


OFF_READ_BACK = 1  # redact-or-off: the redaction failed and the logs read back OFF
NOT_OFF = 2  # redact-or-off: the redaction failed AND the logs could not be read back off (#1859 review)


def redact_or_off(ns, script):
    """Redact, or else turn the logs off (#394): a failed redaction never leaves query strings logged.
    0 redacted (or no logs on); 1 (OFF_READ_BACK) not redacted, logs read back OFF; 2 (NOT_OFF) not
    redacted and the logs could not be read back off: a person must turn them off."""
    if redact(ns, script) == 0:
        return 0
    obs = dict(show(ns, script) or {}, enabled=False)
    patch_obs(ns, script, obs, keep_required=False)
    # Judge on the read-back alone (#1859 review): the PATCH may land while its exports check fails.
    ok, after = read_obs(ns, script)
    if ok and isinstance(after, dict) and after.get("enabled") is False:
        print("obs settings: %s: the redaction did not apply, so its observability is now OFF (read back)" % script, file=sys.stderr)
        return OFF_READ_BACK
    print("obs settings: %s: the redaction did not apply AND observability could not be turned off: turn it off by hand" % script, file=sys.stderr)
    return NOT_OFF


def deploy_target(argv, cwd="."):
    """From a `wrangler deploy` argv (the words after "deploy"): (namespace, script, logs_on), or None for a
    --dry-run. The config is --config/-c, or wrangler.toml in the working directory; --env picks its
    [env.<name>] table (its name, else "<name>-<env>"; its observability, else the top level, which
    wrangler inherits); --name and --dispatch-namespace override. Logs are on when [observability]
    enabled = true, or [observability.logs] enabled = true. TOML only: a JSON config is refused, since
    this cannot tell if it turns the logs on."""
    import tomllib
    opts, i = {}, 0
    keys = {"--config": "config", "-c": "config", "--env": "env", "-e": "env", "--name": "name", "--dispatch-namespace": "ns"}
    while i < len(argv):
        a = argv[i]
        if a == "--dry-run":
            return None
        k, _, v = a.partition("=")
        if k in keys and v:
            opts[keys[k]] = v
        elif a in keys and i + 1 < len(argv):
            opts[keys[a]] = argv[i + 1]; i += 1
        i += 1
    conf = opts.get("config") or "wrangler.toml"
    path = conf if os.path.isabs(conf) else os.path.join(cwd, conf)
    if not os.path.exists(path):
        if opts.get("config"):
            raise SystemExit("deploy/wr: the config %s does not exist after a successful deploy" % conf)
        for alt in ("wrangler.json", "wrangler.jsonc"):
            if os.path.exists(os.path.join(cwd, alt)):
                raise SystemExit("deploy/wr: %s is not TOML, so this cannot tell whether it turns Workers Logs on; use a .toml config (#1410)" % alt)
        return (opts.get("ns", "-"), opts.get("name", ""), False)
    if not path.endswith(".toml"):
        raise SystemExit("deploy/wr: %s is not TOML, so this cannot tell whether it turns Workers Logs on; use a .toml config (#1410)" % conf)
    with open(path, "rb") as f:
        cfg = tomllib.load(f)
    name, obs = cfg.get("name", ""), cfg.get("observability")
    if opts.get("env"):
        e = (cfg.get("env") or {}).get(opts["env"]) or {}
        name = e.get("name") or "%s-%s" % (name, opts["env"])
        obs = e.get("observability", obs)
    obs = obs or {}
    on = obs.get("enabled") is True or (obs.get("logs") or {}).get("enabled") is True
    return (opts.get("ns", "-"), opts.get("name") or name, on)


def after_deploy(argv):
    t = deploy_target(argv, os.getcwd())
    if t is None:
        return 0
    ns, script, on = t
    if not on:
        return 0
    if not script:
        print("deploy/wr: the deployed config turns Workers Logs on but names no script, so it cannot re-apply the query-string redaction: run obs_settings.py redact-or-off by hand NOW", file=sys.stderr)
        return 3
    if not os.environ.get("CLOUDFLARE_API_TOKEN") or not (os.environ.get("ACCOUNT_ID") or os.environ.get("CLOUDFLARE_ACCOUNT_ID") or os.environ.get("WFP_API")):
        print("deploy/wr: %s is DEPLOYED with Workers Logs on, and a deploy resets their query-string redaction to false (#1410). This cannot re-apply it without CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID: set them and run obs_settings.py redact-or-off %s %s NOW" % (script, ns, script), file=sys.stderr)
        return 3
    rc = redact_or_off(ns, script)
    if rc == 0:
        return 0
    if rc == OFF_READ_BACK:
        print("deploy/wr: %s is DEPLOYED, but its query-string redaction did not read back, so its logs are OFF (obs_settings.py redact-or-off, #1410). Deploy again to retry." % script, file=sys.stderr)
    else:
        print("deploy/wr: %s is DEPLOYED with its query-string redaction NOT applied, and its logs could NOT be turned off: turn its Workers Logs off by hand NOW (obs_settings.py redact-or-off, #1410)" % script, file=sys.stderr)
    return 3


def main(argv):
    if len(argv) >= 2 and argv[1] == "after-deploy":
        return after_deploy(argv[2:])
    if len(argv) != 4 or argv[1] not in ("redact", "redact-or-off", "show"):
        sys.exit(__doc__)
    if argv[1] == "show":
        print(json.dumps(show(argv[2], argv[3]))); return 0
    if argv[1] == "redact-or-off":
        return redact_or_off(argv[2], argv[3])
    return redact(argv[2], argv[3])


if __name__ == "__main__":
    try:
        rc = main(sys.argv)
    except Exception as e:  # SystemExit is not an Exception: a deliberate exit keeps its code
        # #1859 review: an unexpected crash exited 1, and 1 means "logs read back OFF". A crash proves nothing about
        # the logs, so it exits 2 (NOT_OFF) with the by-hand line, never 1.
        script = sys.argv[3] if len(sys.argv) >= 4 else "the script"
        print("obs settings: crashed (%s: %s); %s may have Workers Logs on with its query strings NOT redacted: turn it off by hand" % (type(e).__name__, str(e)[:200], script), file=sys.stderr)
        rc = NOT_OFF
    sys.exit(rc)
