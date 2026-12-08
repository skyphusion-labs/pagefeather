#!/usr/bin/env python3
"""Sprint pc1202 harness, pure logic (#1649 item 2; TM-PC1202). No network here: pc_run.py does the requests,
pc_test.py proves every rule below offline.

  classify()        verdict (works / degraded / breaks) and cause class, by the epic's rule order
  header_for()      the ONE place x-spike-token is added, only for the tier's one exact /_ route (MUST 4); read_build_id() uses it
  admin_identity()  a random admin password and an admin email that reaches no person (MUST 6)
  Resources         a list written as each thing is made, by code and by the CLI below (MUST 12)
  make_row()        the published row: enums, a pinned version, a strict build id, counts of FIXED event names (MUST 11)
  controls_ok()     a control passes only on its EXACT expected evidence (RV-1653 B3)
  publish_rows()    validate every field, mask by value (second layer), scan independently, then write (MUST 11)

What is published is never free text. A published row holds a plugin slug and version (equal to the pin), a group, a tier,
a build id, a date, a verdict, a cause class, the feature result, and counts per fixed event name. Call ids, event text,
file names, paths and host names stay in the private evidence file in the work directory, which is never in the publish
list. The mask and the scan are a second layer: free text can never be proven free of a secret, so none is let in.
LIMIT: publish_rows is for this fixed-column row file only. It is NOT safe for issue text or any prose (T10 control 2).
LIMIT: the split-piece check needs a value of 24 characters or more (two pieces of 12); a shorter value is caught whole only.
A piece shorter than 8 letters or digits (after the spelling is undone) is not looked for.
"""
import html, json, os, re, secrets, sys, time, urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "conformance"))
import redact as R  # noqa: E402  (mask by value and the text patterns; one copy, not a second implementation)

TIERS = ("b-dosql", "a")


class ReaderError(Exception):
    """The site's event log could not be read in full (a failed call, a row limit, a short read, a reply of another shape).
    A window whose read raised this is `not classified`, never `works` (RV-1655 B1). The text is a class name only."""
# The cause classes, in the epic's rule order. not classified is the last, and only when no evidence exists.
CAUSES = ("sql", "ext", "fs", "loopback", "cron", "memory", "outbound", "ours-other", "plugin", "deploy", "not classified")
# `deploy` (S2-ONE): the bundle with this plugin did not come up (the new build was deployed, the site did not answer, the deploy rolled itself back) and the site's own
# Worker log names no memory error. A memory error in that log is `memory`, stated as an installed-set limit (#1673). Only the box job writes such a row (pc_deploy_row.py).
VERDICTS = ("works", "degraded", "breaks", "not classified")
STEP_VALUES = ("ok", "fail", "not-run")
FEATURE_VALUES = STEP_VALUES + ("ok-no-mail",)  # ok-no-mail: the form ran to the mail step and mail failed, as it must on a throwaway with no mail (RV-1655 S4)
GROUPS = ("top", "woo", "control")
# The site's own events a plugin window is read for (protocol step 4). Names are the `m` key of each log line
# (NOT @event); sql-refused is the event behind the x-sql-refused answer header.
OUR_EVENTS = ("php-fatal", "statement-failure", "write-loss", "isolate-reset", "sql-refused", "isolate-reset-retry",
              "self-fetch", "cron", "socket")
PUBLISHED_EVENT_KEYS = OUR_EVENTS + ("other",)  # any other name is counted under `other`, never by its own text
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


# ---- MUST 4: the operator token goes to ONE exact route per tier, and never in a plugin window ---------------------
# The one thing this harness asks the operator route for is the build id of the live site (RV-1653 S1, T1; #1650; ernst
# RV-CREDS-LATE Review 3). Each tier has exactly one route, answered in the Worker or its object before PHP:
#   b-dosql  /_build        (the PhpRuntime object; the id is the `build` field)
#   a        /_cron-build   (answered in the Worker; the id is the `worker` field). /_build is NEVER sent to kind a: on kind a it
#            falls through to PHP, so a tokened /_build would hand the operator token to WordPress and every active plugin.
# /_ping needs no token (it answers before the gate), so it gets none, on either tier. The tier comes from the run config
# (--tier); the harness never probes one route and then the other. A prefix rule would hand the token to PHP on any typo.
OP_ROUTES = {"b-dosql": "/_build", "a": "/_cron-build"}
BUILD_FIELD = {"b-dosql": "build", "a": "worker"}


