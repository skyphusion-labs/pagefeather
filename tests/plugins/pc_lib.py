#!/usr/bin/env python3
"""Sprint pc1202 harness, pure logic (#1649 item 2; TM-PC1202). No network here: pc_run.py does the requests,
pc_test.py proves every rule below offline.

  classify()        verdict (works / degraded / breaks) and cause class, by the epic's rule order
  header_for()      the ONE place x-spike-token is added, and only for a /_ operator path (MUST 4)
  admin_identity()  a random admin password and an admin email that reaches no person (MUST 6)
  Resources         a list written as each thing is made (MUST 12)
  Row, controls_ok  fixed columns only; no row is published unless both controls are right (item 2)
  publish_files()   allowlist, mask by value, canary scan before anything leaves (MUST 11)
"""
import json, os, re, secrets, sys, time, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "conformance"))
import redact as R  # noqa: E402  (mask by value, the text allowlist; one copy, not a second implementation)

TIERS = ("b-dosql", "a")
# The cause classes, in the epic's rule order. not classified is the last, and only when no evidence exists.
CAUSES = ("sql", "ext", "fs", "loopback", "cron", "memory", "outbound", "ours-other", "plugin", "not classified")
# The site's own events a plugin window is read for (protocol step 4). Names are the `m` key of each log line
# (NOT @event); sql-refused is the event behind the x-sql-refused answer header.
OUR_EVENTS = ("php-fatal", "statement-failure", "write-loss", "isolate-reset", "sql-refused", "isolate-reset-retry",
              "self-fetch", "cron", "socket")
# self-fetch and cron are normal traffic in most windows: they count as evidence only when they failed (below).
EXT_RE = re.compile(r"""(?ix)(Class\s+["']?\\?(Imagick|ZipArchive|Collator|Normalizer|IntlDateFormatter|SoapClient|GMP|NumberFormatter)\b
    |Call\s+to\s+undefined\s+function\s+\\?(imagick\w*|imagecreate\w*|imagejpeg|mb_\w+|iconv\w*|gmp_\w+|curl_\w+|simplexml\w*|bcadd|bcmul|ldap_\w+|ftp_\w+|exif_\w+)
    |extension\s+is\s+(not\s+loaded|required|missing)|requires\s+the\s+PHP\s+extension)""")
FS_RE = re.compile(r"(?i)(failed to open stream|permission denied|read-only file system|unable to create directory|mkdir\(\)|"
                   r"could not (?:create|write|copy)|is not writable|file_put_contents\(|unable to write|rename\(\))")
LOOP_RE = re.compile(r"(?i)(loopback|wp-cron\.php|spawn_cron|admin-ajax\.php.*(?:timed out|cURL error|http_request_failed))")
MEM_RE = re.compile(r"(?i)(allowed memory size|exceeded its memory limit|out of memory)")
OUT_RE = re.compile(r"(?i)(http_request_failed|cURL error \d+|not in the (?:allow|permitted)|allow ?list|blocked.{0,20}(?:host|request)|"
                    r"HTTP_ALLOW_HOSTS|could not resolve host|a valid url was not provided)")


def _msg(e):
    return " ".join(str(e.get(k) or "") for k in ("msg", "message", "error"))


def event_cause(e, tier):
    """One cause class for one event, or None when this event says nothing about a cause by itself."""
    m = e.get("m") or e.get("@event")
    text = _msg(e)
    if m in ("sql-refused", "statement-failure") and tier == "b-dosql":
        return "sql"
    if EXT_RE.search(text):
        return "ext"
    if FS_RE.search(text):
        return "fs"
    if m == "self-fetch" and e.get("outcome") in ("refused", "cache-error", "error", "failed") or LOOP_RE.search(text):
        return "loopback"
    if m == "cron" and (e.get("error") or e.get("failed") or e.get("outcome") in ("failed", "error", "late", "skipped")):
        return "cron"
    if m in ("isolate-reset", "isolate-reset-retry") or MEM_RE.search(text):
        return "memory"
    if m == "socket" or OUT_RE.search(text):
        return "outbound"
    return None


def evidence(events):
    """The events that are evidence of a failure: ours, and not the routine kind (a self-fetch that worked, a cron tick)."""
    out = []
    for e in events:
        m = e.get("m") or e.get("@event")
        if m not in OUR_EVENTS:
            continue
        if m in ("self-fetch", "cron") and event_cause(e, "a") is None:
            continue
        out.append(e)
    return out


