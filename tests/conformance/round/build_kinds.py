#!/usr/bin/env python3
"""kinds.template.json (permission NAMES) -> kinds.json (policy rows with permission group IDS) and perm_allow.json. Port of the lead kit build-kinds.py.

  build(template, account, groups=None, fake_ids=False) -> (kinds, allow)      library; raises Refused, writes nothing
  python3 -I build_kinds.py --template T --account ACCT32 --groups G.json --out-kinds K.json [--out-allow A.json] [--fake-ids]

G.json is the saved answer of GET /accounts/<ACCT>/tokens/permission_groups ({"result":[{"id","name","scopes"}...]} or the bare list).
Fail closed: a name the listing does not hold exactly once is a refusal and nothing is written. fake_ids is for OFFLINE tests: the ids are
sha256(name)[:32] and the result is NOT a mintable kinds.json. No network, no credential.
"""
import copy
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from kinds import Refused, fake_id, TEST_ACCOUNT  # noqa: E402


def _index(groups):
    g = groups.get("result", groups) if isinstance(groups, dict) else groups
    if not isinstance(g, list):
        raise Refused("GROUPS_BAD", "the permission groups answer is not a list")
    by = {}
    for x in g:
        if isinstance(x, dict):
            by.setdefault(x.get("name"), []).append(x.get("id"))
    return by


def build(template, account, groups=None, fake_ids=False):
    if account != TEST_ACCOUNT:
        raise Refused("ACCOUNT_NOT_TEST", "the account is not the one test account")
    if not isinstance(template, dict) or not template:
        raise Refused("TEMPLATE_BAD", "the kinds template is empty or not an object")
    if not fake_ids and groups is None:
        raise Refused("GROUPS_MISSING", "no permission groups given (fake_ids is for offline tests only)")
    ids = {} if fake_ids else _index(groups)
    bad, names, out = [], set(), {}
    for k, c in template.items():
        c = copy.deepcopy(c)
        cf = c["cf"]
        nm = cf.pop("permission_names")
        pg = []
        for n in nm:
            names.add(n)
            if fake_ids:
                pg.append({"id": fake_id(n)})
            else:
                v = ids.get(n) or []
                if len(v) != 1:
                    bad.append(k)
                else:
                    pg.append({"id": v[0]})
        cf["policies"] = [{"effect": "allow", "resources": {"com.cloudflare.api.account.%s" % account: "*"}, "permission_groups": pg}]
        out[k] = c
    if bad:
        raise Refused("PERMISSION_NOT_ONCE", "a permission name is not in the groups listing exactly once", sorted(set(bad))[0])
    return out, {"names": sorted(names)}


def main(argv):
    import argparse
    ap = argparse.ArgumentParser()
    ap.add_argument("--template", required=True)
    ap.add_argument("--account", required=True)
    ap.add_argument("--groups")
    ap.add_argument("--out-kinds", required=True)
    ap.add_argument("--out-allow")
    ap.add_argument("--fake-ids", action="store_true")
    a = ap.parse_args(argv)
    try:
        t = json.load(open(a.template))
        g = json.load(open(a.groups)) if a.groups else None
        kinds, allow = build(t, a.account, g, a.fake_ids)
    except (OSError, ValueError):
        print("REFUSED FILE_BAD: a file is unreadable or not JSON")
        return 1
    except Refused as e:
        print("REFUSED, nothing written: %s" % e)
        return 1
    open(a.out_kinds, "w").write(json.dumps(kinds, indent=2, sort_keys=True) + "\n")
    if a.out_allow:
        open(a.out_allow, "w").write(json.dumps(allow, indent=2) + "\n")
    print("wrote %d kinds, %d permission names" % (len(kinds), len(allow["names"])))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
