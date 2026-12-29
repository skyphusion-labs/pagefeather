"""config.py: the FIXED configuration of a live conformance round (pagefeather #2760, epic #2758, ernst TM-CA1216 MUST 4, 17, 31.4).

Everything a round may not take from a run record, an input, a box or the environment is here, in reviewed repo code: the lanes (p and w), the box plan and region, the stem grammar, the caps, the
Azure host set (parallel.SPRINT_AZURE_HOSTS), the Cloudflare account ids, the results bucket and the zone. No decision value comes from the environment (MUST 31.4); only secrets do, through pins.py.
Nothing here reads a file, a seat or a lead directory. The tag of a round (`cq` + 4 of [a-z0-9]) is made by START and is an argument, never a constant.
A constant that is None is NOT YET SET in the repo: lanes_obj refuses it by NAME (fail closed) until a reviewed PR sets it.
"""
import re, secrets as _secrets
import parallel as par
from parallel import LANE_CAPS, PARALLEL_BOX_CAP, Refused

BOX_PLAN = "vhf-3c-8gb"                 # Vultr high frequency, 3 vCPU, 8 GB; fixed here, never an input (TM-CA1216 MUST 26)
BOX_REGION = "lax"                      # the Vultr region; fixed here
LANE_ACCOUNT_PREFIX = "32ce15b8"        # the Cloudflare TEST account: a round is refused on any other account (production is par.FORBIDDEN_ACCOUNT_PREFIXES)
ZONE_LANE = "p"                         # the one lane that may hold a zone resource (parallel.parse_lanes: one zone lane per zone)

# The ids of the round. JOB_ACCOUNT is the test account the repo already names (tools/box/tests/prebox-test.py). results_account, results_bucket and azure_admin_user were set by the lead's ca1216 follow-up PR; zone_id stays None (no zone resource).
CONSTANTS = {
    "job_account": "32ce15b8adb82f5a85b67d6c46b28177",   # serves both lanes
    "results_account": "b7fc7545ad31c86bc8da95d772581621",  # the free test account: holds the results bucket; in no lane
    "results_bucket": "pf-conformance-results",             # one bucket name for both lanes (the prefix of an object is the lane's stem)
    "marker_bucket": "pf-conformance-open",                 # #4764: one open-round marker per round, for the monitor outside GitHub Actions; same account and key pair as the results bucket
    "zone_id": None,                                      # optional: the zone of the zone lane; None means no zone resource is allowed
    "azure_admin_user": "pfadmin",                        # the MySQL admin login of the five sprint servers (a login name, not a secret; az mysql flexible-server list, 2026-12-17)
}
# the workflow secret names (GitHub secret names cannot hold "-"); each one has a pin (pins.py, MUST 31). A server password is AZ_MYSQL_ADMIN_PASSWORD_<HOST, upper case, "-" to "_">.
SECRET_NAMES = {"mint.tok": "CF_MINT_TOKEN", "sweep.tok": "CF_SWEEP_TOKEN", "vultr.key": "VULTR_API_KEY",
                "r2_key_id": "RESULTS_R2_ACCESS_KEY_ID", "r2_secret": "RESULTS_R2_SECRET_ACCESS_KEY"}


def round_hosts():
    """The five sprint servers a round may use (the lane-bound ones; the old rc1212 server is not one)."""
    return sorted(par.SPRINT_AZURE_HOSTS)


def azure_secret_name(server):
    """AZ_MYSQL_ADMIN_PASSWORD_MR1214P_MYSQL_1 for the server mr1214p-mysql-1."""
    return "AZ_MYSQL_ADMIN_PASSWORD_" + str(server).upper().replace("-", "_")
REQUIRED = ("job_account", "results_account", "results_bucket")
TAG_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"


def new_tag(rand=None):
    """A per-run tag: `cq` + 4 chars of [a-z0-9] (lead ruling, ca1216). START calls this once and writes the tag into the signed run record."""
    pick = rand or _secrets.choice
    t = "cq" + "".join(pick(TAG_ALPHABET) for _ in range(4))
    if not par.TAG_RE.fullmatch(t):
        raise Refused("the new tag is not cq + 4 of [a-z0-9]")
    return t


def lanes_obj(tag, consts=None):
    """The lanes object (schema 2) for one round, built in process from this file. `consts` is a TEST SEAM (a dict shaped like CONSTANTS); START and COLLECT never pass it. par.parse_lanes then judges
    the object with every refusal it has. Raises Refused for a missing or unfit value; the message names the constant, never the value."""
    c = CONSTANTS if consts is None else consts
    if not isinstance(tag, str) or not par.TAG_RE.fullmatch(tag):
        raise Refused("the round tag is not cq + 4 of [a-z0-9]")
    for k in REQUIRED:
        if not isinstance(c.get(k), str) or not c[k]:
            raise Refused("config constant %s is not set in the repo" % k)
    acct, res, zone, bucket = c["job_account"], c["results_account"], c.get("zone_id") or None, c["results_bucket"]
    if not par.ACCOUNT_RE.fullmatch(acct) or not acct.startswith(LANE_ACCOUNT_PREFIX):
        raise Refused("config constant job_account is not the conformance test account")
    obj = {"schema": 2, "tag": tag,
           "accounts": {acct: {"token_shape": "account", "zone_id": zone}},
           "results": {"account": res, "buckets": {ln: bucket for ln in par.LANE_LETTERS}},
           "lanes": {ln: {"account": acct, "prefix": "%s%s-" % (tag, ln), "max_boxes": LANE_CAPS[ln][0], "parallel": LANE_CAPS[ln][1], "zone": bool(zone) and ln == ZONE_LANE} for ln in par.LANE_LETTERS},
           "declared": {}}
    par.parse_lanes(obj)   # a bad id, the results account on a lane, a production account: refused here, before anything else
    return obj


def lanes(tag, consts=None):
    """(Lanes, canonical bytes of the object): the bytes are what the preflight receipt hashes (MUST 21)."""
    obj = lanes_obj(tag, consts)
    return par.parse_lanes(obj), par.lanes_bytes(obj)
