#!/usr/bin/env python3
"""Client-told against database-read, over ROUNDS rounds (#1022, #1042; rr1128 exit criterion 1).

  B=https://<site> ADMIN_PASSWORD=... SPIKE_TOKEN=... OUT=runs/readback.jsonl \\
    python3 -I tests/load/readback_rounds.py

Each round, EDITORS logged-in editors in parallel (separate sessions of the admin user) each do, with a
marker unique to the round, the editor and the step:
  new    GET /wp-admin/post-new.php?post_title=<marker>   (writes an auto-draft)
  save   POST /wp-json/wp/v2/posts  {title: <marker>, status: draft}
  update POST /wp-json/wp/v2/posts/<id>  {content: <marker>}  (only when save answered 2xx)
and records what the CLIENT WAS TOLD (the status, x-write-loss, x-isolate-reset). After the round the
whole database is exported (/_dbexport, the object's own SQLite, not WordPress) and each marker is looked
for in the INSERT of the posts table. The verdicts, per step:
  told-ok and present      ok
  told-ok and absent       LOST WRITE (the client was told a write that is not in the database)
  told-fail and present    ghost (a write the client was told failed; reported, not a loss)
  told-fail and absent     refused (honest)
Exit 0 only when no step in any round is a LOST WRITE and no request got no answer. One JSON line per
step and one summary line per round go to OUT. Headers only, never a body. Throwaway sites only.
Settings: ROUNDS 10, EDITORS 4, TIMEOUT 120.
"""
import json, os, re, sys, tempfile, threading, time, urllib.parse, urllib.request, uuid

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "spikes", "b2-wordpress", "tests"))
for k in ("B", "ADMIN_PASSWORD", "SPIKE_TOKEN", "OUT"):
    if not os.environ.get(k):
        sys.exit("readback-rounds: set %s" % k)
import break_lib as BL

B = os.environ["B"].rstrip("/")
ROUNDS = int(os.environ.get("ROUNDS", "10"))
EDITORS = int(os.environ.get("EDITORS", "4"))
TIMEOUT = float(os.environ.get("TIMEOUT", "120"))
RUN = uuid.uuid4().hex[:6]
KEEP = ("x-write-loss", "x-isolate-reset", "x-wasm-mib", "x-sql-failure", "x-d1-failures", "retry-after")
lock = threading.Lock()
EXPORT_RETRIES = []
EXPORT_ATTEMPTS = [0]
OUT = open(os.environ["OUT"], "a")


def emit(row):
    with lock:
        OUT.write(json.dumps(row, sort_keys=True) + "\n"); OUT.flush()


def hdrs(r):
    h = r.get("h") or {}
    return {k: h.get(k) for k in KEEP if h and h.get(k) is not None}


def told_ok(r, ok_codes):
    return r["code"] in ok_codes


def editor(rnd, who, steps):
    o = BL.login()
    nonce = None
    def rest_post(route, payload):
        # BL.rest sends the nonce itself
        return BL.rest(o, route, payload, "POST")
    m_new = "rb %s r%d e%d new" % (RUN, rnd, who)
    r = BL.req(o, "/wp-admin/post-new.php?" + urllib.parse.urlencode({"post_title": m_new}), timeout=TIMEOUT)
    steps.append(("new", m_new, r, (200,)))
    m_save = "rb %s r%d e%d save" % (RUN, rnd, who)
    r = rest_post("/wp/v2/posts", {"title": m_save, "status": "draft", "content": "readback"})
    steps.append(("save", m_save, r, (200, 201)))
    if r["code"] in (200, 201):
        try:
            pid = json.loads(r["body"])["id"]
        except Exception:
            pid = None
        if pid:
            m_upd = "rb %s r%d e%d update" % (RUN, rnd, who)
            r2 = rest_post("/wp/v2/posts/%d" % pid, {"content": m_upd})
            steps.append(("update", m_upd, r2, (200,)))


def export_db():
    # an export that stops early is retried (3 tries) and counted; it proves nothing about the round
    for attempt in range(3):
        EXPORT_ATTEMPTS[0] += 1
        try:
            return export_once()
        except (ValueError, OSError, urllib.error.URLError) as e:
            EXPORT_RETRIES.append(repr(e)[:120]); time.sleep(2)
    sys.exit("readback-rounds: export incomplete 3 times")


