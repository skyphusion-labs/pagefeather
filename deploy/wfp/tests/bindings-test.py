#!/usr/bin/env python3
"""Test of deploy/wfp/bindings.py (issue #35, slice 4) against a stand-in API.

  python3 deploy/wfp/tests/bindings-test.py [another bindings.py]

A correct site passes. Each single misbinding fails and is named: another
site's bucket, another script's object class, a FOREIGN KV namespace or queue
on a site, an extra secret, the dispatcher's KV namespace, its outbound target,
an R2 binding on a dispatcher. The opinionated defaults a site MAY bind (its own
OC_KV, its own wp-wfp-<s>-email queue, its ASSETS on a split build (#412), the Browser Rendering binding, the
Workers AI binding, its own wp-wfp-<s>-analytics dataset, its own Vectorize
search index) pass.
Bindings that cannot be read fail. No binding value appears in the output.
Exit 0 when every case gives what it must.
"""
import copy, http.server, json, os, subprocess, sys, threading

HERE = os.path.dirname(os.path.abspath(__file__))
PROG = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "..", "bindings.py")
GOOD_USER = [
    {"type": "r2_bucket", "name": "MEDIA", "bucket_name": "wp-wfp-one-media"},
    {"type": "durable_object_namespace", "name": "PHP_RUNTIME", "class_name": "PhpRuntime"},
    {"type": "images", "name": "IMAGES"},
    {"type": "plain_text", "name": "SITE_ORIGIN", "text": "https://wp-one.sub.workers.dev"},
    {"type": "plain_text", "name": "PLANTED", "text": "plain-value-not-to-print"},
    {"type": "secret_text", "name": "WP_SALT"},
    {"type": "secret_text", "name": "SPIKE_TOKEN"},
]
GOOD_DISP = [
    {"type": "kv_namespace", "name": "SITES", "namespace_id": "kv1"},
    {"type": "dispatch_namespace", "name": "DISPATCHER", "namespace": "wp-wfp"},
    {"type": "dispatch_namespace", "name": "DISPATCHER_OUT", "namespace": "wp-wfp", "outbound": {"worker": {"service": "wp-wfp-outbound"}, "params": [{"name": "SITE"}]}},
]
state = {}
OWN_HD, ADOPT_HD, OTHER_HD = "a" * 32, "b" * 32, "c" * 32


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_GET(self):
        p = self.path
        code, body = 404, {"success": False}
        if p == "/workers/dispatch/namespaces/wp-wfp/scripts/site-one/bindings" and state.get("user") is not None:
            code, body = 200, {"success": True, "result": state["user"]}
        # #1063: the dispatcher's bindings come from its ACTIVE version, never /settings. The deployments answer lists the
        # OLDEST first (state "old" holds an older version's bindings), so a reader that takes [0] reads the stale ones.
        elif p == "/workers/scripts/wp-one/deployments" and state.get("disp") is not None:
            code, body = 200, {"success": True, "result": {"deployments": state.get("deps") or [
                {"created_on": "2026-11-20T19:44:07.92125Z", "versions": [{"version_id": "OLD", "percentage": 100}]},
                {"created_on": "2026-11-20T19:56:59.786013Z", "versions": [{"version_id": "NEW", "percentage": 100}]}]}}
        elif p == "/workers/scripts/wp-one/versions/NEW" and state.get("disp") is not None:
            code, body = 200, {"success": True, "result": {"resources": {"bindings": state["disp"]}}}
        elif p == "/workers/scripts/wp-one/versions/OLD" and state.get("disp") is not None:
            code, body = 200, {"success": True, "result": {"resources": {"bindings": []}}}
        elif p.startswith("/hyperdrive/configs"):
            code, body = 200, {"success": True, "result": [
                {"id": OWN_HD, "name": "wp-wfp-one"}, {"id": ADOPT_HD, "name": "onboard-pfpsi"}, {"id": OTHER_HD, "name": "wp-wfp-two"}],
                "result_info": {"total_pages": 1}}
        elif p == "/workers/scripts/wp-one/settings":
            code, body = 200, {"success": True, "result": {"bindings": []}}  # stale on purpose: the reader must never use it
        b = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)


