#!/usr/bin/env python3
"""The COLLECT pass (#2762, #2763; epic #2758 item 5; ernst TM-CA1216 MUST 5, 6, 7, 14, 15, 17 to 19, 23 to 29).

  run_collect(store, ops, now) -> {"status", "tag", "codes", "rows", "issues", "closed"}      (a closed pass adds "verdict", see verdict.py) one pass over the one open round; idempotent; a crash leaves state the next pass resumes

`store` (see collect_io.RoundStore, and the FakeStore of collect_test.py):
  store.load()        -> (record, cstate) for an open round, (record, None) for a closed round with its lock held, or None; raises RecordBad(code) on refusal
  store.save(r, cs)   -> check_advance, seal and write both (the counter up by one)
  store.release_lock()-> delete the round lock and read it gone, once the record is closed
  store.put_outbox(run_id, out, tries), pending_outboxes(), read_outbox(run_id) -> (out, tries) or None (no closed record): what a closing pass must still deliver (#4760, outbox.py)
`ops` holds every outside effect (the CI run uses fakes): ops.td (the raw calls teardown.Teardown needs), ops.box_status(stem) -> "done"|"FAILED"|"running",
ops.fetch_scan(stem, kindkey, azure_host) -> {"decision","files","hits","patterns"}, ops.start_box(stem, view) -> {"token_id","instance_id"} for the one re-run.

Stem states are the record's: planned, minted, created (START died), released (the box runs), ended, kept, torn_down. Per box: past the round deadline the box, rule and token
are removed WITHOUT reading the box (MUST 27); an ended box has its tokens revoked and the name read absent BEFORE any output is fetched (MUST 18), then fetch, scan (a hit is never
held: the outputs are removed from R2 at teardown with the rest of the box prefix, because they may hold the very value that hit; the issue names the families and their counts
only, MUST 25; pagefeather#3168), classify and score (a released box's report-<arm>.json also gives the NAMES of its failing tests, which survive teardown in the artifact and the results PR
as docs/results/failures/<tag>.md, only when they match the strict rule of tests/ci/failure_rows.py; names + unreadable must equal each arm's unexpected count or the code is FAILURES_INCOMPLETE and
no PR opens; #3215; the names are NOT kept in the collect state: one signed object per box holds them, written before teardown, read when the round closes), and teardown item by item with read-back (MUST 29). A box START never finished (COLLECT only runs while START
does not: one concurrency group, MUST 26) is swept by name (MUST 19). A transient end gets ONE re-run on a spare stem the record holds (MUST 26). The round closes only when every
stem is torn_down and the final LISTING finds nothing of ours; one KEPT item past the retry limit holds it and opens an issue.
Nothing here prints a box-typed string except through classify.safe_line, or, for a failing test name, through failure_rows.encode_name into a signed object and a code span (#3215); nothing holds a secret value (MUST 25).
"""
import copy
import os
import re
import sys
import time
from contextlib import contextmanager

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import classify as C  # noqa: E402
import cstate as CS  # noqa: E402
import failures as FL  # noqa: E402
import kinds as K  # noqa: E402
import outbox as OB  # noqa: E402
import plan as P  # noqa: E402
import repeat_read as RR  # noqa: E402
import results as R  # noqa: E402
import summary as S  # noqa: E402
import teardown as T  # noqa: E402
import verdict as VD  # noqa: E402

sys.path.insert(0, os.path.dirname(HERE))
import redact as RD  # noqa: E402

PRE = ("minted", "created")          # START died between a mint and the release
RERUN_PER_BOX = K.RERUNS_PER_BOX
ERROR_TYPE_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]{0,40}")


def http_status(value):
    """`value` when it is an HTTP status (0 is "no answer"), else None. Only this number may join a refusal text: never a url or an answer body."""
    return value if type(value) is int and 0 <= value <= 999 else None


class RecordBad(Exception):
    """A record or state whose HMAC, schema or advance rule fails, or that could not be read. `code` is fixed text; nothing is acted on (MUST 15). `status` is the HTTP status of the
    read that failed (pagefeather#3843), a number or None."""

    def __init__(self, code, status=None):
        Exception.__init__(self, code)
        self.code = code
        self.status = http_status(status)


class _StepError(Exception):
    def __init__(self, step, name):
        self.step, self.name = step, name


@contextmanager
def _step(name):
    try:
        yield
    except Exception as e:
        raise _StepError(name, type(e).__name__) from None


def _error_line(stem, field, value, name):
    return ("COLLECT error %s %s=%s type=%s" % (stem, field, value, name if ERROR_TYPE_RE.fullmatch(name) else "OTHER"))[:300]


def _date(now):
    return time.strftime("%Y-%m-%d", time.gmtime(now))


def views(rec):
    """Per stem: what the plan fixes (arms, ARM_SECS, site kind, database host, broker kind key), derived from the record's sha, mode and kinds with the planner, so the
    record needs no more than START wrote. Raises RecordBad(PLAN_REFUSED)."""
    tag = rec["stems"][0]["stem"][:6]
    try:
        r = P.plan_matches_record(rec)
    except K.Refused as e:
        raise RecordBad(e.code) from None
    jobs = {j["name"]: j for j in r["plan"]["jobs"]}
    out = {}
    for e in rec["stems"]:
        j = jobs[e["kind"]]
        i = j["inputs"]
        out[e["stem"]] = {"stem": e["stem"], "job": e["kind"], "lane": e["stem"][6], "kindkey": r["assign"][e["kind"]], "site_kind": i["SITE_KIND"], "arms": i["ARMS"].split(),
                          "arm_secs": int(i.get("ARM_SECS") or 0), "azure_host": j.get("mysql_host"), "life_s": j["token_ttl_s"]}
    return tag, out


