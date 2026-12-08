#!/usr/bin/env python3
"""The two reads of the shared Terraform stack that up.sh needs (#1889). Stdlib only; run with python3 -I.

  shared_plan.py guard <plan.json>       the output of `terraform show -json <plan file>`.
      Exit 0: no resource change holds a delete. Exit 2: at least one does (a replace holds one); the addresses
      are printed and nothing is applied. Exit 1: the plan could not be read (never a pass). Exit 2 also when the plan
      parses but resource_changes is not a list or a change has no actions list (#1911).
  shared_plan.py waf-count < outputs.json   the output of `terraform output -json`.
      Prints how many of the three WAF ruleset ids are set (0 to 3).
"""
import json
import sys

WAF_OUTPUTS = ("waf_managed_ruleset_id", "waf_custom_ruleset_id", "waf_ratelimit_ruleset_id")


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
    for c in changes:
        ch = c.get("change") if isinstance(c, dict) else None
        if not isinstance(ch, dict) or not isinstance(ch.get("actions"), list):
            addr = c.get("address") if isinstance(c, dict) else None
            print("REFUSED: a resource change in the shared plan has no readable actions (%s). Nothing was applied." % (addr,), file=sys.stderr)
            return 2
    gone = sorted(c["address"] for c in changes if "delete" in c["change"]["actions"])
    if not gone:
        return 0
    print("REFUSED: the shared stack plan would DELETE (or replace), and up.sh never deletes there. Nothing was applied:", file=sys.stderr)
    for a in gone:
        print("  " + a, file=sys.stderr)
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
