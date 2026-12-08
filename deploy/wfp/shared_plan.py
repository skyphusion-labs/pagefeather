#!/usr/bin/env python3
"""The two reads of the shared Terraform stack that up.sh needs (#1889). Stdlib only; run with python3 -I.

  shared_plan.py guard <plan.json>       the output of `terraform show -json <plan file>`.
      Exit 0: every change is no-op, create, read or update. Exit 2: any other (a delete; a replace holds one); the addresses
      are printed and nothing is applied. Exit 1: the plan could not be read (never a pass). Exit 2 also when the plan
      parses but resource_changes is not a list, or a change has no string address, or its actions are not a non-empty list of
      no-op, create, read, update (an allow list: delete, replace, [], other case, unknown words all refuse, #1911).
  shared_plan.py down-guard <state.json> <confirm>   the output of `terraform show -json` (no file: the state).
      Exit 0: the state holds nothing but the dispatch namespace and the site map, or <confirm> (WFP_SAAS_DOWN) names every
      zone id the other resources sit in (the account id the STATE holds for them when none holds a zone_id). Exit 2: anything
      else is in the state and the confirm is missing or wrong, or the other resources hold neither id; every resource that
      would go is printed. Exit 1: the state could not be read, or format_version is not "1.*" (#1908).
  shared_plan.py zone-check <http code> <zone id> <account id> <fallback hostname> < zone.json   the body of GET /zones/<id>.
      Exit 0: HTTP 200, success true, the zone id and the account id equal, the fallback ends with "." + the zone name, and
      result.plan.legacy_id is a known plan. Prints the tier on stdout (free; pro for pro, business, enterprise, #1899).
      Exit 2: anything else, never a skip (an unknown or unreadable plan included); both values are printed on a mismatch (#1904).
  shared_plan.py saas-check <http code> <zone id> < custom_hostnames.json   the body of GET /zones/<id>/custom_hostnames?per_page=1 (#1975).
      FROM DOCS, LIVE CHECK PENDING. Exit 0 only for the documented success shape: HTTP 200, success true, result a list, result_info an
      object (Cloudflare for SaaS is on). Exit 2 with a message for the rest: an auth refusal (HTTP 401 or 403, or error code 10000) names
      the missing permission SSL and Certificates Read and is NOT read as off; a 4xx whose error text names Cloudflare for SaaS or custom
      hostnames reads as off; anything else is unexpected and refused as unconfirmed. Never an assumed on.
  shared_plan.py state-addrs < state.json   the output of `terraform show -json` (the state). Prints every managed resource address, one a
      line (data sources skipped), through the same reader as down-guard. Exit 1 when the state cannot be read (never an empty list, #1976).
  shared_plan.py state-ns-names < state.json   the output of `terraform show -json` (the state). Prints the recorded `name` of every dispatch
      namespace resource, one a line (none when the state holds none). Exit 1 when the state cannot be read or a namespace has no name (#1983 B1).
  shared_plan.py fallback-1039 < destroy.log   the output of `terraform destroy` (run with -no-color). Exit 0 only when ONE diagnostic holds both the exact
      JSON token "code":1039 and the words "fallback origin". Terraform wraps its text at about 78 columns and draws a border, so the
      ANSI codes and the border are stripped and each diagnostic (a block from the top corner to the bottom corner, or from one Error: or Warning: line
      to the next when there is no border) is joined into one line before the match. Two separate errors, one with each half, exit 1 (#1983 B2).
  shared_plan.py waf-count < outputs.json   the output of `terraform output -json`.
      Prints how many of the three WAF ruleset ids are set (0 to 3).
"""
import json
import re
import sys

