#!/usr/bin/env python3
"""START reads the account baseline itself (#2761 item 9; ernst TM-CA1216 MUST 21, 30; failure classes of #2763). Stdlib only; `python3 -I`.

The mr1214 baseline was a set of lead files. Here START reads the same lists from the API, with the read token, on the job account the broker is configured for, and builds the dict the broker
reads as `baseline.json` (the shape of make_lead_baselines.build_baseline, without the five side reads that the broker never judges). It is the round's baseline, written into the signed run
record's round, not a file anyone keeps.

  read_baseline(b)   b is the configured broker module. Returns the baseline dict. Raises Refused with a FIXED code:
    BASELINE_UNREADABLE   a list (the Durable Object namespace list too) answered anything but a whole 200 (a short or capped list proves nothing about absence)
    BASELINE_STEM_NAME    any name (a Durable Object namespace's owner script too) of a box stem shape, or of an mr1214 shape, is on the account (MUST 21: with the lock held, a stem-shaped name is a leftover of a dead round; COLLECT sweeps it)
    D1_UNREADABLE         a D1 database's table count could not be read
    D1_ZERO_TABLES        a D1 database reads 0 tables (the lead kit's "D1 baseline 0 tables" class: a read that came back empty is not a database with no tables)
    R2_UNREADABLE         a bucket's object count could not be read
    HYPERDRIVE_GUARD      a Hyperdrive config on the account points at pf-mysql* (or its host is unreadable): the one resident read kept from #2681 (MUST 21)
  The refusal never echoes a name or an id.
"""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from kinds import Refused  # noqa: E402


def _items(b, inv, kind):
    v = inv.get(kind)
    if not v or v["code"] != 200 or v["items"] is None or v["truncated"]:
        raise Refused("BASELINE_UNREADABLE", "an account list could not be read whole", kind if kind.isalpha() else None)
    return v


def read_baseline(b):
    tok, mint = b.readtok("sweep.tok"), b.readtok("mint.tok")
    inv = b.inventory(tok, mint, None)
    for kind in ("scripts", "kv", "hyperdrive", "r2", "d1", "dispatch", "tokens", "vectorize", "queues", "ca_certs", "zones", "subscriptions", "do"):
        _items(b, inv, kind)
    sd = inv.get("subdomain")
    if not sd or sd["code"] != 200:   # an account with no workers.dev subdomain answers 200 with no subdomain: that is an empty list, an unreadable answer is not
        raise Refused("BASELINE_UNREADABLE", "the workers subdomain could not be read")
    g = b.hyperdrive_guard(inv)
    if g["bad"] or g["unreadable"]:
        raise Refused("HYPERDRIVE_GUARD", "a Hyperdrive config on the job account points at the live database, or cannot be read")
    out = {"account": b.JOB_ACCT, "token_list": b.JOB_TOKEN_SHAPE}
    t = inv["tokens"]
    ids = [i for _k, i in sorted(t["items"].items())]
    if not ids:
        raise Refused("BASELINE_UNREADABLE", "the token list is empty")
    out["tokens"] = {"ids": ids, "policies_sha256": {t["items"][k]: t["pol"][k] for k in t["items"]}, "expires_on": {t["items"][k]: t["exp"].get(k) for k in t["items"]}}
    if any(not isinstance(h, str) for h in out["tokens"]["policies_sha256"].values()):
        raise Refused("BASELINE_UNREADABLE", "a token has no readable policies")
    s = inv["scripts"]
    out["scripts"] = {k: {"modified_on": s["mod"][k], "etag": s["etag"][k]} for k in s["items"]}
    if any(not (isinstance(m["modified_on"], str) and m["modified_on"] and isinstance(m["etag"], str) and m["etag"]) for m in out["scripts"].values()):
        raise Refused("BASELINE_UNREADABLE", "a script has no modified_on or etag")
    out["kv"] = {i: k for k, i in inv["kv"]["items"].items()}
    h = inv["hyperdrive"]
    out["hyperdrive"] = {i: {"name": k, "host": h["host"][k]} for k, i in h["items"].items()}
    out["ca_certs"] = {i: k for k, i in inv["ca_certs"]["items"].items()}
    out["zones"] = {i: k for k, i in inv["zones"]["items"].items()}
    for fam in ("vectorize", "queues", "dispatch", "subdomain"):
        out[fam] = sorted(inv[fam]["items"] or {})
    owners = [inv["do"]["owner"].get(n) for n in inv["do"]["items"]]
    if any(not isinstance(o, str) or not o for o in owners):   # a namespace whose owner cannot be read proves nothing
        raise Refused("BASELINE_UNREADABLE", "a Durable Object namespace has no readable owner script")
    try:
        b.par.check_baseline_clean(owners, b.LANES.all_prefixes())   # the owner names get the same stem check as every other name, BEFORE the namespace is baselined (MUST 21)
    except b.Refused:
        raise Refused("BASELINE_STEM_NAME", "a Durable Object namespace is owned by a script of a box stem shape or of an mr1214 shape")
    out["do"] = sorted(inv["do"]["items"])   # the resident Durable Object namespaces (pagefeather#3075): one whose owner is a WfP user script is not in `scripts`
    out["subscriptions"] = {i: k.split("#dup")[0] for k, i in inv["subscriptions"]["items"].items()}
    out["r2"] = {}
    for name in sorted(inv["r2"]["items"]):
        c, d = b.cf(tok, "GET", b.R2_USAGE_PATH % (b.JOB_ACCT, b.q(name)))
        r = d.get("result") if c == 200 and isinstance(d, dict) else None
        n = b._count(r.get("objectCount")) if isinstance(r, dict) else None
        if n is None:
            raise Refused("R2_UNREADABLE", "a bucket's object count could not be read")
        out["r2"][name] = n
    out["d1"] = {}
    for name, uid in sorted(inv["d1"]["items"].items()):
        c, d = b.cf(tok, "GET", b.D1_INFO_PATH % (b.JOB_ACCT, b.q(str(uid))))
        r = d.get("result") if c == 200 and isinstance(d, dict) else None
        n = b._count(r.get("num_tables")) if isinstance(r, dict) else None
        if n is None:
            raise Refused("D1_UNREADABLE", "a D1 database's table count could not be read")
        if n == 0:
            raise Refused("D1_ZERO_TABLES", "a D1 database reads 0 tables")
        out["d1"][uid] = {"name": name, "tables": n}
    try:
        b.par.check_baseline_clean(b._baseline_names(out), b.LANES.all_prefixes())
    except b.Refused:
        raise Refused("BASELINE_STEM_NAME", "the account holds a name of a box stem shape or of an mr1214 shape")
    return out
