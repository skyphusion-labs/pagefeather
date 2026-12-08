#!/usr/bin/env python3
"""Is the shared dispatcher Worker (wp-dispatch) THIS deployment's? (#1976, Ernst B2). Stdlib only; run with python3 -I.

  shared_dispatcher.py owner <script> <namespace> <kv namespace id>

The name wp-dispatch is one per account, so down.sh must not delete it just because it exists: a live SaaS deployment's dispatcher
shares the name with a throwaway's. Like the purge budget (deploy/purge-budget/binders.py), ownership is READ, never assumed: the
bindings of the Worker's ACTIVE version (binders.active_bindings, #1063).
  exit 0  ours: a dispatch_namespace binding names <namespace>, or a kv_namespace binding has the id <kv namespace id>.
  exit 1  not ours: it is bound, but to another namespace or site map (the bindings are named).
  exit 2  unknown: GET answered no 200, or no bindings could be read, or none of its bindings is a namespace or a site map.
          Never a reason to delete.
Environment as binders.py: CLOUDFLARE_API_TOKEN, ACCOUNT_ID (or CLOUDFLARE_ACCOUNT_ID); WFP_API overrides the account base (tests).
Prints one line of names and ids, never the token.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "purge-budget"))
import binders  # noqa: E402


def owner(script, namespace, kv_id):
    b = binders.active_bindings(script)
    if not isinstance(b, list):
        print("the bindings of %s could not be read" % script)
        return 2
    ns = [x.get("namespace") for x in b if isinstance(x, dict) and x.get("type") == "dispatch_namespace"]
    kv = [x.get("namespace_id") for x in b if isinstance(x, dict) and x.get("type") == "kv_namespace"]
    if namespace in ns or kv_id in kv:
        print("bound to this deployment (namespace %s, site map %s)" % (namespace, kv_id))
        return 0
    if ns or kv:
        print("it is bound to namespace(s) %s and site map(s) %s, not to %s or %s" % (sorted(map(str, ns)) or "none", sorted(map(str, kv)) or "none", namespace, kv_id))
        return 1
    print("none of its bindings is a dispatch namespace or a site map, so whose it is cannot be told")
    return 2


if __name__ == "__main__":
    if len(sys.argv) == 5 and sys.argv[1] == "owner" and sys.argv[3] and sys.argv[4]:
        sys.exit(owner(sys.argv[2], sys.argv[3], sys.argv[4]))
    print(__doc__, file=sys.stderr)
    sys.exit(2)
