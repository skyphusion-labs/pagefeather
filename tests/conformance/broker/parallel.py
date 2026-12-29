"""parallel.py: the pure control library of the mr1214 parallel conformance broker (pagefeather #2545, epic #2548, ernst TM-MR1214 MUST 1 to 9, 12, 21).

Pure means: no network, no credential, no global state, no side effect at import. Two callers import it: broker.py (which acts on the accounts) and the offline preflight
(#2546), which MUST call these functions and never copy them (TM-MR1214 MUST 21). The preflight's fakes record the create and delete calls and run each name through
`owned`/`check_delete`, the host through `host_ok`, the token life through `check_life`, the caps through `check_caps`, and write the receipt with `make_receipt`.

The stable API (a change to a name or a signature here is a change to the preflight):
  Refused                                   the one refusal exception
  parse_lanes(obj)                          the strict lanes schema 2 (config.py builds it in process) -> Lanes
  Lanes.lane(name) -> Lane, .declared(name), .all_prefixes(), .others(prefix), .account_ids(), .results
  Scope(prefix, stem=None, declared=())     what a sweep may judge: one box (stem) or the whole lane (stem None, only when no box of the lane is live)
  Scope.owns(name), Scope.is_declared_other(name), Scope.token_owned(name)
  owned(stem, name) -> bool                 THE owned-name function (MUST 4)
  box_env(stem) -> dict                     NAMESPACE, WFP_OUTBOUND, WFP_SITEMAP_TITLE, WFP_PROBE the broker writes into the box environment (MUST 4)
  check_box_env(stem, env) -> None          raises when a job environment carries a default or foreign name
  classify(scope, baseline, kind, name, oid) -> "baseline" | "singleton" | "owned" | "declared" | "unknown"   the four classes of the diff (MUST 6)
  check_delete(scope, baseline, kind, name, oid, read_name=None, own_ids=()) -> None   the delete gate; raises Refused (MUST 5)
  check_baseline_clean(baseline_names, prefixes) -> None   a baseline that holds a name of any mr1214 shape refuses the start (MUST 5)
  live_server_ref(text) -> bool; host_ok(host) -> bool   (MUST 17, 20 c)
  check_life(life_s, reason=None) -> int    the 3 h box token life cap (MUST 14)
  check_caps(lanes, lane_name, planned, retries) -> dict; check_hyperdrive_room(lanes, lane_name, resident) -> free   (MUST 9)
  exclusive_begin / exclusive_end / check_no_exclusive; check_declared_idle(record, lanes, account, now, life_s)   the c1 row (MUST 9)
  claim_run(state_dir, prefix, n) / claim_stem(state_dir, prefix, stem) -> stem   single-use run id by exclusive create (MUST 3)
  write_halt / read_halt / check_not_halted   the per-account halt file (MUST 7)
  make_receipt(rcpt) / verify_receipt(wrapper, lanes, lane, file_bytes) / stem_for(receipt, attempt, prefix) / verify_job(receipt, attempt, body)   the preflight receipt (MUST 21)
  lanes_bytes(obj) -> bytes; check_kinds_bytes(receipt, lane, data)   the canonical lanes bytes and the kinds.json bytes the receipt hashed
"""
import base64, datetime, hashlib, json, os, re, urllib.parse

SPRINT = "mr1214"
# Inventory and baseline checks recognize the retired sprint tag. Delete gates require OWNED_STEM_RE.
TAG_PAT = r"(?:mr1214|cq[a-z0-9]{4})"
TAG_RE = re.compile(r"^cq[a-z0-9]{4}$")                       # the per-run tag of an automated round
PREFIX_RE = re.compile(r"^" + TAG_PAT + r"[a-z]-$")          # a lane prefix: the tag, the letter that is the lane, the dash ends it (MUST 2)
STEM_RE = re.compile(r"^(" + TAG_PAT + r"[a-z]-)b([0-9]{2})$")   # a box stem: lane prefix + run id (MUST 3)
OWNED_STEM_RE = re.compile(r"^cq[a-z0-9]{4}[pw]-b[0-9]{2}$")  # the stem grammar of a live round (fixed config, lead ruling ca1216)
LANE_LETTERS = ("p", "w")                                      # the lanes of a live round
ACCOUNT_RE = re.compile(r"^[0-9a-f]{32}$")
LIVE_SERVER = "pf-mysql-test"
AZURE_DOMAIN = ".mysql.database.azure.com"
SPRINT_SERVERS = ("mr1214p-mysql-1", "mr1214p-mysql-2", "mr1214w-mysql-1", "mr1214w-mysql-2", "mr1214w-mysql-3")
SPRINT_HOST_LANE = {server + AZURE_DOMAIN: server[len(SPRINT)] for server in SPRINT_SERVERS}
SPRINT_AZURE_HOSTS = frozenset(SPRINT_HOST_LANE)
LEGACY_LATENCY_HOST = "rc1212-mysql" + AZURE_DOMAIN
PARALLEL_BOX_CAP = 3
LANE_CAPS = {lane: (8, PARALLEL_BOX_CAP) for lane in LANE_LETTERS}
ROUND_BOX_CAP = sum(boxes for boxes, _ in LANE_CAPS.values())
DENY_HOST_MARK = "pf-mysql"                            # an explicit deny that WINS over the set: pf-mysql-test and any pf-mysql-* name (MUST 17, 18, 20)
FORBIDDEN_ACCOUNT_PREFIXES = ("fabcb25d",)             # production: no lane there without Conrad's written decision on #2548 (MUST 10); that decision is a code change
BOX_LIFE_CAP_S = 3 * 3600                              # MUST 14: a normal box token lives 3 h or less
LIFE_HARD_CAP_S = 24 * 3600                            # a row that states why may have up to 24 h
HYPERDRIVE_LIMIT = 25                                  # free Hyperdrive configs per account (MUST 9)
BOXLOG_SCRIPT = "pf-box-log"                             # pf#3323 SM-20: the box log Worker and its KV namespace are residents (a test asserts both equal boxlog/contract.py)
BOXLOG_KV_ID = "567fbbdcfcb641fcaa5c2d5cd7699356"
SINGLETONS = {"scripts": frozenset({"pf-purge-budget", BOXLOG_SCRIPT})}   # MUST 12: one per account, no prefix; accepted present or absent, never judged, never deleted
SWEEPABLE = ("scripts", "kv", "hyperdrive", "r2", "d1", "dispatch", "tokens", "vectorize", "queues")
ID_DELETE_KINDS = ("kv", "d1", "hyperdrive", "queues")   # deleted by id: the name is read again by id just before the DELETE (MUST 5)
RESIDENT_ONLY = ("zones", "ca_certs", "subscriptions", "subdomain", "do", "acct_tokens")   # never sweepable


class Refused(Exception):
    """A refusal. `code` is optional and, when set, a FIXED word list from the code ([a-z0-9-] words, never an API value or an object name): START prints it in the Stop detail (pagefeather#3060)."""

    def __init__(self, *args, code=None):
        Exception.__init__(self, *args)
        self.code = code