# The only actions up.sh applies on the shared stack (#1911). Anything else, delete and replace included, is refused.
PLAN_OK = ("no-op", "create", "read", "update")
# What down.sh may destroy with no confirm: the two resources every deploy owns. Everything else in the state needs it (#1908).
DOWN_ALLOWED = ("cloudflare_workers_for_platforms_dispatch_namespace.wfp", "cloudflare_workers_kv_namespace.sites")
# result.plan.legacy_id of GET /zones/<id> -> the WAF tier (#1899). An allow list: anything else, "lite" (not measured) and
# the empty string included, is refused, never read as Pro.
PLAN_TIER = {"free": "free", "pro": "pro", "business": "pro", "enterprise": "pro"}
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
        # Free to Pro: the custom ruleset loses block_xmlrpc and the rate limit gets the xmlrpc flood limit (#1899). Say so.
        def _refs(v):
            rs = v.get("rules") if isinstance(v, dict) else None
            return [r.get("ref") for r in rs if isinstance(r, dict)] if isinstance(rs, list) else []
        for c in changes:
            ch = c.get("change") if isinstance(c, dict) else None
            if isinstance(ch, dict) and str(c.get("address", "")).endswith("waf_custom[0]") and ch.get("actions") == ["update"] \
                    and "block_xmlrpc" in _refs(ch.get("before")) and "block_xmlrpc" not in _refs(ch.get("after")):
                print("WAF: this zone moves from the Free tier to the Pro tier: the custom block_xmlrpc rule is replaced by the xmlrpc flood limit, and the managed ruleset is added.")
        return 0
    print("REFUSED: the shared stack plan holds a change that is not a plain create, update, read or no-op (a delete or a replace "
          "among them), and up.sh never deletes there. Nothing was applied:", file=sys.stderr)
    for b in sorted(bad):
        print("  " + b, file=sys.stderr)
    if all("waf_managed" in b for b in bad):
        # #1899: a Pro zone's state holds the managed ruleset, and the zone is now read as Free (a downgrade): the Free tier does not make it.
        print("Cause: the zone's plan tier went DOWN (it reads Free now), so the managed ruleset the Pro tier made would be deleted. "
              "Nothing was applied. Either put the zone back on Pro, or remove the managed ruleset on purpose and run again "
              "(deploy/wfp/README.md, 'Moving a zone from Pro to Free').", file=sys.stderr)
    else:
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
        a = (v or {}).get("account_id")
        if a is not None and not (isinstance(a, str) and a):
            raise ValueError("%s has an account_id that is not a string" % addr)
        out.append((addr, r.get("mode"), z, a))
    for m in module.get("child_modules") or []:
        _managed(m, out)
    return out


def down_guard(path, confirm):
    try:
        st = json.load(open(path, encoding="utf-8"))
        fv = st.get("format_version") if isinstance(st, dict) else None
        if not (isinstance(fv, str) and fv.startswith("1.")):
            raise ValueError("not a terraform show -json document of format 1.x")
        vals = st.get("values")
        if vals is not None and not isinstance(vals, dict):
            raise ValueError("values is not an object")
        # a missing `values` is an empty state (terraform prints only format_version); a root_module that is present must be an object
        root = {}
        if vals is not None and "root_module" in vals:
            root = vals["root_module"]
            if not isinstance(root, dict):
                raise ValueError("root_module is not an object")
        res = _managed(root, [])
        # An allow list: only a managed resource at one of the two known addresses goes with no confirm.
        other = [(a, z, ac) for a, m, z, ac in res if not (m == "managed" and a in DOWN_ALLOWED)]
        extra = sorted(a for a, z, ac in other)
        zones = sorted({z for a, z, ac in other if z})
        accounts = sorted({ac for a, z, ac in other if ac})
    except (OSError, ValueError) as e:
        print("the shared state could not be read (%s): nothing was removed" % e, file=sys.stderr)
        return 1
    if not extra:
        return 0
    want = zones or accounts
    if not want:
        # no input fallback: ACCOUNT_ID is the caller's claim, not something the state says
        print("REFUSED: the shared state holds resources that hold neither a zone id nor an account id, so there is nothing in the "
              "state to confirm against. Nothing was removed (no site, no Worker). It would remove:", file=sys.stderr)
        for a in extra:
            print("  " + a, file=sys.stderr)
        print("Remove them by hand (or with terraform state rm) first.", file=sys.stderr)
        return 2
    given = sorted({x.strip() for x in (confirm or "").split(",") if x.strip()})
    if given and given == want:
        return 0
    print("REFUSED: the shared state holds more than the dispatch namespace and the site map, and down.sh would DESTROY all of it. "
          "Nothing was removed (no site, no Worker). It would remove:", file=sys.stderr)
    for a in extra:
        print("  " + a, file=sys.stderr)
    print("To remove them on purpose, run again with WFP_SAAS_DOWN=%s (%s)." % (",".join(want), "the zone id in the state; one value, comma separated for several zones" if zones else "the account id the state holds for them: no resource holds a zone id"), file=sys.stderr)
    if confirm:
        print("WFP_SAAS_DOWN is set but does not equal that value (it is not compared to WFP_SAAS_ZONE_ID).", file=sys.stderr)
    return 2


