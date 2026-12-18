#!/usr/bin/env python3
"""Tests of the Azure firewall rule and the OIDC exchange (#2761; MUST 14, 13). A fake ARM. python3 -I tests/conformance/round/fw_test.py"""
import inspect
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import fw as F  # noqa: E402
from kinds import Refused  # noqa: E402

FAILS = []
SUB = "11111111-2222-3333-4444-555555555555"
HOST = "mr1214p-mysql-1" + F.AZURE_DOMAIN
STEM = "cq7k2mp-b01"
RG = {s: "rg-" + s for s in F.AZURE_SERVERS}
IP = "203.0.113.9"   # TEST-NET-3: not global; the real tests use a documentation-free public address below
PUB = "8.8.4.4"


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


def refuses(label, code, fn, *a, **k):
    try:
        fn(*a, **k)
    except Refused as e:
        check("%s (refused %s)" % (label, e.code), e.code == code)
        return
    check("%s (not refused)" % label, False)


class FakeArm:
    """A fake of the firewallRules resource. Records every call."""

    def __init__(self, drift=None, never=False):
        self.rules, self.calls, self.drift, self.never = {}, [], drift, never

    def __call__(self, method, url, headers, body):
        self.calls.append((method, url, headers, body))
        name = url.split("/firewallRules/")[1].split("?")[0]
        if method == "PUT":
            p = json.loads(body)["properties"]
            self.rules[name] = dict(p, **(self.drift or {}))
            return 201, b"{}"
        if method == "GET":
            if name in self.rules and not self.never:
                return 200, json.dumps({"name": name, "properties": self.rules[name]}).encode()
            return 404, b"{}"
        if method == "DELETE":
            self.rules.pop(name, None)
            return 200, b""
        return 405, b""


# ---- the address ---------------------------------------------------------------------------------------------------------
check("a public IPv4 passes", F.validate_ip(PUB) == PUB)
for bad in ("0.0.0.0", "10.1.2.3", "172.16.0.1", "192.168.1.1", "127.0.0.1", "169.254.1.1", "100.64.0.1", "224.0.0.1", "255.255.255.255", "240.0.0.1", "203.0.113.9", "192.0.2.1", "198.51.100.1",
            "8.8.8.0/24", "8.8.8.8-8.8.8.9", "8.8.8.8/32", "8.8.8.", "8.8.8", "8.8.8.8.8", "08.8.8.8", "8.8.8.256", "::1", "2001:db8::1", "2606:4700::1", " 8.8.8.8", "8.8.8.8 ", "8.8.8.8\n", "", None, 5, "8.8.8.8,9.9.9.9"):
    refuses("address %r is refused" % (bad,), "FW_IP_BAD", F.validate_ip, bad)

# ---- the url (host, rule name, group) --------------------------------------------------------------------------------------
u = F.rule_url(SUB, HOST, STEM, RG)
check("the rule url names the exact server, group and the stem", u.endswith("/resourceGroups/rg-mr1214p-mysql-1/providers/Microsoft.DBforMySQL/flexibleServers/mr1214p-mysql-1/firewallRules/%s?api-version=%s" % (STEM, F.API_VERSION)))
for h in ("pf-mysql-test" + F.AZURE_DOMAIN, "PF-MYSQL-TEST" + F.AZURE_DOMAIN, "mr1214p-mysql-1.mysql.database.azure.com.", "mr1214p-mysql-1" + F.AZURE_DOMAIN + " ", "mr1214p-mysql-9" + F.AZURE_DOMAIN,
          "evil.example.com", "mr1214p-mysql-1", "x" + HOST, None, "rc1212-mysql" + F.AZURE_DOMAIN):
    refuses("host %r is refused" % (h,), "FW_HOST_DENIED" if (h is None or (h and "pf-mysql" in str(h).lower())) else "FW_HOST_NOT_FIXED", F.rule_url, SUB, h, STEM, RG)
for r in ("allow-office", "mr1214p-b01", "cq7k2mp-b1", STEM + "x", STEM.upper(), "", None, STEM + "/../x", "AllowAzureServices"):
    refuses("rule name %r is refused" % (r,), "FW_RULE_NOT_STEM", F.rule_url, SUB, HOST, r, RG)
for s in ("", None, "not-a-guid", "AAAAAAAA-2222-3333-4444-555555555555", SUB + "x", SUB + "/../x"):
    refuses("subscription %r is refused" % (s,), "FW_SUBSCRIPTION_BAD", F.rule_url, s, HOST, STEM, RG)
