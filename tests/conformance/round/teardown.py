#!/usr/bin/env python3
"""COLLECT teardown: one owned-delete rule, read-back per item, KEPT items (#2762 item 7, #2763 rows "KEPT or LEFT BEHIND" and "START killed mid-run";
ernst TM-CA1216 MUST 9, 14, 17, 19, 27, 29).

  Teardown(ops, stems, protected_tokens=()).box(stem, ids)    -> {item: "gone" | "kept:<CODE>"}   every item deleted by the owned rule and read back gone
  Teardown(...).leftovers()                                    -> {item: ...}   what LISTING with the stem grammar finds for the stems of the open record
  owned_vultr / owned_azure_rule / owned_token                  the three delete functions; each refuses before it sends a DELETE

`ops` holds RAW calls only (no policy): vultr_get, vultr_delete, vultr_list, azure_get, azure_delete, azure_list, cf_token_get, cf_token_delete, cf_token_find, cf_sweep, creds_status,
r2_purge. The policy is here, so a test with a fake `ops` exercises the real decision: a Vultr DELETE is sent only for an id whose label, read by id just before, is
exactly `pfbox-<stem>` of a stem in the verified record. A resident (`postern-mail`, Conrad's personal box) fails that check and no DELETE is sent.
A sentinel firewall group of a stem with no known instance (none in the record, none deleted by this object) is not deleted while it is young (#4895): the instance
of an unclear create can still appear.

An item that is not proven gone is KEPT: the caller keeps it in the record, retries it, and past RETRY_LIMIT holds the round and opens an issue (names only).
Stdlib only; runs under `python3 -I`.
"""
import os
import re
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import kinds as K  # noqa: E402
GROUP_WAIT_SECS = 1800   # #4895: how long the group of a box with no known instance waits, from the first pass that saw it, on the clock of the caller  # noqa: E402
import logsafe as LS  # noqa: E402

RETRY_LIMIT = 3
# ARM deletes a firewall rule asynchronously (202), so the read-back right after the DELETE can still answer 200 (#2927, seen live on canary 2). The read-back polls within the
# pass: AZURE_GONE_READS reads, AZURE_GONE_GAP seconds apart, so the window is (6 - 1) x 5 = 25 s, the same window fw.CLOSE_QUIET_READS gives the close path (>= 2 x
# fw.FW_READY_MAX_SECS, 11 s, the measured max of an async rule PUT over canaries 1 and 2, #2792). The repo holds no measured DELETE latency; if COLLECT still logs
# AZURE_NOT_GONE after this window, measure it and widen the constants. A rule still there after the last read stays AZURE_NOT_GONE (fail closed).
AZURE_GONE_READS = 6
AZURE_GONE_GAP = 5
VULTR_ID = re.compile(r"^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$")
TOKEN_ID = re.compile(r"^[0-9a-f]{32}$")
LABEL_RE = re.compile(r"^pfbox-(cq[a-z0-9]{4}[pw]-b[0-9]{2})( sentinel)?$")
ITEMS = ("token", "instance", "firewall", "azure_rule", "creds", "r2", "cf", "boxlog")
KEPT_CODES = frozenset({
    "AZURE_HOST_REFUSED", "AZURE_NOT_GONE", "AZURE_RULE_REFUSED", "AZURE_RULE_UNPROVEN",
    "AZURE_RULE_UNREADABLE", "BOXLOG_NOT_GONE", "CF_NOT_CLEAN", "CREDS_PRESENT", "OPS_ERROR", "R2_NOT_EMPTY",
    "STEM_NOT_OWNED", "TOKEN_ID_REFUSED", "TOKEN_LIST_UNREADABLE", "TOKEN_NAME_REFUSED",
    "TOKEN_NOT_GONE", "VULTR_GROUP_YOUNG", "VULTR_ID_BAD", "VULTR_INSTANCE_UNPROVEN", "VULTR_LABEL_REFUSED", "VULTR_NOT_GONE",
})


def kept_code(code, fallback):
    return code if isinstance(code, str) and code in KEPT_CODES else fallback


def kept_detail(detail):
    """The fixed words behind a kept code (pagefeather#3086). Anything that is not lowercase words, digits and hyphens under the logsafe cap reads `other` (fail closed)."""
    return detail if isinstance(detail, str) and LS.DETAIL_RE.fullmatch(detail) else "other"