srv = http.server.HTTPServer(("127.0.0.1", 0), H)
threading.Thread(target=srv.serve_forever, daemon=True).start()
env = dict(os.environ, WFP_API="http://127.0.0.1:%d" % srv.server_port, CLOUDFLARE_API_TOKEN="t", CLOUDFLARE_ACCOUNT_ID="acc", NAMESPACE="wp-wfp", KV_ID="kv1")


def run(user, disp, *args):
    state["user"], state["disp"] = user, disp
    r = subprocess.run([sys.executable, "-I", PROG, *(args or ("one",))], capture_output=True, text=True, env=env)
    return r.returncode, r.stdout + r.stderr


def mod(lst, i, **kw):
    x = copy.deepcopy(lst)
    if i is None:
        x.append(kw)
    else:
        x[i].update(kw)
    return x


fails = 0
cases = [
    ("a correct site and dispatcher", GOOD_USER, GOOD_DISP, 0, None),
    # #412: lib.sh renders no assets binding with OPCACHE_SPLIT off (GOOD_USER), and ASSETS with it on.
    ("OPCACHE_SPLIT=1: the site binds its ASSETS is allowed", mod(GOOD_USER, None, type="assets", name="ASSETS"), GOOD_DISP, 0, None),
    ("the site binds assets under another name", mod(GOOD_USER, None, type="assets", name="STATIC"), GOOD_DISP, 1, "not ASSETS"),
    ("the site binds another site's bucket", mod(GOOD_USER, 0, bucket_name="wp-wfp-two-media"), GOOD_DISP, 1, "not its own"),
    ("the site binds another script's object class", mod(GOOD_USER, 1, script_name="site-two"), GOOD_DISP, 1, "not its own"),
    # #699 part B: the account purge budget, EXACTLY: PURGE_BUDGET, class PurgeBudget, script pf-purge-budget.
    ("the site binds the account purge budget (PURGE_BUDGET, PurgeBudget, pf-purge-budget) is allowed", mod(GOOD_USER, None, type="durable_object_namespace", name="PURGE_BUDGET", class_name="PurgeBudget", script_name="pf-purge-budget"), GOOD_DISP, 0, None),
    ("the purge budget under another name", mod(GOOD_USER, None, type="durable_object_namespace", name="BUDGET", class_name="PurgeBudget", script_name="pf-purge-budget"), GOOD_DISP, 1, "not its own"),
    ("the purge budget class of another script", mod(GOOD_USER, None, type="durable_object_namespace", name="PURGE_BUDGET", class_name="PurgeBudget", script_name="site-two"), GOOD_DISP, 1, "not its own"),
    ("the purge budget with no script_name (a class of its own)", mod(GOOD_USER, None, type="durable_object_namespace", name="PURGE_BUDGET", class_name="PurgeBudget"), GOOD_DISP, 1, "not its own"),
    ("another class of pf-purge-budget", mod(GOOD_USER, None, type="durable_object_namespace", name="PURGE_BUDGET", class_name="Other", script_name="pf-purge-budget"), GOOD_DISP, 1, "not its own"),
    ("PhpRuntime of pf-purge-budget", mod(GOOD_USER, None, type="durable_object_namespace", name="PHP_RUNTIME2", class_name="PhpRuntime", script_name="pf-purge-budget"), GOOD_DISP, 1, "not its own"),
    ("the site binds a FOREIGN KV namespace (SITES, not its own OC_KV)", mod(GOOD_USER, None, type="kv_namespace", name="SITES", namespace_id="kv1"), GOOD_DISP, 1, "not its own OC_KV L2"),
    ("the site binds its OWN object-cache L2 (kv_namespace OC_KV) is allowed", mod(GOOD_USER, None, type="kv_namespace", name="OC_KV", namespace_id="ockv1"), GOOD_DISP, 0, None),
    ("the site binds its OWN durable-email queue (wp-wfp-one-email) is allowed", mod(GOOD_USER, None, type="queue", name="EMAIL_QUEUE", queue_name="wp-wfp-one-email"), GOOD_DISP, 0, None),
    ("the site binds a FOREIGN queue (wp-wfp-two-email)", mod(GOOD_USER, None, type="queue", name="EMAIL_QUEUE", queue_name="wp-wfp-two-email"), GOOD_DISP, 1, "not its own"),
    ("the site binds the Browser Rendering binding (browser) is allowed", mod(GOOD_USER, None, type="browser", name="BROWSER"), GOOD_DISP, 0, None),
    ("the site binds the Workers AI binding (ai) is allowed", mod(GOOD_USER, None, type="ai", name="AI"), GOOD_DISP, 0, None),
    ("the site binds its OWN analytics dataset (wp-wfp-one-analytics) is allowed", mod(GOOD_USER, None, type="analytics_engine", name="ANALYTICS", dataset="wp-wfp-one-analytics"), GOOD_DISP, 0, None),
    ("the site binds a FOREIGN analytics dataset (wp-wfp-two-analytics)", mod(GOOD_USER, None, type="analytics_engine", name="ANALYTICS", dataset="wp-wfp-two-analytics"), GOOD_DISP, 1, "not its own"),
    ("the site binds its OWN Vectorize search index (wp-wfp-one-search) is allowed", mod(GOOD_USER, None, type="vectorize", name="SEARCH_INDEX", index_name="wp-wfp-one-search"), GOOD_DISP, 0, None),
    ("the site binds a FOREIGN Vectorize index (wp-wfp-two-search)", mod(GOOD_USER, None, type="vectorize", name="SEARCH_INDEX", index_name="wp-wfp-two-search"), GOOD_DISP, 1, "not its own"),
    ("the site has an extra secret", mod(GOOD_USER, None, type="secret_text", name="CLOUDFLARE_API_TOKEN"), GOOD_DISP, 1, "unexpected secret"),
    ("the site's own Turnstile secret (TURNSTILE_SECRET, #340) is allowed", mod(GOOD_USER, None, type="secret_text", name="TURNSTILE_SECRET"), GOOD_DISP, 0, None),
    ("the site binds the dispatch namespace", mod(GOOD_USER, None, type="dispatch_namespace", name="NS", namespace="wp-wfp"), GOOD_DISP, 1, "not allowed for a site"),
    ("the dispatcher binds another KV namespace", GOOD_USER, mod(GOOD_DISP, 0, namespace_id="kv9"), 1, "not the site map"),
    ("the dispatcher's outbound goes elsewhere", GOOD_USER, mod(GOOD_DISP, 2, outbound={"worker": {"service": "other"}}), 1, "outbound to other"),
    ("the dispatcher binds another namespace", GOOD_USER, mod(GOOD_DISP, 1, namespace="vhc-x"), 1, "dispatch namespace vhc-x"),
    ("the dispatcher binds a bucket", GOOD_USER, mod(GOOD_DISP, None, type="r2_bucket", name="MEDIA", bucket_name="wp-wfp-one-media"), 1, "not allowed for a dispatcher"),
    ("the site's bindings cannot be read", None, GOOD_DISP, 1, "cannot be read"),
    ("the dispatcher's bindings cannot be read", GOOD_USER, None, 1, "cannot be read"),
]
def hd(id, name="HYPERDRIVE"):
    return GOOD_USER + [{"type": "hyperdrive", "name": name, "id": id}]


