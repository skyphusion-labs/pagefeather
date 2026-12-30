#!/usr/bin/env python3
"""The fixed facts of a conformance round (#2761, epic #2758 item 4): the 9 kinds, their permissions, token life, Azure hosts and box caps.

Everything here is code, not an input (ernst TM-CA1216 MUST 26): a dispatcher chooses a sha, a mode and a subset of these 9 names, and nothing else.
Ported from the mr1214 lead kit (gen.py, check-kinds.py). Stdlib only; runs under `python3 -I`.

Refusals are `Refused` with a FIXED code and fixed text. A refusal never echoes an input value (MUST 25e, MUST 5): a code in a job summary is safe,
an exception string that holds a dispatcher value is not.
"""
import collections
import hashlib
import re
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "../broker"))
from parallel import AZURE_DOMAIN, LANE_CAPS, ROUND_BOX_CAP, SPRINT_SERVERS  # noqa: E402

TEST_ACCOUNT = "32ce15b8adb82f5a85b67d6c46b28177"   # the one Cloudflare test account (the repo holds it already, tests/*/terraform/main.tf)

TAG_RE = re.compile(r"^cq[a-z0-9]{4}$")                      # the round tag the lead ruled: 6 characters, as mr1214 was
STEM_RE = re.compile(r"^cq[a-z0-9]{4}[pw]-b[0-9]{2}$")       # a box stem: <tag><lane>-b<NN>, 11 characters, as mr1214p-b01 was
SHA_RE = re.compile(r"^[0-9a-f]{40}$")
LANES = ("p", "w")
MODES = ("canary", "round")

TOKEN_CAP_S = 24 * 3600     # MUST 22: a box token lives 24 h at most
MARGIN_S = 3600             # life is the arm budget plus this margin (check-kinds.py: budget <= life <= budget + 3600)
SUITE_ARMS = ("wp", "wc", "wc-api")
# The latency arm (lt1218, TM-LT1218 MUST 23): 900 s for 360 s of load (3 routes x 2 client levels x 60 s). The SAME number is the XTRA term of the box-job.sh budget (line "NSUITE=0; XTRA=0")
# and the `tmo -k 30 900` around the arm in box-job.sh, and tests/conformance/round/latency_test.py compares the three. It runs in no upgrade or import job.
ARM_BOUND_S = {"serial": 1800, "cache": 2700, "import": 5400, "upgrade": 3600, "latency": 900}   # the box-job.sh budget formula, per named arm
LATENCY_ARM = "latency"
# MUST 7: the worst case of requests one round can send, written once. It is the jobs that carry the arm x 3 routes x 2 client levels x the per step ceiling of load.py (30000).
# A test computes it from FIXED and the profile and compares: a larger number is a reviewed change to this line.
LATENCY_ROUND_REQ_MAX = 4 * 3 * 2 * 30000
# The only keys a job input may hold (MUST 1): the planner writes these and nothing else, so no dispatcher value, B, SITES, LEVELS, SECONDS or LOAD_MODE can reach a box job.
INPUT_KEYS = frozenset({"SITE_KIND", "SITE_TAG", "SITE_WP", "SITE_WC", "SITE_WCAPI", "SITE_STORE", "ARMS", "ARM_SECS", "MYSQL_PROVIDER", "WP_STORE", "PF_SHA", "MODE"})   # MODE: canary or round (#3376)
FINAL_SECS = 600            # box-job.sh FINAL_SECS: the limit of redact.py and of each of the two scans of the last step
INSTALL_S = 3 * FINAL_SECS + 7200   # the three limits of the last step, plus installs, adds and the rest of the finalize (box-job.sh BUDGET)
# #4732: the repeat runs of the failed tests of one suite arm, in seconds (box-job.sh REPEAT_SECS, REPEAT_EVIDENCE_SECS, REPEAT_PREPARE_SECS; box-repeats-test.sh compares them):
# the longest the two repeat runs can take: the counted run and the recorded run, and for each its prepare, its KILL time (REPEAT_KILL_S) and one read (REPEAT_PARSE_SECS);
# one more read for the counts that are written before the recorded run.
REPEAT_ARM_S = 3600 + 900 + 2 * (300 + 600) + 3 * 80

