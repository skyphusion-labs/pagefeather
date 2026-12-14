#!/usr/bin/env python3
"""Redact the query string in a site's Workers Logs (#issue: privacy of the live store's logs).

    obs_settings.py redact <namespace> <script>    set redact_query_string = true, read it back
    obs_settings.py redact-or-off <namespace> <script>
                                                   the same; if it does not read back, turn the
                                                   script's observability OFF and read that back
                                                   (fail closed: never leave unredacted logs on)
    obs_settings.py show <namespace> <script>      print the script's observability settings
    obs_settings.py prepare-deploy <outfile> <wrangler deploy argv...>
                                                   deploy/wr runs this BEFORE the upload (#1892): when the
                                                   config turns logs on, it writes a logs-OFF copy of the
                                                   config next to it and the argv that uploads that copy
    obs_settings.py after-deploy <wrangler deploy argv...>
                                                   deploy/wr runs this after every successful
                                                   `wrangler deploy` (#1410): when the config turns logs on,
                                                   ONE settings PATCH sets logs on, redact_query_string and
                                                   the exports together, read back, else logs OFF (#1892);
                                                   it also reads the LIVE settings after a logs-off upload
A namespace of "-" means an ordinary Worker, not a dispatch-namespace script (approach A's
wp-a-lean, deployed with `wrangler deploy --env a-paid-lean`, #394).

OBSERVABILITY=1 (deploy/wfp/lib.sh) logs events only, but every event still carries the request's
URL, and a store's query strings hold order keys and logins. The pinned wrangler (4.107) has no
config key for it, so the deploy uploads the config with the logs OFF (an upload with logs on resets the
redaction, measured 2026-12-08), then sets logs and redaction in one script-settings PATCH and reads them back. The token comes from CLOUDFLARE_API_TOKEN in the environment, never argv.
"""
import json
import os
import re
import sys
import http.client
import time
import urllib.error
import urllib.request
import uuid

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
import cf_retry  # noqa: E402  (#2078: one retrying way to call the Cloudflare API)

API = os.environ.get("WFP_API") or "https://api.cloudflare.com/client/v4/accounts/%s" % os.environ.get("ACCOUNT_ID", os.environ.get("CLOUDFLARE_ACCOUNT_ID", ""))


def error_detail(message, token):
    if token:
        escaped = json.dumps(token)[1:-1]
        message = re.sub("|".join(map(re.escape, (token, escaped))), "[redacted]", message)
    return message.encode("utf-8", "replace")[:200].decode("utf-8", "replace")


def call(method, path, body=None, ctype=None, idempotent=False):
    token = os.environ["CLOUDFLARE_API_TOKEN"]
    req = urllib.request.Request(API + path, data=body, method=method, headers={"Authorization": "Bearer " + token})
    if ctype:
        req.add_header("Content-Type", ctype)
    try:
        d = json.load(cf_retry.urlopen(req, timeout=60, idempotent=idempotent))
    except urllib.error.HTTPError as e:
        # cf_retry buffers the body. Redact it before cutting the diagnostic.
        detail = error_detail(e.read().decode("utf-8", "replace"), token)
        return {"success": False, "status": e.code, "errors": [{"message": detail}]}
    except (urllib.error.URLError, OSError, http.client.HTTPException, ValueError) as e:
        # #1859 review: a dropped connection, a timeout or a body that is not JSON is a failed call, never a
        # traceback: a traceback skipped the logs-off fallback and left the logs on and unredacted.
        # Exception text can include the Authorization header.
        return {"success": False, "status": None, "errors": [{"message": type(e).__name__}]}
    if not isinstance(d, dict):
        return {"success": False, "status": None, "errors": [{"message": "the answer is not a JSON object"}]}
    if d.get("success"):
        return d
    errors = d.get("errors")
    first = errors[0] if isinstance(errors, list) and errors else None
    message = first.get("message") if isinstance(first, dict) else None
    detail = error_detail(message, token) if isinstance(message, str) else "unexpected API response"
    return {"success": False, "status": None, "errors": [{"message": detail}]}


def settings_path(ns, script):
    if ns == "-":
        return "/workers/scripts/%s/settings" % script
    return "/workers/dispatch/namespaces/%s/scripts/%s/settings" % (ns, script)