def classify(tier, steps, events, stock_fails=None):
    """steps: {"activate","dashboard","settings","front","feature","deactivate","after"} each "ok" | "fail" | "not-run".
    Verdict:  breaks   activation failed, the site fatals or stops answering, a php-fatal is in the window, or the site
                       does not answer as before after deactivation;
              degraded the site answers but a check failed or an engine event is in the window;
              works    every check that ran passed and the window has no evidence event.
    A feature that was not run is reported as such (steps), never counted as passed or failed.
    Cause: the first class of CAUSES, in order, that any evidence event gives. With evidence that fits no class,
    ours-other. `plugin` is for a failure proved on stock WordPress with the same version: stock_fails=True is that
    proof (the harness cannot make it on a throwaway); it applies only when no class above it matched. With no
    evidence event at all the cause is `not classified`: never a guess."""
    assert tier in TIERS, tier
    hard = (steps.get("activate") == "fail" or steps.get("front") == "fail" or steps.get("dashboard") == "fail"
            or steps.get("after") == "fail")
    ev = evidence(events)
    fatal = any((e.get("m") or e.get("@event")) == "php-fatal" for e in ev)
    soft = any(steps.get(k) == "fail" for k in ("settings", "feature", "deactivate"))
    if hard or fatal:
        verdict = "breaks"
    elif soft or ev:
        verdict = "degraded"
    else:
        verdict = "works"
    if verdict == "works":
        return {"verdict": verdict, "cause": None}
    classes = {event_cause(e, tier) for e in ev} - {None}
    for c in CAUSES[:7]:
        if c in classes:
            return {"verdict": verdict, "cause": c}
    if ev:
        return {"verdict": verdict, "cause": "ours-other"}
    if stock_fails is True:
        return {"verdict": verdict, "cause": "plugin"}
    return {"verdict": verdict, "cause": "not classified"}


# ---- MUST 4: the operator token goes to /_ paths only ------------------------------------------------------------
_OP_PATH = re.compile(r"^/_[A-Za-z0-9_-]+(/[A-Za-z0-9_.-]*)*$")


def header_for(path, token):
    """The request headers for path. The operator token is added here and nowhere else, and only when the path (query
    cut off) is a /_ operator path. Every wp-admin, front and REST request gets no token (T1: PHP would hand it to every
    active plugin). A path that only looks like an operator path (//_x, /x/../_x, /_x/../y) gets none."""
    p = urllib.parse.urlsplit(path).path
    if token and _OP_PATH.match(p) and ".." not in p:
        return {"x-spike-token": token}
    return {}


# ---- MUST 6: admin identity ---------------------------------------------------------------------------------------
def admin_identity(site):
    """(password, email). The password is random per site and exists nowhere else. The email is on the reserved .invalid
    top-level domain (RFC 2606), so it reaches no person. The run record names the SOURCE, never the value."""
    pw = secrets.token_urlsafe(24)
    return pw, "pc1202-" + re.sub(r"[^a-z0-9]", "", site.lower())[:24] + "@pc1202.invalid"


IDENTITY_SOURCE = "harness-random (secrets.token_urlsafe), per site, set once at install"


# ---- MUST 12: resources list --------------------------------------------------------------------------------------
class Resources:
    """Append one JSON line per thing created, flushed and synced at once, so teardown reads this file and not a memory.
    Names and ids only. A value that looks like a credential is refused."""
    BAD = re.compile(r"(?i)(token|secret|password)[\"']?\s*[:=]")

    def __init__(self, path):
        self.path = path

    def add(self, kind, name, **detail):
        line = json.dumps({"ts": int(time.time()), "kind": kind, "name": name, **detail}, sort_keys=True)
        if self.BAD.search(line):
            raise ValueError("a resources line must name the thing, never hold a credential")
        with open(self.path, "a") as f:
            f.write(line + "\n")
            f.flush()
            os.fsync(f.fileno())

    def read(self):
        if not os.path.exists(self.path):
            return []
        return [json.loads(l) for l in open(self.path) if l.strip()]


# ---- rows ---------------------------------------------------------------------------------------------------------
ROW_COLUMNS = ("slug", "version", "group", "tier", "build_id", "date", "verdict", "cause", "events", "steps", "call_ids",
               "our_code")