def _kept(code):
    raise Kept(code)


class Kept(Exception):
    """An item that is not proven gone. `code` is fixed text; nothing from an API answer is in it."""

    def __init__(self, code):
        Exception.__init__(self, code)
        self.code = code


def label_for(stem, what):
    return "pfbox-%s" % stem + (" sentinel" if what == "firewall" else "")


def azure_server_for(stem, host):
    """The host must be one of the five fixed sprint hosts (the deny of pf-mysql* first) and carry this stem's lane letter."""
    return K.host_ok(host) and host.startswith("mr1214%s-" % stem[6])


class Teardown:
    def __init__(self, ops, stems, protected_tokens=(), sleep=time.sleep, had_instance=(), now=time.time, group_seen=None):
        self.ops, self.stems, self.protected = ops, frozenset(stems), frozenset(protected_tokens)
        self.sleep, self.now = sleep, now
        self.had_instance = set(had_instance)   # stems whose instance is known to have existed
        self.group_seen = dict(group_seen or {})   # stem -> first second a pass saw its group with no known instance; COLLECT saves it
        self.errors = {}
        self.instance_unproven = set()   # #4982: stems with an instance delete that this pass did not prove; their group is not sent a DELETE
        self.details = {}   # stem -> {item: fixed words}; this pass only, never saved to the checkpoint
        for s in self.stems:
            if K.STEM_RE.fullmatch(s) is None:
                raise ValueError("a stem of the record is not in the grammar")   # a verified record holds only grammar stems; this is a second look

    def _own(self, stem):
        if not isinstance(stem, str) or K.STEM_RE.fullmatch(stem) is None or stem not in self.stems:
            raise Kept("STEM_NOT_OWNED")
        return stem

    # ---- Vultr (MUST 9, 17): the mail host guard ----
    def owned_vultr(self, stem, vid, what="instance"):
        self._own(stem)
        marked = what == "instance" and stem not in self.instance_unproven
        if what == "instance":
            self.instance_unproven.add(stem)   # taken off below, when the instance reads gone; before the id check, so a bad id counts
        if what not in ("instance", "firewall") or not isinstance(vid, str) or VULTR_ID.fullmatch(vid) is None:
            raise Kept("VULTR_ID_BAD")
        c, label = self.ops.vultr_get(what, vid)
        if c == 404:
            if marked:
                self.instance_unproven.discard(stem)
            return "gone"
        if c != 200 or label != label_for(stem, what):   # postern-mail and every resident end here: no DELETE is sent
            raise Kept("VULTR_LABEL_REFUSED")
        if what == "firewall" and stem in self.instance_unproven:   # #4982: an instance with no group takes all inbound
            raise Kept("VULTR_INSTANCE_UNPROVEN")
        if what == "firewall" and stem not in self.had_instance:
            now = int(self.now())
            self.group_seen[stem] = min(self.group_seen.get(stem, now), now)   # never a time of Vultr: its group date has no zone. A time past now is reset to now
            if now - self.group_seen[stem] < GROUP_WAIT_SECS:
                raise Kept("VULTR_GROUP_YOUNG")
        self.ops.vultr_delete(what, vid)
        c2, _ = self.ops.vultr_get(what, vid)
        if c2 != 404:
            raise Kept("VULTR_NOT_GONE")
        if what == "instance":
            self.had_instance.add(stem)
            if marked:
                self.instance_unproven.discard(stem)   # only if no other instance of the stem is unproven
        return "gone"

    # ---- Azure (MUST 14): the rule name is the stem, the server one of five ----
    def owned_azure_rule(self, stem, host, rule):
        self._own(stem)
        if not azure_server_for(stem, host):
            raise Kept("AZURE_HOST_REFUSED")
        if rule != stem:
            raise Kept("AZURE_RULE_REFUSED")
        c, name = self.ops.azure_get(host, rule)
        if c == 404:
            # ARM also answers 404 when the server or its resource group does not exist: a wrong parent reads as "rule gone". Read the host's rule list once; it must answer
            # (an unreadable list raises, and the item is KEPT as OPS_ERROR) and must not hold the rule.
            if rule in self.ops.azure_list(host):
                raise Kept("AZURE_RULE_UNREADABLE")
            return "gone"
        if c != 200 or name != rule:
            raise Kept("AZURE_RULE_UNREADABLE")
        self.ops.azure_delete(host, rule)
        for i in range(AZURE_GONE_READS):   # the DELETE is async: poll the read-back within this pass; only a 404 is gone, anything else keeps the item
            if i:
                self.sleep(AZURE_GONE_GAP)
            c2, _ = self.ops.azure_get(host, rule)
            if c2 == 404:
                return "gone"
        raise Kept("AZURE_NOT_GONE")

    # ---- the Cloudflare box token (MUST 18): delete by id, GET must read 404 ----
    def owned_token(self, stem, tid):
        self._own(stem)
        if not isinstance(tid, str) or TOKEN_ID.fullmatch(tid) is None or tid in self.protected:
            raise Kept("TOKEN_ID_REFUSED")
        c, name = self.ops.cf_token_get(stem, tid)
        if c == 404:
            return "gone"
        if c != 200 or name != stem + "-cf":
            raise Kept("TOKEN_NAME_REFUSED")
        self.ops.cf_token_delete(stem, tid)
        c2, _ = self.ops.cf_token_get(stem, tid)
        if c2 != 404:
            raise Kept("TOKEN_NOT_GONE")
        return "gone"

    def revoke(self, stem, tid):
        """Step 1 of a box (MUST 18). Returns "gone" or raises Kept; the caller fetches nothing unless this returned gone."""
        return self._token(stem, tid)

    def _try(self, out, stem, item, fn):
        """One item costs one item: a Kept, or ANY exception an ops call raises (an unreadable list, a transport error), is `kept:<CODE>` and the next item runs (MUST 27, 29).
        The exception text is never kept: it can hold an API answer."""
        try:
            res = fn()
        except (Kept, K.Refused) as e:
            res = "kept:" + kept_code(e.code, "OPS_ERROR")
        except Exception as e:
            res = "kept:OPS_ERROR"
            self.errors.setdefault(stem, []).append((item.partition(":")[0], type(e).__name__))
        if res == "gone" and out.get(item, "gone") != "gone":
            return   # a kept result is never replaced by gone (ernst #2777 note 1, #2778 finding 4)
        out[item] = res

    def box(self, stem, ids):
        """Every item of one box, each read back. `ids` is the record's {"token": id, "instance": id, "firewall": id, "azure_host": host}; a missing id is looked
        up by LISTING (an id the record lacks is never a reason to skip)."""
        out = {}
        self._own(stem)
        ids = ids or {}
        if ids.get("instance"):
            self.had_instance.add(stem)
        self._try(out, stem, "token", lambda: self._token(stem, ids.get("token")))
        host = ids.get("azure_host")
        if host:
            self._try(out, stem, "azure_rule", lambda: self.owned_azure_rule(stem, host, stem))
        else:
            self._try(out, stem, "azure_rule", lambda: "gone" if self._no_azure_rule(stem) else _kept("AZURE_RULE_UNPROVEN"))
        self._try(out, stem, "instance", lambda: self._by_label(stem, "instance", ids.get("instance")))
        if out["instance"] != "gone":
            self.instance_unproven.add(stem)   # also when the list did not read, so owned_vultr saw no id
        self._try(out, stem, "firewall", lambda: self._by_label(stem, "firewall", ids.get("firewall")))
        self._try(out, stem, "r2", lambda: self._r2_empty(stem))   # box/<stem>/ holds the creds object too: purge first, so the creds read below is right on the first pass
        self._try(out, stem, "creds", lambda: self._creds_gone(stem))
        self._try(out, stem, "cf", lambda: self._cf_clean(stem))
        self._try(out, stem, "boxlog", lambda: self._boxlog_gone(stem))   # pf#3323: after the token is revoked (N10); every stem of the record, a planned one too
        return out

    def _token(self, stem, tid):
        """Revoke the known id first, then sweep by name and confirm with a fresh complete list."""
        self._own(stem)
        name = stem + "-cf"
        if tid is not None:
            self.owned_token(stem, tid)
        try:
            ids = list(self.ops.cf_token_find(name))
        except Exception:
            raise Kept("TOKEN_LIST_UNREADABLE") from None
        for token_id in ids:
            if token_id != tid:
                self.owned_token(stem, token_id)
        try:
            remaining = self.ops.cf_token_find(name)
        except Exception:
            raise Kept("TOKEN_LIST_UNREADABLE") from None
        if remaining:
            raise Kept("TOKEN_NOT_GONE")
        return "gone"

    def _by_label(self, stem, what, vid):
        """The recorded id, then every other row with the label of the stem (found by LISTING with the grammar). One that fails
        does not stop the next. "gone" only when the list reads and every one is gone; else the first failure is raised (#4982)."""
        failed = []

        def one(rid):
            try:
                self.owned_vultr(stem, rid, what)
            except Exception as e:
                failed.append(e)

        if vid:
            one(vid)
        try:
            rows = self.ops.vultr_list(what)
        except Exception as e:
            failed.append(e)
            rows = []
        for rid, label in rows:
            if (vid is None or rid != vid) and label == label_for(stem, what):
                one(rid)
        if failed:
            raise failed[0]
        return "gone"

    def _no_azure_rule(self, stem):
        """No host in the record: every host of the stem's lane is listed (2 for lane p, 3 for lane w). With a host in the record only that host is read here; a rule on another
        host of the lane stays until the final leftovers() listing, and the round does not close before it."""
        for host in sorted(K.AZURE_HOSTS):
            if azure_server_for(stem, host):
                for name in self.ops.azure_list(host):
                    if name == stem:
                        try:
                            return self.owned_azure_rule(stem, host, name) == "gone"
                        except Kept:
                            return False
        return True

    def _boxlog_gone(self, stem):
        """The registry key `box:<stem>` is deleted and reads 404 (N9, SM-18 to SM-20). A 200 after the DELETE, an unreadable answer or no proof at all keeps the stem."""
        self._own(stem)
        r = self.ops.boxlog_delete(stem)
        if not isinstance(r, dict) or r.get("gone") is not True or r.get("get") != 404:
            raise Kept("BOXLOG_NOT_GONE")
        return "gone"

    def _creds_gone(self, stem):
        if self.ops.creds_status(stem) != 404:
            raise Kept("CREDS_PRESENT")
        return "gone"

    def _r2_empty(self, stem):
        if not self.ops.r2_purge(stem):
            raise Kept("R2_NOT_EMPTY")
        return "gone"

    def _cf_clean(self, stem):
        r = self.ops.cf_sweep(stem)
        if not isinstance(r, dict) or not r.get("clean"):
            self.details.setdefault(stem, {})["cf"] = kept_detail(r.get("detail") if isinstance(r, dict) else None)
            raise Kept("CF_NOT_CLEAN")
        return "gone"

    # ---- leftovers by LISTING (MUST 17, 19): never only the ids of a record ----
    def leftovers(self, only):
        """Lists Vultr and every sprint Azure host. A label or rule name in the owned grammar AND naming a stem of the open record is deleted by the owned rule;
        everything else (the residents, another round's names) is counted as ignored and never sent a DELETE."""
        out, ignored, seen = {}, 0, {}

        def key(base):   # one key per ROW: two rows of one label (or one rule name on two hosts) never share a result
            seen[base] = seen.get(base, 0) + 1
            return base if seen[base] == 1 else "%s#%d" % (base, seen[base])
        scope = self.stems & frozenset(only)   # `only` is required: the empty set sweeps nothing, and a caller must name the stems that are not running. a RUNNING box owns a live instance: the caller names only the stems whose box START never finished
        for host in sorted(K.AZURE_HOSTS):
            for name in self.ops.azure_list(host):
                if name in scope and azure_server_for(name, host):
                    self._try(out, name, key("azure_rule:%s" % name), lambda h=host, n=name: self.owned_azure_rule(n, h, n))
                else:
                    ignored += 1
        for what in ("instance", "firewall"):
            for rid, label in self.ops.vultr_list(what):
                m = LABEL_RE.fullmatch(label or "")
                if m is None or m.group(1) not in scope or bool(m.group(2)) != (what == "firewall"):
                    ignored += 1
                    continue
                self._try(out, m.group(1), key("%s:%s" % (what, m.group(1))), lambda r=rid, s=m.group(1), w=what: self.owned_vultr(s, r, w))
        out["ignored"] = ignored
        return out


def all_gone(result):
    return all(v == "gone" for k, v in result.items() if k != "ignored")


def kept_items(result):
    return sorted(k for k, v in result.items() if k != "ignored" and v != "gone")