def read_obs(ns, script, retry_initial=False):
    """Return (True, settings or None) on a readable GET, or (False, None)."""
    for wait in readback_delays() if retry_initial else (0,):
        if wait:
            time.sleep(wait)
        d = call("GET", settings_path(ns, script))
        r = d.get("result") if d.get("success") else None
        if isinstance(r, dict):
            obs = r.get("observability")
            if obs is None or isinstance(obs, dict):
                return True, obs
        if retry_initial:
            status = d.get("status")
            errors = d.get("errors")
            first = errors[0] if isinstance(errors, list) and errors else None
            message = first.get("message") if isinstance(first, dict) else None
            detail = message or "unexpected settings response"
            print("obs settings: %s initial GET failed (HTTP %s): %r" % (script, status or "unknown", detail), file=sys.stderr)
            if status in (401, 403):
                break
    return False, None


def show(ns, script):
    return read_obs(ns, script)[1]


def landed(after, desired):
    """#1892: the read-back of an apply (desired is the config's observability): the logs are on, and the
    logs table says what the config said. With no desired (a plain redact) only the redaction is judged."""
    if desired is None:
        return True
    if after.get("enabled") is not True:
        return False
    for key in ("logs", "traces"):
        dl = desired.get(key)
        if isinstance(dl, dict) and "enabled" in dl and (after.get(key) or {}).get("enabled") is not dl["enabled"]:
            return False
    return True


def redact(ns, script, desired=None):
    """Redact the live logs (desired None), or APPLY desired (the config's observability, #1892): ONE PATCH
    that sets the logs on, redact_query_string and the kept exports together, read back."""
    ok, obs = read_obs(ns, script, retry_initial=True)
    if not ok:
        print("obs settings: %s: its settings could not be read, so it is not known whether its logs are on: not redacted" % script, file=sys.stderr)
        return 1
    if desired is not None:
        if obs and obs.get("enabled") and obs.get("redact_query_string") is not True:
            print("obs settings: %s: its logs are already ON and unredacted after the upload (#1892): applying now" % script, file=sys.stderr)
        # a traces-only config still needs the master switch on for the one PATCH to turn anything on
        obs = dict(desired, redact_query_string=True, enabled=desired.get("enabled", True))
        # Measured 2026-12-08 on 32ce15b8: turning the master switch on with only traces named turned the LOGS on too, with
        # invocation_logs true (URL, client IP). So a config that does not turn logs on says logs OFF, explicitly.
        if desired.get("enabled") is not True and (desired.get("logs") or {}).get("enabled") is not True:
            obs["logs"] = dict(desired.get("logs") or {}, enabled=False, invocation_logs=False)
        desired = obs
    elif not obs or not obs.get("enabled"):
        print("obs settings: %s has no observability on; nothing to redact" % script)
        return 0
    else:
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
        if got is True and landed(after, desired):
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
    # idempotent (#2078): the PATCH carries the same observability and exports on every try (built once above), so a second
    # try after a 5xx or a 10002 sets the same values; the read-back below judges the result.
    d = call("PATCH", settings_path(ns, script), body, "multipart/form-data; boundary=" + b, idempotent=True)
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


def redact_or_off(ns, script, desired=None):
    """Redact, or else turn the logs off (#394): a failed redaction never leaves query strings logged.
    0 redacted (or no logs on); 1 (OFF_READ_BACK) not redacted, logs read back OFF; 2 (NOT_OFF) not
    redacted and the logs could not be read back off: a person must turn them off."""
    if redact(ns, script, desired) == 0:
        return 0
    live = show(ns, script) or {}
    # #1892 review 2: an explicit OFF, the master switch AND both sub-switches
    obs = dict(live, enabled=False, logs=dict(live.get("logs") or {}, enabled=False), traces=dict(live.get("traces") or {}, enabled=False))
    patch_obs(ns, script, obs, keep_required=False)
    # Judge on the read-back alone (#1859 review): the PATCH may land while its exports check fails.
    ok, after = read_obs(ns, script)
    # Measured live: an OFF settings PATCH reads back as NO observability at all (null), which is off too.
    if ok and (after is None or (isinstance(after, dict) and after.get("enabled") is False and all((after.get(k) or {}).get("enabled") is not True for k in ("logs", "traces")))):
        print("obs settings: %s: the redaction did not apply, so its observability is now OFF (read back)" % script, file=sys.stderr)
        return OFF_READ_BACK
    print("obs settings: %s: the redaction did not apply AND observability could not be turned off: turn it off by hand" % script, file=sys.stderr)
    return NOT_OFF


