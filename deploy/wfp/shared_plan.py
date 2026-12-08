#!/usr/bin/env python3
"""The two reads of the shared Terraform stack that up.sh needs (#1889). Stdlib only; run with python3 -I.

  shared_plan.py guard <plan.json>       the output of `terraform show -json <plan file>`.
      Exit 0: every change is no-op, create, read or update. Exit 2: any other (a delete; a replace holds one); the addresses
      are printed and nothing is applied. Exit 1: the plan could not be read (never a pass). Exit 2 also when the plan
      parses but resource_changes is not a list, or a change has no string address, or its actions are not a non-empty list of
      no-op, create, read, update (an allow list: delete, replace, [], other case, unknown words all refuse, #1911).
  shared_plan.py down-guard <state.json> <confirm> <account>   the output of `terraform show -json` (no file: the state).
      Exit 0: the state holds nothing but the dispatch namespace and the site map, or <confirm> (WFP_SAAS_DOWN) names every
      zone id the other resources sit in (the account id when none holds a zone_id). Exit 2: anything else is in the state and
      the confirm is missing or wrong; every resource that would go is printed. Exit 1: the state could not be read (#1908).
  shared_plan.py waf-count < outputs.json   the output of `terraform output -json`.
      Prints how many of the three WAF ruleset ids are set (0 to 3).
"""
import json
import sys

# The only actions up.sh applies on the shared stack (#1911). Anything else, delete and replace included, is refused.
PLAN_OK = ("no-op", "create", "read", "update")
# What down.sh may destroy with no confirm: the two resources every deploy owns. Everything else in the state needs it (#1908).
DOWN_ALLOWED = ("cloudflare_workers_for_platforms_dispatch_namespace.wfp", "cloudflare_workers_kv_namespace.sites")
WAF_OUTPUTS = ("waf_managed_ruleset_id", "waf_custom_ruleset_id", "waf_ratelimit_ruleset_id")


def _short(v):
    r = repr(v)
    return r if len(r) <= 80 else r[:77] + "..."


def guard(path):
    try:
        plan = json.load(open(path, encoding="utf-8"))
        changes = plan["resource_changes"]
    except (OSError, ValueError, KeyError, TypeError) as e:
        print("shared plan could not be read (%s): nothing was applied" % e, file=sys.stderr)
        return 1
    # A plan that parses but is not the shape terraform writes is a refusal, never a pass and never a crash (#1911):
    # resource_changes null, or a change that is null, has no actions list, or is not an object.
    if not isinstance(changes, list):
        print("REFUSED: the shared plan has no resource_changes list (%r). Nothing was applied." % (changes,), file=sys.stderr)
        return 2
    # An ALLOW list, not a deny match: a change passes only when its actions are a non-empty list of strings that are all in
    # PLAN_OK, and it has a string address to name. A delete, a replace, an empty list, a different case, a word terraform
    # may add later, or a value of the wrong type is refused and named, never passed and never a crash.
    bad = []
    for c in changes:
        addr = c.get("address") if isinstance(c, dict) else None
        ch = c.get("change") if isinstance(c, dict) else None
        acts = ch.get("actions") if isinstance(ch, dict) else None
        name = addr if isinstance(addr, str) and addr else "(no readable address: %s)" % _short(c)
        if not isinstance(acts, list) or not acts:
            bad.append("%s  [no readable actions: %s]" % (name, _short(acts)))
        elif not all(isinstance(a, str) and a in PLAN_OK for a in acts):
            bad.append("%s  [action not allowed: %s]" % (name, _short(acts)))
        elif not (isinstance(addr, str) and addr):
            bad.append("%s  [actions %s]" % (name, _short(acts)))
    if not bad:
        return 0
    print("REFUSED: the shared stack plan holds a change that is not a plain create, update, read or no-op (a delete or a replace "
          "among them), and up.sh never deletes there. Nothing was applied:", file=sys.stderr)
    for b in sorted(bad):
        print("  " + b, file=sys.stderr)
    print("Usual cause: the SaaS zone inputs are missing on a state that holds the zone resources. Set WFP_SAAS_ZONE_ID and "
          "WFP_SAAS_FALLBACK (the reference deploy: . deploy/wfp/reference.env), or remove them on purpose by hand.", file=sys.stderr)
    return 2