def _firsts(rec):
    f = {}
    for e in rec["stems"]:
        f.setdefault(e["kind"], e["stem"])
    return f


def _issue(out, tag, title, code, line=""):
    body = "Round %s. Code: %s.\n" % (tag, code)
    if line:
        body += "\n```\n%s\n```\n" % line
    out["issues"].append({"title": title, "code": code, "body": body})


def _kept_details(stem, result):
    if K.STEM_RE.fullmatch(stem) is None:
        return []
    details = []
    for item in sorted(CS.ITEM_KEYS):
        value = result.get(item, "")
        if isinstance(value, str) and value.startswith("kept:"):
            details.append((item, T.kept_code(value[5:], "OTHER")))
    return details


def _release_lock(store, run_id, out):
    try:
        code = store.release_lock(run_id)
    except Exception as e:
        status = http_status(getattr(e, "status", None))
        out["codes"].append("LOCK_RELEASE_FAILED")
        out["issues"].append({"title": "conformance COLLECT release_lock failed", "code": "LOCK_RELEASE_FAILED",
                              "body": "Step release_lock. Code LOCK_RELEASE_FAILED.\n" + ("" if status is None else "HTTP status %d.\n" % status)})
        return
    if code:   # #4764: the lock is gone and the marker is not; no result changes, the monitor will alert until the lead deletes it
        out["codes"].append(code)
        out["issues"].append({"title": "conformance COLLECT marker delete failed", "code": code,
                              "body": "Step release_lock. Code %s.\nThe round lock is released. Delete the open-round marker of run %s by hand (runbook, MUST 28).\n" % (code, run_id)})


def _late_word(store, run_id, out, saved):
    """A CLOSED record that still holds the lock: the pass that closed it lost the answer to its last save or could not release the lock. Its word goes to the `verdict` job of this pass.
    A state with no verdict (none written, or written by older code) says nothing; one that does not read or verify says "unreadable", which is red."""
    try:
        v = store.saved_verdict(run_id)
    except Exception:
        out["saved_verdict"] = "unreadable"
        return
    if v:
        out["saved_verdict"] = v["word"]
        if saved is not None:
            saved(v)


def _keep_outbox(store, run_id, out, close):
    """#4760: keep the closing artifact BEFORE the save that closes the round, so a job that stops after the save loses neither the issue nor the results PR. A round with nothing to
    deliver keeps nothing. A failed write never holds the round: this pass still delivers, and it is red."""
    if not R.deliverable(out):
        return
    while True:   # each turn drops one optional part that the check refuses
        try:
            R.validate_out(out)
            break
        except ValueError as e:
            if not R.drop_refused(out, str(e)):
                out["codes"].append("OUTBOX_WRITE")
                return
    out["outbox"] = run_id
    try:
        store.put_outbox(run_id, out, 0, close)
    except Exception:   # noqa: BLE001
        del out["outbox"]
        out["codes"].append("OUTBOX_WRITE")


def _delivery_issue(tag, code, what):
    return {"title": "conformance round %s: %s" % (tag, what), "code": code,
            "body": "Round %s. Code %s. The runbook section on the verdict job says where the word and the results are.\n" % (tag, code)}


def _redeliver(store, first, out):
    """#4760: a pass with no open round gives ONE undelivered artifact again. A pass that holds a locked round (`first`) gives only the copy of that round, so the word of that round is
    never replaced; every other run waits for a pass with no lock. read_outbox gives None without a verified closed record, so an open round is never read as closed. An object that
    cannot be read or does not verify is named and skipped. After MAX_TRIES every pass is red with the give-up issue until job `delivered` moved the copy."""
    try:
        ids = store.pending_outboxes()
    except Exception:   # noqa: BLE001
        out["codes"].append("OUTBOX_UNREADABLE")
        out["issues"].append(_delivery_issue("?", "OUTBOX_UNREADABLE", "undelivered results cannot be listed"))
        return
    bad, unread = [], False
    for run_id in sorted(r for r in ids if first is None or r == first):
        try:
            got = store.read_outbox(run_id)
        except Exception:   # noqa: BLE001
            bad.append(run_id)
            continue
        if got is None:
            continue
        kept, tries, close = got
        try:   # #4893: a failed read of the other records says nothing about the copy, so it has its own code; no try is counted
            newer = [] if tries >= OB.MAX_TRIES else store.newer_tags(run_id)
        except Exception:   # noqa: BLE001
            unread = True
            continue
        codes, issues = out["codes"], out["issues"]
        if tries >= OB.MAX_TRIES:
            codes = codes + ["DELIVERY_GAVE_UP"]
            issues = issues + [_delivery_issue(kept["tag"], "DELIVERY_GAVE_UP", "results not delivered")]
            out.clear()
            out.update(status="closed", tag=kept["tag"], closed=True, rows=[], codes=codes, issues=issues, verdict=kept["verdict"], outbox=run_id)
        else:
            try:   # the count is written before the artifact is given: a pass that stops after it still counts
                store.put_outbox(run_id, kept, tries + 1, close)
            except Exception:   # noqa: BLE001 - delivery goes on: a second delivery makes nothing twice
                codes = codes + ["OUTBOX_WRITE"]
            out.clear()
            out.update(kept)
            out["codes"] = kept["codes"] + codes + ["REDELIVERY"]
            out["issues"] = (kept["issues"] + issues)[:30]
            out["kept_issues"] = len(kept["issues"])   # only these count a closed issue: the others are of this pass
            if newer:
                out["newer"] = newer
        break
    if bad:
        out["codes"].append("OUTBOX_UNREADABLE")
        if len(out["issues"]) < 30:
            out["issues"].append(_delivery_issue("?", "OUTBOX_UNREADABLE", "an undelivered result cannot be read"))
    if unread:
        out["codes"].append("NEWER_UNREAD")
        if len(out["issues"]) < 30:
            out["issues"].append(_delivery_issue("?", "NEWER_UNREAD", "the newer rounds cannot be read"))