def token_ids_by_name(read_page, name):
    """Return exact-name matches only after reading the complete token list."""
    ids = []
    for page in range(1, 41):
        code, body = read_page(page)
        info = body.get("result_info") if isinstance(body, dict) else None
        rows = body.get("result") if isinstance(body, dict) else None
        pages = info.get("total_pages") if isinstance(info, dict) else None
        if (code != 200 or not isinstance(rows, list) or body.get("success") is False
                or type(pages) is not int or not 0 <= pages <= 40
                or (pages == 0 and rows)):
            raise Refused("the token list could not be read")
        for row in rows:
            if not isinstance(row, dict) or not isinstance(row.get("name"), str):
                raise Refused("a token list row has no name")
            if row["name"] == name:
                tid = row.get("id")
                if not isinstance(tid, str) or not ACCOUNT_RE.fullmatch(tid):
                    raise Refused("a named token list row has no valid id")
                ids.append(tid)
        if page >= pages:
            return list(dict.fromkeys(ids))


# ---------- the names a box owns (MUST 3, 4) ----------
LEADS = ("", "site-", "wp-", "wp-wfp-", "wp-wfp-probe-", "pf-sa-")   # the six leading shapes the product makes (deploy/wfp/lib.sh)


def _compact(s):
    """mr1214p-b07 -> mr1214pb07: box-job.sh builds SITE_WP/SITE_WC/SITE_WCAPI/SITE_STORE inputs like mr1214pb01a (its SITE_TAG pattern has no hyphen), so a name carries the stem either way."""
    return s.replace("-", "")


def _form_prefixes(stem):
    """The name shapes the product makes for a stem S, with the hyphens kept and with them removed: S*, wp-S*, wp-wfp-S*, wp-wfp-probe-S*, pf-sa-S*, and site-S* (inside a namespace S*)."""
    return tuple(lead + s for s in (stem, _compact(stem)) for lead in LEADS)


def _starts(name, pfx):
    """name starts with pfx, and (when pfx ends in a run-id digit) is not a longer run id: mr1214p-b07 owns mr1214p-b07-x and mr1214pb07a but NOT mr1214p-b070."""
    if not name.startswith(pfx):
        return False
    if pfx and pfx[-1].isdigit() and len(name) > len(pfx) and name[len(pfx)].isdigit():
        return False
    return True


def owned(stem, name):
    """THE owned-name function. True only for a name that starts with one of the shapes of THIS box stem (hyphenated or not). A name that is not a str, and a stem that is not a stem, are False."""
    if not isinstance(name, str) or not isinstance(stem, str) or not STEM_RE.fullmatch(stem) or "#dup" in name:
        return False
    return any(_starts(name, p) for p in _form_prefixes(stem))


def lane_owned(prefix, name):
    """A name of any box of this lane (prefix + b + two digits + rest, hyphen or not). Used ONLY for a lane-wide sweep, which runs when no box of the lane is live."""
    if not isinstance(name, str) or not PREFIX_RE.fullmatch(prefix) or "#dup" in name:
        return False
    for lead in LEADS:
        if re.match(r"^" + re.escape(lead + prefix[:-1]) + r"-?b[0-9]{2}(?!\d)", name):
            return True
    return False


def prefix_shaped(prefix, name):
    """A name in the shape of ANY box of the prefix, or that merely starts with the prefix (hyphenated or not) after one of the six leads. For class (b) and for the baseline-clean check."""
    if not isinstance(name, str) or not PREFIX_RE.fullmatch(prefix):
        return False
    return any(name.startswith(lead + prefix) or name.startswith(lead + prefix[:-1] + "b") for lead in LEADS)


def mr1214_shaped(name):
    """A name of any round-tag shape (mr1214 or cq<4>): a lane prefix (hyphen or not) after one of the six leads."""
    if not isinstance(name, str):
        return False
    # This refusal also catches lookalike names. It never grants ownership.
    return any(re.match(r"^" + re.escape(lead) + TAG_PAT + r"[a-z](?:-|b\d\d)", name) for lead in LEADS)



def box_env(stem):
    """The names the broker writes into the box environment; a job cannot change them (MUST 4). The product reads NAMESPACE, WFP_OUTBOUND, WFP_SITEMAP_TITLE and WFP_PROBE
    (deploy/wfp/lib.sh). Every value is owned by the stem. The state bucket is the stem too, or local state."""
    if not isinstance(stem, str) or not STEM_RE.fullmatch(stem):
        raise Refused("not a box stem: %r" % (stem,))
    env = {"NAMESPACE": stem, "WFP_OUTBOUND": "wp-wfp-" + stem, "WFP_SITEMAP_TITLE": stem, "WFP_PROBE": "wp-wfp-probe-" + stem, "WFP_STATE_BUCKET": stem + "-state"}
    for k, v in env.items():
        if not owned(stem, v):
            raise Refused("box_env %s=%r is not owned by %s" % (k, v, stem))
    return env


DEFAULT_NAMES = ("wp-wfp", "wp-dispatch", "wp-on-cf-tfstate", "pf-purge-budget")   # deploy/wfp/lib.sh defaults: the live stack's names


def check_box_env(stem, env):
    """A job (or fixture) environment: every name key it sets must equal the broker's value, and no default of the live stack may appear. Raises Refused."""
    want = box_env(stem)
    for k, v in want.items():
        if k in env and env[k] != v:
            raise Refused("job sets %s=%r; the broker sets %r" % (k, env[k], v))
    for k in ("SHARED_DISPATCHER", "WFP_ZONE_ID", "WFP_CUSTOM_DOMAIN"):
        if env.get(k):
            raise Refused("job sets %s: the broker owns it (or the kind is a serial zone kind)" % k)
    for k, v in env.items():
        if k in want:
            continue
        if isinstance(v, str) and v in DEFAULT_NAMES:
            raise Refused("job %s names the default %r of the live stack" % (k, v))


# ---------- the scope of a sweep and the four classes (MUST 5, 6) ----------
class Scope:
    """What one sweep may touch. prefix: the lane. stem: this box (None for a lane-wide sweep). declared: every OTHER declared prefix on the account (other lanes, #2549)."""

    def __init__(self, prefix, stem=None, declared=()):
        if not isinstance(prefix, str) or not PREFIX_RE.fullmatch(prefix):
            raise Refused("lane prefix %r does not match <tag><letter>-" % (prefix,))
        if stem is not None:
            m = STEM_RE.fullmatch(stem) if isinstance(stem, str) else None
            if not m or m.group(1) != prefix:
                raise Refused("stem %r is not a box of lane %s" % (stem, prefix))
        self.prefix, self.stem, self.declared = prefix, stem, tuple(declared)
        for d in self.declared:
            if not PREFIX_RE.fullmatch(d) or d.startswith(prefix) or prefix.startswith(d):
                raise Refused("declared prefix %r overlaps lane %s" % (d, prefix))

    def owns(self, name):
        return owned(self.stem, name) if self.stem else lane_owned(self.prefix, name)

    def token_owned(self, name):
        """The per-box token: <stem>-cf, exactly. A lane-wide sweep owns the same shape for any box of the lane."""
        if not isinstance(name, str) or "#dup" in name:
            return False
        if self.stem:
            return name == self.stem + "-cf"
        m = re.fullmatch(re.escape(self.prefix) + r"b[0-9]{2}-cf", name)
        return bool(m)

    def is_declared_other(self, name):
        """Class (b): a declared prefix of another lane or user, or (in a box scope only) a name in the exact shape of ANOTHER box of this lane: not judged, never deleted.
        A name of this lane's own prefix that has no box shape (mr1214p-zzz, mr1214pbanana, wp-mr1214p-x, mr1214p-b1) is NOT class (b): no box owns it, so it is class (d),
        left and a halt (MUST 6). In the lane-wide scope every box shape of the lane is owned, so no name of the own prefix is class (b) there (ernst #2559 finding 2)."""
        if self.owns(name):
            return False
        if any(prefix_shaped(p, name) for p in self.declared):
            return True
        return self.stem is not None and lane_owned(self.prefix, name)