def header_for(path, token, tier):
    """The request headers for path. The operator token is added here and nowhere else, and only when the path is EXACTLY
    the tier's one route (no query string, no trailing slash, no other case, no encoded form). Every other request gets none."""
    route = OP_ROUTES.get(tier)
    if token and route and path == route:
        return {"x-spike-token": token}
    return {}


def read_build_id(site, tier):
    """The build id of the live site, read from the tier's route with the operator token. Returns the id, or None when the
    answer is not exactly a 200 JSON object whose one field for this tier is a string of the build id form. Reads only that
    one field. A redirect is not followed (Site.req), so a 3xx is None. None means "build id not read": no row may be written."""
    route = OP_ROUTES.get(tier)
    if route is None:
        return None
    r = site.req(route, op=True)
    if r.get("code") != 200:
        return None
    try:
        j = json.loads(r["body"])
    except (ValueError, TypeError):
        return None
    v = j.get(BUILD_FIELD[tier]) if isinstance(j, dict) else None
    return v if isinstance(v, str) and BUILD_ID_RE.fullmatch(v) else None


# ---- MUST 6: admin identity ---------------------------------------------------------------------------------------
IDENTITY_SOURCE = "harness-random (secrets.token_urlsafe), per site, set once at install"


def admin_identity(site):
    """(password, email). The password is random per site and exists nowhere else. The email is on the reserved .invalid
    top-level domain (RFC 2606), so it reaches no person. The run record names the SOURCE, never the value. A password
    never starts with `-` (it would read as an option when it sits in a command argument; RV-1653 N6)."""
    pw = secrets.token_urlsafe(24)
    while pw.startswith("-"):
        pw = secrets.token_urlsafe(24)
    return pw, "pc1202-" + re.sub(r"[^a-z0-9]", "", site.lower())[:24] + "@pc1202.invalid"


def write_identity(site, values_file, env_file, record_file):
    """The install step (RV-1653 S3). Makes the identity, appends the password to the values file (the mask list), writes
    it to a 0600 env file for the runner, and writes the run record: the site, the source and email, never the value.
    login_used is false until the runner logs in once: one identity gets one login, so a second run on a site that kept an
    active plugin cannot hand the same password to that plugin."""
    pw, email = admin_identity(site)
    for path, body, mode, flag in ((values_file, pw + "\n", 0o600, "a"), (env_file, "PC_ADMIN_PASSWORD=%s\n" % pw, 0o600, "w"),
                                   (record_file, json.dumps({"site": site, "source": IDENTITY_SOURCE, "email": email, "login_used": False}, sort_keys=True) + "\n", 0o600, "w")):
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | (os.O_APPEND if flag == "a" else os.O_TRUNC), mode)
        with os.fdopen(fd, "w") as f:
            f.write(body)
    return email


# ---- MUST 12: resources list --------------------------------------------------------------------------------------
class Resources:
    """Append one JSON line per thing created, flushed and synced at once, so teardown reads this file and not a memory.
    A line is exactly kind, name and an optional short id, each in a fixed format, and none may equal or hold a known secret
    value. Written by the runner as it makes things, and by the CLI (`pc_lib.py resources add ...`) from deploy and box steps."""
    KIND = re.compile(r"[a-z0-9-]{1,24}")
    NAME = re.compile(r"[A-Za-z0-9._-]{1,63}")
    ID = re.compile(r"[A-Za-z0-9-]{1,36}")
    BAD = re.compile(r"(?i)(token|secret|password)[\"']?\s*[:=]")

    def __init__(self, path, secret_values=()):
        self.path = path
        self.secrets = [v for v in secret_values if v]

    def add(self, kind, name, id=None):
        if not (self.KIND.fullmatch(kind or "") and self.NAME.fullmatch(name or "") and (id is None or self.ID.fullmatch(id))):
            raise ValueError("a resources line is kind, name and an optional short id, in their formats")
        rec = {"ts": int(time.time()), "kind": kind, "name": name}
        if id is not None:
            rec["id"] = id
        line = json.dumps(rec, sort_keys=True)
        if self.BAD.search(line) or any(v in line or _norm(v) and _norm(v) in _norm(line) for v in self.secrets):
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
ROW_COLUMNS = ("slug", "version", "group", "tier", "build_id", "date", "verdict", "cause", "feature", "events")
# RULING BRICK and RULING NOT-OFF (#1649): a plugin that read breaks and could not be shown as off is DATA. Its row, and ONLY its row, carries `deactivate` "fail"
# alone (the site still answered: after ok) or with `site_left_broken` true (the site was shown broken with it on: after fail); only with the verdict breaks.
BRICK_COLUMNS = ("deactivate", "site_left_broken")
# runtime/build-id.sh: <12 hex sha>, then -dirty, -a, -e<8 hex>, -hot, -wpcli, -c<8 hex>, -wooprimed in that order (any subset; -hot since #1556).
# -hot is exactly the form runtime/build-id.sh:36 emits (pagefeather#1877); the shell twin is id_form_ok in pc1202-s2-job.sh.
BUILD_ID_RE = re.compile(r"[0-9a-f]{12}(-dirty)?(-a)?(-e[0-9a-f]{8})?(-hot)?(-wpcli)?(-c[0-9a-f]{8})?(-wooprimed)?")
SLUG_RE = re.compile(r"[a-z0-9][a-z0-9-]{0,63}")
VERSION_RE = re.compile(r"[0-9][0-9A-Za-z.+_-]{0,31}")
DATE_RE = re.compile(r"20[0-9]{2}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])")