# The wrangler 4.107.0 `deploy` flags (deploy --help) that take a value. Anything not listed here or in BOOL_FLAGS is
# refused: a flag this cannot place could be changing which config or env wrangler selects (#1892 review).
VALUE_FLAGS = {"--config": "config", "-c": "config", "--env": "env", "-e": "env", "--name": "name", "--dispatch-namespace": "ns",
               "--cwd": "cwd", "--env-file": "envfile", "--profile": "x", "--tag": "x", "--message": "x", "--outdir": "x", "--outfile": "x",
               "--compatibility-date": "x", "--compatibility-flags": "x", "--compatibility-flag": "x", "--assets": "x", "--var": "x",
               "--define": "x", "--alias": "x", "--jsx-factory": "x", "--jsx-fragment": "x", "--tsconfig": "x", "--secrets-file": "x",
               "--triggers": "x", "--schedule": "x", "--schedules": "x", "--routes": "x", "--route": "x", "--domains": "x", "--domain": "x",
               "--metafile": "x", "--old-asset-ttl": "x", "--containers-rollout": "x"}
BOOL_FLAGS = {"--dry-run", "--no-bundle", "--latest", "--minify", "--upload-source-maps", "--keep-vars", "--strict", "--logpush",
              "--autoconfig", "--no-autoconfig", "--install-skills", "--no-minify", "--no-keep-vars", "--no-strict", "--no-logpush"}


def refuse(why):
    raise SystemExit("deploy/wr: %s, so this cannot prove which config and env wrangler will upload: nothing was uploaded (#1892). Pass --config <file>.toml (and --env <name>) and run from the config's directory." % why)