def run_collect(store, ops, now, *, log_kept=None, saved=None):
    out = {"status": "no_round", "tag": "?", "codes": [], "rows": [], "issues": [], "closed": False}
    try:
        loaded = store.load()
    except RecordBad as e:
        out.update(status="record_bad", codes=[e.code])
        _issue(out, "?", "conformance COLLECT refused a run record or state", e.code)
        out["issues"][-1]["body"] += "\nA round may be open. Nothing was acted on. The token end dates (24 h at most) and the deadline alert still hold.\n"
        if e.status is not None:
            out["issues"][-1]["body"] += "HTTP status %d.\n" % e.status
            if log_kept is not None:
                log_kept("COLLECT read refused %s http_status=%d" % (e.code, e.status))
        return out
    if loaded is None:
        _redeliver(store, None, out)   # #4760
        return out   # SHOULD 4: in seconds, no cloud call
    rec0, cs0 = loaded
    if rec0["state"] == "closed":
        out["status"] = "closed"
        _late_word(store, rec0["run_id"], out, saved)   # #4658: a pass that finds a closed round gives its saved word to the verdict job; once the lock is released, no pass finds the round
        _redeliver(store, rec0["run_id"], out)   # #4760: a kept artifact replaces the word with the whole result
        _release_lock(store, rec0["run_id"], out)
        return out
    rec, cs = copy.deepcopy(rec0), copy.deepcopy(cs0)
    try:
        tag, V = views(rec)
    except RecordBad as e:
        out.update(status="record_bad", codes=[e.code])
        _issue(out, "?", "conformance COLLECT could not plan a record", e.code)
        return out
    out.update(status="open", tag=tag)
    ent = {e["stem"]: e for e in rec["stems"]}
    for s in ent:
        cs["boxes"].setdefault(s, CS.box_entry())
    td = T.Teardown(ops.td, sorted(ent), protected_tokens=getattr(ops, "protected_tokens", ()), had_instance=[s for s in ent if ent[s].get("instance_id")], now=lambda: now, group_seen={s: c["group_seen"] for s, c in cs["boxes"].items() if s in ent and c.get("group_seen") is not None})
    firsts = set(_firsts(rec).values())

    errors = {}
    for stem in sorted(ent):
        try:
            _one(stem, rec, cs, V, ent, td, ops, out, now, tag, firsts, store)
        except Exception as e:   # ONE box never stops the others (MUST 27, 29): the failure is a fixed code, the box is KEPT, the next pass tries again; never the exception text
            errors[stem] = (e.step, e.name) if isinstance(e, _StepError) else ("box", type(e).__name__)
            _one_failed(ent[stem], cs["boxes"][stem], stem, out)
    _canary_abort(rec, cs, V, ent, td, ops, out, now, tag, firsts, store, errors)
    _finish(rec, cs, V, ent, td, out, tag, firsts, now, store)
    for s, t in td.group_seen.items():
        cs["boxes"][s]["group_seen"] = t   # #4895: after _finish, so the final listing counts too; a new value is a change, so _meaningful saves it
    cs["hold"] = any(e["state"] == "kept" and cs["boxes"][s]["kept_tries"] > T.RETRY_LIMIT for s, e in ent.items())
    if _meaningful(rec, rec0, cs, cs0):
        cs["date"] = cs["date"] or _date(now)
        cs["counter"] += 1
        rec["counter"] += 1
        if out["closed"]:
            cs["close"] = os.urandom(16).hex()   # new on each closing pass, so a copy of an earlier pass whose save failed never matches
            _keep_outbox(store, rec["run_id"], out, cs["close"])   # #4760: before the save that closes the round
        store.save(rec, cs)
    if saved is not None and out["closed"]:   # #4658 S1: this pass closed the round; give the caller what the saved state holds, or None
        try:
            saved(store.saved_verdict(rec["run_id"]))
        except Exception:   # the round is closed and saved: a failed read-back never loses the artifact
            saved(None)
    if rec["state"] == "closed":
        _release_lock(store, rec["run_id"], out)
    if log_kept is not None:
        for stem in sorted(ent):
            if K.STEM_RE.fullmatch(stem) is None:
                continue
            if ent[stem]["state"] == "kept":
                details = _kept_details(stem, cs["boxes"][stem]["teardown"])
                pairs = []
                for item, code in details:
                    pairs.append((item, code))
                    if item == "cf" and code == "CF_NOT_CLEAN" and "cf" in td.details.get(stem, {}):
                        pairs.append(("detail", T.kept_detail(td.details[stem]["cf"])))
                line = " ".join(["COLLECT kept", stem] + ["%s=%s" % pair for pair in pairs])
                log_kept(line[:300])
            if stem in errors:
                log_kept(_error_line(stem, "step", *errors[stem]))
            for item, name in td.errors.get(stem, ()):
                if item in CS.ITEM_KEYS:
                    log_kept(_error_line(stem, "item", item, name))
    return out


