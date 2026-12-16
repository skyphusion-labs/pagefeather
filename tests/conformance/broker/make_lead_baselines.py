#!/usr/bin/env python3
"""Turns the lead's mr1214 baseline reads into the broker's lead files (offline, pure; no network, no credential). Base: the rc1212 make_lead_baselines.py (R6).

Usage: python3 -I make_lead_baselines.py TAG IN_DIR OUT_DIR
  TAG the round tag (cq + 4 of [a-z0-9]); the lanes come from config.py (parallel.py checks them); one baseline is built for EVERY account in it (the results account has no baseline here: no lane sits on it, MUST 8)
  IN_DIR  the baseline files of the lead (PFX_*.json, PFX = the first 4 characters of the account id)
  OUT_DIR the broker's lead dir: baseline_<account8>.json per lane account (files 0600, the dir 0700 if it is made here)

Inputs per account PFX, each a JSON list unless noted:
  PFX_scripts (id, modified_on, etag)   PFX_kv (id, title)   PFX_hyperdrive (id, name, origin.host: the host is pinned per id)   PFX_ca_certs (id, name)   PFX_d1 (uuid, name, and num_tables or tables)
  PFX_r2 (name) with PFX_r2_current_counts (bucket, objects): the bucket list and the CURRENT object counts must name the same buckets (PFX_r2_counts is analytics and is NOT used).
  PFX_vectorize (name)   PFX_queues (queue_name)   PFX_dispatch (namespace_name)   PFX_zones (id, name)   PFX_workers_subdomain (object {"subdomain": ...})
  tokens: PFX_account_tokens; each item needs id, name, expires_on and its policies (in the item, or in PFX_token_policies {id: policies})
  PFX_subscriptions (id, rate_plan): the subscriptions of the account; any change is a non-clean diff in the broker, never swept
  MUST 22 reads, kept beside the diff and not judged by the broker: PFX_script_detail (dict), PFX_zone_detail (dict), PFX_dispatch_scripts (list), PFX_do_namespaces (list), PFX_audit_newest (dict).
  Each must be present: a missing one refuses (an unread list proves nothing). Each is checked for content (check_extras): an empty read where the account has the thing refuses.
Optional side files: PFX_token_policies ({id: policies}), PFX_d1_tables ({uuid: table count}).
A token named mr1214-baseline-read* is the lead's own read token: it is dropped (the broker then treats it as a new, unknown token if it still exists).
Fail closed: a missing file, a missing policies list, a missing table count, a bucket without a current count, a baseline that already holds a name of any mr1214 shape: nothing is written.
"""
import hashlib, json, os, re, sys

sys.path.append(os.path.dirname(os.path.abspath(__file__)))   # python3 -I keeps the script directory out of sys.path
import parallel as par   # noqa: E402
import config   # noqa: E402
READ_TOKEN_PREFIX = "mr1214-baseline-read"
EXTRA = (("script_detail", dict), ("zone_detail", dict), ("dispatch_scripts", list), ("do_namespaces", list), ("audit_newest", dict))   # (file suffix, type): MUST 22 reads kept beside the diff


Refused = par.Refused


def pol_hash(policies):
    """The same hash as broker.pol_hash: sha256 of the canonical JSON of a token's policies."""
    return hashlib.sha256(json.dumps(policies, sort_keys=True, separators=(",", ":")).encode()).hexdigest()


def _list(files, name):
    v = files.get(name)
    if not isinstance(v, list):
        raise Refused("%s.json is missing or is not a list" % name)
    return v


def _field(x, k, what, typ=str):
    v = x.get(k) if isinstance(x, dict) else None
    if not isinstance(v, typ) or (typ is str and not v) or isinstance(v, bool):
        raise Refused("%s: item without a usable %s" % (what, k))
    return v


def _plan(x):
    """R6 (lead 5): the live API gives rate_plan as an object {"id": ...}; the plan name is its id (the same rule as broker.parse_list)."""
    if isinstance(x, dict) and isinstance(x.get("rate_plan"), dict):
        return dict(x, rate_plan=x["rate_plan"].get("id"))
    return x