def count_events(events):
    """Counts per FIXED event name; every name not in OUR_EVENTS is counted under `other`. The text of an event is dropped."""
    names = {}
    for e in events:
        n = e.get("m") or e.get("@event")
        k = n if n in OUR_EVENTS else "other"
        names[k] = names.get(k, 0) + 1
    return names


def make_row(plugin, tier, build_id, date, steps, events, stock_fails=None, reader_alive=True, listed=True):
    """One published row: enums, the pinned version and counts only. `listed` false (the build did not carry the plugin) and
    `reader_alive` false (the window held no line of the site's own log) both make the row `not classified`, never `works`;
    a failure the pages themselves showed stays as it is (breaks or degraded) with the cause `not classified`."""
    if not listed:
        v = {"verdict": "not classified", "cause": "not classified"}
    else:
        v = classify(tier, steps, events, stock_fails)
        if not reader_alive and v["verdict"] == "works":
            v = {"verdict": "not classified", "cause": "not classified"}
    return {"slug": plugin["slug"], "version": plugin["version"], "group": plugin.get("group", "?"), "tier": tier,
            "build_id": build_id, "date": date, "verdict": v["verdict"], "cause": v["cause"],
            "feature": steps.get("feature", "not-run"), "events": count_events(events)}


def validate_pins(plugins):
    """Raises ValueError unless every list line has a slug, a version and a group that the published row will accept
    (RV2-1653 N6): a bad line stops the run before the first window, not at the last step."""
    for p in plugins:
        if not (SLUG_RE.fullmatch(str(p.get("slug"))) and VERSION_RE.fullmatch(str(p.get("version"))) and p.get("group") in GROUPS):
            raise ValueError("a plugin list line does not fit the row format (slug, version, group): %s" % re.sub(r"[^A-Za-z0-9._-]", "?", str(p.get("slug")))[:40])


def validate_row(row, pins):
    """Raises ValueError unless every field of a row fits its pattern or enum, the version equals the pin, and the keys are
    exactly ROW_COLUMNS. pins: {slug: {"version", ...}}. No field is free text."""
    def bad(why):
        raise ValueError("row refused: " + why)
    if not isinstance(row, dict) or sorted(row) not in (sorted(ROW_COLUMNS), sorted(ROW_COLUMNS + ("deactivate",)), sorted(ROW_COLUMNS + BRICK_COLUMNS)):
        bad("columns")
    if "deactivate" in row and not (row["deactivate"] == "fail" and row.get("verdict") == "breaks" and row.get("site_left_broken", True) is True):
        bad("a not-off row is deactivate fail (with site_left_broken true or without it) and breaks")
    s, v = row["slug"], row["version"]
    if not (isinstance(s, str) and SLUG_RE.fullmatch(s) and s in pins):
        bad("slug is not a pinned plugin")
    if not (isinstance(v, str) and VERSION_RE.fullmatch(v) and v == pins[s]["version"]):
        bad("version is not the pin")
    for k, allowed in (("group", GROUPS), ("tier", TIERS), ("verdict", VERDICTS), ("feature", FEATURE_VALUES)):
        if row[k] not in allowed:
            bad(k)
    if row["cause"] is not None and row["cause"] not in CAUSES:
        bad("cause")
    if (row["verdict"] == "works") != (row["cause"] is None):
        bad("cause must be empty exactly when the verdict is works")
    if not (isinstance(row["build_id"], str) and BUILD_ID_RE.fullmatch(row["build_id"])):
        bad("build_id")
    if not (isinstance(row["date"], str) and DATE_RE.fullmatch(row["date"])):
        bad("date")
    ev = row["events"]
    if not isinstance(ev, dict) or any(k not in PUBLISHED_EVENT_KEYS or type(n) is not int or not 0 < n < 10 ** 6 for k, n in ev.items()):
        bad("events")