def deploy_plan(argv, cwd="."):
    """From a `wrangler deploy` argv (the words after "deploy"): a dict (ns, script, on, obs, path, cfg, env), or
    None for a --dry-run. The config is --config/-c, or wrangler.toml in the working directory; --env picks its
    [env.<name>] table (its name, else "<name>-<env>"; its observability, else the top level, which
    wrangler inherits); --name and --dispatch-namespace override. Logs (or traces) are on when [observability]
    enabled = true, or [observability.logs] / [observability.traces] enabled = true. TOML only: a JSON config is refused, since
    this cannot tell if it turns the logs on. obs is the selected observability table as the TOML has it.
    FAIL CLOSED (#1892 review): every invocation whose config or env selection this cannot prove is REFUSED
    (SystemExit, before any upload): --cwd, a positional script path, a flag it does not know, CLOUDFLARE_ENV
    that --env does not match, no --config with no wrangler.toml beside (wrangler would search the parent
    directories), a wrangler.json/jsonc beside the wrangler.toml (wrangler prefers them), a .wrangler/deploy/config.json
    redirect."""
    import tomllib
    # #1892 review 2: dry-run (and --help) is decided HERE, on argv WORDS: only the exact word. --version and -v are NOT
    # dry: the pinned wrangler 4.107.0 still tries a real upload with them, so they are refused as unknown flags.
    # A value of another flag (--message "--dry-run"), `--dry-run false` and `--dry-run=false` are refused, never read as a dry run.
    opts, i, dry, envfiles = {}, 0, False, []
    while i < len(argv):
        a = argv[i]
        k, eq, v = a.partition("=")
        if a.startswith("-") and k in VALUE_FLAGS:
            if eq:
                val = v
            elif i + 1 < len(argv) and not argv[i + 1].startswith("-"):
                val = argv[i + 1]; i += 1
            elif k == "--metafile":
                val = ""
            else:
                refuse("the flag %s has no value it can place (the next word is a flag)" % k)
            if VALUE_FLAGS[k] == "envfile":
                envfiles.append(val)
            elif VALUE_FLAGS[k] != "x":
                opts[VALUE_FLAGS[k]] = val
        elif a in ("--dry-run", "--help", "-h"):
            dry = True
        elif a in BOOL_FLAGS:
            pass
        elif a.startswith("-"):
            refuse("the flag %s is not one it knows" % a)
        else:
            refuse("the word %r is a positional script path or a value it cannot place" % a)
        i += 1
    if dry:
        return None
    if "cwd" in opts:
        refuse("--cwd changes where wrangler looks")
    ce = os.environ.get("CLOUDFLARE_ENV")
    if ce and opts.get("env") != ce:
        refuse("CLOUDFLARE_ENV=%s selects an env that --env does not name" % ce)
    # wrangler loads .env, .env.local (and .env.<env>, .env.<env>.local), or exactly the --env-file files, from the
    # working directory into process.env BEFORE it picks the env (wrangler-dist cli.js getDefaultEnvFiles), and --env,
    # when given, wins over CLOUDFLARE_ENV (cli.js: "via the --env/-e CLI argument", else the variable). Dotenv parsing
    # has quirks a reader here cannot match (a BOM, U+2028 before the name), so these files are NOT parsed: with no
    # --env, refuse when the raw bytes CLOUDFLARE_ENV appear anywhere in any file wrangler would load (#1892 review 3).
    if not opts.get("env"):
        files = list(envfiles)
        if not files:
            files = [".env", ".env.local"]
        for ef in files:
            # Wrangler runs path.resolve on the value, so "x.env/" and "x.env/." name x.env (#2345).
            efp = os.path.normpath(os.path.join(os.path.abspath(cwd), ef))
            # Dotenv can read an encrypted version of each path when DOTENV_KEY is set.
            vault = efp if efp.endswith(".vault") else efp + ".vault"
            if os.environ.get("DOTENV_KEY") and os.path.exists(vault):
                refuse("an encrypted env file can select CLOUDFLARE_ENV and no --env is given")
            if not os.path.exists(efp):
                continue
            try:
                with open(efp, "rb") as f:
                    raw = f.read()
            except OSError:
                refuse("the env file %s cannot be read" % ef)
            if b"CLOUDFLARE_ENV" in raw:
                refuse("the env file %s mentions CLOUDFLARE_ENV and no --env is given" % ef)
    if opts.get("config"):
        conf = opts["config"]
    else:
        conf = "wrangler.toml"
        for alt in ("wrangler.json", "wrangler.jsonc"):
            if os.path.exists(os.path.join(cwd, alt)):
                refuse("%s sits beside the working directory and wrangler prefers it to wrangler.toml" % alt)
        if not os.path.exists(os.path.join(cwd, conf)):
            refuse("there is no wrangler.toml in the working directory and no --config")
        d = os.path.abspath(cwd)
        while True:
            if os.path.exists(os.path.join(d, ".wrangler", "deploy", "config.json")):
                refuse("a .wrangler/deploy/config.json redirect exists at %s" % d)
            if os.path.dirname(d) == d:
                break
            d = os.path.dirname(d)
    path = conf if os.path.isabs(conf) else os.path.join(cwd, conf)
    if not os.path.exists(path):
        raise SystemExit("deploy/wr: the config %s does not exist" % conf)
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
    on = obs.get("enabled") is True or (obs.get("logs") or {}).get("enabled") is True or (obs.get("traces") or {}).get("enabled") is True
    return {"ns": opts.get("ns", "-"), "script": opts.get("name") or name, "on": on, "obs": obs, "path": path, "cfg": cfg, "env": opts.get("env")}


def deploy_target(argv, cwd="."):
    """(namespace, script, logs_on) of a `wrangler deploy` argv, or None for a --dry-run (deploy_plan)."""
    p = deploy_plan(argv, cwd)
    return None if p is None else (p["ns"], p["script"], p["on"])


def have_creds():
    return bool(os.environ.get("CLOUDFLARE_API_TOKEN") and (os.environ.get("ACCOUNT_ID") or os.environ.get("CLOUDFLARE_ACCOUNT_ID") or os.environ.get("WFP_API")))


def logs_off_config(cfg):
    """The same config with Workers Logs OFF at the top level and in every [env.*] table that sets its own
    observability (the others inherit the top level). #1892: this is what is UPLOADED; the logs go on in one
    settings PATCH after it, together with the redaction."""
    out = json.loads(json.dumps(cfg, default=str))
    out["observability"] = {"enabled": False}
    for e in (out.get("env") or {}).values():
        if isinstance(e, dict) and "observability" in e:
            e["observability"] = {"enabled": False}
    return out


