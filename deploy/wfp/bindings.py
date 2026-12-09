#!/usr/bin/env python3
"""Read every script's bindings back from the API, and check that each binds
only its own site's resources (issue #35, slice 4).

  bindings.py <site>[=<hyperdrive-id>]...

For each site <s>:
- the user Worker site-<s> (GET .../dispatch/namespaces/<ns>/scripts/site-<s>/bindings)
  may bind only: its own bucket (r2_bucket wp-wfp-<s>-media), its own
  Durable Object class (durable_object_namespace PhpRuntime, with no
  script_name or script_name site-<s>), the account purge budget and ONLY it
  (durable_object_namespace named PURGE_BUDGET, class PurgeBudget, script_name
  pf-purge-budget, #699 part B), images, assets (named ASSETS, and
  only on an OPCACHE_SPLIT=1 or OPCACHE_REMOTE=1 build, #412, #563), plain_text vars, and
  the secrets WP_SALT and SPIKE_TOKEN (secret_text), TURNSTILE_SECRET when Turnstile is
  wired (#340), and SNAPSHOT_TOKEN, the key of its scheduled snapshot (#533). It may ALSO bind the
  opinionated defaults wired through the provisioning descriptor table (#201): the
  Browser Rendering binding (browser), the Workers AI binding (ai), its own
  object-cache L2 namespace (kv_namespace named OC_KV), its own durable-email
  queue (queue with queue_name wp-wfp-<s>-email), its own pageview-analytics
  dataset (analytics_engine with dataset wp-wfp-<s>-analytics), and its own
  Vectorize search index (vectorize with index_name wp-wfp-<s>-search). A kind a site (#1319) may also bind its
  own Hyperdrive config (hyperdrive named HYPERDRIVE, the id of the config named wp-wfp-<s>), and its OC_KV must
  then be its own namespace (the id of the namespace titled wp-wfp-<s>-oc). A site may be given as <site>=<id> (32 hex):
  the id its workspace records, or the config it adopted from deploy/onboard (#1786, #1721), which is not named
  wp-wfp-<s>. Then that id, and only that id, is the site's own config: no name lookup, and the config named
  wp-wfp-<s> no longer passes if it differs. There must be exactly ONE hyperdrive binding, named HYPERDRIVE. Any other binding type (D1, a service, a dispatch
  namespace, a foreign queue or KV namespace, ...) fails.
- the dispatcher wp-<s> (GET .../workers/scripts/wp-<s>/settings) may bind
  only: the site map (kv_namespace SITES, id KV_ID) and the namespace
  (dispatch_namespace, namespace NAMESPACE, outbound only to
  wp-wfp-outbound). A site's copy also binds its scheduled snapshot (#533, lib.sh
  render_site_dispatcher), and only that: plain_text SNAPSHOT_SCRIPT naming its OWN user
  Worker (site-<s>), plain_text SNAPSHOT_TIMEOUT_MS (digits), and the secret SNAPSHOT_TOKEN. A throwaway's
  dispatcher may also bind plain_text DISPATCH_PERF_LOG = "on" (#605, lib.sh dispatch_perf_log_var), and only "on".
A script whose bindings cannot be read fails: an unread script is not a pass.

Environment: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, NAMESPACE, KV_ID;
WFP_API overrides the API base (tests). Prints JSON (binding names and
types only, never a value) and exits 1 on any violation.
"""
import datetime, json, os, re, sys, urllib.error, urllib.request

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "lib"))
import cf_retry  # noqa: E402  (#2078: one retrying way to call the Cloudflare API)

ENV = os.environ
PURGE_BUDGET_SCRIPT = "pf-purge-budget"  # #699 part B: deploy/purge-budget, one per account
USER_OK = {"hyperdrive", "r2_bucket", "durable_object_namespace", "images", "assets", "send_email", "plain_text", "secret_text", "browser", "ai", "kv_namespace", "queue", "analytics_engine", "vectorize"}
# TURNSTILE_SECRET: the site's own Turnstile secret, set only when the run has it (#340).
SECRETS_OK = {"WP_SALT", "SPIKE_TOKEN", "TURNSTILE_SECRET", "SNAPSHOT_TOKEN", "INVOICE_TOKEN"}  # SNAPSHOT_TOKEN: #533; INVOICE_TOKEN: #765 (PDF_INVOICE=on)


def api(path):
    base = ENV.get("WFP_API") or "https://api.cloudflare.com/client/v4/accounts/" + ENV["CLOUDFLARE_ACCOUNT_ID"]
    req = urllib.request.Request(base + path, headers={"Authorization": "Bearer " + ENV["CLOUDFLARE_API_TOKEN"], "User-Agent": "wp-on-cf-wfp-bindings"})
    try:
        r = cf_retry.urlopen(req, timeout=60)
        return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        return e.code, None
    except (OSError, ValueError):
        return 0, None