def classify(scope, baseline, kind, name, oid=None):
    """The four classes of a NEW or present item (MUST 6). baseline: {"names": {kind: set}, "ids": {kind: set}}.
    c: "baseline" (never deleted; a change or a missing item halts) | "singleton" (MUST 12) | a: "owned" (judged and swept) | b: "declared" (not judged) | d: "unknown" (left, halt)."""
    names = (baseline.get("names") or {}).get(kind, ())
    ids = (baseline.get("ids") or {}).get(kind, ())
    if name in names or (oid is not None and oid in ids):
        return "baseline"
    if name in SINGLETONS.get(kind, ()) or name == BOXLOG_SCRIPT or oid == BOXLOG_KV_ID:
        return "singleton"
    own = scope.token_owned(name) if kind == "tokens" else scope.owns(name)
    if own:
        return "owned"
    if scope.is_declared_other(name):
        return "declared"
    return "unknown"


def check_baseline_clean(baseline_names, prefixes):
    """MUST 5: a baseline that already holds a name of any mr1214 shape refuses the start (a resident named like a box would be judged as the box's). baseline_names: iterable of names."""
    bad = sorted(n for n in baseline_names if mr1214_shaped(n) or any(prefix_shaped(p, n) for p in prefixes))
    if bad:
        raise Refused("the baseline holds %d name(s) of an mr1214 shape (first: %s): refusing to start" % (len(bad), bad[0]))


def baseline_usable(baseline):
    """A baseline view the delete gate can judge against: {"names": {kind: iterable}, "ids": {kind: iterable}} with at least one name or id. None, a malformed view or an
    EMPTY one is not usable: an empty view would let every owned name through the baseline rule, so it reads as no baseline (fail closed, MUST 5)."""
    if not isinstance(baseline, dict) or not isinstance(baseline.get("names"), dict) or not isinstance(baseline.get("ids"), dict):
        return False
    return any(len(v) for v in baseline["names"].values()) or any(len(v) for v in baseline["ids"].values())


def check_delete(scope, baseline, kind, name, oid=None, read_name=None, own_ids=(), results_buckets=()):
    """MUST 5: a resident cannot be deleted, by construction. Raises Refused unless ALL hold: the kind is sweepable; the name is owned by this scope (token names by the
    per-box token shape); the name and the id are not in the baseline; the name is not a singleton or a results bucket; a token id is not one of the broker's own; and for a kind
    deleted by id, read_name(kind, oid) returns the SAME name right now (the id was read again just before the DELETE)."""
    if not isinstance(scope, Scope):
        raise Refused("refused to delete: no scope")
    if not OWNED_STEM_RE.fullmatch(scope.stem or scope.prefix + "b00"):
        raise Refused("refused to delete: scope is outside the owned grammar")
    if not baseline_usable(baseline):
        raise Refused("refused to delete: no baseline, or an empty one (a read of a real account is never empty)")
    if kind not in SWEEPABLE or kind in RESIDENT_ONLY:
        raise Refused("refused to delete kind %r" % (kind,))
    if not isinstance(name, str) or not name or "#dup" in name:
        raise Refused("refused to delete %s %r: not a plain name" % (kind, name))
    if name in results_buckets:
        raise Refused("refused to delete a results bucket")
    if classify(scope, baseline, kind, name, oid) != "owned":
        raise Refused("refused to delete %s %r: not owned by this box (%s)" % (kind, name, scope.stem or scope.prefix + "*"))
    if kind == "tokens":
        if not own_ids or oid in own_ids:
            raise Refused("refused to delete a token that is, or may be, the broker's own")
    if kind in ID_DELETE_KINDS:
        if not oid or not callable(read_name):
            raise Refused("refused to delete %s %r by id without reading the name again" % (kind, name))
        if read_name(kind, oid) != name:
            raise Refused("refused to delete %s %s: the name read by id is not %r" % (kind, str(oid)[:8], name))


# ---------- the owned check of the other clouds (TM-CA1216 MUST 17) ----------
VULTR_LABEL_PREFIX = "pfbox-"   # tools/box/box.py: the instance is `pfbox-<run>`, its firewall group `pfbox-<run> sentinel`


def vultr_stem(name, what="instance"):
    """The stem a Vultr label names, or None. An instance label is exactly `pfbox-<stem>`, a firewall group description exactly `pfbox-<stem> sentinel`; anything else (postern-mail, my-temp, a label
    with one more character) is None. The stem must be in the box grammar."""
    if not isinstance(name, str) or what not in ("instance", "firewall"):
        return None
    if not name.startswith(VULTR_LABEL_PREFIX):
        return None
    rest = name[len(VULTR_LABEL_PREFIX):]
    if what == "firewall":
        if not rest.endswith(" sentinel"):
            return None
        rest = rest[:-len(" sentinel")]
    return rest if STEM_RE.fullmatch(rest) else None


def vultr_owned(stem, name, what="instance"):
    """True only when the label read by id IS this box's label, exactly."""
    return isinstance(stem, str) and STEM_RE.fullmatch(stem) is not None and vultr_stem(name, what) == stem


def azure_rule_owned(stem, rule_name):
    """True only when an Azure firewall rule's name equals the box stem, exactly (the rule START makes is named by the stem: one address, one box)."""
    return isinstance(stem, str) and isinstance(rule_name, str) and STEM_RE.fullmatch(stem) is not None and rule_name == stem


# ---------- the live server (MUST 3 of rc1212, MUST 17, 20 c) ----------
_B64RUN = re.compile(r"[A-Za-z0-9+/_-]{8,}={0,2}")


def _variants(s):
    """s, and what it becomes after URL-decoding, base64-decoding (std and url-safe, whole value and each long run) and hex-decoding, to a depth the cap bounds."""
    seen, todo = {s}, [s]
    while todo and len(seen) < 300:
        x = todo.pop()
        cands = [urllib.parse.unquote(x), urllib.parse.unquote_plus(x)]
        compact = re.sub(r"\s+", "", x)
        for part in [compact] + _B64RUN.findall(x):
            p = part.replace("-", "+").replace("_", "/")
            p += "=" * (-len(p) % 4)
            try:
                cands.append(base64.b64decode(p).decode("utf-8", "ignore"))
            except Exception:
                pass
        try:
            cands.append(bytes.fromhex(compact).decode("utf-8", "ignore"))
        except ValueError:
            pass
        for y in cands:
            if y and y not in seen:
                seen.add(y); todo.append(y)
    return seen


