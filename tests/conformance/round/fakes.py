#!/usr/bin/env python3
"""Fakes for the COLLECT tests (#2762). Offline: every id is made up. A fake records every call, so a test can say "the fake saw zero DELETE requests"."""
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

UUID = lambda n: "%08d-0000-0000-0000-%012d" % (n, n)     # a Vultr id
TID = lambda c: c * 32                                     # a Cloudflare token id
STEM_P = "cq7k2mp-b01"
STEM_W = "cq7k2mw-b01"
HOST_P = "mr1214p-mysql-1.mysql.database.azure.com"
HOST_W = "mr1214w-mysql-1.mysql.database.azure.com"
LIVE_HOST = "pf-mysql-test.mysql.database.azure.com"


class FakeOps:
    """The raw calls teardown.Teardown needs, over dict-backed resources. `stuck` ids survive their DELETE (to test "not proven gone")."""

    def __init__(self):
        self.vultr = {"instance": {}, "firewall": {}}
        self.azure = {}
        self.tokens = {}
        self.stuck = set()
        self.azure_lag = {}   # (host, rule) -> reads that still answer 200 after the DELETE (ARM deletes a rule asynchronously)
        self.azure_pending = {}
        self.calls = []
        self.created = {}   # firewall id -> date_created; a group a test does not date is old
        self.creds = 404
        self.r2_ok = True
        self.boxlog = {"delete": 200, "get": 404, "gone": True}   # the answer of boxlog_delete (pf#3323)
        self.cf_clean = True
        self.cf_detail = "not-at-baseline modified"
        self.unreadable = set()
        self.broken = set()   # names of raw calls that raise: azure_list:<host>, vultr_list, token_list

    def deletes(self):
        return [c for c in self.calls if c[0].endswith("_delete")]

    def vultr_get(self, what, vid):
        self.calls.append(("vultr_get", what, vid))
        if vid in self.unreadable:
            return 500, None
        t = self.vultr[what]
        return (200, t[vid]) if vid in t else (404, None)

    def vultr_group_created(self, vid):
        return self.created.get(vid, "2000-01-01T00:00:00+00:00")

    def vultr_delete(self, what, vid):
        self.calls.append(("vultr_delete", what, vid))
        if vid not in self.stuck:
            self.vultr[what].pop(vid, None)
        return 204

    def vultr_list(self, what):
        self.calls.append(("vultr_list", what))
        if "vultr_list" in self.broken:
            raise RuntimeError("vultr list unreadable")
        return sorted(self.vultr[what].items())

    def azure_get(self, host, rule):
        self.calls.append(("azure_get", host, rule))
        if self.azure_pending.get((host, rule), 0) > 0:
            self.azure_pending[(host, rule)] -= 1
            return 200, rule
        return (200, rule) if rule in self.azure.get(host, set()) else (404, None)

    def azure_delete(self, host, rule):
        self.calls.append(("azure_delete", host, rule))
        if (host, rule) not in self.stuck:
            self.azure[host].discard(rule)
            if self.azure_lag.get((host, rule)):
                self.azure_pending[(host, rule)] = self.azure_lag[(host, rule)]
        return 200

    def azure_list(self, host):
        self.calls.append(("azure_list", host))
        if "azure_list:" + host in self.broken or "azure_list" in self.broken:
            raise RuntimeError("azure list unreadable")
        return sorted(self.azure.get(host, set()))

    def cf_token_get(self, stem, tid):
        self.calls.append(("cf_token_get", tid))
        return (200, self.tokens[tid]) if tid in self.tokens else (404, None)

    def cf_token_delete(self, stem, tid):
        self.calls.append(("cf_token_delete", tid))
        if tid not in self.stuck:
            self.tokens.pop(tid, None)
        return 200

    def cf_token_find(self, name):
        self.calls.append(("cf_token_find", name))
        if "token_list" in self.broken:
            raise RuntimeError("token list not complete")
        return [i for i, n in sorted(self.tokens.items()) if n == name]

    def cf_sweep(self, stem):
        self.calls.append(("cf_sweep", stem))
        if self.cf_clean:
            return {"clean": True}
        return {"clean": False, "detail": self.cf_detail}

    def creds_status(self, stem):
        self.calls.append(("creds_status", stem))
        return self.creds

    def boxlog_delete(self, stem):
        self.calls.append(("boxlog_delete", stem))
        return self.boxlog

    def r2_purge(self, stem):
        self.calls.append(("r2_purge", stem))
        return self.r2_ok


class FakeGitApi:
    """A fake of the GitHub contents, git ref and git tree calls the results PR job makes (TM-LT1218 MUST 14 to 17). It records every call.
    `files`: paths that exist at the head of the base. `modes`: the git mode of `docs`, `docs/results` and `docs/results/latency` at the base head
    (None = absent; "040000" a tree; "120000" a symlink). `status`: {(method, path fragment): http status} overrides an answer, for a 500."""
    BASE = "b" * 40

    def __init__(self, files=(), modes=None, status=None):
        self.files = set(files)
        m = {"docs": None, "results": None, "latency": None}
        m.update(modes or {})
        self.modes = m
        self.status = dict(status or {})
        self.calls = []

    def __call__(self, method, path, body=None):
        self.calls.append((method, path, body))
        for (m, frag), code in self.status.items():
            if m == method and frag in path:
                return code, {}
        if method == "GET" and "/git/ref/" in path:
            return 200, {"object": {"sha": self.BASE}}
        if method == "GET" and "/git/trees/" in path:
            sha = path.rsplit("/", 1)[1]
            chain = (("docs", self.BASE, "d" * 40), ("results", "d" * 40, "e" * 40), ("latency", "e" * 40, "f" * 40))
            for name, parent, child in chain:
                if sha == parent:
                    mode = self.modes[name]
                    ent = [{"path": "README.md", "mode": "100644", "type": "blob", "sha": "1" * 40}]
                    if mode:
                        ent.append({"path": name, "mode": mode, "type": "tree" if mode == "040000" else "blob", "sha": child})
                    return 200, {"tree": ent, "truncated": False}
            return 404, {}
        if method == "GET" and "/contents/" in path:
            p = path.split("/contents/", 1)[1].split("?", 1)[0]
            if "ref=conformance-results" in path:
                return 200, {"sha": "c" * 40}
            return (200, {"sha": "c" * 40}) if p in self.files else (404, {})
        if method == "POST" and path.endswith("/git/refs"):
            return 201, {}
        if method == "PUT":
            return 200, {}
        if method == "POST" and path.endswith("/pulls"):
            return 201, {"number": 4242}
        return 404, {}

    def puts(self):
        return [c for c in self.calls if c[0] == "PUT"]

    def writes(self):
        return [c for c in self.calls if c[0] in ("POST", "PUT", "DELETE", "PATCH")]