BOX_LOST_READS = 2   # pf#3521: a clean 404 twice, BOX_LOST_GAP seconds apart, before a released box with no status object is called lost
BOX_LOST_GAP = 5
SLEEP = time.sleep


def _instance_lost(e, ops):
    """True only when the box's Vultr instance reads 404 on every one of BOX_LOST_READS reads. A 200 (whatever the label), any other code, a malformed id or any raise is False: the box stays open as before.
    Never reads the box log stream; a failed stream never changes a verdict."""
    vid = e.get("instance_id")
    if not isinstance(vid, str) or T.VULTR_ID.fullmatch(vid) is None:
        return False
    for i in range(BOX_LOST_READS):
        if i:
            SLEEP(BOX_LOST_GAP)
        try:
            code, _label = ops.td.vultr_get("instance", vid)
        except Exception:   # noqa: BLE001
            return False
        if code != 404:
            return False
    return True


def _one(stem, rec, cs, V, ent, td, ops, out, now, tag, firsts, store):
        e, c, v = ent[stem], cs["boxes"][stem], V[stem]
        st = e["state"]
        if st == "torn_down":
            _stream_fill(stem, rec, e, c, td, ops, now, out, v)   # pf#3325 part 2: a box torn down by an earlier pass whose end still lacks a line is filled now, after its token is proven gone again
            return
        if st in PRE or (st == "planned" and stem in firsts):   # MUST 19: START died; sweep by name, the ids of the record are not trusted to be complete
            c["end"] = {"end": "defect", "code": "START_KILLED", "line": "", "arms": {}, "rc": None}
            st = e["state"] = "ended"
            out["codes"].append("START_KILLED")
        elif st == "planned":
            return   # a spare: not used yet
        elif st == "released":
            if c["end"]:   # the state is saved before the record: a failed history create leaves a box that is already ended (and maybe deleted, its prefix purged). Its saved end stands, it is never read or classified again (ernst #2778 finding 2)
                st = e["state"] = "ended"
            elif now >= rec["deadline"]:
                with _step("classify"):
                    c["end"] = _counted(C.classify_end({"deadline": True, "arms": v["arms"]}), None, rec["run_id"], stem)   # MUST 27: nothing is read from the box
                st = e["state"] = "ended"
            else:
                with _step("status"):
                    stt = ops.box_status(stem)
                if stt not in ("done", "FAILED"):
                    if not _instance_lost(e, ops):
                        return
                    c["end"] = {"end": "defect", "code": "BOX_LOST", "line": "", "arms": {}, "rc": None}   # pf#3521: nothing is read from the box (MUST 27); same shape as the deadline end
                    st = e["state"] = "ended"
                    out["codes"].append("BOX_LOST")
                    _persist_end(rec, cs, store, now)
                else:
                    st = e["state"] = "ended"
                    _end_box(stem, e, c, v, stt, td, ops, store, rec["run_id"], out["codes"])
                    _persist_end(rec, cs, store, now)   # #3319: the end is SAVED before teardown purges the box prefix; a refused save leaves the box alive and the next pass reads it again; the counters are stepped back, so the pass goes on and its later saves land
        if st in ("ended", "kept"):
            with _step("teardown"):
                _teardown(stem, e, c, v, td, tag, out)
        if e["state"] == "torn_down":
            with _step("rerun"):
                _maybe_rerun(rec, cs, stem, V, ent, ops, out, now, tag)
        _stream_fill(stem, rec, e, c, td, ops, now, out, v)


# ---- the box log stream (pf#3325 part 2; ernst TM-BS1219 N3, N10, N11, SM-11) ----
# The ONE use of a streamed line: the end `line` of a box that ended with none, marked line_src=stream with fixed words beside it. It is read only after the box token is proven gone (td.revoke) AND
# the box's log key reads 404, both in THIS pass. Nothing in this function reads `end`, `code`, `rc`, `arms`, the scan decision, the deadline or a teardown item to decide a verdict, and nothing
# a stream gives reaches classify_end, arm_cut_only, job_rc, NODE_OLD, GRANTS_404, a re-run, teardown or the results PR gate: the only write is c["end"]["line"], ["line_src"] or ["stream"].
STREAM_SKIP = ("hb ", "boxlog: sent=")     # the shipper's own lines: a heartbeat and the counters line say nothing about the box
STREAM_PROBE = "Authorization: Bearer abc.def.ghi1234"   # the positive control of the scan: this text MUST hit before a clean answer on a line means anything


def _stream_scan_works():
    return RD.redact_text(STREAM_PROBE)[1] >= 1