refuses("an unset resource group refuses by name", "FW_RG_UNSET", F.rule_url, SUB, HOST, STEM, dict(RG, **{"mr1214p-mysql-1": None}))
check("the shipped table has every sprint server, each in its own rg-<server> (measured 2026-12-17)", set(F.AZURE_RESOURCE_GROUPS) == set(F.AZURE_SERVERS) and all(F.AZURE_RESOURCE_GROUPS[s] == "rg-" + s for s in F.AZURE_SERVERS))
for s_ in F.AZURE_SERVERS:
    check("the shipped group of %s passes the group rules" % s_, F.rule_url(SUB, s_ + F.AZURE_DOMAIN, STEM).count("/resourceGroups/rg-%s/" % s_) == 1)
for rg in ("rg-pf-mysql-test", "RG-PF-MYSQL-TEST", "wpref-rg", "WPREF-RG", "a/b", "a b", "", "-x"):
    refuses("resource group %r is refused" % (rg,), "FW_RG_BAD", F.rule_url, SUB, HOST, STEM, dict(RG, **{"mr1214p-mysql-1": rg}))

# ---- open and read back ------------------------------------------------------------------------------------------------
fa = FakeArm()
arm = F.Arm("tok", fa)
check("open_rule makes one rule with start == end and reads it back", F.open_rule(arm, SUB, HOST, STEM, PUB, RG, sleep=lambda s: None) is True
      and fa.rules[STEM] == {"startIpAddress": PUB, "endIpAddress": PUB})
check("only one PUT was sent", [c[0] for c in fa.calls].count("PUT") == 1)
fa = FakeArm(drift={"endIpAddress": "8.8.4.255"})
refuses("a rule that reads back wider than one address is refused", "FW_READBACK_DIFFERS", F.open_rule, F.Arm("tok", fa), SUB, HOST, STEM, PUB, RG, sleep=lambda s: None)
fa = FakeArm(never=True)
refuses("a rule that never reads back is refused", "FW_READBACK_MISSING", F.open_rule, F.Arm("tok", fa), SUB, HOST, STEM, PUB, RG, sleep=lambda s: None, polls=3)
fa = FakeArm()
for bad in ("0.0.0.0", "10.0.0.1", "8.8.8.0/24"):
    refuses("open_rule with %r sends nothing" % bad, "FW_IP_BAD", F.open_rule, F.Arm("tok", fa), SUB, HOST, STEM, bad, RG)
refuses("open_rule on a live-server host sends nothing", "FW_HOST_DENIED", F.open_rule, F.Arm("tok", fa), SUB, "pf-mysql-test" + F.AZURE_DOMAIN, STEM, PUB, RG)
check("no request left for any refused open", fa.calls == [])
refuses("an ARM call outside the subscriptions path is refused", "ARM_URL_BAD", F.Arm("tok", fa).call, "GET", "https://management.azure.com/providers/x")
refuses("an ARM call to another host is refused", "ARM_URL_BAD", F.Arm("tok", fa).call, "GET", "https://evil.example.com/subscriptions/x")
fb = FakeArm()
F.open_rule(F.Arm("tok-value-xyz", fb), SUB, HOST, STEM, PUB, RG, sleep=lambda s: None)
check("the token is sent as the bearer and the url carries no token", all(c[2]["Authorization"] == "Bearer tok-value-xyz" and "tok-value-xyz" not in c[1] for c in fb.calls))

# ---- confirm the default close window ----------------------------------------------------------------------------------
close_params = inspect.signature(F.close_rules_confirmed).parameters
close_window = (F.CLOSE_QUIET_READS - 1) * F.CLOSE_GAP_SECS
check("default close window covers twice the measured rule ready time",
      close_window >= 2 * F.FW_READY_MAX_SECS
      and close_params["quiet"].default == F.CLOSE_QUIET_READS
      and close_params["gap"].default == F.CLOSE_GAP_SECS)
fa = FakeArm(never=True)
sleeps = []
closed = F.close_rules_confirmed(F.Arm("tok", fa), SUB, {STEM: HOST}, RG, sleep=sleeps.append)
check("default close sleeps only between 404 reads",
      closed == {STEM: True} and [c[0] for c in fa.calls].count("GET") == F.CLOSE_QUIET_READS
      and sum(sleeps) == close_window)