# ARM_SECS of a suite arm, per mode. A round gives each suite arm 14400 s (the mr1214 value). The canary used to give 1800 s, the smallest value box-job.sh accepts
# (line 628: ARM_SECS must be 1800 to 36000, refused below); round cqm3n5 cut the wp arm of w-kind-a and w-b-dosql at it, and the wc arm alone ran 3580 to 6694 s on
# every full round on record, so a 1800 s canary could never finish its arms (pagefeather#3320). The canary now caps each suite arm at 9000 s: 1.34 x the longest
# arm ever measured (wc on w-kind-a, 6694 s), under the round's 14400 s. The canary keeps EVERY arm of the job (serial, wp, wc, wc-api, import, upgrade). Import and
# upgrade arms have their own fixed bounds and no ARM_SECS, so they run as they are. A cut is still classed ARM_CUT (classify.arm_cut_only), but now only a real overrun is one.
ARM_SECS = {"round": 14400, "canary": 9000}
# The measured suite-arm durations behind the canary cap, in seconds: Playwright's `duration` of the `arm <arm> tests:` line of conditions.txt, one full round each
# (round rc1212, sha 5c54b93d, ARM_SECS 14400, wp suite of 22 tests): docs/results-raw/rc1212/conditions-b11.txt (approach A), -b12.txt (WfP kind a), -b13.txt (WfP b-dosql;
# its wc and wc-api arms are no longer planned there, #1572). Paid dosql (docs/results-raw/az1212/conditions-p1.txt, -p2.txt, wp only) ran the wp arm in 350 and 306 s.
# LIMIT: no shipped record holds a duration of the wp arm at the 118 test pin (#3033; round cq23hyw kept none, and cqm3n5 read none: its arms were cut or removed
# unread), so the wp rows are the 22 test figures. At 5.4 x the tests, linear, wp would run about 2600 s on kind a, inside the cap. Re-measure when a round reports it.
MEASURED_ARM_S = {
    "p-approach-a": {"wp": 451, "wc": 6273, "wc-api": 829},
    "w-kind-a": {"wp": 477, "wc": 6694, "wc-api": 885},
    "w-b-dosql": {"wp": 314},
}
CANARY_MARGIN = 1.25   # the canary cap must stay at least this far above the longest measured suite arm (a test pins it)
# #3376: the box knows its mode by the MODE job input (plan._job writes it on every job), never by ARM_SECS: the cap moves (#3320 raised it from 1800 to 9000).
# A canary aborts at its first defect: every other box ends `aborted`, and its stored line is "<first stem> <its CODE>" in exactly this shape (cstate, collect, results).
ABORT_LINE_RE = re.compile(r"(cq[a-z0-9]{4}[pw]-b[0-9]{2}) ([A-Z0-9_]{1,40})")

# Caps (MUST 26): boxes per round are the planned boxes plus retries, one automatic re-run per box, and never more than these numbers.
RERUNS_PER_BOX = 1
RETRIES_PER_LANE = 2                   # the re-runs a lane may spend in one round (mr1214 plan: retries 2 per lane)
LANE_BOX_CAP = {lane: boxes for lane, (boxes, _) in LANE_CAPS.items()}
GLOBAL_BOX_CAP = ROUND_BOX_CAP
OTHER_USERS_HYPERDRIVE = 4             # a baseline fact of the test account (mr1214 plan); START overwrites it from its own baseline read

# MUST 17, 30: the database host is bound per job from this fixed set, never from a record or an input. The five servers are the sprint servers made for
# mr1214; the NAMES keep the mr1214 prefix (a server is not renamed with the round tag).
AZURE_SERVERS = SPRINT_SERVERS
P_MYSQL_1, P_MYSQL_2, W_MYSQL_1, W_MYSQL_2, W_MYSQL_3 = AZURE_SERVERS
AZURE_HOSTS = frozenset(s + AZURE_DOMAIN for s in AZURE_SERVERS)
LIVE_HOST_MARK = "pf-mysql"            # pf-mysql-test is the live ggc.sh database; the deny wins over the set and is checked first

FIXTURE_OBJECTS = ["wp-test-fixtures/sample-store/20261112-e84daed3e686.sql.gz"]

BROWSER_RUN_WRITE = "Browser Run Write"
BROWSER_RUN_WRITE_ID = "adddda876faa4a0590f1b23a038976e4"   # from the account permission groups (lead kit, read 2026-12-16)

_SAFE_SUBJECT = re.compile(r"^[a-z0-9][a-z0-9-]{0,39}$")


def safe(subject):
    """A job or kind name that looks like one, else "?". Nothing a dispatcher or a box typed reaches a log through here."""
    return subject if isinstance(subject, str) and _SAFE_SUBJECT.fullmatch(subject) else "?"


class Refused(Exception):
    """A refusal with a fixed code and fixed text. `subject` is kept only when it looks like a fixed name (a job or kind name), else it reads "?"."""

    def __init__(self, code, text, subject=None):
        self.code, self.text = code, text
        self.subject = None if subject is None else safe(subject)
        Exception.__init__(self, "%s: %s%s" % (code, text, (" [%s]" % self.subject) if self.subject else ""))


