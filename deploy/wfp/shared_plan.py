#!/usr/bin/env python3
"""The two reads of the shared Terraform stack that up.sh needs (#1889). Stdlib only; run with python3 -I.

  shared_plan.py guard <plan.json>       the output of `terraform show -json <plan file>`.
      Exit 0: every change is no-op, create, read or update. Exit 2: any other (a delete; a replace holds one); the addresses
      are printed and nothing is applied. Exit 1: the plan could not be read (never a pass). Exit 2 also when the plan
      parses but resource_changes is not a list, or a change has no string address, or its actions are not a non-empty list of
      no-op, create, read, update (an allow list: delete, replace, [], other case, unknown words all refuse, #1911).
  shared_plan.py waf-count < outputs.json   the output of `terraform output -json`.
      Prints how many of the three WAF ruleset ids are set (0 to 3).
"""
import json
import sys

# The only actions up.sh applies on the shared stack (#1911). Anything else, delete and replace included, is refused.
PLAN_OK = ("no-op", "create", "read", "update")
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


def waf_count(stream):
    try:
        out = json.load(stream)
        return sum(1 for k in WAF_OUTPUTS if out[k]["value"])
    except (ValueError, KeyError, TypeError):
        return None


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "guard":
        sys.exit(guard(sys.argv[2]))
    if len(sys.argv) == 2 and sys.argv[1] == "waf-count":
        n = waf_count(sys.stdin)
        if n is None:
            sys.exit(1)
        print(n)
        sys.exit(0)
    print(__doc__, file=sys.stderr)
    sys.exit(2)