def _stream_clean(rows, stem, azure_host, ops):
    """True only when the WHOLE stream passes the scan the fetched outputs get: the broker scan (long-lived values, per-box values, the Azure admin password, every pattern family, controls first) through
    ops.boxlog_scan, and redact_text with its positive control. Any hit anywhere, a failed control, an unwired scan or any error is False: the caller shows no line at all (ernst #3379 B1, B2)."""
    scan = getattr(ops, "boxlog_scan", None)
    if scan is None or not _stream_scan_works():
        return False
    try:
        blob = "\n".join(line for _ts, _seq, line in rows).encode("utf-8", "replace")
        control, value_hits, pattern_hits = scan(stem, azure_host, blob)
    except Exception:   # noqa: BLE001
        return False
    if control is not True or value_hits != 0 or pattern_hits != 0:
        return False
    return all(RD.redact_text(line)[1] == 0 for _ts, _seq, line in rows)


def _stream_pick(rows, stem, azure_host, ops):
    """The last usable line of the rows, or (None, reason). Nothing is shown unless the whole stream is clean (_stream_clean): a hit means no line, never the next older one. A line is usable
    when it is not the shipper's own and survives classify.safe_line."""
    if not _stream_clean(rows, stem, azure_host, ops):
        return None, "STREAM_WITHHELD"
    for _ts, _seq, line in reversed(rows):
        if line.startswith(STREAM_SKIP):
            continue
        text = C.safe_line(C.add_first(line))
        if text:
            return text, None
    return None, "STREAM_LOST"


def _stream_fill(stem, rec, e, c, td, ops, now, out, v):
    """Never raises: a stream failure is never a box failure (exit criterion 5). Whatever goes wrong here leaves the end as it was."""
    try:
        _stream_fill_inner(stem, rec, e, c, td, ops, now, out, v)
    except Exception:   # noqa: BLE001
        pass


def _stream_fill_inner(stem, rec, e, c, td, ops, now, out, v):
    en = c["end"]
    if not en or en["end"] == "done" or en["line"] or en.get("stream") in ("STREAM_LOST", "STREAM_READ_FAILED") or getattr(ops, "boxlog_read", None) is None:
        return
    code, line = None, ""
    try:
        gone = td.revoke(stem, e.get("token_id")) == "gone" and getattr(ops, "boxlog_key_absent", lambda s: False)(stem) is True
    except Exception:
        gone = False
    if not gone:
        code = "STREAM_WITHHELD"   # N10: revoke before read; unproven means no read at all
    else:
        try:
            rows, counts = ops.boxlog_read(stem, rec["run_id"], rec["created"], now)
            if counts.get("capped"):
                code = "STREAM_READ_FAILED"   # a read at the row cap may have lost rows (ernst #3360 item 4): not silence, not a line
            else:
                line, code = _stream_pick(rows, stem, v.get("azure_host"), ops)
        except Exception:
            code = "STREAM_READ_FAILED"
    if line:
        en["line"], en["line_src"] = line, "stream"
        en.pop("stream", None)
    elif code:
        en["stream"] = code   # shown in the issue by fixed words; not in out["codes"], which other code reads


def round_proof(rec, cs, ops):
    """What boxlog.public_render accepts as proof that a round is closed: built from the verified record and the verified collect state, never from a flag. `ops.sha_on_main(sha)` must answer True itself;
    an ops with no such check gives False, so no public output is possible until it exists."""
    closed = rec["state"] == "closed" and all(e["state"] == "torn_down" for e in rec["stems"])
    on_main = getattr(ops, "sha_on_main", lambda sha: False)(rec["sha"]) is True
    return {"closed": closed, "torn_down": sorted(e["stem"] for e in rec["stems"] if e["state"] == "torn_down"), "sha_on_main": on_main}


def _abort_cause(rec, cs, ent):
    """#3376: (stem, code) of the first defect of a canary, or None. Read again from the state on every pass: an `aborted` end names it; else the first stem (sorted) whose end is a
    defect. OPS_ERROR is COLLECT's own failure, not a box end, and aborts nothing; a FAILED box that COLLECT could not read ends FAILED_UNREAD, which aborts (#3391). A round never aborts."""
    if rec["mode"] != "canary":
        return None
    for s in sorted(ent):
        en = cs["boxes"][s]["end"] or {}
        m = K.ABORT_LINE_RE.fullmatch(en.get("line") or "") if en.get("end") == "aborted" else None
        if m:
            return m.group(1), m.group(2)
    for s in sorted(ent):
        en = cs["boxes"][s]["end"] or {}
        if en.get("end") == "defect" and en.get("code") != "OPS_ERROR":
            return s, en["code"]
    return None


def _canary_abort(rec, cs, V, ent, td, ops, out, now, tag, firsts, store, errors):
    """#3376: in a canary, the first box end classified as a defect ends the round in the same pass. Every other released box that has no end gets the end `aborted` (no read of the
    box: its outputs are not needed), the ends are SAVED before any teardown (#3319 order, _persist_end and its counter step-back), then each box goes down by the normal path of
    _one (token revoked, every item read back gone); a KEPT item is retried by the next pass as for any box. A refused save takes the ends back and tears nothing down: the next
    pass reads the same cause from the defect box and tries again."""
    cause = _abort_cause(rec, cs, ent)
    if cause is None:
        return
    out["codes"].append("%s:%s" % cause)   # the summary line names the first defect (round-wait fleet-chezmoi 3015 ends its watch on it); main_test pins the line
    line = "%s %s" % cause
    hit = [s for s in sorted(ent) if s != cause[0] and ent[s]["state"] == "released" and not cs["boxes"][s]["end"]]
    if not hit:
        return
    for s in hit:
        cs["boxes"][s]["end"] = {"end": "aborted", "code": "ABORTED", "line": line, "arms": {}, "rc": None}
    try:
        _persist_end(rec, cs, store, now)
    except Exception:
        for s in hit:
            cs["boxes"][s]["end"] = None
        out["codes"].append("ABORT_SAVE_FAILED")
        return
    out["codes"].append("CANARY_ABORT")
    for s in hit:
        try:
            _one(s, rec, cs, V, ent, td, ops, out, now, tag, firsts, store)
        except Exception as e:
            errors[s] = (e.step, e.name) if isinstance(e, _StepError) else ("box", type(e).__name__)
            _one_failed(ent[s], cs["boxes"][s], s, out)