def active_bindings(script):
    """#1063: (status, bindings) of an account script's ACTIVE version: the deployment with the greatest created_on (the
    API's order is not trusted), then its version at 100%. GET .../settings can answer an older version's bindings for a
    while after a deploy, so a check never reads it. bindings is None when any step can not be read, or no version is at
    100% (a split rollout is not guessed)."""
    st, d = api("/workers/scripts/%s/deployments" % script)
    deps = ((d or {}).get("result") or {}).get("deployments") if st == 200 else None
    if not isinstance(deps, list) or not deps:
        return st, None
    def when(x):
        t = re.sub(r"\.(\d+)", lambda m: "." + (m.group(1) + "000000")[:6], str(x.get("created_on")).replace("Z", "+00:00"))
        return datetime.datetime.fromisoformat(t)
    try:
        latest = max(deps, key=when)
    except ValueError:
        return st, None
    v = next((x for x in latest.get("versions") or [] if float(x.get("percentage") or 0) == 100), None)
    if not v or not v.get("version_id"):
        return st, None
    st, d = api("/workers/scripts/%s/versions/%s" % (script, v["version_id"]))
    r = ((d or {}).get("result") or {}).get("resources") if st == 200 else None
    b = (r or {}).get("bindings") if isinstance(r, dict) else None
    return st, b if isinstance(b, list) else None


def listed(d, key=None):
    r = (d or {}).get("result")
    if key and isinstance(r, dict):
        r = r.get(key)
    return r if isinstance(r, list) else None


def own_hyperdrive(s):
    """#1319: the id of the Hyperdrive config named wp-wfp-<s>, or None when there is none or a page is unread.
    #1323: every page (the list pages, 20 by default)."""
    page, pages = 1, 1
    while page <= pages:
        st, d = api("/hyperdrive/configs?per_page=100&page=%d" % page)
        if st != 200 or not d or not isinstance(d.get("result"), list):
            return None
        for c in d["result"]:
            if isinstance(c, dict) and c.get("name") == "wp-wfp-%s" % s:
                return c.get("id")
        t = (d.get("result_info") or {}).get("total_pages", 1)
        if not isinstance(t, int) or not 1 <= t <= 100:
            return None
        pages, page = t, page + 1
    return None


def own_oc_kv(s):
    """#1319: the id of the KV namespace titled wp-wfp-<s>-oc, or None."""
    for page in range(1, 51):
        st, d = api("/storage/kv/namespaces?per_page=100&page=%d" % page)
        if st != 200 or not d or not isinstance(d.get("result"), list):
            return None
        for x in d["result"]:
            if isinstance(x, dict) and x.get("title") == "wp-wfp-%s-oc" % s:
                return x.get("id")
        if len(d["result"]) < 100:
            return None
    return None


HD_ID_RE = re.compile(r"[0-9a-f]{32}")  # used with fullmatch: a trailing newline is not 32 hex (#1786)


def check_user(s, bs, recorded=None):
    """recorded (#1786): the Hyperdrive id the site's workspace records, or the id it adopted. Given, it is the ONLY
    config the site may bind (by id); not given, the config named wp-wfp-<s> is (#1319)."""
    bad = []
    hd = [b for b in bs if b.get("type") == "hyperdrive"]
    if hd:
        # A kind a site: its one Hyperdrive config, and its own object cache namespace, both by id.
        want = recorded if recorded else own_hyperdrive(s)
        if len(hd) > 1:
            bad.append("site-%s binds %d Hyperdrive configs, not exactly one" % (s, len(hd)))
        for b in hd:
            if b.get("name") != "HYPERDRIVE" or not want or b.get("id") != want:
                bad.append("site-%s binds the Hyperdrive config %s as %s, not its own %s" % (s, b.get("id"), b.get("name"), "recorded config" if recorded else "wp-wfp-" + s))
        kv = [b for b in bs if b.get("type") == "kv_namespace"]
        if kv:
            wkv = own_oc_kv(s)
            for b in kv:
                if not wkv or b.get("namespace_id") != wkv:
                    bad.append("site-%s binds the kv_namespace %s, not its own wp-wfp-%s-oc" % (s, b.get("namespace_id"), s))
    for b in bs:
        t, n = b.get("type"), b.get("name")
        if t not in USER_OK:
            bad.append("%s binds %s %s: not allowed for a site" % ("site-" + s, t, n))
        elif t == "assets" and n != "ASSETS":
            bad.append("site-%s binds assets as %s, not ASSETS" % (s, n))
        elif t == "r2_bucket" and b.get("bucket_name") != "wp-wfp-%s-media" % s:
            bad.append("site-%s binds the bucket %s, not its own" % (s, b.get("bucket_name")))
        elif t == "durable_object_namespace" and not (
            (b.get("class_name") == "PhpRuntime" and b.get("script_name") in (None, "", "site-" + s))
            # #699 part B: the account's purge budget, exactly this binding and no other class of that script.
            or (n == "PURGE_BUDGET" and b.get("class_name") == "PurgeBudget" and b.get("script_name") == PURGE_BUDGET_SCRIPT)):
            bad.append("site-%s binds the object class %s of script %s, not its own" % (s, b.get("class_name"), b.get("script_name")))
        elif t == "secret_text" and n not in SECRETS_OK:
            bad.append("site-%s has an unexpected secret %s" % (s, n))
        elif t == "queue" and b.get("queue_name") != "wp-wfp-%s-email" % s:
            bad.append("site-%s binds the queue %s, not its own" % (s, b.get("queue_name")))
        elif t == "kv_namespace" and n != "OC_KV":
            bad.append("site-%s binds a kv_namespace named %s, not its own OC_KV L2" % (s, n))
        elif t == "analytics_engine" and b.get("dataset") != "wp-wfp-%s-analytics" % s:
            bad.append("site-%s binds the analytics dataset %s, not its own" % (s, b.get("dataset")))
        elif t == "vectorize" and b.get("index_name") != "wp-wfp-%s-search" % s:
            bad.append("site-%s binds the vectorize index %s, not its own" % (s, b.get("index_name")))
    return bad