def zone_check(code, zone, account, fallback, stream):
    """The SaaS zone belongs to the account and holds the fallback hostname (#1904). Exit 2 on anything that is not a clear yes."""
    def no(msg):
        print("REFUSED: %s. Nothing was changed." % msg, file=sys.stderr)
        return 2
    if code != "200":
        return no("GET /zones/%s answered HTTP %s, not 200: the SaaS zone could not be confirmed" % (zone, code or "none"))
    try:
        body = json.load(stream)
        ok = body["success"] is True
        r = body["result"]
        zid, zname, zacct = r["id"], r["name"], r["account"]["id"]
        plan = r["plan"]["legacy_id"]
        if not all(isinstance(x, str) and x for x in (zid, zname, zacct, plan)):
            raise TypeError("a field is not a string")
    except (ValueError, KeyError, TypeError) as e:
        return no("GET /zones/%s answered a body that cannot be read (%s)" % (zone, e))
    if not ok:
        return no("GET /zones/%s answered success false" % zone)
    if zid != zone:
        return no("GET /zones/%s answered another zone (%s)" % (zone, zid))
    if zacct != account:
        return no("the SaaS zone %s (%s) belongs to account %s, not ACCOUNT_ID %s" % (zone, zname, zacct, account))
    if not (fallback and fallback.endswith("." + zname.lower())):
        return no("WFP_SAAS_FALLBACK %r is not inside the SaaS zone %s: it must end with %r" % (fallback, zname, "." + zname.lower()))
    tier = PLAN_TIER.get(plan)
    if tier is None:
        return no("the SaaS zone %s has plan legacy_id %r, which is not one of %s: the WAF tier cannot be chosen, and nothing is guessed"
                  % (zone, plan, ", ".join(sorted(PLAN_TIER))))
    print(tier)
    return 0


SAAS_URL = "https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/start/enable/"
SAAS_PLANS = "https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/"


def saas_check(code, zone, stream):
    """Cloudflare for SaaS is on for the zone (#1975). FROM DOCS, LIVE CHECK PENDING: the API reference for custom hostnames
    (List, GET /zones/{zone_id}/custom_hostnames, needs SSL and Certificates Read or Write) documents the 200 shape and only a
    generic 4XX (success false, result null, errors non-empty); it does not document the answer of a zone with SaaS off. So only the
    documented 200 shape is on, and every other answer is a refusal. fallback_origin is not used: on a zone with SaaS on and no
    origin set yet it also errors, so it cannot tell on from off."""
    def no(msg):
        print("REFUSED: %s. Nothing was changed." % msg, file=sys.stderr)
        return 2
    try:
        body = json.load(stream)
        if not isinstance(body, dict):
            raise TypeError("not an object")
    except (ValueError, TypeError):
        body = None
    errs = body.get("errors") if isinstance(body, dict) else None
    errs = [e for e in errs if isinstance(e, dict)] if isinstance(errs, list) else []
    codes = [e.get("code") for e in errs]
    text = " ".join(str(e.get("message", "")) for e in errs)
    if code in ("401", "403") or 10000 in codes:
        return no("the token cannot read the custom hostnames of the SaaS zone %s (HTTP %s%s): it needs the permission SSL and Certificates "
                  "Read (or Write) on that zone, so whether Cloudflare for SaaS is on could not be confirmed" % (zone, code or "none", ", code 10000" if 10000 in codes else ""))
    if code == "200" and isinstance(body, dict) and body.get("success") is True and isinstance(body.get("result"), list) \
            and isinstance(body.get("result_info"), dict):
        return 0
    if code.startswith("4") and isinstance(body, dict) and body.get("success") is False and re.search(r"cloudflare for saas|custom hostname", text, re.I):
        return no("Cloudflare for SaaS is not enabled on the SaaS zone %s (HTTP %s: %s). It is a setting of the zone, and every `*/*` "
                  "Worker route needs it (HTTP 400, code 100327 without it). Enable it in the dashboard: Custom Hostnames, Enable (non-Enterprise "
                  "zones enter payment details; 100 custom hostnames are included on Free, $0.10 each after: %s). Steps: %s"
                  % (zone, code, _short(text), SAAS_PLANS, SAAS_URL))
    return no("GET /zones/%s/custom_hostnames answered HTTP %s with a body that is not the documented success shape (%s): whether Cloudflare for "
              "SaaS is on could not be confirmed. If it is off, enable it in the dashboard (Custom Hostnames, Enable; %s)" % (zone, code or "none", _short(text or body), SAAS_URL))