def _persist_end(rec, cs, store, now):
    """Save the record and the state with the end just classified, BEFORE teardown (#3319). A save that fails after the teardown loses the end for good: the prefix is purged, the box
    reads `running` on every later pass and the deadline files it as DEADLINE. Saved first, a refusal raises here, the box is not torn down, and the next pass classifies it again."""
    cs["date"] = cs["date"] or _date(now)
    cs["counter"] += 1
    rec["counter"] += 1
    try:
        store.save(rec, cs)
    except Exception:
        cs["counter"] -= 1   # the step is taken back: a save that did not land is no step, so the next save of the pass (the final one, or another box's end) is still the counter + 1 and is not refused ADVANCE_COUNTER (ernst F1)
        rec["counter"] -= 1
        raise


def _one_failed(e, c, stem, out):
    out["codes"].append("OPS_ERROR")
    if e["state"] in ("ended", "kept"):
        if not c["end"]:
            c["end"] = {"end": "defect", "code": "OPS_ERROR", "line": "", "arms": {}, "rc": None}
        e["state"] = "kept"
        c["kept_tries"] = min(c["kept_tries"] + 1, 99)


def _end_box(stem, e, c, v, status, td, ops, store, run_id, codes=None):
    """Revoke, fetch, scan, classify. A token name not proven absent stops the box here: nothing is fetched (MUST 18)."""
    with _step("revoke"):
        try:
            td.revoke(stem, e.get("token_id"))
        except T.Kept as k:
            c["end"] = {"end": "defect", "code": "REVOKE_NOT_PROVEN", "line": "", "arms": {}, "rc": None}
            c["teardown"] = {"token": "kept:" + T.kept_code(k.code, "OPS_ERROR")}
            return
    with _step("mark"):
        if hasattr(ops, "mark_revoked"):
            ops.mark_revoked(stem)   # the fetch gate of the broker takes the list read-back from this process (MUST 18)
    try:
        with _step("fetch_scan"):
            r = ops.fetch_scan(stem, v["kindkey"], v["azure_host"])
        with _step("classify"):
            end = C.classify_end({"scan": r["decision"], "status": status, "kind": v["site_kind"], "arm_secs": v["arm_secs"], "arms": v["arms"], "files": r.get("files") or {}})
        names = end.get("failures")   # the failing names of this box, before _counted keeps only the counts
        with _step("names"):   # the names are stored BEFORE teardown purges the box prefix, and never in the collect state (ernst F1): a failed write leaves no end, the box is KEPT and the pass goes on
            c["end"] = _counted(end, store, run_id, stem, codes)
    except Exception:
        # #3391: the box itself said FAILED; a reader that raises after the revoke does not change that. Its end is FAILED_UNREAD, a defect of the box (a canary aborts on it),
        # not COLLECT's own OPS_ERROR, which _one_failed would store and _abort_cause skips. The pass still records OPS_ERROR and keeps the box; the box is never read again.
        if status == "FAILED" and not c["end"]:
            c["end"] = {"end": "defect", "code": "FAILED_UNREAD", "line": "", "arms": {}, "rc": None}
        raise
    _summary_write(store, ops, run_id, stem, v, r["decision"], names, r.get("files"), codes)
    with _step("scan"):
        if r["decision"] != "release":
            c["scan"] = {"hits": int(r.get("hits") or 0), "patterns": {str(k)[:40]: int(n) for k, n in sorted((r.get("patterns") or {}).items())}}


def _summary_write(store, ops, run_id, stem, v, decision, names, files, codes):
    """The failure summary of each suite arm of a box (#4176, N13 to N17), read at the same moment and under the same scan decision as the names, and stored in the box's own signed object before
    teardown. Never raises and never changes the end: with no forms to mask there is no text, and a failed write says SUMMARY_WRITE."""
    arms = [a for a in FL.SUITE_ARMS if a in v["arms"]]
    if not arms or names is None:
        return
    try:
        forms = ops.mask_forms(stem, v["azure_host"]) if decision == "release" else ()   # a held box is not read, so it needs no forms
        secs = S.read_box(files, arms, names, scan=decision, forms=forms)
    except Exception:   # noqa: BLE001 - N17
        secs = {a: S.SR.no_read("REFUSED") for a in arms}
    try:
        store.put_summary(run_id, stem, secs)
    except Exception:   # noqa: BLE001 - N17: the box is not kept for a summary
        if codes is not None:
            codes.append("SUMMARY_WRITE")