def live_server_ref(s):
    """True when s holds pf-mysql-test (so rg-pf-mysql-test too), in any case, also after URL-decoding, base64-decoding or hex-decoding attempts."""
    return isinstance(s, str) and any(LIVE_SERVER in v.lower() for v in _variants(s))


def host_denied(host):
    """The explicit deny (MUST 17, 18, 20): a host that holds pf-mysql in any case, or the live server name after any decoder live_server_ref knows. It is checked BEFORE the set and wins over it."""
    return not isinstance(host, str) or DENY_HOST_MARK in host.lower() or live_server_ref(host)


def host_ok(host):
    """MUST 17: one of the exact sprint database hosts (SPRINT_AZURE_HOSTS), never a pattern, never case-folded, never with a trailing dot or a space. The deny of pf-mysql* wins first."""
    if host == LEGACY_LATENCY_HOST:
        return True
    return isinstance(host, str) and not host_denied(host) and host in SPRINT_AZURE_HOSTS


def host_server(host):
    """The server name of an accepted host (the file name part of its azure-admin-<server>.env). Raises Refused for a host that is not host_ok."""
    if not host_ok(host):
        raise Refused("not a sprint database host: %r" % (host,))
    return host[:-len(AZURE_DOMAIN)]


def check_hosts(assign, shared=()):
    """The host of each box, bound per JOB. assign: {job or box: host}. Raises Refused for a box with no host, a host that is not host_ok (the deny of pf-mysql* first), and two boxes on one
    host unless that host is in shared (the plan marks it shareable; a shared host must itself be host_ok). One MySQL server per box that runs at once (Conrad, 2026-12-15).
    The lane is bound to the server too (SPRINT_HOST_LANE): a box of lane p may use only mr1214p-mysql-N, w only mr1214w-mysql-N, and rc1212-mysql is for the latency lane l only."""
    if not isinstance(assign, dict):
        raise Refused("the box hosts are not an object")
    if not isinstance(shared, (list, tuple, set, frozenset)) or not all(host_ok(h) for h in shared):
        raise Refused("shared_hosts must be a list of sprint database hosts")
    seen = {}
    for box, host in sorted(assign.items()):
        if host is None or host == "":
            raise Refused("box %s has no database host: each box names its own (MUST 17)" % box)
        if host_denied(host):
            raise Refused("box %s: database host %r is denied (pf-mysql* is never a sprint host; MUST 17, 18, 20)" % (box, host))
        if not host_ok(host):
            raise Refused("box %s: database host %r is not one of the %d exact sprint hosts (MUST 17)" % (box, host, len(SPRINT_AZURE_HOSTS)))
        m = STEM_RE.fullmatch(box) if isinstance(box, str) else None   # a box that is no stem is refused where the stems are checked (verify_receipt, the plan grammar), not here
        lane = "l" if host == LEGACY_LATENCY_HOST else SPRINT_HOST_LANE.get(host)
        if m is not None and lane != m.group(1)[-2]:
            raise Refused("box %s: database host %r belongs to lane %s, not to this box (the lane is bound to its servers, MUST 17)" % (box, host, lane))
        if host in seen and host not in shared:
            raise Refused("boxes %s and %s are on one database host %s and the plan does not mark it shareable" % (seen[host], box, host))
        seen.setdefault(host, box)
    return True


# ---------- the token life (MUST 14) ----------
def check_life(life_s, reason=None):
    """3 h or less for a normal box. Up to 24 h only for a row whose kind states why (reason a non-empty string). Raises Refused; returns life_s."""
    if not isinstance(life_s, int) or isinstance(life_s, bool) or life_s <= 0 or life_s > LIFE_HARD_CAP_S:
        raise Refused("life_s %r is not 1..%d" % (life_s, LIFE_HARD_CAP_S))
    if life_s > BOX_LIFE_CAP_S and not (isinstance(reason, str) and reason.strip()):
        raise Refused("life_s %d is over %d s (3 h) and the kind states no reason (life_reason)" % (life_s, BOX_LIFE_CAP_S))
    return life_s


# ---------- lanes.json (MUST 1, 2, 8, 10, 11) ----------
class Lane:
    def __init__(self, name, account, prefix, max_boxes, parallel, results_bucket, zone=False):
        self.name, self.account, self.prefix, self.max_boxes, self.parallel, self.results_bucket, self.zone = name, account, prefix, max_boxes, parallel, results_bucket, zone


class Lanes:
    def __init__(self, raw, lanes, declared, accounts):
        self.raw, self._lanes, self._declared, self.accounts = raw, lanes, declared, accounts
        self.tag, self.results = raw["tag"], raw["results"]

    def lane(self, name):
        if name not in self._lanes:
            raise Refused("lane %r is not in lanes.json" % (name,))
        return self._lanes[name]

    def declared(self, name):
        if name not in self._declared:
            raise Refused("declared user %r is not in lanes.json" % (name,))
        return self._declared[name]

    def all_prefixes(self):
        return sorted([l.prefix for l in self._lanes.values()] + [d["prefix"] for d in self._declared.values()])

    def others(self, prefix):
        """Every declared prefix on the same account as prefix, except prefix itself (class b)."""
        acct = next((l.account for l in self._lanes.values() if l.prefix == prefix), None)
        if acct is None:
            raise Refused("prefix %r is not a lane" % (prefix,))
        out = [l.prefix for l in self._lanes.values() if l.account == acct and l.prefix != prefix]
        out += [d["prefix"] for d in self._declared.values() if d["account"] == acct]
        return sorted(out)

    def account_ids(self):
        return sorted(self.accounts)

    def lane_accounts(self):
        """Every account that a lane or a declared user sits on (the results account is in none of them, MUST 8)."""
        return {l.account for l in self._lanes.values()} | {d["account"] for d in self._declared.values()}

    def lanes_on(self, account):
        return sorted(l.name for l in self._lanes.values() if l.account == account)


_TOP = {"schema", "tag", "accounts", "results", "lanes", "declared"}
_BUCKET_RE = re.compile(r"^[a-z0-9][a-z0-9-]{2,62}$")


def _abs(v, what):
    if not isinstance(v, str) or not os.path.isabs(v) or ".." in v.split(os.sep) or v != os.path.normpath(v):
        raise Refused("%s must be a normalised absolute path" % what)
    return v   # kept for halt_path and the run root of a round: the run root is an argument of the round, never a lanes field


def _int(v, what, lo=1, hi=99):
    if not isinstance(v, int) or isinstance(v, bool) or not lo <= v <= hi:
        raise Refused("%s must be an integer %d..%d" % (what, lo, hi))
    return v