def state_addrs(stream):
    """Every managed resource address of a `terraform show -json` state, one a line. Exit 1 on anything unreadable, so a caller never
    reads "could not read" as "holds nothing" (#1976 N1)."""
    try:
        st = json.load(stream)
        fv = st.get("format_version") if isinstance(st, dict) else None
        if not (isinstance(fv, str) and fv.startswith("1.")):
            raise ValueError("not a terraform show -json document of format 1.x")
        vals = st.get("values")
        if vals is not None and not isinstance(vals, dict):
            raise ValueError("values is not an object")
        root = vals.get("root_module", {}) if vals is not None else {}
        if not isinstance(root, dict):
            raise ValueError("root_module is not an object")
        res = _managed(root, [])
    except (ValueError, AttributeError) as e:
        print("the shared state could not be read (%s)" % e, file=sys.stderr)
        return 1
    for a, m, z, ac in res:
        if m == "managed":
            print(a)
    return 0


NS_TYPE = "cloudflare_workers_for_platforms_dispatch_namespace"


def state_ns_names(stream):
    """The recorded name of every dispatch namespace in a `terraform show -json` state, one a line. Exit 1 on anything unreadable, and on a
    namespace whose name is not a non-empty string: never "no namespace" (#1983 B1)."""
    names = []

    def walk(module):
        if not isinstance(module, dict):
            raise ValueError("a module is not an object")
        for r in module.get("resources") or []:
            if not isinstance(r, dict):
                raise ValueError("a resource is not an object")
            if r.get("mode") == "managed" and r.get("type") == NS_TYPE:
                v = r.get("values")
                n = v.get("name") if isinstance(v, dict) else None
                if not (isinstance(n, str) and n):
                    raise ValueError("a dispatch namespace has no recorded name")
                names.append(n)
        for m in module.get("child_modules") or []:
            walk(m)
    try:
        st = json.load(stream)
        fv = st.get("format_version") if isinstance(st, dict) else None
        if not (isinstance(fv, str) and fv.startswith("1.")):
            raise ValueError("not a terraform show -json document of format 1.x")
        vals = st.get("values")
        if vals is not None and not isinstance(vals, dict):
            raise ValueError("values is not an object")
        walk(vals.get("root_module", {}) if vals is not None else {})
    except (ValueError, AttributeError, TypeError) as e:
        print("the shared state could not be read (%s)" % e, file=sys.stderr)
        return 1
    for n in names:
        print(n)
    return 0


ANSI = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")


def _diagnostics(text):
    text = ANSI.sub("", text)
    if "\u2577" in text or "\u2575" in text:
        blocks, cur = [], None
        for line in text.splitlines():
            if "\u2577" in line:
                cur = []
            elif "\u2575" in line:
                if cur is not None:
                    blocks.append(cur)
                cur = None
            elif cur is not None:
                cur.append(line)
        if cur:
            blocks.append(cur)
    else:
        # no border (terraform draws none when it is not on a terminal): a diagnostic runs from its "Error:" or "Warning:" line to the next one
        blocks = []
        for line in text.splitlines():
            if re.match(r"\s*(Error|Warning):", line):
                blocks.append([])
            if blocks:
                blocks[-1].append(line)
    return [" ".join(l.replace("\u2502", " ").strip() for l in b).split() for b in blocks]


def fallback_1039(stream):
    for words in _diagnostics(stream.read()):
        d = " ".join(words)
        if re.search(r'"code"\s*:\s*1039\b', d) and re.search(r"fallback\s+origin", d, re.I):
            return 0
    return 1


def waf_count(stream):
    try:
        out = json.load(stream)
        return sum(1 for k in WAF_OUTPUTS if out[k]["value"])
    except (ValueError, KeyError, TypeError):
        return None


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "guard":
        sys.exit(guard(sys.argv[2]))
    if len(sys.argv) == 4 and sys.argv[1] == "down-guard":
        sys.exit(down_guard(sys.argv[2], sys.argv[3]))
    if len(sys.argv) == 6 and sys.argv[1] == "zone-check":
        sys.exit(zone_check(sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5], sys.stdin))
    if len(sys.argv) == 4 and sys.argv[1] == "saas-check":
        sys.exit(saas_check(sys.argv[2], sys.argv[3], sys.stdin))
    if len(sys.argv) == 2 and sys.argv[1] == "state-addrs":
        sys.exit(state_addrs(sys.stdin))
    if len(sys.argv) == 2 and sys.argv[1] == "state-ns-names":
        sys.exit(state_ns_names(sys.stdin))
    if len(sys.argv) == 2 and sys.argv[1] == "fallback-1039":
        sys.exit(fallback_1039(sys.stdin))
    if len(sys.argv) == 2 and sys.argv[1] == "waf-count":
        n = waf_count(sys.stdin)
        if n is None:
            sys.exit(1)
        print(n)
        sys.exit(0)
    print(__doc__, file=sys.stderr)
    sys.exit(2)
