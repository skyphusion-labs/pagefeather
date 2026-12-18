#!/usr/bin/env python3
"""The per-box Azure MySQL firewall rule and the Azure OIDC login of START (#2761; ernst TM-CA1216 MUST 12, 13, 14, 29, SHOULD 9). Stdlib only; `python3 -I`.

MUST 14, each one a refusal here and a red test in fw_test.py:
  * a rule is ONE address: start equals end, an IPv4 that is globally routable (no range, no `0.0.0.0`, no private, loopback, link-local, CGNAT, multicast, reserved address, no IPv6);
  * the address comes from the CALLER, who read it from the Vultr API by instance id; this module takes no address from a record, an input or the box;
  * the rule name is the box stem, in the stem grammar, and nothing else;
  * the server host is one of the five exact sprint hosts (the deny of pf-mysql* first); the subscription is the GUID the login exchange was made for; the resource group is a repo
    CONSTANT per server (`AZURE_RESOURCE_GROUPS`), never an input; a group under rg-pf-mysql-* or wpref-rg is refused.
  A rule is made once by START and removed once by COLLECT: no loop (SHOULD 9). `open_rule` reads the rule back and refuses unless it holds exactly that one address.

The ARM token lives in one `Arm` object in memory; it is never printed, never written. `oidc_exchange` does the GitHub OIDC to Azure token exchange with `urllib` (no third-party action in the
job that holds secrets, MUST 7). Every call goes through an injectable `transport(method, url, headers, body) -> (status, bytes)`.
"""
import ipaddress
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
from kinds import Refused, STEM_RE, host_ok, host_denied, AZURE_DOMAIN, AZURE_SERVERS  # noqa: E402

ARM = "https://management.azure.com"
API_VERSION = "2023-12-30"
GUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
RG_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,89}$")
RG_DENY = ("rg-pf-mysql", "wpref-rg")       # the live ggc.sh database group and the WordPress reference group (the role never covers them: MUST 13)
AUDIENCE = "api://AzureADTokenExchange"
LOGIN = "https://login.microsoftonline.com"
FW_READY_MAX_SECS = 11   # measured max FW_RULE_READY over canary 1 (run 50060454768) and canary 2 (run 50172915144), #2792
CLOSE_GAP_SECS = 5
CLOSE_QUIET_READS = 6    # 404 reads at 0, 5, ..., 25 s: the window spans (6 - 1) x 5 = 25 s >= 2 x FW_READY_MAX_SECS

# The sprint servers' resource groups. Repo CONSTANTS (MUST 31.4: no decision value from the environment). None = not set in the repo yet: the server refuses by NAME until a reviewed PR sets it.
AZURE_RESOURCE_GROUPS = {s: "rg-" + s for s in AZURE_SERVERS}   # measured: az mysql flexible-server list, 2026-12-17 (each server in its own rg-<server>)