def prepare_deploy(argv, cwd="."):
    """(new argv, temp config path or None). #1892: a deploy whose config turns Workers Logs on uploads a
    logs-OFF copy of that config (a JSON file next to it, so every relative path still resolves), and
    after_deploy then turns the logs on with the redaction in ONE PATCH. Uploading with logs on left the new
    version serving with logs on and query strings unredacted until the PATCH (measured 2026-12-08 on
    32ce15b8: every upload with logs on resets redact_query_string to false, and the pinned wrangler has no
    key for it). Needs the API credentials up front: without them the logs could never be turned on."""
    p = deploy_plan(argv, cwd)
    if p is None or p["path"] is None:
        return list(argv), None
    cfg = p["cfg"]
    selected = (cfg.get("env") or {}).get(p["env"], {}) if p["env"] else cfg
    for field in ("tail_consumers", "streaming_tail_consumers"):
        if selected.get(field):
            print(f"deploy/wr: WARNING: {field} can receive unredacted Worker events. Workers Logs query-string redaction does not protect this stream.", file=sys.stderr)
    if not p["on"]:
        return list(argv), None
    if not p["script"]:
        raise SystemExit("deploy/wr: the config turns Workers Logs on but names no script, so this cannot re-apply the query-string redaction after the upload: nothing was uploaded")
    if not have_creds():
        raise SystemExit("deploy/wr: %s turns Workers Logs on, and this cannot re-apply their query-string redaction (#1410) without CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID: nothing was uploaded; set them and deploy again" % p["script"])
    tmp = os.path.join(os.path.dirname(os.path.abspath(p["path"])), ".wr-obs-off-%d.json" % os.getpid())
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        json.dump(logs_off_config(p["cfg"]), f)
    out, i, swapped = [], 0, False
    while i < len(argv):
        a = argv[i]
        k, eq, v = a.partition("=")
        if a in ("--config", "-c") and i + 1 < len(argv):
            out += [a, tmp]; i += 2; swapped = True; continue
        if k in ("--config", "-c") and eq:
            out.append("%s=%s" % (k, tmp)); swapped = True
        else:
            out.append(a)
        i += 1
    if not swapped:
        out += ["--config", tmp]
    return out, tmp


def after_deploy(argv):
    p = deploy_plan(argv, os.getcwd())
    if p is None:
        return 0
    ns, script, on = p["ns"], p["script"], p["on"]
    if not script:
        if on:
            print("deploy/wr: the deployed config turns Workers Logs on but names no script, so it cannot turn them on with the query-string redaction: run obs_settings.py by hand", file=sys.stderr)
            return 3
        return 0
    if not have_creds():
        if on:
            print("deploy/wr: %s is DEPLOYED with Workers Logs OFF: turning them on needs CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID to set the query-string redaction in the same step (#1892). Set them and deploy again." % script, file=sys.stderr)
            return 3
        return 0
    if not on:
        # #1892: read the LIVE settings after every upload, not the TOML. A logs-off upload leaves the logs off
        # (measured: an upload with no observability block, or enabled = false, reads back no observability), so
        # logs found ON and unredacted here were not turned on by this deploy: redact them, or turn them off.
        ok, live = read_obs(ns, script)
        if ok and isinstance(live, dict) and live.get("enabled") and live.get("redact_query_string") is not True:
            print("deploy/wr: %s serves with Workers Logs ON and the query string NOT redacted after a deploy that turns them off: fixing it now" % script, file=sys.stderr)
            rc = redact_or_off(ns, script)
            return 0 if rc == 0 else 3
        if not ok:
            print("deploy/wr: %s: its Workers Logs settings could not be read after the deploy (#1892); not proven off" % script, file=sys.stderr)
        return 0
    rc = redact_or_off(ns, script, dict(p["obs"]))
    if rc == 0:
        return 0
    if rc == OFF_READ_BACK:
        print("deploy/wr: %s is DEPLOYED, but its logs, query-string redaction and exports did not all read back, so its logs are OFF (obs_settings.py redact-or-off, #1410, #1892). Deploy again to retry." % script, file=sys.stderr)
    else:
        print("deploy/wr: %s is DEPLOYED with its query-string redaction NOT applied, and its logs could NOT be turned off: turn its Workers Logs off by hand NOW (obs_settings.py redact-or-off, #1410)" % script, file=sys.stderr)
    return 3


def main(argv):
    if len(argv) >= 2 and argv[1] == "after-deploy":
        return after_deploy(argv[2:])
    if len(argv) >= 3 and argv[1] == "prepare-deploy":
        new, tmp = prepare_deploy(argv[3:], os.getcwd())
        mode = "DRY" if deploy_plan(argv[3:], os.getcwd()) is None else "REAL"  # decided on argv words, never a substring
        with open(argv[2], "wb") as f:
            f.write(b"\0".join(w.encode() for w in [mode, tmp or ""] + new) + b"\0")
        return 0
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