def _tokens(items, pfx, side):
    """One token list -> {"ids","policies_sha256","expires_on"}. Every token needs a policies list (pinned as a hash); the lead's own read token is dropped."""
    ids, pol, exp = [], {}, {}
    for x in items:
        nm = _field(x, "name", pfx + " token")
        if nm.startswith(READ_TOKEN_PREFIX):
            continue
        i = _field(x, "id", pfx + " token")
        if not re.fullmatch(r"[0-9a-f]{32}", i):
            raise Refused("%s token id %s is not 32 hex" % (pfx, i[:8]))
        pl = x.get("policies") if isinstance(x.get("policies"), list) else side.get(i)
        if not isinstance(pl, list):
            raise Refused("%s token %s (%s): no policies in the file; the broker pins a policies hash for EVERY token" % (pfx, i[:8], nm))
        if "expires_on" not in x:   # R6 (lead 5): the live token list OMITS expires_on for a token with no end date; the broker reads that as None, so the baseline pins null
            x = dict(x, expires_on=None)
        ids.append(i); pol[i] = pol_hash(pl); exp[i] = x["expires_on"]
    if not ids:
        raise Refused("%s: no baseline tokens" % pfx)
    return {"ids": ids, "policies_sha256": pol, "expires_on": exp}


def build_baseline(acct, files, pfx=None):
    """files: {file stem: parsed JSON}. Returns the dict the broker reads as baseline_<account8>.json. pfx: the file prefix (default: the first 4 characters of the account id)."""
    pfx = pfx or acct[:4]
    tok_stem, shape = "account_tokens", "account"
    f = lambda s: files.get(pfx + "_" + s)
    L = lambda s: _list(files, pfx + "_" + s)
    out = {"account": acct, "token_list": shape}
    side = f("token_policies") if isinstance(f("token_policies"), dict) else {}
    out["tokens"] = _tokens(L(tok_stem), pfx, side)
    out["subscriptions"] = {_field(x, "id", "subscriptions"): _field(_plan(x), "rate_plan", "subscriptions") for x in L("subscriptions")}
    out["scripts"] = {_field(x, "id", "script"): {"modified_on": _field(x, "modified_on", "script"), "etag": _field(x, "etag", "script")} for x in L("scripts")}
    out["kv"] = {_field(x, "id", "kv"): _field(x, "title", "kv") for x in L("kv")}
    out["hyperdrive"] = {_field(x, "id", "hyperdrive"): {"name": _field(x, "name", "hyperdrive"),
                                                         "host": _field(x.get("origin") if isinstance(x.get("origin"), dict) else {}, "host", "hyperdrive origin")} for x in L("hyperdrive")}   # R2 ernst 11: the origin host is pinned per id
    out["ca_certs"] = {_field(x, "id", "ca_certs"): _field(x, "name", "ca_certs") for x in L("ca_certs")}
    out["zones"] = {_field(x, "id", "zones"): _field(x, "name", "zones") for x in L("zones")}
    out["vectorize"] = [_field(x, "name", "vectorize") for x in L("vectorize")]
    out["queues"] = [_field(x, "queue_name", "queues") for x in L("queues")]
    out["dispatch"] = [_field(x, "namespace_name", "dispatch") for x in L("dispatch")]
    sd = f("workers_subdomain")
    out["subdomain"] = [_field(sd, "subdomain", "workers_subdomain")] if isinstance(sd, dict) and sd.get("subdomain") else []
    names = [_field(x, "name", "r2") for x in L("r2")]
    cur = {}
    for x in L("r2_current_counts"):
        b = _field(x, "bucket", "r2_current_counts")
        c = x.get("objects")
        if not isinstance(c, int) or isinstance(c, bool) or c < 0:
            raise Refused("r2_current_counts: %s has no integer object count" % b)
        cur[b] = c
    if set(names) != set(cur):
        raise Refused("%s: the bucket list %s and the current counts %s differ: could not measure" % (pfx, sorted(names), sorted(cur)))
    out["r2"] = {n: cur[n] for n in names}
    if any(re.fullmatch(r"mr1214[a-z]-results", n) for n in names):
        raise Refused("%s: a results bucket is listed on a lane account (MUST 8: results sit on the results account only)" % pfx)
    tables = f("d1_tables") if isinstance(f("d1_tables"), dict) else {}
    d1 = {}
    for x in L("d1"):
        u = _field(x, "uuid", "d1")
        t = x.get("num_tables", x.get("tables", tables.get(u)))
        if not isinstance(t, int) or isinstance(t, bool) or t < 0:
            raise Refused("%s d1 %s: no table count (num_tables, tables, or %s_d1_tables.json)" % (pfx, _field(x, "name", "d1"), pfx))
        d1[u] = {"name": _field(x, "name", "d1"), "tables": t}
    out["d1"] = d1
    for suffix, typ in EXTRA:
        v = f(suffix)
        if not isinstance(v, typ):
            raise Refused("%s_%s.json is missing or is not a %s" % (pfx, suffix, typ.__name__))
        out[suffix] = v
    check_extras(out, pfx)
    names_in = [out["scripts"], out["r2"], out["d1"], out["kv"], out["hyperdrive"], out["ca_certs"], out["zones"]]
    allnames = [k for d in names_in for k in d] + [v if isinstance(v, str) else v.get("name", "") for d in names_in for v in d.values() if isinstance(v, (str, dict))]
    allnames += out["vectorize"] + out["queues"] + out["dispatch"] + out["subdomain"]
    par.check_baseline_clean(allnames, [])   # MUST 5: a baseline that holds a name of any mr1214 shape refuses
    return out