def _summaries(store, run_id, stem, end, arms, codes):
    """The summary section of each suite arm of a box for the results: what open_summary verified, or a state with no text. Never raises."""
    arms = [a for a in FL.SUITE_ARMS if a in arms]
    if not arms:
        return {}
    code = (end or {}).get("code")
    if code == "DEADLINE":
        return {a: S.SR.no_read("DEADLINE") for a in arms}
    got = None
    for _ in range(2):   # a closed round is not read again, so one failed read of a good object is tried once more
        try:
            got = store.get_summary(run_id, stem) or {}
            break
        except Exception:   # noqa: BLE001 - N17
            pass
    if got is None:
        codes.append("SUMMARY_READ")   # a storage fault is named: REFUSED alone also means a box file the reader refused
        return {a: S.SR.no_read("REFUSED") for a in arms}
    absent = "SCAN_HOLD" if code == "SCAN_HIT" else "NO_SUMMARY"
    return {a: got.get(a) or S.SR.no_read(absent) for a in arms}


def _counted(end, store, run_id, stem, codes=None):
    """Split the failures and repeats verdicts of an end: the names go to the box's own signed objects (store.put_failures, store.put_repeats) and the end keeps only the counts. An object is
    written only when an arm has a name (the deadline end has none, and no store). A failed write of the repeats object costs the repeat counts of the box and never its end: the pass says
    REPEATS_WRITE, the close reads no object, and each name that needs a count blocks."""
    rv = end.get("repeats")
    if rv is not None:
        if any(s["rows"] for s in rv.values()):
            try:
                store.put_repeats(run_id, stem, rv)
            except Exception:
                if codes is not None:
                    codes.append("REPEATS_WRITE")
        end["repeats"] = RR.counts(rv)
    fv = end.get("failures")
    if fv is None:
        return end
    if any(FL.has_names(s) for s in fv.values()):
        store.put_failures(run_id, stem, fv)
    end["failures"] = FL.counts(fv)
    return end


def _named(store, run_id, stem, end):
    """The end with its names put back, for the rows and the file. An arm with no name needs no object. An object that cannot be read or does not match the counts of the state is PARSE for every
    arm, never a guess: with unexpected tests that is FAILURES_INCOMPLETE and no PR."""
    cnt = end.get("failures")
    if cnt is None:
        return end
    if all(FL.none_named(s) for s in cnt.values()):
        return dict(end, failures={a: FL.restored(s) for a, s in cnt.items()})
    try:
        full = store.get_failures(run_id, stem)
        if FL.counts(full) != cnt:
            raise ValueError("counts")
    except Exception:
        full = {a: {"state": "PARSE", "names": [], "unreadable": 0} for a in cnt}
    return dict(end, failures=full)


def _repeats(store, run_id, stem, end):
    """The repeat rows of a box for the verdict (#4732). None when the box has none that can be trusted: the object cannot be read, does not verify or does not match the counts of the state.
    None gives no count, so each name that needs repeats blocks."""
    cnt = end.get("repeats")
    if cnt is None:
        return None
    if all(s["names"] == 0 for s in cnt.values()):
        return {a: {"state": s["state"], "rows": []} for a, s in cnt.items()}
    try:
        full = store.get_repeats(run_id, stem)
        if RR.counts(full) != cnt:
            raise ValueError("counts")
    except Exception:
        return None
    return full


def _teardown(stem, e, c, v, td, tag, out):
    res = td.box(stem, {"token": e.get("token_id"), "instance": e.get("instance_id"), "firewall": None, "azure_host": v["azure_host"]})
    c["teardown"] = {k: v for k, v in res.items() if k != "ignored"}
    if T.all_gone(res):
        e["state"] = "torn_down"
        return
    e["state"] = "kept"
    if {res[k] for k in T.kept_items(res)} == {"kept:VULTR_GROUP_YOUNG"}:
        return   # #4895: a wait with an end (the group's age), not a failed try
    c["kept_tries"] = min(c["kept_tries"] + 1, 99)
    if c["kept_tries"] > T.RETRY_LIMIT and not c["issue_opened"]:   # MUST 29: hold the round and report the kept items once
        c["issue_opened"] = True
        lines = ["%s %s %s" % (stem, item, code) for item, code in _kept_details(stem, res)]
        _issue(out, tag, "conformance round holds: items KEPT", "KEPT_PAST_LIMIT", "\n".join(lines))


def _maybe_rerun(rec, cs, stem, V, ent, ops, out, now, tag):
    """One automatic re-run of a transient end, on the next spare stem of the same kind, logged (MUST 26). No spare, no time, or the cap: the end becomes a defect with a code."""
    c = cs["boxes"][stem]
    en = c["end"] or {}
    if en.get("end") != "transient" or _abort_cause(rec, cs, ent):   # #3376: an aborted canary starts no new box
        return

    def refuse(code):
        en["end"], en["code"] = "defect", code

    v = V[stem]
    lane_reruns = sum(1 for s, b in cs["boxes"].items() if b["rerun_of"] and V[s]["lane"] == v["lane"])
    spare = next((s for s in sorted(ent) if V[s]["job"] == v["job"] and ent[s]["state"] == "planned" and s not in _firsts(rec).values()), None)
    if c["rerun_of"] or c["reruns"] >= RERUN_PER_BOX or lane_reruns >= K.RETRIES_PER_LANE:
        return refuse("TRANSIENT_REPEAT")
    if spare is None:
        return refuse("NO_SPARE_STEM")
    if now + V[spare]["life_s"] > rec["deadline"]:
        return refuse("RERUN_NO_TIME")
    try:
        got = ops.start_box(spare, V[spare])
    except Exception as x:   # a placeholder or an API error: this box ends as a defect with a code and the pass goes on (ernst #2778 finding 2); the text is never kept
        return refuse(getattr(x, "code", None) if getattr(x, "code", None) in ("RERUN_NOT_WIRED",) else "RERUN_START_FAILED")
    ent[spare]["token_id"], ent[spare]["instance_id"], ent[spare]["state"] = got["token_id"], got["instance_id"], "released"
    cs["boxes"][spare]["rerun_of"] = stem
    c["reruns"] += 1
    cs["log"] = (cs["log"] + [C.safe_line("rerun %s as %s after %s" % (stem, spare, en.get("code")), 160)])[-40:]
    out["codes"].append("RERUN")