# #1786: the config a site adopted from deploy/onboard is not named wp-wfp-<site>. The id its workspace records (or the
# adopted id site passes in, "one=<id>") is its one config, by id. Nothing else is, and no name lookup stands in for it.
H = "one=" + ADOPT_HD
cases += [
    ("kind a, no recorded id: the config named wp-wfp-one is allowed", hd(OWN_HD), GOOD_DISP, 0, None, "one"),
    ("kind a, no recorded id: the adopted (onboard-named) config fails, as before", hd(ADOPT_HD), GOOD_DISP, 1, "not its own wp-wfp-one", "one"),
    ("#1786 adopted: the recorded id binds as HYPERDRIVE is allowed", hd(ADOPT_HD), GOOD_DISP, 0, None, H),
    ("#1786 adopted: ANOTHER site's config (wp-wfp-two) fails", hd(OTHER_HD), GOOD_DISP, 1, "not its own recorded config", H),
    ("#1786 adopted: another site's config fails when it is the recorded one's neighbour (wp-wfp-two, no id)", hd(OTHER_HD), GOOD_DISP, 1, "not its own wp-wfp-one", "one"),
    ("#1786 adopted: the wp-wfp-one config fails when the record names another (the record decides, by id)", hd(OWN_HD), GOOD_DISP, 1, "not its own recorded config", H),
    ("#1786 adopted: the recorded id under another binding name fails", hd(ADOPT_HD, "DB"), GOOD_DISP, 1, "as DB", H),
    ("#1786 adopted: two Hyperdrive bindings fail even when both are the recorded id", hd(ADOPT_HD) + [{"type": "hyperdrive", "name": "HYPERDRIVE", "id": ADOPT_HD}], GOOD_DISP, 1, "not exactly one", H),
    ("#1786 adopted: the recorded id plus a second (another site's) config fails", hd(ADOPT_HD) + [{"type": "hyperdrive", "name": "HD2", "id": OTHER_HD}], GOOD_DISP, 1, "not exactly one", H),
    ("#1786 adopted: an id that is not 32 hex is refused before any check", hd(ADOPT_HD), GOOD_DISP, 1, "32 lower-case hex", "one=../../x"),
    # F1 (ernst): one recorded id for two sites in one run (up.sh) fails both, by name, whatever else they bind.
    ("#1786 one id for two sites in one run fails both (one=B two=B)", hd(ADOPT_HD), GOOD_DISP, 1, "a config belongs to one site", "one=" + ADOPT_HD, "two=" + ADOPT_HD),
    ("#1786 two sites with two different ids: no duplicate finding", hd(ADOPT_HD), GOOD_DISP, 1, "site-two: its bindings cannot be read", "one=" + ADOPT_HD, "two=" + OTHER_HD),
    # F3 (ernst): a trailing newline is not 32 hex (fullmatch, not match with $).
    ("#1786 an id with a trailing newline is refused before any check", hd(ADOPT_HD), GOOD_DISP, 1, "32 lower-case hex", "one=" + ADOPT_HD + "\n"),
    ("#1786 adopted: a site with no Hyperdrive binding passes with a recorded id (a kind b site)", GOOD_USER, GOOD_DISP, 0, None, H),
]
for case in cases:
    name, u, d, want_rc, want_text = case[:5]
    rc, out = run(u, d, *case[5:])
    ok = rc == want_rc and (want_text is None or want_text in out) and "plain-value-not-to-print" not in out
    print(("PASS " if ok else "FAIL ") + name + ("" if ok else " (exit %s; output %s)" % (rc, out[-300:].replace("\n", " "))))
    fails += 0 if ok else 1
# #1063: a split rollout (no version at 100%) is not guessed: the dispatcher's bindings "cannot be read".
state["deps"] = [{"created_on": "2026-11-20T19:56:59Z", "versions": [{"version_id": "NEW", "percentage": 60}, {"version_id": "OLD", "percentage": 40}]}]
rc, out = run(GOOD_USER, GOOD_DISP); state["deps"] = None
if rc == 1 and "cannot be read" in out:
    print("PASS #1063 a split rollout of the dispatcher reads as cannot be read")
else:
    print("FAIL #1063 a split rollout of the dispatcher reads as cannot be read (exit %s)" % rc); fails += 1
print("%d failing case(s)" % fails)
sys.exit(1 if fails else 0)