def check_dispatcher(s, bs):
    bad = []
    for b in bs:
        t, n = b.get("type"), b.get("name")
        if t == "kv_namespace":
            if n != "SITES" or b.get("namespace_id") != ENV["KV_ID"]:
                bad.append("wp-%s binds the KV namespace %s as %s, not the site map" % (s, b.get("namespace_id"), n))
        elif t == "dispatch_namespace":
            out = (b.get("outbound") or {}).get("worker") or {}
            if b.get("namespace") != ENV["NAMESPACE"]:
                bad.append("wp-%s binds the dispatch namespace %s" % (s, b.get("namespace")))
            elif b.get("outbound") and out.get("service") != ENV.get("OUTBOUND", "wp-wfp-outbound"):
                bad.append("wp-%s sends its outbound to %s" % (s, out.get("service")))
        # #533: the scheduled snapshot of THIS site, and nothing wider.
        elif t == "plain_text" and n == "SNAPSHOT_SCRIPT":
            if b.get("text") != "site-" + s:
                bad.append("wp-%s binds SNAPSHOT_SCRIPT to %s, not its own site-%s" % (s, b.get("text"), s))
        elif t == "plain_text" and n == "SNAPSHOT_TIMEOUT_MS":
            if not str(b.get("text", "")).isdigit():
                bad.append("wp-%s binds SNAPSHOT_TIMEOUT_MS to a value that is not a number" % s)
        elif t == "secret_text" and n == "SNAPSHOT_TOKEN":
            pass
        # #605: the throwaway-only measurement flag (lib.sh dispatch_perf_log_var renders it, refused for a live site).
        elif t == "plain_text" and n == "DISPATCH_PERF_LOG":
            if b.get("text") != "on":
                bad.append("wp-%s binds DISPATCH_PERF_LOG to a value that is not on" % s)
        else:
            bad.append("wp-%s binds %s %s: not allowed for a dispatcher" % (s, t, n))
    return bad


def main(args):
    out, bad = {"sites": {}}, []
    ids = {}
    for a in args:
        s, _, hid = a.partition("=")
        if "=" in a and not HD_ID_RE.fullmatch(hid):
            sys.exit("bindings.py: %s: the Hyperdrive id after = must be 32 lower-case hex" % s)
        if hid:
            ids.setdefault(hid, []).append(s)
        rec = {}
        st, d = api("/workers/dispatch/namespaces/%s/scripts/site-%s/bindings" % (ENV["NAMESPACE"], s))
        ub = listed(d)
        if st != 200 or ub is None:
            bad.append("site-%s: its bindings cannot be read (HTTP %s)" % (s, st))
        else:
            rec["user"] = sorted("%s %s" % (b.get("type"), b.get("name")) for b in ub)
            bad += check_user(s, ub, hid or None)
        st, db = active_bindings("wp-%s" % s)
        if st != 200 or db is None:
            bad.append("wp-%s: its bindings cannot be read (HTTP %s)" % (s, st))
        else:
            rec["dispatcher"] = sorted("%s %s" % (b.get("type"), b.get("name")) for b in db)
            bad += check_dispatcher(s, db)
        out["sites"][s] = rec
    # #1786: a recorded id belongs to ONE site. Under the name rule two sites could not share a config; under the id
    # rule "its own" is what the caller passes, so one id for two sites in one run fails both (two sites, one login, #35).
    for hid, owners in sorted(ids.items()):
        if len(set(owners)) > 1:
            for o in sorted(set(owners)):
                bad.append("site-%s: its recorded Hyperdrive config %s is also recorded for %s; a config belongs to one site" % (o, hid, ", ".join(x for x in sorted(set(owners)) if x != o)))
    out["failed"] = bad
    print(json.dumps(out, indent=1))
    return 1 if bad else 0


if __name__ == "__main__":
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    sys.exit(main(sys.argv[1:]))