def _meaningful(rec, rec0, cs, cs0):
    """A pass that learned nothing writes nothing: a blank box entry is not a change."""
    keep = {k: v for k, v in cs["boxes"].items() if v != CS.box_entry() or k in cs0["boxes"]}
    return rec != rec0 or (keep, cs["log"], cs["hold"]) != (cs0["boxes"], cs0["log"], cs0["hold"])


def _finish(rec, cs, V, ent, td, out, tag, firsts, now, store):
    live = [s for s, e in ent.items() if e["state"] not in ("torn_down", "planned") or (e["state"] == "planned" and s in firsts)]
    if live:
        return
    if any(e["state"] == "planned" for e in ent.values()):
        for s, e in ent.items():
            if e["state"] == "planned":
                e["state"] = "torn_down"   # a spare that was never needed: nothing was made for it, the final listing below proves that (the record has no "failed" state)
    try:
        lo = td.leftovers(only=sorted(ent))   # MUST 17, 29: a final LISTING by the grammar; a hit is deleted by the owned rule and read back
    except Exception:
        lo = {"listing": "kept:OPS_ERROR"}
    if T.kept_items(lo):
        out["codes"].append("LEFTOVERS")
        if now >= rec["deadline"]:   # MUST 29: a hold past the limit is never silent. One issue (the title is the dedup key), and the run goes red (collect_main) (ernst #2778 finding 1)
            out["codes"].append("LEFTOVERS_PAST_DEADLINE")
            _issue(out, tag, "conformance round holds: final listing KEPT", "LEFTOVERS_PAST_DEADLINE", "; ".join(T.kept_items(lo)))
        return
    try:   # #4658, TM-RP1226 N1 N2: the baseline and the commit of THIS checkout, read once, before the round may close
        base, digest, commit = VD.own_baseline()
    except VD.Unproven as e:
        out["codes"].append(e.code)   # BASELINE_UNREAD or COMMIT_UNREAD: no verdict is made and the round holds, a later pass with a good checkout closes it
        _issue(out, tag, "conformance round %s: %s cannot be read" % (tag, "the name baseline" if e.code == "BASELINE_UNREAD" else "the COLLECT commit"), e.code)
        return
    cs["date"] = cs["date"] or _date(now)
    info = {"tag": tag, "sha": rec["sha"], "mode": rec["mode"], "date": cs["date"], "boxes": {}}
    for s, e in ent.items():
        c = cs["boxes"][s]
        if e["state"] == "torn_down" and c["end"]:
            v = V[s]
            info["boxes"][s] = {"job": v["job"], "site_kind": v["site_kind"], "arms": v["arms"], "arm_secs": v["arm_secs"], "end": _named(store, rec["run_id"], s, c["end"]), "repeats": _repeats(store, rec["run_id"], s, c["end"]), "summary": _summaries(store, rec["run_id"], s, c["end"], v["arms"], out["codes"]), "rerun": bool(c["rerun_of"]), "scan": c["scan"]}
    rows, issues = R.build_rows(info)
    out["rows"], out["issues"] = rows, out["issues"] + issues
    out["verdict"] = VD.make(info, {e["kind"]: V[s]["arms"] for s, e in ent.items()}, base, digest, commit)
    cs["verdict"] = {"word": out["verdict"]["verdict"], "baseline": digest, "commit": commit, "mode": rec["mode"]}   # S1: the same save that closes the round keeps it
    fl = R.build_failures(info)   # #3215: the failing test names of every suite arm of the latest box of each job, and the count each must add up to
    if fl is not None:
        out["failures"] = fl
        out["summary"] = R.build_summaries(info)   # #4176: one row for each section of the names; it changes nothing else (N17)
        short = R.failures_incomplete(fl)
        if short:   # no partial file reaches a PR: open_pr refuses with the same code. The issue names the arms and the numbers, never a name
            out["codes"].append("FAILURES_INCOMPLETE")
            _issue(out, tag, "conformance round %s: failing test names incomplete" % tag, "FAILURES_INCOMPLETE", "\n".join(short))
    where = R.build_where(info)   # pagefeather#4939: reported only, never part of the verdict
    if where is not None:
        out["where"] = where
    lat = R.build_latency(info)   # TM-LT1218 MUST 29: one cell for every box that carried the arm, also when every cell is not measured
    if lat is not None:
        out["latency"] = lat
    out["closed"], out["status"] = True, "closed"
    rec["state"] = "closed"