def controls_ok(results, expected, need=("classic-editor", "pc-known-bad")):
    """results: one dict per control run, {"tier","slug","row","listed","alive","events"} (events = the private full list).
    A control passes only on its EXACT expected evidence (RV-1653 B3): the plugin was read back as present in the build,
    the reader was alive in its window, and
      classic-editor  is `works`;
      pc-known-bad    has the expected verdict and cause, a php-fatal at the fixture's own file and line, and on b-dosql the
                      SQL event the fixture's statement makes. Any other event is not the evidence.
    Both tiers present in results are judged. A missing control is a failure, not a pass. Returns (ok, [reasons]).
    need (S2-ONE): the controls this run owes. A one-plugin bundle holds only the fixture, so the box run asks for ("pc-known-bad",); the fixture is always owed."""
    if "pc-known-bad" not in need or any(n not in ("classic-editor", "pc-known-bad") for n in need):
        return False, ["the control set must hold pc-known-bad and only known controls"]
    why = []
    for tier in sorted({r["tier"] for r in results}):
        by = {r["slug"]: r for r in results if r["tier"] == tier}
        ce, fx = by.get("classic-editor"), by.get("pc-known-bad")
        for name, r in (("classic-editor", ce), ("pc-known-bad", fx)):
            if name not in need:
                continue
            if r is None:
                why.append("%s: %s is missing" % (tier, name))
            elif not r.get("listed"):
                why.append("%s: %s was not read back as present in the build" % (tier, name))
            elif not r.get("alive"):
                why.append("%s: %s ran with a dead event reader" % (tier, name))
        # B2 (ernst RV7-ONE): the fixture window reads a healthy base. `after` is the dashboard and the front page with everything off; a base that is sick in a
        # steady way would otherwise read every plugin degraded or breaks and the run would still end 0.
        if fx and fx.get("listed") and (fx.get("steps") or {}).get("after") != "ok":
            why.append("%s: the base is not healthy in the pc-known-bad window (step after is %s, want ok)" % (tier, (fx.get("steps") or {}).get("after")))
        if "classic-editor" in need and ce and ce.get("listed") and ce["row"]["verdict"] != "works":
            why.append("%s: classic-editor is %s, want works" % (tier, ce["row"]["verdict"]))
        want = expected.get(tier)
        if fx and fx.get("listed"):
            got = (fx["row"]["verdict"], fx["row"]["cause"])
            if want is None or got != (want["verdict"], want["cause"]):
                why.append("%s: pc-known-bad is %s, want %s" % (tier, got, want))
            evs = fx.get("events") or []
            if not any((e.get("m") or e.get("@event")) == "php-fatal" and str(e.get("file") or "").endswith(expected["fatal_file_suffix"])
                       and e.get("line") == expected["fatal_line"] for e in evs):
                why.append("%s: pc-known-bad has no php-fatal at its own file and line" % tier)
            for group in expected["need_events"].get(tier, []):
                if not any((e.get("m") or e.get("@event")) in group for e in evs):
                    why.append("%s: pc-known-bad has none of %s" % (tier, "/".join(group)))
    if not results:
        why.append("no control ran")
    return (not why), why


# ---- MUST 11: validate, mask (second layer), independent scan ----------------------------------------------------
CANARY_CLASSES = ("admin-password", "operator-token", "cf-deploy-token", "cf-log-token", "browser-run-token", "r2-key",
                  "vultr-key", "mysql-password")
MIN_SECRET_VALUES = len(CANARY_CLASSES)  # the values file holds one value per credential class of TM-PC1202 section 6


def new_canaries():
    """One canary per credential class. The word 'canary' is in none of them, so a scan cannot match by that word."""
    return {c: "zk" + secrets.token_hex(12) for c in CANARY_CLASSES}