def urllib_transport(method, url, headers, body):
    req = urllib.request.Request(url, data=body, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as x:
            return x.status, x.read()
    except urllib.error.HTTPError as e:
        try:
            return e.code, e.read()
        except OSError:
            return e.code, b""
    except Exception:
        return 0, b""


def validate_ip(ip):
    """MUST 14: one dotted-quad IPv4, globally routable. Returns the canonical string. Raises Refused FW_IP_BAD (the value is never echoed)."""
    bad = Refused("FW_IP_BAD", "the firewall address is not one globally routable IPv4 address")
    if not isinstance(ip, str) or re.fullmatch(r"[0-9]{1,3}(\.[0-9]{1,3}){3}", ip) is None:
        raise bad
    try:
        a = ipaddress.IPv4Address(ip)
    except ValueError:
        raise bad
    if str(a) != ip or not a.is_global or a.is_multicast or a.is_unspecified or a.is_loopback or a.is_link_local or a.is_private or a.is_reserved:
        raise bad
    if a in ipaddress.IPv4Network("100.64.0.0/10"):
        raise bad
    return str(a)


def server_of(host):
    """The server name of an exact sprint host (the deny of pf-mysql* first, no pattern)."""
    if host_denied(host):
        raise Refused("FW_HOST_DENIED", "the database host is denied (pf-mysql*)")
    if not host_ok(host):
        raise Refused("FW_HOST_NOT_FIXED", "the database host is not one of the five fixed sprint hosts")
    return host[:-len(AZURE_DOMAIN)]


def rule_url(subscription, host, stem, groups=None):
    """The ARM url of the rule named by the stem on the server of `host`. Every part is checked; nothing is interpolated unchecked."""
    if not isinstance(subscription, str) or GUID_RE.fullmatch(subscription) is None:
        raise Refused("FW_SUBSCRIPTION_BAD", "the subscription is not a GUID")
    if not isinstance(stem, str) or STEM_RE.fullmatch(stem) is None:
        raise Refused("FW_RULE_NOT_STEM", "the rule name is not a box stem")
    srv = server_of(host)
    rg = (AZURE_RESOURCE_GROUPS if groups is None else groups).get(srv)
    if rg is None:
        raise Refused("FW_RG_UNSET", "the resource group of this sprint server is not set in the repo", srv)
    if not isinstance(rg, str) or RG_RE.fullmatch(rg) is None or any(rg.lower().startswith(d) for d in RG_DENY):
        raise Refused("FW_RG_BAD", "the resource group is not an allowed sprint group", srv)
    return "%s/subscriptions/%s/resourceGroups/%s/providers/Microsoft.DBforMySQL/flexibleServers/%s/firewallRules/%s?api-version=%s" % (ARM, subscription, rg, srv, stem, API_VERSION)


class Arm:
    """One ARM bearer token and the transport. `call(method, url, body)` -> (status, dict). The url must start with the ARM origin; the token never leaves this object."""

    def __init__(self, token, transport=urllib_transport):
        if not isinstance(token, str) or not token:
            raise Refused("ARM_TOKEN_ABSENT", "no ARM token")
        self._tok, self.transport = token, transport

    def call(self, method, url, body=None):
        if not url.startswith(ARM + "/subscriptions/"):
            raise Refused("ARM_URL_BAD", "an ARM call outside the subscriptions path")
        data = json.dumps(body).encode() if body is not None else None
        hdr = {"Authorization": "Bearer " + self._tok, "Content-Type": "application/json", "User-Agent": "conformance-start/1"}
        c, raw = self.transport(method, url, hdr, data)
        try:
            return c, (json.loads(raw) if raw else {})
        except ValueError:
            return c, {}


def _props(d):
    p = d.get("properties") if isinstance(d, dict) else None
    return (p.get("startIpAddress"), p.get("endIpAddress")) if isinstance(p, dict) else (None, None)


def open_rule(arm, subscription, host, stem, ip, groups=None, sleep=time.sleep, polls=12, *, clock=time.monotonic, on_ready=None):
    """MUST 14: PUT the one-address rule named by the stem, then read it back until it answers 200 with start == end == ip. Raises Refused; on a refusal after the PUT the caller closes the rule."""
    ip = validate_ip(ip)
    url = rule_url(subscription, host, stem, groups)
    started = clock()
    c, _ = arm.call("PUT", url, {"properties": {"startIpAddress": ip, "endIpAddress": ip}})
    if c not in (200, 201, 202):
        raise Refused("FW_PUT_FAILED", "the firewall rule was not accepted")
    for _ in range(polls):
        c, d = arm.call("GET", url)
        if c == 200:
            if on_ready is not None:
                on_ready(int(clock() - started))
            if _props(d) != (ip, ip) or d.get("name") != stem:
                raise Refused("FW_READBACK_DIFFERS", "the firewall rule read back is not the one address that was set")
            return True
        sleep(5)
    raise Refused("FW_READBACK_MISSING", "the firewall rule did not read back")


def closure_pair(arm, subscription, groups=None):
    """(arm_get, arm_delete) for broker.owned_azure_rule_delete: arm_get(server, rule) -> (status, {"name"...}); arm_delete(server, rule) -> status. The server and the rule pass the same checks as open."""
    def url(server, rule):
        return rule_url(subscription, server + AZURE_DOMAIN, rule, groups)

    def arm_get(server, rule):
        return arm.call("GET", url(server, rule))

    def arm_delete(server, rule):
        return arm.call("DELETE", url(server, rule))[0]
    return arm_get, arm_delete


def close_rule_confirmed(arm, subscription, host, stem, groups=None, sleep=time.sleep, **options):
    """Confirm the close of a single rule."""
    return close_rules_confirmed(arm, subscription, {stem: host}, groups, sleep, **options)[stem]


def close_rules_confirmed(arm, subscription, hosts, groups=None, sleep=time.sleep,
                          quiet=CLOSE_QUIET_READS, polls=60, gap=CLOSE_GAP_SECS):
    """Confirm each owned rule is gone (MUST 14). An accepted PUT can finish after an initial 404.

    Send every DELETE first. Share the sleep between rounds of reads and track consecutive 404s per stem.
    A matching 200 sends another DELETE. Any non-404 resets that stem's count.
    """
    urls = {stem: rule_url(subscription, host, stem, groups) for stem, host in hosts.items()}
    clean = dict.fromkeys(urls, 0)
    for url in urls.values():
        arm.call("DELETE", url)
    for _ in range(polls):
        for stem, url in urls.items():
            if clean[stem] >= quiet:
                continue
            c, d = arm.call("GET", url)
            if c == 404:
                clean[stem] += 1
            else:
                clean[stem] = 0
                if c == 200 and isinstance(d, dict) and d.get("name") == stem:
                    arm.call("DELETE", url)
        if all(count >= quiet for count in clean.values()):
            break
        sleep(gap)
    return {stem: count >= quiet for stem, count in clean.items()}


def oidc_exchange(env, transport=urllib_transport):
    """The GitHub OIDC to Azure exchange (no azure/login action). env: ACTIONS_ID_TOKEN_REQUEST_URL and _TOKEN (set by GitHub for a job with id-token: write), AZURE_TENANT_ID, AZURE_CLIENT_ID.
    Returns the ARM bearer token. The ID token and the ARM token are never printed. A failure is a fixed code, never the answer's text."""
    u, t = env.get("ACTIONS_ID_TOKEN_REQUEST_URL"), env.get("ACTIONS_ID_TOKEN_REQUEST_TOKEN")
    tenant, client = env.get("AZURE_TENANT_ID"), env.get("AZURE_CLIENT_ID")
    if not u or not t:
        raise Refused("OIDC_NO_REQUEST", "the job has no OIDC token request (id-token: write is missing)")
    if not GUID_RE.fullmatch(tenant or "") or not GUID_RE.fullmatch(client or ""):
        raise Refused("OIDC_IDS_BAD", "the tenant or client id is not a GUID")
    if not u.startswith("https://"):
        raise Refused("OIDC_URL_BAD", "the OIDC request url is not https")
    c, raw = transport("GET", u + ("&" if "?" in u else "?") + "audience=" + urllib.parse.quote(AUDIENCE, safe=""), {"Authorization": "Bearer " + t, "User-Agent": "conformance-start/1"}, None)
    try:
        idt = json.loads(raw).get("value") if c == 200 else None
    except ValueError:
        idt = None
    if not isinstance(idt, str) or not idt:
        raise Refused("OIDC_NO_ID_TOKEN", "GitHub gave no OIDC token")
    body = urllib.parse.urlencode({"client_id": client, "grant_type": "client_credentials", "scope": ARM + "/.default",
                                   "client_assertion_type": "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", "client_assertion": idt}).encode()
    c, raw = transport("POST", "%s/%s/oauth2/v2.0/token" % (LOGIN, tenant), {"Content-Type": "application/x-www-form-urlencoded", "User-Agent": "conformance-start/1"}, body)
    try:
        tok = json.loads(raw).get("access_token") if c == 200 else None
    except ValueError:
        tok = None
    if not isinstance(tok, str) or not tok:
        raise Refused("OIDC_EXCHANGE_REFUSED", "Azure refused the token exchange")
    return tok