def export_once():
    fd, path = tempfile.mkstemp(prefix="readback-", suffix=".jsonl"); os.close(fd)
    req = urllib.request.Request(B + "/_dbexport", headers={"User-Agent": "wp-on-cf-import/1", "x-spike-token": os.environ["SPIKE_TOKEN"]})
    last = b""
    with urllib.request.urlopen(req, timeout=300) as resp, open(path, "wb") as f:
        for line in resp:
            f.write(line)
            if line.strip():
                last = line
    if not json.loads(last).get("end"):  # an incomplete export proves nothing (the lesson of round 2's first run)
        os.unlink(path)
        raise ValueError("export incomplete, last line %r" % last[:80])
    return path


def posts_text(path):
    # every INSERT into the posts table, as one string (markers are literals in the statement)
    out = []; auto = 0
    with open(path, "rb") as f:
        for line in f:
            if line.startswith(b'{"sql":"INSERT INTO ') and (b'wp_posts' in line[:60]):
                out.append(line.decode("utf-8", "replace"))
                if b"auto-draft" in line:
                    auto += 1
    return "\n".join(out), auto


def main():
    bad = 0; noans = 0
    p0 = export_db(); prev_auto = [posts_text(p0)[1]]; os.unlink(p0)
    for rnd in range(1, ROUNDS + 1):
        steps = []; ths = []
        for who in range(EDITORS):
            t = threading.Thread(target=editor, args=(rnd, who, steps)); t.start(); ths.append(t)
        for t in ths:
            t.join()
        path = export_db()
        text, auto = posts_text(path)
        # the post-new.php title is not stored (WordPress keeps "Auto Draft" until a save), so the marker cannot
        # prove it: the check is the count of auto-draft rows against the round before
        told_new = sum(1 for st, m, r, oks in steps if st == "new" and told_ok(r, oks))
        delta_auto = auto - prev_auto[0]
        new_lost = max(0, told_new - delta_auto)
        prev_auto[0] = auto
        tally = {"ok": 0, "LOST": 0, "ghost": 0, "refused": 0, "noanswer": 0}
        for step, marker, r, oks in steps:
            present = marker in text
            if step == "new":
                present = new_lost == 0  # round-level: every told-ok new has its auto-draft row
            told = told_ok(r, oks)
            if r["code"] == "EXC":
                v = "noanswer"
            elif told and present:
                v = "ok"
            elif told and not present:
                v = "LOST"
            elif present:
                v = "ghost"
            else:
                v = "refused"
            tally[v] += 1
            emit({"round": rnd, "run": RUN, "step": step, "marker": marker, "status": r["code"], "s": r.get("s"),
                  "headers": hdrs(r), "present": present, "verdict": v})
        tally["told_new"] = told_new; tally["auto_draft_delta"] = delta_auto
        # every export is kept (gzipped, next to OUT) so any miss can be classified afterwards
        import gzip, shutil
        keep = os.path.join(os.path.dirname(os.environ["OUT"]) or ".", "readback-%s-r%d.jsonl.gz" % (RUN, rnd))
        with open(path, "rb") as fi, gzip.open(keep, "wb") as fo:
            shutil.copyfileobj(fi, fo)
        os.unlink(path)
        tally["export"] = os.path.basename(keep); tally["export_retries_so_far"] = len(EXPORT_RETRIES)
        bad += tally["LOST"]; noans += tally["noanswer"]
        emit({"round": rnd, "run": RUN, "summary": tally})
        print("round %d: %s" % (rnd, json.dumps(tally, sort_keys=True)), flush=True)
    print("export attempts %d, failed %d (rate %.3f) %s" % (EXPORT_ATTEMPTS[0], len(EXPORT_RETRIES), len(EXPORT_RETRIES) / max(1, EXPORT_ATTEMPTS[0]), EXPORT_RETRIES), flush=True)
    print("readback-rounds: %d rounds, LOST WRITES %d, no answer %d" % (ROUNDS, bad, noans), flush=True)
    sys.exit(1 if (bad or noans) else 0)


main()