def _norm(s):
    """Reduce text to lower-case letters and digits after undoing URL encoding until stable (single, double), HTML
    escapes and backslash escapes. Line breaks, separators, case and the escape style stop mattering."""
    s = str(s)
    for _ in range(6):
        t = html.unescape(urllib.parse.unquote(s)).replace("\\", "")
        if t == s:
            break
        s = t
    return re.sub(r"[^a-z0-9]", "", s.lower())


WINDOW = 8


def scan_leaks(text, values):
    """Indexes of values found in text, independent of the mask. Looks, in the normalised text, for the whole value, its
    reverse, its hex, and every WINDOW-character window of the value and of its reverse (a split or cut piece of 12 or more characters, which keeps at least WINDOW letters or digits); and in the
    raw text for the encodings redact.py makes (JSON, base64 at three alignments). Never returns a value."""
    raw, nt = str(text), _norm(text)
    hit = set()
    for i, v in enumerate(values):
        if not v:
            continue
        nv = _norm(v)
        hx = v.encode("utf-8", "surrogateescape").hex()
        needles = [hx]
        if len(nv) >= R.MIN_VALUE:
            needles += [nv, nv[::-1]]
        for w in (nv, nv[::-1], hx):
            if len(w) > WINDOW:
                needles += [w[j:j + WINDOW] for j in range(len(w) - WINDOW + 1)]
        if any(n and n in nt for n in needles) or any(f in raw for f in R.encodings(v)):
            hit.add(i)
    return hit


def plant_forms(v):
    """Named spellings of one secret value a leak could use: the encodings the scan must find (T10 control 5)."""
    q = urllib.parse.quote(v, safe="")
    forms = {"raw": v, "url-upper": q, "url-lower": re.sub(r"%[0-9A-F]{2}", lambda m: m.group(0).lower(), q),
             "url-double": urllib.parse.quote(q, safe=""), "html": "".join("&#%d;" % ord(c) for c in v),
             "json": json.dumps(v).replace("/", "\\/")[1:-1], "hex-lower": v.encode().hex(), "hex-upper": v.encode().hex().upper(),
             "reversed": v[::-1]}
    h = len(v) // 2
    if len(v) >= 24 and len(_norm(v[:h])) >= WINDOW and len(_norm(v[h:])) >= WINDOW:
        forms["split-lines"] = v[:h] + "\n" + v[h:]
    if len(_norm(v[:12])) >= WINDOW:
        forms["first-12"] = v[:12]
    if len(_norm(v[-12:])) >= WINDOW:
        forms["last-12"] = v[-12:]
    return forms


def prove_scan(text, values):
    """The scan must go red for every value in every spelling, planted in a copy of the real output. Raises when it does not."""
    for i, v in enumerate(values):
        for name, f in plant_forms(v).items():
            if i not in scan_leaks(text + "\n" + f + "\n", values):
                raise RuntimeError("the scan missed a planted secret (%s): refusing to publish" % name)


def load_labelled(path):
    """`class=value` lines (the box job writes them next to the plain values file). Returns {class: [values]}. A line with no `=`
    or an empty class or value is refused: a label that cannot be read is a class that cannot be proven."""
    out = {}
    for line in open(path, encoding="utf-8", errors="surrogateescape").read().splitlines():
        if not line:
            continue
        cls, sep, v = line.partition("=")
        if not sep or not cls or not v:
            raise ValueError("a labelled line is not class=value in %s" % os.path.basename(path))
        out.setdefault(cls, []).append(v)
    return out


def check_classes(classes, labelled, vals):
    """RULING VALS-CLASSES (#1649): a caller that cannot hold all 8 classes (the box job holds 5) NAMES the classes it holds, a FIXED list.
    Refused: an empty list, a class that is not in CANARY_CLASSES, a duplicate name, a declared class with no value, a labelled class
    that was not declared (a credential held but not declared), a labelled value that is not in the values file, one value under two classes.
    Never padded: a made-up value would hide exactly what this checks."""
    classes = list(classes)
    if not classes:
        raise ValueError("the declared class list is empty")
    unknown = [c for c in classes if c not in CANARY_CLASSES]
    if unknown:
        raise ValueError("a declared class is not a credential class: %s" % ", ".join(sorted(set(unknown))))
    if len(set(classes)) != len(classes):
        raise ValueError("a credential class is declared twice")
    lab = labelled or {}
    extra = sorted(set(lab) - set(classes))
    if extra:
        raise ValueError("a credential class is held but not declared: %s" % ", ".join(extra))
    seen = {}
    for c in classes:
        cv = [v for v in lab.get(c, []) if v]
        if not cv:
            raise ValueError("the declared class %s has no value" % c)
        for v in cv:
            if v not in vals:
                raise ValueError("a value labelled %s is not in the values file" % c)
            if seen.setdefault(v, c) != c:
                raise ValueError("one value is labelled with two classes (%s and %s)" % (seen[v], c))