def make_row(plugin, tier, build_id, date, steps, events, stock_fails=None):
    """One row. Fixed columns, no free text from an event (T10 control 1): event NAMES with counts, and the file:line of a
    php-fatal as our code site. call_ids tell an engine event from a forged one (T4)."""
    v = classify(tier, steps, events, stock_fails)
    names = {}
    calls, sites = [], []
    for e in events:
        n = str(e.get("m") or e.get("@event") or "?")
        names[n] = names.get(n, 0) + 1
        c = e.get("call")
        if isinstance(c, str) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,64}", c) and c not in calls:
            calls.append(c)
        f, ln = e.get("file"), e.get("line")
        if n == "php-fatal" and isinstance(f, str) and re.fullmatch(r"[A-Za-z0-9_./-]{1,160}", f) and isinstance(ln, int):
            sites.append("%s:%d" % (f, ln))
    return {"slug": plugin["slug"], "version": plugin["version"], "group": plugin.get("group", "?"), "tier": tier,
            "build_id": build_id, "date": date, "verdict": v["verdict"], "cause": v["cause"], "events": names,
            "steps": dict(steps), "call_ids": calls[:20], "our_code": sites[:5]}


def controls_ok(rows, expected):
    """Item 2: Classic Editor must be `works`; the fixture must match expected[tier] (verdict and cause). Returns
    (ok, [reasons]). No row is published unless ok. A missing control row is a failure, not a pass."""
    why = []
    for tier in sorted({r["tier"] for r in rows}):
        by = {r["slug"]: r for r in rows if r["tier"] == tier}
        ce, fx = by.get("classic-editor"), by.get("pc-known-bad")
        if ce is None or ce["verdict"] != "works":
            why.append("%s: classic-editor is %s, want works" % (tier, ce["verdict"] if ce else "missing"))
        want = expected.get(tier)
        if fx is None or want is None or (fx["verdict"], fx["cause"]) != (want["verdict"], want["cause"]):
            why.append("%s: pc-known-bad is %s, want %s" % (tier, (fx["verdict"], fx["cause"]) if fx else "missing", want))
    return (not why), why


# ---- MUST 11: output allowlist, value mask, canary scan -----------------------------------------------------------
ALLOW_EXT = (".json", ".jsonl", ".log", ".txt")  # text only; screenshots, traces, HAR and video never leave (T10 control 4)
CANARY_CLASSES = ("admin-password", "operator-token", "cf-deploy-token", "cf-log-token", "browser-run-token", "r2-key",
                  "vultr-key", "mysql-password")


def new_canaries():
    """One canary per credential class. The word 'canary' is in none of them, so a scan cannot match by that word."""
    return {c: "zk" + secrets.token_hex(12) for c in CANARY_CLASSES}


def scan_text(text, forms):
    """Names of the forms found in text (by value). Never returns the value itself."""
    return [i for i, f in enumerate(forms) if f and f in text]


def publish_files(src_files, out_dir, secret_values, canaries=None):
    """Copy allowlisted text files (.json .jsonl .log .txt) from src_files to out_dir, masked by value, then scan.
    The scan proves itself first: it plants one canary per class (and every secret value) in a copy of one real file
    in the same run and must find every one, or it raises. Then the files to leave must be clean. Returns the paths
    written. Raises on any refusal; nothing is left in out_dir on failure."""
    canaries = canaries or new_canaries()
    if any(v and len(v) < R.MIN_VALUE for v in secret_values):
        raise ValueError("a secret value shorter than %d characters would mask by accident or not at all" % R.MIN_VALUE)
    forms = R.all_forms([v for v in secret_values if v])
    cforms = R.all_forms(list(canaries.values()))
    for p in src_files:
        if not (p.lower().endswith(ALLOW_EXT) and not R.is_binary(p)):
            raise ValueError("not an allowlisted text file: " + os.path.basename(p))
    os.makedirs(out_dir, exist_ok=True)
    written = []
    try:
        for p in src_files:
            text = open(p, encoding="utf-8", errors="surrogateescape").read()
            text, _ = R.mask_values(text, forms)
            dst = os.path.join(out_dir, os.path.basename(p))
            with open(dst, "w", encoding="utf-8", errors="surrogateescape") as f:
                f.write(text)
            written.append(dst)
        # the scan proves itself: a planted copy must light up for every secret and every canary
        probe = "\n".join(forms + cforms + ["end"])
        need = len(forms) + len(cforms)
        if len(set(scan_text(probe, forms + cforms))) < need:
            raise RuntimeError("the scan missed a planted canary or secret: refusing to publish")
        left = []
        for p in written:
            if scan_text(open(p, encoding="utf-8", errors="surrogateescape").read(), forms + cforms):
                left.append(os.path.basename(p))
        if left:
            raise RuntimeError("a secret or canary form is still in: " + ", ".join(left))
    except Exception:
        for p in written:
            try:
                os.remove(p)
            except OSError:
                pass
        raise
    return written