# ---- delete through the broker's owned rule ----------------------------------------------------------------------------------
import broker as b  # noqa: E402
fa = FakeArm()
F.open_rule(F.Arm("tok", fa), SUB, HOST, STEM, PUB, RG, sleep=lambda s: None)
g, d = F.closure_pair(F.Arm("tok", fa), SUB, RG)
saved = (b.PREFIX, b.SPRINT)
b.PREFIX, b.SPRINT = "cq7k2mp-", "cq7k2m"
try:
    r = b.owned_azure_rule_delete(STEM, "mr1214p-mysql-1", STEM, g, d)
    check("the owned delete removes the rule and reads 404", r["gone"] is True and STEM not in fa.rules)
    fa.rules["allow-office"] = {"startIpAddress": "1.1.1.1", "endIpAddress": "1.1.1.1"}
    try:
        b.owned_azure_rule_delete(STEM, "mr1214p-mysql-1", "allow-office", g, d)
        check("a resident rule name is refused by the owned delete", False)
    except b.Refused:
        check("a resident rule name is refused by the owned delete", "allow-office" in fa.rules)
finally:
    b.PREFIX, b.SPRINT = saved

fa = FakeArm()
closed = F.close_rule_confirmed(F.Arm("tok", fa), SUB, HOST, STEM, RG, sleep=lambda s: None, quiet=2)
check("confirmed close sends a DELETE before its first read", closed and [call[0] for call in fa.calls] == ["DELETE", "GET", "GET"])

reads = iter([404, 200, 404, 404])
methods = []


def late_rule(method, url, headers, body):
    methods.append(method)
    if method == "GET":
        return next(reads), json.dumps({"name": STEM}).encode()
    return 204, b""


closed = F.close_rule_confirmed(F.Arm("tok", late_rule), SUB, HOST, STEM, RG, sleep=lambda s: None, quiet=2)
check("confirmed close restarts the quiet count when a late rule appears",
      closed and methods.count("GET") == 4 and methods[-3:] == ["DELETE", "GET", "GET"])

# ---- the OIDC exchange -----------------------------------------------------------------------------------------------
TEN, CLI = "aaaaaaaa-0000-0000-0000-000000000001", "bbbbbbbb-0000-0000-0000-000000000002"
OENV = {"ACTIONS_ID_TOKEN_REQUEST_URL": "https://token.example.invalid/x?a=1", "ACTIONS_ID_TOKEN_REQUEST_TOKEN": "req-secret", "AZURE_TENANT_ID": TEN, "AZURE_CLIENT_ID": CLI}


def oidc_transport(log, idt=True, arm_ok=True):
    def t(method, url, headers, body):
        log.append((method, url, body))
        if "oauth2/v2.0/token" in url:
            return (200, b'{"access_token":"ARM-TOKEN"}') if arm_ok else (401, b'{"error":"AADSTS70021 detail"}')
        return (200, b'{"value":"GH-ID-TOKEN"}') if idt else (200, b"{}")
    return t


lg = []
check("a good exchange returns the ARM token", F.oidc_exchange(OENV, oidc_transport(lg)) == "ARM-TOKEN")
check("the audience is asked for and the assertion sent", "audience=api%3A%2F%2FAzureADTokenExchange" in lg[0][1] and b"client_assertion=GH-ID-TOKEN" in lg[1][2])
refuses("no OIDC request in the env (no id-token: write)", "OIDC_NO_REQUEST", F.oidc_exchange, {}, oidc_transport([]))
refuses("a tenant that is not a GUID", "OIDC_IDS_BAD", F.oidc_exchange, dict(OENV, AZURE_TENANT_ID="x"), oidc_transport([]))
refuses("a client that is not a GUID", "OIDC_IDS_BAD", F.oidc_exchange, dict(OENV, AZURE_CLIENT_ID=""), oidc_transport([]))
refuses("a non-https request url", "OIDC_URL_BAD", F.oidc_exchange, dict(OENV, ACTIONS_ID_TOKEN_REQUEST_URL="http://x"), oidc_transport([]))
refuses("GitHub gives no ID token", "OIDC_NO_ID_TOKEN", F.oidc_exchange, OENV, oidc_transport([], idt=False))
try:
    F.oidc_exchange(OENV, oidc_transport([], arm_ok=False))
    check("Azure refuses the exchange", False)
except Refused as e:
    check("Azure refuses the exchange with a fixed code that holds none of the answer text", e.code == "OIDC_EXCHANGE_REFUSED" and "AADSTS" not in str(e))
print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)