def parse_lanes(obj):
    """The strict lanes schema 2 (config.lanes_obj builds it in process; nothing is read from outside the repo and the environment). Every refusal of MUST 2, 8 and 10 is here:
    {"schema": 2, "tag": "cqXXXX" | "mr1214",
     "accounts": {"<32hex>": {"token_shape": "account", "zone_id": "<32hex>"|null}},
     "results": {"account": "<32hex>", "buckets": {"<lane letter>": "<bucket name>"}},
     "lanes": {"<letter>": {"account", "prefix": "<tag><letter>-", "max_boxes", "parallel", "zone": bool}},
     "declared": {"<name>": {"account", "prefix": "<tag><letter>-", "parallel", "owner": "#2549"}}}
    A tag of the cq form (a live round) allows the lane letters of LANE_LETTERS only."""
    if not isinstance(obj, dict) or set(obj) != _TOP:
        raise Refused("lanes keys must be exactly %s" % sorted(_TOP))
    if obj["schema"] != 2 or isinstance(obj["schema"], bool):
        raise Refused("lanes schema must be 2")
    tag = obj["tag"]
    if not isinstance(tag, str) or not (tag == SPRINT or TAG_RE.fullmatch(tag)):
        raise Refused("the round tag %r is not cq + 4 of [a-z0-9]" % (tag,))
    accts = obj["accounts"]
    if not isinstance(accts, dict) or not accts:
        raise Refused("accounts is empty")
    for a, spec in accts.items():
        if not isinstance(a, str) or not ACCOUNT_RE.fullmatch(a):
            raise Refused("account id %r is not 32 hex" % (a[:8] if isinstance(a, str) else a,))
        if any(a.startswith(x) for x in FORBIDDEN_ACCOUNT_PREFIXES):
            raise Refused("account %s is production: no lane or declared user there without Conrad's written decision on #2548 (MUST 10)" % a[:8])
        if not isinstance(spec, dict) or set(spec) != {"token_shape", "zone_id"} or spec["token_shape"] != "account":
            raise Refused('account %s must be {"token_shape": "account", "zone_id": ...}: no box token is a user token (MUST 8)' % a[:8])
        if spec["zone_id"] is not None and not (isinstance(spec["zone_id"], str) and ACCOUNT_RE.fullmatch(spec["zone_id"])):
            raise Refused("account %s zone_id is not null or 32 hex" % a[:8])
    res = obj["results"]
    if not isinstance(res, dict) or set(res) != {"account", "buckets"} or not isinstance(res["account"], str) or not ACCOUNT_RE.fullmatch(res["account"]):
        raise Refused('results must be {"account": <32 hex>, "buckets": {...}}')
    if any(res["account"].startswith(x) for x in FORBIDDEN_ACCOUNT_PREFIXES):
        raise Refused("the results account is production")
    lanes_raw, decl_raw = obj["lanes"], obj["declared"]
    if not isinstance(lanes_raw, dict) or not lanes_raw or not isinstance(decl_raw, dict):
        raise Refused("lanes must be a non-empty object and declared an object")
    bk = res["buckets"]
    if not isinstance(bk, dict) or set(bk) != set(lanes_raw) or not all(isinstance(v, str) and _BUCKET_RE.fullmatch(v) for v in bk.values()):
        raise Refused("results.buckets must name exactly one bucket per lane (MUST 8)")
    lanes, declared, prefixes, zone_lane = {}, {}, [], {}
    for name, spec in lanes_raw.items():
        if not isinstance(name, str) or not re.fullmatch(r"[a-z]", name):
            raise Refused("lane name %r is not one letter" % (name,))
        if tag != SPRINT and name not in LANE_LETTERS:
            raise Refused("lane %s: a live round has the lanes %s only" % (name, ", ".join(LANE_LETTERS)))
        if not isinstance(spec, dict) or set(spec) != {"account", "prefix", "max_boxes", "parallel", "zone"}:
            raise Refused("lane %s keys must be account, prefix, max_boxes, parallel, zone" % name)
        if not isinstance(spec["zone"], bool):
            raise Refused("lane %s zone must be true or false" % name)
        if spec["zone"] and not accts.get(spec["account"], {}).get("zone_id"):
            raise Refused("lane %s is a zone lane but its account names no zone_id" % name)
        if spec["zone"]:
            zid = accts[spec["account"]]["zone_id"]
            if zid in zone_lane:   # MUST 9: zone rows are serial on the one test zone; each broker keeps them serial only inside its own lane, so one zone lane per zone
                raise Refused("lanes %s and %s are both zone lanes on zone %s: at most one zone lane per zone (MUST 9)" % (zone_lane[zid], name, zid[:8]))
            zone_lane[zid] = name
        if spec["account"] not in accts:
            raise Refused("lane %s is on an account that is not in the lanes (MUST 10)" % name)
        if spec["account"] == res["account"]:
            raise Refused("lane %s is on the results account (MUST 8)" % name)
        pre = spec["prefix"]
        if not isinstance(pre, str) or not PREFIX_RE.fullmatch(pre) or pre != "%s%s-" % (tag, name):
            raise Refused("lane %s prefix %r must be %s%s-" % (name, pre, tag, name))
        lanes[name] = Lane(name, spec["account"], pre, _int(spec["max_boxes"], "max_boxes"), _int(spec["parallel"], "parallel", 1, 25), bk[name], spec["zone"])
        prefixes.append(pre)
    for name, spec in decl_raw.items():
        if not isinstance(name, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", name):
            raise Refused("declared name %r is not plain" % (name,))
        if not isinstance(spec, dict) or set(spec) != {"account", "prefix", "parallel", "owner"}:
            raise Refused("declared %s keys must be account, prefix, parallel, owner" % name)
        if spec["account"] not in accts or spec["account"] == res["account"]:
            raise Refused("declared %s is on an account that is not a lane account" % name)
        pre = spec["prefix"]
        if not isinstance(pre, str) or not PREFIX_RE.fullmatch(pre):
            raise Refused("declared %s prefix %r does not match <tag><letter>-" % (name, pre))
        if not isinstance(spec["owner"], str) or not spec["owner"].strip():
            raise Refused("declared %s names no owner" % name)
        _int(spec["parallel"], "parallel", 0, 25)
        declared[name] = dict(spec)
        prefixes.append(pre)
    for i, a in enumerate(prefixes):
        for b in prefixes[i + 1:]:
            if a.startswith(b) or b.startswith(a):
                raise Refused("prefixes %s and %s: one starts with the other (MUST 2)" % (a, b))
    return Lanes(obj, lanes, declared, accts)


def lanes_bytes(obj):
    """The bytes the receipt hashes for the lanes (MUST 21): the canonical JSON of the lanes object the round was configured with."""
    return canonical(obj).encode()


def read_lanes(path):
    """For the PLAN-time tools only (preflight.py, make_lead_baselines.py): parse a schema 2 lanes file and return (Lanes, canonical bytes). The broker never reads a lanes file (MUST 17): its lanes come from
    config.py; the canonical bytes here are the same bytes config.lanes returns for the same object, so the receipt hash agrees whichever side built the lanes."""
    with open(path, "rb") as fh:
        try:
            obj = json.loads(fh.read().decode("utf-8"))
        except ValueError as ex:
            raise Refused("the lanes file is not valid JSON: %s" % ex)
    return parse_lanes(obj), lanes_bytes(obj)


# ---------- locks, run ids, the halt file (MUST 2, 3, 7, 9) ----------
def exclusive_dir(run_root, account):
    return os.path.join(run_root, "exclusive", account[:8])


def exclusive_begin(run_root, account, prefix):
    """MUST 9, the c1 row: it holds the account alone. Writes this lane's marker FIRST, then reads the other markers and the other lane locks, and removes its own marker on a refusal
    (ernst #2559 finding 9 b): of two lanes that begin at once, at least one sees the other. Refused while another lane's c1 marker exists (one round at a time is the R2 round lock of START, MUST 26). Every other lane refuses to mint while the marker exists (check_no_exclusive). exclusive_end removes it. #2549 holds no lane lock, so this
    cannot see a #2549 run: the broker also requires the lead's record that every declared user is idle (check_declared_idle)."""
    d = exclusive_dir(run_root, account)
    os.makedirs(d, mode=0o700, exist_ok=True)
    mine = os.path.join(d, prefix)
    try:
        os.close(os.open(mine, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600))
    except FileExistsError:
        raise Refused("this lane already holds the account exclusively")
    try:
        others = [n for n in os.listdir(d) if n != prefix]
        if others:
            raise Refused("another lane holds the account exclusively: %s" % ", ".join(others))
    except BaseException:
        exclusive_end(run_root, account, prefix)
        raise


C1_RECORD_MAX_AGE_S = 30 * 60
_IDLE_TIME = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z")


def _idle_time(record, key):
    value = record[key]
    if isinstance(value, str) and _IDLE_TIME.fullmatch(value):
        try:
            return datetime.datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(
                tzinfo=datetime.timezone.utc
            ).timestamp()
        except ValueError:
            pass
    raise Refused(f"the c1 idle record {key} must be a valid UTC time (YYYY-MM-DDTHH:MM:SSZ)")


def check_declared_idle(record, lanes, account, now, life_s):
    """Require a recent lead observation and an idle commitment covering the entire token lifetime (MUST 9)."""
    if not isinstance(record, dict) or set(record) != {"account", "idle", "recorded_utc", "hold_until_utc"}:
        raise Refused('the c1 idle record needs "account", "idle", "recorded_utc" and "hold_until_utc"')
    if record["account"] != account:
        raise Refused("the c1 idle record is for another account")
    want = sorted(n for n, d in lanes._declared.items() if d["account"] == account)
    idle = record["idle"]
    if not isinstance(idle, list) or any(not isinstance(name, str) for name in idle) or sorted(idle) != want:
        raise Refused("the c1 idle record must name every declared user of the account (%s)" % ", ".join(want))
    if not (now - C1_RECORD_MAX_AGE_S <= _idle_time(record, "recorded_utc") <= now):
        raise Refused("the c1 idle record is older than 30 minutes or in the future")
    if _idle_time(record, "hold_until_utc") < now + life_s:
        raise Refused("the c1 idle hold ends before the box token expires")


def exclusive_end(run_root, account, prefix):
    try:
        os.unlink(os.path.join(exclusive_dir(run_root, account), prefix))
    except FileNotFoundError:
        pass


def check_no_exclusive(run_root, account, own_prefix):
    """Every lane reads this before every mint: another lane's c1 marker refuses the mint. An unreadable dir is a refusal."""
    d = exclusive_dir(run_root, account)
    if not os.path.lexists(d):
        return
    try:
        others = [n for n in os.listdir(d) if n != own_prefix]
    except OSError:
        raise Refused("the exclusive dir is unreadable")
    if others:
        raise Refused("lane %s holds the account exclusively (c1): no mint now" % ", ".join(others))


def claim_stem(state_dir, prefix, stem):
    """MUST 3: the stem the plan gave the job is claimed by an exclusive create and is single-use. It must be a box stem of THIS lane. """
    m = STEM_RE.fullmatch(stem) if isinstance(stem, str) else None
    if not PREFIX_RE.fullmatch(prefix or "") or not m or m.group(1) != prefix:
        raise Refused("%r is not a box stem of lane %r" % (stem, prefix))
    os.makedirs(os.path.join(state_dir, "runs"), mode=0o700, exist_ok=True)
    try:
        os.close(os.open(os.path.join(state_dir, "runs", stem), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600))
    except FileExistsError:
        raise Refused("run id %s is used already (single-use)" % stem)
    return stem


def claim_run(state_dir, prefix, n):
    """MUST 3: the run id is made by an exclusive create and is single-use. Returns the stem (prefix + b + NN). Refuses a used id. """
    if not PREFIX_RE.fullmatch(prefix or "") or not isinstance(n, int) or isinstance(n, bool) or not 1 <= n <= 99:
        raise Refused("run id %r for %r is out of range" % (n, prefix))
    stem = "%sb%02d" % (prefix, n)
    os.makedirs(os.path.join(state_dir, "runs"), mode=0o700, exist_ok=True)
    try:
        os.close(os.open(os.path.join(state_dir, "runs", stem), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600))
    except FileExistsError:
        raise Refused("run id %s is used already (single-use)" % stem)
    return stem


def halt_path(run_root, account):
    _abs(run_root, "run_root")
    if not ACCOUNT_RE.fullmatch(account or ""):
        raise Refused("halt needs an account id")
    return os.path.join(run_root, "halt", account[:8] + ".json")


def write_halt(run_root, account, why, who=""):
    """MUST 7: a halt writes the halt file of the ACCOUNT (not the lane, not the process). Atomic; an existing file is kept (the first reason stands)."""
    p = halt_path(run_root, account)
    os.makedirs(os.path.dirname(p), mode=0o700, exist_ok=True)
    try:
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        return False
    with os.fdopen(fd, "w") as f:
        json.dump({"why": str(why)[:500], "who": str(who)[:64]}, f)
    return True


def read_halt(run_root, account):
    """None when no halt file; the reason when there is one. A file that cannot be read or parsed is a halt (fail closed)."""
    p = halt_path(run_root, account)
    if not os.path.lexists(p):
        return None
    try:
        with open(p) as f:
            return str(json.load(f).get("why") or "halt file without a reason")
    except (OSError, ValueError, AttributeError):
        return "halt file unreadable"


def check_not_halted(run_root, account):
    """Every lane on the account reads this before EVERY mint (MUST 7)."""
    why = read_halt(run_root, account)
    if why is not None:
        raise Refused("the account %s is halted: %s" % (account[:8], why))


# ---------- caps (MUST 9) ----------
def check_caps(lanes, lane_name, planned, retries):
    """MUST 9. max_boxes covers planned boxes plus retries; the parallel cap is set and not above max_boxes; the sum of every parallel cap on the account, #2549 included, is not above
    the free Hyperdrive limit (25). Returns the caps the receipt records. Raises Refused."""
    ln = lanes.lane(lane_name)
    for v, w in ((planned, "planned"), (retries, "retries")):
        _int(v, w, 0, 99)
    if ln.max_boxes < planned + retries:
        raise Refused("lane %s max_boxes %d is below planned %d plus retries %d" % (lane_name, ln.max_boxes, planned, retries))
    if ln.parallel > ln.max_boxes:
        raise Refused("lane %s parallel %d is above max_boxes %d" % (lane_name, ln.parallel, ln.max_boxes))
    total = account_parallel_sum(lanes, ln.account)
    if total > HYPERDRIVE_LIMIT:
        raise Refused("the parallel caps on account %s sum to %d, above the %d free Hyperdrive configs" % (ln.account[:8], total, HYPERDRIVE_LIMIT))
    return {"lane": lane_name, "max_boxes": ln.max_boxes, "parallel": ln.parallel, "planned": planned, "retries": retries, "account_parallel_sum": total}


def account_parallel_sum(lanes, account):
    return sum(l.parallel for l in lanes._lanes.values() if l.account == account) + sum(d["parallel"] for d in lanes._declared.values() if d["account"] == account)


def check_hyperdrive_room(lanes, lane_name, resident):
    """MUST 9 (ernst #2559 finding 10): the parallel caps of every lane and declared user on the account fit in the FREE Hyperdrive configs: 25 minus the configs the baseline already
    holds (resident: the count of the lead's baseline). Called at preflight, when the baseline is loaded. Raises Refused."""
    if not isinstance(resident, int) or isinstance(resident, bool) or resident < 0:
        raise Refused("the resident Hyperdrive count %r is not a count" % (resident,))
    ln = lanes.lane(lane_name)
    total, free = account_parallel_sum(lanes, ln.account), HYPERDRIVE_LIMIT - resident
    if total > free:
        raise Refused("the parallel caps on account %s sum to %d, above the %d free Hyperdrive configs (25 minus %d in the baseline)" % (ln.account[:8], total, free, resident))
    return free


# ---------- the preflight receipt (MUST 21) ----------
def _sha(b):
    return hashlib.sha256(b).hexdigest()


def canonical(v):
    """The canonical JSON the preflight hashes: sort_keys, separators (",", ":")."""
    return json.dumps(v, sort_keys=True, separators=(",", ":"))


def receipt_digest(receipt):
    return _sha(canonical(receipt).encode())


RECEIPT_FORMAT = 3
RECEIPT_KEYS = ("receipt_format", "round", "jobs", "boxes", "kinds", "lanes", "caps", "broker_path", "lanes_sha256", "caps_sha256", "fixtures_sha256", "rules", "rules_sha256",
                "preflight_sha256", "box_job_sha256",
                "broker_sha256", "lanes_file_sha256", "kinds_sha256", "hosts", "shared_hosts")   # the keys of the preflight receipt (#2552), receipt_format 3: format 2 plus the database host of each job and the hosts the plan marks shareable (CR #2659)
FILE_HASHES = ("rules_sha256", "preflight_sha256", "box_job_sha256")   # the receipt hashes of three files in this tree that the broker recomputes from the bytes it is handed
# receipt_format 2 (ernst #2559 finding 7, MUST 21): the receipt also binds
#   broker_sha256      {file name: sha256} of EVERY *.py file of the broker directory (broker.py, parallel.py, ...): a changed, added or removed file refuses the start
#   lanes_file_sha256  sha256 of the bytes of the lead's lanes.json, the file this broker parsed
#   kinds_sha256       {lane: sha256} of the bytes of each lane's kinds.json; the broker checks its own lane at the start and again before every mint


def make_receipt(rcpt):
    """The wrapper the preflight writes around its "receipt": {"receipt", "digest", "checks", "failed": 0, "caps", "created_utc", "result": "pass"}. Used by the tests, and by any
    tool that needs the same bytes. rcpt carries exactly RECEIPT_KEYS."""
    if not isinstance(rcpt, dict) or set(rcpt) != set(RECEIPT_KEYS):
        raise Refused("receipt keys must be exactly %s" % ", ".join(RECEIPT_KEYS))
    return {"receipt": rcpt, "digest": receipt_digest(rcpt), "checks": 1, "failed": 0, "caps": rcpt["caps"], "created_utc": "", "result": "pass"}


def _hex64(v):
    return isinstance(v, str) and re.fullmatch(r"[0-9a-f]{64}", v) is not None


def _box_number(stem):
    return int(STEM_RE.fullmatch(stem).group(2))


def verify_receipt(wrapper, lanes, lane_name, file_bytes):
    """The broker's start check (MUST 21). Raises Refused unless ALL hold:
      * the wrapper says pass with zero failures, and its digest is the digest of its receipt (canonical JSON, as the preflight made it);
      * the receipt has exactly RECEIPT_KEYS and the receipt_format of RECEIPT_FORMAT;
      * every job has a sha256, a box and a kind, and no two jobs have one box (a run id is single-use); every box is a stem of some lane in lanes.json;
      * every lane the receipt names is in lanes.json with the SAME account and prefix, and this broker's lane is one of them;
      * lanes_sha256 and caps_sha256 are the hashes of the receipt's own lanes and caps;
      * the caps for this lane, as installed, are the caps of lanes.json (max_boxes, parallel), and parallel.check_caps passes for this lane's planned boxes plus retries (the cap counts
        the highest box number: b14 needs 14);
      * the hashes of the files the receipt names (file_bytes: rules_sha256, preflight_sha256, box_job_sha256) are the hashes of the files now.
    The jobs are checked one by one when taken (verify_job). Returns the receipt."""
    if not isinstance(wrapper, dict) or not isinstance(wrapper.get("receipt"), dict):
        raise Refused("no preflight receipt, or a malformed one: the broker does not start without it (MUST 21)")
    r = wrapper["receipt"]
    if wrapper.get("result") != "pass" or wrapper.get("failed") != 0:
        raise Refused("the preflight receipt is not a pass")
    if wrapper.get("digest") != receipt_digest(r):
        raise Refused("the receipt digest is not the digest of its receipt")
    if set(r) != set(RECEIPT_KEYS) or r["receipt_format"] != RECEIPT_FORMAT:
        raise Refused("the receipt is not format %d with exactly the keys %s" % (RECEIPT_FORMAT, ", ".join(RECEIPT_KEYS)))
    jobs, boxes, kinds = r["jobs"], r["boxes"], r["kinds"]
    if not (isinstance(jobs, dict) and isinstance(boxes, dict) and isinstance(kinds, dict)) or not jobs or set(jobs) != set(boxes) or set(jobs) != set(kinds):
        raise Refused("the receipt jobs, boxes and kinds do not name the same jobs (or none)")
    if not all(isinstance(k, str) and _hex64(v) for k, v in jobs.items()):
        raise Refused("a receipt job hash is not sha256")
    seen = {}
    prefixes = lanes.all_prefixes()
    for jn, stem in sorted(boxes.items()):
        if not isinstance(stem, str) or not STEM_RE.fullmatch(stem) or STEM_RE.fullmatch(stem).group(1) not in prefixes:
            raise Refused("job %s: box %r is not a box of a lane in lanes.json" % (jn, stem))
        if stem in seen:
            raise Refused("box %s is named by jobs %s and %s: a run id is single-use (MUST 3)" % (stem, seen[stem], jn))
        seen[stem] = jn
    ln = lanes.lane(lane_name)
    rl = r["lanes"]
    if not isinstance(rl, dict) or lane_name not in rl:
        raise Refused("the receipt does not name lane %s" % lane_name)
    for letter, spec in rl.items():
        mine = lanes._lanes.get(letter) if isinstance(letter, str) else None
        if mine is None or not isinstance(spec, dict) or spec.get("account") != mine.account or spec.get("prefix") != mine.prefix:
            raise Refused("receipt lane %r is not a lane of lanes.json with the same account and prefix" % (letter,))
    if r["lanes_sha256"] != _sha(canonical(rl).encode()) or r["caps_sha256"] != _sha(canonical(r["caps"]).encode()):
        raise Refused("the receipt lanes_sha256 or caps_sha256 is not the hash of its lanes or caps")
    caps = r["caps"]
    lc = (caps.get("lanes") or {}).get(lane_name) if isinstance(caps, dict) and isinstance(caps.get("lanes"), dict) else None
    if not isinstance(lc, dict) or lc.get("max_boxes") != ln.max_boxes or lc.get("parallel") != ln.parallel:
        raise Refused("the receipt caps for lane %s are not the caps lanes.json installs (max_boxes %d, parallel %d)" % (lane_name, ln.max_boxes, ln.parallel))
    hosts, shared = r["hosts"], r["shared_hosts"]
    if not isinstance(hosts, dict) or not set(hosts) <= set(jobs) or not isinstance(shared, list):
        raise Refused("the receipt hosts must be an object naming only receipt jobs, and shared_hosts a list")
    check_hosts({boxes[j]: h for j, h in hosts.items()}, shared)   # every box with a host: exact set, deny first, one host per box unless shareable
    mine_boxes = [s for s in boxes.values() if s.startswith(ln.prefix)]
    retries = rl[lane_name].get("retries", 0)
    if not isinstance(retries, int) or isinstance(retries, bool) or retries < 0:
        raise Refused("lane %s retries %r is not a count" % (lane_name, retries))
    need = max([_box_number(s) for s in mine_boxes] + [len(mine_boxes)]) + retries   # the b14 defect: the cap counts the highest reserved number
    if need > ln.max_boxes:
        raise Refused("lane %s needs a cap of %d (highest box number or count, plus retries); lanes.json allows %d" % (lane_name, need, ln.max_boxes))
    check_caps(lanes, lane_name, len(mine_boxes), retries)
    for key in FILE_HASHES:
        data = (file_bytes or {}).get(key)
        if not isinstance(data, bytes):
            raise Refused("cannot verify %s: the file is not here (the broker does not start on a receipt it cannot check)" % key)
        if r[key] != _sha(data):
            raise Refused("the receipt does not match: %s (that file changed after the preflight)" % key)
    if not _hex64(r["fixtures_sha256"]):
        raise Refused("the receipt fixtures_sha256 is not sha256")
    fb = file_bytes or {}
    bf, want = fb.get("broker_files"), r["broker_sha256"]
    if not isinstance(bf, dict) or not bf or not all(isinstance(k, str) and isinstance(v, bytes) for k, v in bf.items()):
        raise Refused("cannot verify broker_sha256: the broker files are not here")
    if not isinstance(want, dict) or not all(_hex64(v) for v in want.values()) or set(want) != set(bf):
        raise Refused("the receipt does not match: broker_sha256 names the files %s, the broker has %s" % (sorted(want) if isinstance(want, dict) else want, sorted(bf)))
    for name in sorted(bf):
        if want[name] != _sha(bf[name]):
            raise Refused("the receipt does not match: broker file %s changed after the preflight" % name)
    lf = fb.get("lanes_file")
    if not isinstance(lf, bytes) or not lf:
        raise Refused("cannot verify lanes_file_sha256: the lanes.json bytes are not here")
    if r["lanes_file_sha256"] != _sha(lf):
        raise Refused("the receipt does not match: lanes.json changed after the preflight")
    check_kinds_bytes(r, lane_name, fb.get("kinds_file"))
    return r


def check_kinds_bytes(receipt, lane_name, data):
    """MUST 21: the bytes of this lane's kinds.json are the bytes the preflight hashed. The broker calls it at the start and again before every mint (the broker reads kinds.json
    again on every loop turn). Raises Refused."""
    ks = receipt.get("kinds_sha256") if isinstance(receipt, dict) else None
    if not isinstance(ks, dict) or not _hex64(ks.get(lane_name)):
        raise Refused("the receipt has no kinds_sha256 for lane %s" % lane_name)
    if not isinstance(data, bytes) or not data:
        raise Refused("cannot verify kinds_sha256: kinds.json of lane %s is not here" % lane_name)
    if ks[lane_name] != _sha(data):
        raise Refused("the receipt does not match: kinds.json of lane %s changed after the preflight" % lane_name)


def stem_for(receipt, attempt, prefix):
    """The box the plan gave this job (MUST 3: the stem is the plan's, single-use, and the job text carries its names). None when the job is a job of another lane. Raises Refused
    for a job that is not in the receipt at all."""
    if attempt not in (receipt.get("jobs") or {}):
        raise Refused("job %s is not in the preflight receipt" % attempt)
    stem = receipt["boxes"][attempt]
    return stem if stem.startswith(prefix) else None


def verify_job(receipt, attempt, body):
    """A job file that is not in the receipt, or whose sha256 differs, is refused (a changed job after the receipt refuses the start). receipt: the inner "receipt"."""
    want = (receipt.get("jobs") or {}).get(attempt)
    if want is None:
        raise Refused("job %s is not in the preflight receipt" % attempt)
    if _sha(body) != want:
        raise Refused("job %s changed after the preflight receipt" % attempt)
    return True


def host_for_box(receipt, stem):
    """The database host the plan bound to this box (the receipt's hosts, by job, by box). Raises Refused when the box has none or the host fails host_ok (a box with no host gets no Azure key)."""
    boxes, hosts = receipt.get("boxes") or {}, receipt.get("hosts") or {}
    for job, s in boxes.items():
        if s == stem:
            h = hosts.get(job)
            if not h or not host_ok(h):
                raise Refused("box %s has no sprint database host in the preflight receipt (MUST 17)" % stem)
            return h
    raise Refused("box %s is not in the preflight receipt" % stem)


# #4895: a create with no clear answer keeps its firewall group, because Vultr can still make the instance, and an instance without a group takes all inbound.
# A teardown that knows of no instance of the stem therefore leaves a group younger than this for a later pass.
YOUNG_GROUP_SECS = 1800


def group_age(date_created, now):
    """"young", "old" or "undated" for the `date_created` of a Vultr firewall group. "undated" (no time, no zone, not a time, or further ahead of `now` than the window)
    is not proof that the group may be deleted."""
    try:
        made = datetime.datetime.fromisoformat(str(date_created).replace("Z", "+00:00"))
    except ValueError:
        return "undated"
    if made.tzinfo is None:
        return "undated"
    age = now - made.timestamp()
    if age < -YOUNG_GROUP_SECS:
        return "undated"
    return "young" if age < YOUNG_GROUP_SECS else "old"