def classes_from_env(env):
    """(classes, labelled) from PC_VALUE_CLASSES (comma list) and PC_VALUE_CLASS_FILE (class=value lines), or (None, None) when neither is
    set (the laptop path: all 8 classes). One without the other is refused. A set but empty PC_VALUE_CLASSES is an empty list: refused later."""
    has_c, has_f = "PC_VALUE_CLASSES" in env, bool(env.get("PC_VALUE_CLASS_FILE"))
    if not has_c and not has_f:
        return None, None
    if not (has_c and has_f):
        raise ValueError("PC_VALUE_CLASSES and PC_VALUE_CLASS_FILE go together")
    classes = [c for c in env["PC_VALUE_CLASSES"].split(",") if c]
    return classes, load_labelled(env["PC_VALUE_CLASS_FILE"])


def check_values(values, required=(), classes=None, labelled=None):
    """The values file is REQUIRED and must be complete: every `required` value present, none shorter than the mask minimum, and
    either (default, the laptop path) at least one distinct value per credential class (8), or (`classes` given, the box job) the
    NAMED classes each with a labelled value (check_classes)."""
    vals = [v for v in values if v]
    if any(len(v) < R.MIN_VALUE for v in vals):
        raise ValueError("a secret value shorter than %d characters would mask by accident or not at all" % R.MIN_VALUE)
    if classes is None:
        if labelled is not None:
            raise ValueError("labelled values without a declared class list")
        if len(set(vals)) < MIN_SECRET_VALUES:
            raise ValueError("the values file holds %d distinct values, want at least %d (one per credential class)" % (len(set(vals)), MIN_SECRET_VALUES))
    else:
        check_classes(classes, labelled, set(vals))
    for r in required:
        if r and r not in vals:
            raise ValueError("a credential in use is not in the values file")
    return vals


def publish_rows(rows, pins, out_dir, secret_values, required=(), canaries=None, classes=None, labelled=None):
    """Validate every row, mask by value and by pattern (second layer), prove the scan, scan, and only then write
    out_dir/rows.jsonl. Raises on any refusal; nothing is written on failure. Returns the path."""
    vals = check_values(secret_values, required, classes, labelled) + list((canaries or new_canaries()).values())
    for r in rows:
        validate_row(r, pins)
    text = "".join(json.dumps(r, sort_keys=True) + "\n" for r in rows)
    validated = text
    text, _ = R.mask_values(text, R.all_forms(vals))
    text, _ = R.redact_text(text)
    if text != validated:  # RV2-1653 S1: a mask that changes a fixed-column row means a secret equals public data: a stop, not an edit
        raise ValueError("the mask would change a validated row (a secret value equals public data): refusing to publish")
    prove_scan(text, vals)
    if scan_leaks(text, vals):
        raise RuntimeError("a secret form is still in the rows: refusing to publish")
    os.makedirs(out_dir, exist_ok=True)
    dst = os.path.join(out_dir, "rows.jsonl")
    tmp = dst + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write(text)
    os.replace(tmp, dst)
    return dst


def main(argv):
    """CLI for the deploy and box steps (RV-1653 S3, S5):
      pc_lib.py resources <file> add <kind> <name> [id]     (PC_SECRET_VALUES_FILE, if set, is the refusal list)
      pc_lib.py identity <site> <values-file> <env-file> <record-file>"""
    if len(argv) >= 5 and argv[0] == "resources" and argv[2] == "add":
        if not os.environ.get("PC_SECRET_VALUES_FILE"):  # RV2-1653 N5: no values file, no refusal list: refuse to run, as the runner does
            print("refused: PC_SECRET_VALUES_FILE is required", file=sys.stderr)
            return 2
        vals = R.load_values(os.environ["PC_SECRET_VALUES_FILE"])
        Resources(argv[1], vals).add(argv[3], argv[4], argv[5] if len(argv) > 5 else None)
        return 0
    if len(argv) == 5 and argv[0] == "identity":
        print("admin email: " + write_identity(argv[1], argv[2], argv[3], argv[4]))
        return 0
    print(main.__doc__, file=sys.stderr)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