Kind = collections.namedtuple("Kind", "name lane n site_kind arms row kindkey server extra doc")
_PRE = (("WP_STORE", "preloaded"),)
FIXED = (
    Kind("p-approach-a", "p", 1, "approach-a", "serial wp wc wc-api latency", "conf", "approach-a-az", P_MYSQL_1, _PRE, "deploy/README.md:130"),
    Kind("p-paid-dosql", "p", 2, "paid-dosql", "wp latency", "conf", "paid-dosql", None, (), "docs/guide/start-here.md:58"),
    Kind("p-upgrade-a", "p", 3, "approach-a", "upgrade", "upg", "approach-a-az-upg", P_MYSQL_2, (), "deploy/README.md:130"),
    Kind("p-upgrade-paid-dosql", "p", 4, "paid-dosql", "upgrade", "upg", "paid-dosql-upg", None, (), "docs/guide/start-here.md:58"),
    Kind("w-kind-a", "w", 1, "a", "wp wc wc-api latency", "conf", "kind-a-az", W_MYSQL_1, (), "deploy/wfp/README.md:80"),
    Kind("w-b-dosql", "w", 2, "b-dosql", "wp latency", "conf", "b-dosql", None, (), "deploy/wfp/README.md:80"),
    Kind("w-site-import", "w", 3, "a", "import", "imp", "kind-a-az-imp", W_MYSQL_2, (), "deploy/wfp/README.md:80"),
    Kind("w-upgrade-kind-a", "w", 4, "a", "upgrade", "upg", "kind-a-az-upg", W_MYSQL_3, (), "deploy/wfp/README.md:80"),
    Kind("w-upgrade-b-dosql", "w", 5, "b-dosql", "upgrade", "upg", "b-dosql-upg", None, (), "deploy/wfp/README.md:80"),
)
KIND_NAMES = tuple(k.name for k in FIXED)
BY_NAME = {k.name: k for k in FIXED}

# Approach A (deploy/deploy.sh VARIANT=a, a standalone Worker) and WfP kind a (deploy/wfp/site --kind a). Each grant names the call that needs it (#4758).
_AZ = ["Workers Scripts Write",       # the Worker: wrangler deploy and delete, /workers/scripts reads, /workers/subdomain
       "Workers KV Storage Write",    # the object cache namespace <site>-oc (deploy/terraform)
       "Workers R2 Storage Write",    # the media bucket, and the Terraform state bucket with S3 keys made from this token
       "Hyperdrive Write"]            # the Hyperdrive config of the site's MySQL (deploy/terraform)
# pf#5126: each set below ran its box commands on the paid test account with exactly these grants (2026-12-30, search off). Search on needs
# Vectorize Write and Workers AI Read (deploy/wfp/README.md); no kind turns search on, and preflight token-grants is red if one does.
_WFP = ["Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write"]
_PAID = ["Workers Scripts Write", "Workers R2 Storage Write"]
_KA = ["Workers Scripts Write",       # the user Worker, the dispatch namespace and the dispatcher, the script settings, /workers/subdomain
       "Workers KV Storage Write",    # the site map entry
       "Workers R2 Storage Write",    # the media bucket, the recorded settings and the snapshots (S3 keys made from this token)
       "Hyperdrive Write"]            # the Hyperdrive config of the site's MySQL
# The permission NAMES of each kind. A kind whose job runs a suite arm carries Browser Run Write (box-job.sh drives Browser Run with the box token).
PERMISSIONS = {
    "approach-a-az": _AZ + [BROWSER_RUN_WRITE], "approach-a-az-upg": list(_AZ),
    "paid-dosql": _PAID + [BROWSER_RUN_WRITE], "paid-dosql-upg": list(_PAID),
    "kind-a-az": _KA + [BROWSER_RUN_WRITE], "kind-a-az-upg": list(_KA), "kind-a-az-imp": list(_KA),
    "b-dosql": _WFP + [BROWSER_RUN_WRITE], "b-dosql-upg": list(_WFP),
}
KINDKEY_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,19}$")   # the broker's kind-name grammar


def fake_id(name):
    """OFFLINE tests only: the id build_kinds gives a permission name under fake_ids. Not a mintable id."""
    return hashlib.sha256(name.encode()).hexdigest()[:32]


ARM_SECS_MIN, ARM_SECS_MAX = 1800, 36000   # the range box-job.sh accepts (line 628)