def _managed(module, out):
    """Every resource of a `terraform show -json` module tree that is NOT a data source, as (address, mode, values).
    A data source is the one thing skipped (it is never destroyed); a resource with any other mode, or none, is counted. A
    shape that is not what terraform writes raises ValueError, so the state reads as unreadable, never as clean."""
    if not isinstance(module, dict):
        raise ValueError("a module is not an object")
    for key in ("resources", "child_modules"):
        if module.get(key) is not None and not isinstance(module[key], list):
            raise ValueError("%s is not a list" % key)
    for r in module.get("resources") or []:
        if not isinstance(r, dict):
            raise ValueError("a resource is not an object")
        if r.get("mode") == "data":
            continue
        addr = r.get("address")
        if not isinstance(addr, str) or not addr:
            raise ValueError("a resource has no readable address")
        v = r.get("values")
        if v is not None and not isinstance(v, dict):
            raise ValueError("%s has values that are not an object" % addr)
        z = (v or {}).get("zone_id")
        if z is not None and not (isinstance(z, str) and z):
            raise ValueError("%s has a zone_id that is not a string" % addr)
        out.append((addr, r.get("mode"), z))
    for m in module.get("child_modules") or []:
        _managed(m, out)
    return out


def down_guard(path, confirm, account):
    try:
        st = json.load(open(path, encoding="utf-8"))
        if not isinstance(st, dict) or "format_version" not in st:
            raise ValueError("not a terraform show -json document")
        vals = st.get("values")
        if vals is not None and not isinstance(vals, dict):
            raise ValueError("values is not an object")
        res = _managed((vals or {}).get("root_module") or {}, [])
        # An allow list: only a managed resource at one of the two known addresses goes with no confirm.
        extra = sorted((a for a, m, z in res if not (m == "managed" and a in DOWN_ALLOWED)))
        zones = sorted({z for a, m, z in res if z and not (m == "managed" and a in DOWN_ALLOWED)})
    except (OSError, ValueError) as e:
        print("the shared state could not be read (%s): nothing was removed" % e, file=sys.stderr)
        return 1
    if not extra:
        return 0
    want = zones or [account]
    given = sorted({x.strip() for x in (confirm or "").split(",") if x.strip()})
    if given and given == want:
        return 0
    print("REFUSED: the shared state holds more than the dispatch namespace and the site map, and down.sh would DESTROY all of it. "
          "Nothing was removed (no site, no Worker). It would remove:", file=sys.stderr)
    for a in extra:
        print("  " + a, file=sys.stderr)
    print("To remove them on purpose, run again with WFP_SAAS_DOWN=%s (%s)." % (",".join(want), "the zone id in the state; one value, comma separated for several zones" if zones else "the account id: no resource holds a zone id"), file=sys.stderr)
    if confirm:
        print("WFP_SAAS_DOWN is set but does not equal that value (it is not compared to WFP_SAAS_ZONE_ID).", file=sys.stderr)
    return 2


def waf_count(stream):
    try:
        out = json.load(stream)
        return sum(1 for k in WAF_OUTPUTS if out[k]["value"])
    except (ValueError, KeyError, TypeError):
        return None


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "guard":
        sys.exit(guard(sys.argv[2]))
    if len(sys.argv) == 5 and sys.argv[1] == "down-guard":
        sys.exit(down_guard(sys.argv[2], sys.argv[3], sys.argv[4]))
    if len(sys.argv) == 2 and sys.argv[1] == "waf-count":
        n = waf_count(sys.stdin)
        if n is None:
            sys.exit(1)
        print(n)
        sys.exit(0)
    print(__doc__, file=sys.stderr)
    sys.exit(2)
