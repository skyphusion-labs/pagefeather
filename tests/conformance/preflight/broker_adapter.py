"""The ONE file where the preflight meets the broker's rules (TM-MR1214 MUST 21; #2545).

MUST 21: the preflight is a guard only when it CALLS the broker's own functions (owned names, live_server_ref, the scope and
life checks) and never copies them. The broker moves into the repo under #2545 (seat strummer-mr1214-broker); until its
module API is published, the functions below are an INTERIM reading of TM-MR1214 MUST 3, 4, 9, 14, 17 and 20, written here so
the preflight can run today. When the broker module lands, replace the body of each function with a call into it (a one-file
change: nothing else in preflight.py names a rule). `SOURCE` goes into the receipt, so a receipt made on the interim rules is
visibly not one made on the broker's.

Interface (what preflight.py calls):
  SOURCE                                   str: "interim" or the broker module path and version
  lane_problems(lanes) -> [str]            MUST 2, 10: prefix grammar, no prefix that starts another, the account is allowed
  box_stem(box) -> str                     MUST 3: the stem of a box ("mr1214p-b07"); the lane prefix plus the run id
  owned(stem, name) -> bool                MUST 4: the ONE function that decides "owned"
  live_server_refs(blob, forbidden) -> [str]   MUST 20c: names of the live server found in a text (also URL-encoded)
  token_life_problem(budget_s, ttl_s, reason) -> str or None    MUST 14 (3 h normal; up to 24 h only with a stated reason)
  PRODUCTION_ACCOUNT_PREFIX, TOKEN_CAP_S, NORMAL_LIFE_S, HYPERDRIVE_FREE
"""
import re, urllib.parse

SOURCE = "interim:preflight/broker_adapter.py (TM-MR1214, until the #2545 broker module is importable)"
PRODUCTION_ACCOUNT_PREFIX = "fabcb25d"   # MUST 10: no lane on production without Conrad's decision on the epic
TOKEN_CAP_S = 24 * 3600                  # MUST 7 of rc1212 (#2450)
NORMAL_LIFE_S = 3 * 3600                 # MUST 14: a normal box token lives 3 h or less
HYPERDRIVE_FREE = 25                     # MUST 9: free Hyperdrive configs per account
LANE_PREFIX = re.compile(r"^mr1214[a-z]-$")   # MUST 2 (the round tag is data; the grammar is the sprint's)
OWNED_BASES = ("", "wp-", "wp-wfp-", "wp-wfp-probe-", "pf-sa-", "site-")   # MUST 4: the product's name shapes around a stem


def lane_problems(lanes, round_tag):
    probs = []
    prefixes = {}
    for ln, l in sorted(lanes.items()):
        pre = l.get("prefix", "")
        if not re.match(r"^%s[a-z]-$" % re.escape(round_tag), pre):
            probs.append("lane %s: prefix %r does not match %s[a-z]- (MUST 2)" % (ln, pre, round_tag))
        prefixes[ln] = pre
        if l.get("account", "").startswith(PRODUCTION_ACCOUNT_PREFIX):
            probs.append("lane %s is on production %s...: not cleared (MUST 10); lane W runs on 32ce15b8 unless Conrad decides on the epic" % (ln, PRODUCTION_ACCOUNT_PREFIX))
    for a, pa in prefixes.items():
        for b, pb in prefixes.items():
            if a != b and pa and pb and (pa.startswith(pb) or pb.startswith(pa)):
                probs.append("lane %s prefix %s and lane %s prefix %s: one starts with the other (MUST 2)" % (a, pa, b, pb))
    return probs


def box_stem(box):
    return box


def owned(stem, name):
    """MUST 4. A name is owned by a box when it is the stem, or the stem (with or without its hyphens: a site name cannot hold
    one) after one of the product's fixed bases."""
    flat = stem.replace("-", "")
    for base in OWNED_BASES:
        for s in (stem, flat):
            if name.startswith(base + s):
                return True
    return False


def live_server_refs(blob, forbidden):
    """MUST 20c: any of the forbidden names in a text, plain, lower-cased or URL-encoded (twice), hyphens included."""
    seen = []
    cand = {blob.lower()}
    for _ in range(2):
        cand |= {urllib.parse.unquote(c) for c in list(cand)}
    for f in forbidden:
        for c in cand:
            if f.lower() in c or f.lower().replace("-", "") in c.replace("-", ""):
                seen.append(f)
                break
    return seen


def token_life_problem(budget_s, ttl_s, reason):
    if ttl_s > TOKEN_CAP_S:
        return "the token lives %d s, past MUST 7's 24 h cap (#2450)" % ttl_s
    if budget_s > TOKEN_CAP_S:
        return "the job's time budget is %d s (%.1f h), over MUST 7's 24 h cap (#2450); lower ARM_SECS or name fewer arms" % (budget_s, budget_s / 3600.0)
    if budget_s > ttl_s:
        return "the job's time budget is %d s but the token lives %d s: the job would refuse to start (exit 18)" % (budget_s, ttl_s)
    if ttl_s > NORMAL_LIFE_S and not reason:
        return "the token lives %d s (> 3 h, MUST 14): a row that needs it states why in token_life_reason" % ttl_s
    return None