def check_extras(out, pfx):
    """MUST 22 (ernst #2559 finding 11): the five side reads are checked for CONTENT, not only for type; an empty read where the account has the thing proves nothing.
    script_detail: a key for every script; zone_detail: a key (id or name) for every zone; dispatch_scripts: not empty when the account has a dispatch namespace;
    do_namespaces: not empty when the account has a script (a Worker account with scripts and no Durable Object namespace read is a read that did not happen; the lead writes
    [{"none": true}] after looking, when there truly are none); audit_newest: an "id" and a "when" (the newest audit log entry, the account always has one)."""
    sd, zd = out["script_detail"], out["zone_detail"]
    miss = sorted(s for s in out["scripts"] if s not in sd)
    if miss:
        raise Refused("%s_script_detail.json has no detail for %d script(s): %s" % (pfx, len(miss), ", ".join(miss[:5])))
    zmiss = sorted(n for i, n in out["zones"].items() if i not in zd and n not in zd)
    if zmiss:
        raise Refused("%s_zone_detail.json has no detail for zone(s): %s" % (pfx, ", ".join(zmiss)))
    if out["dispatch"] and not out["dispatch_scripts"]:
        raise Refused("%s_dispatch_scripts.json is empty but the account has a dispatch namespace" % pfx)
    if out["scripts"] and not out["do_namespaces"]:
        raise Refused('%s_do_namespaces.json is empty but the account has scripts (write [{"none": true}] after looking)' % pfx)
    an = out["audit_newest"]
    if not (isinstance(an.get("id"), str) and an["id"] and isinstance(an.get("when"), str) and an["when"]):
        raise Refused("%s_audit_newest.json needs the newest audit entry: an id and a when" % pfx)


def load_dir(d):
    files = {}
    for fn in sorted(os.listdir(d)):
        if fn.endswith(".json"):
            try:
                files[fn[:-5]] = json.load(open(os.path.join(d, fn)))
            except ValueError:
                raise Refused("%s is not JSON" % fn)
    return files


def build_all(files, lanes):
    """lanes: a parallel.Lanes. One baseline per lane account: {"baseline_<account8>.json": ...}."""
    return {"baseline_%s.json" % a[:8]: build_baseline(a, files) for a in sorted(lanes.lane_accounts())}



def write_all(outdir, built):
    os.makedirs(outdir, mode=0o700, exist_ok=True)
    for name, v in built.items():
        p = os.path.join(outdir, name)
        fd = os.open(p + ".tmp", os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w") as fh:
            json.dump(v, fh, indent=1, sort_keys=True); fh.write("\n")
        os.replace(p + ".tmp", p)


def main(argv):
    if len(argv) != 4:
        print(__doc__); return 2
    try:
        built = build_all(load_dir(argv[2]), config.lanes(argv[1])[0])
    except Refused as ex:
        print("refused:", ex, file=sys.stderr); return 1
    write_all(argv[3], built)
    for name, v in sorted(built.items()):
        print(name, "ok")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