def budget(inputs):
    """The time the token must outlive: the formula of box-job.sh and of check-kinds.py. A bad ARMS or ARM_SECS is a fixed Refused code that never holds the value (MUST 25e)."""
    a, s = inputs.get("ARMS", "wp wc wc-api"), inputs.get("ARM_SECS", "36000")
    if not isinstance(a, str):
        raise Refused("ARMS_BAD", "ARMS is not a string")
    if not isinstance(s, str) or re.fullmatch(r"[0-9]{1,6}", s) is None or not ARM_SECS_MIN <= int(s) <= ARM_SECS_MAX:
        raise Refused("ARM_SECS_BAD", "ARM_SECS is not a whole number of seconds from 1800 to 36000")
    arms, secs = a.split(), int(s)
    if any(x not in SUITE_ARMS and x not in ARM_BOUND_S for x in arms):   # MUST 24: an arm with no bound is refused, never free (an unknown arm used to add 0 s and let a token end before its job)
        raise Refused("ARMS_BAD", "ARMS names an arm that has no time bound")
    return sum(x in SUITE_ARMS for x in arms) * (secs + REPEAT_ARM_S) + sum(ARM_BOUND_S[x] for x in arms if x in ARM_BOUND_S) + INSTALL_S


def has_suite_arm(inputs):
    a = inputs.get("ARMS", "wp wc wc-api")
    return isinstance(a, str) and any(x in SUITE_ARMS for x in a.split())


def life_for(inputs, mode):
    """(life_s, reason) for a job: the arm budget plus MARGIN_S, refused over TOKEN_CAP_S (MUST 22)."""
    b = budget(inputs)
    life = b + MARGIN_S
    if life > TOKEN_CAP_S:
        raise Refused("LIFE_OVER_CAP", "the arm budget plus margin is over the 24 h token cap")
    reason = ("%s mode, arms '%s': budget %d s by the box-job.sh formula (suite arms x (ARM_SECS %s plus %d s of repeat runs), serial 1800, cache 2700, import 5400, upgrade 3600, latency 900, plus %d s of installs and finalize) "
              "plus %d s margin, one box for the row" % (mode, inputs.get("ARMS", ""), b, inputs.get("ARM_SECS", "unset"), REPEAT_ARM_S, INSTALL_S, MARGIN_S))
    return life, reason


def life_problems(life_s, b, reason):
    """The token-life rules both the planner and check-kinds apply. Returns a list of (code, text)."""
    out = []
    if not isinstance(life_s, int) or isinstance(life_s, bool):
        return [("LIFE_NOT_INT", "life is not a whole number of seconds")]
    if life_s > TOKEN_CAP_S:
        out.append(("LIFE_OVER_CAP", "life is over the 24 h cap"))
    if life_s < b:
        out.append(("LIFE_BELOW_BUDGET", "life is below the arm budget"))
    if life_s > b + MARGIN_S:
        out.append(("LIFE_ABOVE_MARGIN", "life is above budget plus the margin"))
    if not reason:
        out.append(("LIFE_NO_REASON", "life has no reason"))
    return out


def host_denied(host):
    return not isinstance(host, str) or LIVE_HOST_MARK in host.lower()


def host_ok(host):
    """One of the five exact sprint hosts. The deny of pf-mysql* wins first; no pattern, no case folding."""
    return isinstance(host, str) and not host_denied(host) and host in AZURE_HOSTS


def check_caps(planned, retries=None, lane_cap=None, global_cap=None):
    """MUST 26. planned: {lane: boxes}; retries: {lane: re-runs}. Raises Refused CAP_EXCEEDED when planned plus retries is over a cap, or a lane's retries are
    more than its planned boxes allow (one automatic re-run per box). The caps are code constants; the arguments exist so a test can lower them."""
    retries = {ln: RETRIES_PER_LANE for ln in planned} if retries is None else retries
    lane_cap = LANE_BOX_CAP if lane_cap is None else lane_cap
    global_cap = GLOBAL_BOX_CAP if global_cap is None else global_cap
    total = 0
    for ln in sorted(planned):
        n, r = planned[ln], retries.get(ln, 0)
        if ln not in lane_cap or not isinstance(n, int) or not isinstance(r, int) or n < 0 or r < 0:
            raise Refused("CAP_BAD_LANE", "a lane is unknown or its box count is not a whole number")
        if r > n * RERUNS_PER_BOX:
            raise Refused("CAP_RETRIES", "a lane has more re-runs than one per box")
        if n + r > lane_cap[ln]:
            raise Refused("CAP_EXCEEDED", "planned boxes plus retries are over the lane cap", ln)
        total += n + r
    if total > global_cap:
        raise Refused("CAP_EXCEEDED", "planned boxes plus retries are over the round cap")
    return total
