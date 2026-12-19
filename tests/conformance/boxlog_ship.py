#!/usr/bin/env python3
"""The box side of the log stream (pf#3324, epic pf#3327, ernst TM-BS1219 N6, N8). Stdlib only; runs under `python3 -I`.

  boxlog_ship.py --root DIR      ships DIR/stream.spool to the Worker pf-box-log until DIR/stream.stop exists (or the parent job is gone)

box-job.sh log() appends every log line to $ROOT/stream.spool (mode 600). Nothing else writes the spool: raw Playwright, seed,
WordPress and tool output never reach it. Every 5 s, or at 50 lines, the new lines go through, in this order (N8):
  1. mask by value: redact.all_forms of every secret-named value of creds.env, every other creds.env value of 6 or more characters,
     and every line of vals.extra, all re-read for each batch;
  2. redact.redact_text: any hit withholds the WHOLE line as "[withheld: scan hit]";
  3. the sha cut: the four box-job.sh lines that carry a 40 hex sha (job start, pagefeather HEAD, upgrade deploy, local build id) are
     logged in full to job.log and shortened to 12 characters here, because the N6 run clause would withhold them (albini, #3334);
  4. classify.safe_line at 240;
  5. contract.line_ok: a line that breaks it is replaced by "[withheld: long token]".
A filter that raises, a values file that cannot be read, or a secret-named value shorter than 6 characters withholds the BATCH and counts it;
raw text never leaves. The POST goes to ONE constant URL (contract.URL) with a checked TLS context, follows NO redirect (http.client does not),
carries the bearer in a header only (never argv, never a log line), and a failure is logged as a status code plus fixed text to DIR/stream.err.
The bearer is read from DIR/creds.env by this process alone: box-job.sh keeps BOXLOG_* out of the job environment.

A failed stream never fails the box: this process holds no job state, its exit code is read by nobody, and every error is caught. A POST that
fails is retried at the next tick; after 3 failures the batch is dropped and counted. A 401 in the first 120 s after start is kept and
retried without counting (TM-BS1219 SHOULD 2: a stranger's probe can leave "absent" in an edge cache for up to 60 s).

Test hook: BOXLOG_TEST_BASE=http://127.0.0.1:<port> sends to a loopback fake instead of contract.URL. Any other value is ignored, so the
bearer can reach loopback or the constant URL and nowhere else.
"""
import http.client
import json
import os
import re
import signal
import ssl
import sys
import time
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True
for _p in (HERE, os.path.join(HERE, "boxlog"), os.path.join(HERE, "round")):
    if _p not in sys.path:
        sys.path.insert(0, _p)
import contract as C  # noqa: E402
import redact  # noqa: E402
import classify  # noqa: E402

SCAN_HIT = "[withheld: scan hit]"
LONG_TOKEN = "[withheld: long token]"
STEM_RE = re.compile(r"^cq[a-z0-9]{4}[pw]-b[0-9]{2}$")
BEARER_RE = re.compile(r"^[0-9a-f]{64}$")
POST_TIMEOUT = 5
MAX_FAILS = 3
EARLY_401_SECONDS = 120
SECRET_NAME = re.compile(r"(?i)pass|secret|token|key|pw")   # as scan.py gather: the names whose values are secrets
SHA40 = re.compile(r"(?<![0-9A-Fa-f])[0-9a-f]{40}(?![0-9A-Fa-f])")
# Shapes redact_text does not know (measured, pf#3324): a curl line that carries user:password, and user:password@host without a scheme.
# A hit withholds the whole line, like a redact_text hit (N8 red test). Not in redact.py: that file is the finalize gate and has its own mutation list.
EXTRA_SHAPES = (
    re.compile(r"(?i)\b(?:curl|wget)\b[^\n]*\s(?:-[A-Za-z]*u|--user|--http-user|--ftp-user)(?:\s+|=)?\S*:\S+"),
    re.compile(r"[A-Za-z0-9._~-]+:[^\s@:/]+@[A-Za-z0-9._-]+"),
)
SHA_LINES = ("job start, pagefeather ", "pagefeather HEAD ", "upgrade deploy ", "local build id: ")   # the box-job.sh lines that carry a full sha


class Withhold(Exception):
    """The batch must not leave: a values file is unreadable or a value is unusable."""


def read_creds(path):
    """{KEY: value} of a creds.env, read as box-job.sh cred() reads it. Raises OSError when it cannot be read."""
    out = {}
    for line in open(path, encoding="utf-8", errors="surrogateescape").read().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        if line.startswith("export "):
            line = line[7:]
        if "=" not in line:
            continue
        k, v = line.split("=", 1)
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "'\"":
            v = v[1:-1]
        out[k.strip()] = v
    return out


def mask_forms(root):
    """redact.all_forms of every value that must never ship, re-read on each call. Raises Withhold when a file cannot be read or a
    secret-named value is shorter than redact.MIN_VALUE (the finalize gather stops on the same case)."""
    vals = []
    try:
        creds = read_creds(os.path.join(root, "creds.env"))
        extra = open(os.path.join(root, "vals.extra"), encoding="utf-8", errors="surrogateescape").read().splitlines()
    except (OSError, ValueError) as e:
        raise Withhold("values file unreadable (%s)" % type(e).__name__)
    for k, v in creds.items():
        if not v:
            continue
        if len(v) < redact.MIN_VALUE:
            if SECRET_NAME.search(k):
                raise Withhold("a secret-named value is too short to mask")
            continue
        vals.append(v)
    for v in extra:
        if not v:
            continue
        if len(v) < redact.MIN_VALUE:
            raise Withhold("a vals.extra value is too short to mask")
        vals.append(v)
    return redact.all_forms(vals)


def shorten_shas(line):
    """The full 40 hex sha of the four known box-job.sh lines, cut to 12 characters. Any other line is left as it is: a 40 hex value
    elsewhere is NOT cut (12 characters of a secret are still characters of a secret) and the run clause withholds it."""
    body = line.split(" ", 1)[1] if " " in line else line
    if not body.startswith(SHA_LINES):
        return line
    return SHA40.sub(lambda m: m.group(0)[:12], line)


def filter_line(raw, forms):
    """One spool line to the text that may ship, or None to drop an empty line. Returns (text, kind) with kind in ok, scan, long."""
    s = raw.decode("utf-8", "replace") if isinstance(raw, (bytes, bytearray)) else str(raw)
    s, _ = redact.mask_values(s, forms)
    _, hits = redact.redact_text(s)
    if hits or any(p.search(s) for p in EXTRA_SHAPES):
        return SCAN_HIT, "scan"
    s = shorten_shas(s)
    # the run clause of N6 reads the WHOLE cleaned line, before the cut (ernst pf#3363 item 4): a cut at 240 must never leave the head of a long token on the wire
    if re.search(r"[A-Za-z0-9_-]{%d,}" % C.RUN_CLAUSE, classify.safe_line(s, 1 << 20)):
        return LONG_TOKEN, "long"
    s = classify.safe_line(s, C.MAX_LINE)
    if not s:
        return None, "empty"
    if not C.line_ok(s):
        return LONG_TOKEN, "long"
    return s, "ok"


HEARTBEAT_SECONDS = 60   # pf#3349 (ernst A2): not part of contract.py (that file is pf#3333); the reader reads silence as 600 s


class Shipper:
    def __init__(self, root, now=time.monotonic):
        self.root = root
        self.spool = os.path.join(root, "stream.spool")
        self.err = os.path.join(root, "stream.err")
        self.now = now
        self.t0 = now()
        self.pos = 0
        self.seq = 0
        self.pending = []      # [(seq, text)] filtered, not yet sent
        self.fails = 0
        self.sent = self.dropped = self.withheld = self.batches_withheld = 0
        self.last_post = None
        self.hb_n = 0          # pf#3349 (ernst A2): the heartbeat counter
        self.hb_at = self.t0
        self.creds_ok = False
        self.stem = ""
        self.bearer = ""
        self.base = C.URL

    # -- setup -------------------------------------------------------------------------------------------------------------------
    def configure(self):
        """Read the stem and bearer from creds.env. False (and one line in stream.err) when the stream cannot run."""
        try:
            c = read_creds(os.path.join(self.root, "creds.env"))
        except (OSError, ValueError):
            return self.log_err("creds.env unreadable: no stream")
        self.stem = c.get("NAMESPACE", "")
        self.bearer = c.get("BOXLOG_TOKEN", "")
        url = c.get("BOXLOG_URL", "")
        base = C.URL
        test = os.environ.get("BOXLOG_TEST_BASE", "")
        if re.fullmatch(r"http://127\.0\.0\.1:[0-9]{2,5}", test):
            base = test
        if not STEM_RE.fullmatch(self.stem):
            return self.log_err("NAMESPACE is not a box stem: no stream")
        if not BEARER_RE.fullmatch(self.bearer):
            return self.log_err("BOXLOG_TOKEN is missing or not 64 hex: no stream")
        if url != base:
            return self.log_err("BOXLOG_URL is not the constant URL: no stream")
        self.base = base
        self.creds_ok = True
        return True

    def log_err(self, msg):
        """A fixed text to stream.err (never the stage dir, never the spool): a status code or a constant, never a value."""
        try:
            fd = os.open(self.err, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, "a") as f:
                f.write("boxlog_ship: %s\n" % msg)
        except OSError:
            pass
        return False

    # -- intake ------------------------------------------------------------------------------------------------------------------
    def intake(self):
        """Read the new COMPLETE lines of the spool and filter them as one batch. A failed filter withholds the batch and counts it."""
        try:
            with open(self.spool, "rb") as f:
                f.seek(self.pos)
                data = f.read(1 << 20)
        except OSError:
            return
        end = data.rfind(b"\n")
        if end < 0:
            return
        chunk = data[:end + 1]
        self.pos += len(chunk)
        lines = chunk.split(b"\n")[:-1]
        if not lines:
            return
        try:
            forms = mask_forms(self.root)
            out = []
            for ln in lines:
                text, kind = filter_line(ln, forms)
                if kind == "scan" or kind == "long":
                    self.withheld += 1
                if text is not None:
                    out.append(text)
        except Exception as e:   # noqa: BLE001 - any filter failure withholds the batch; the text of the error is never printed
            self.batches_withheld += 1
            self.dropped += len(lines)
            self.log_err("batch withheld (%s)" % type(e).__name__)
            self.seq += len(lines)
            return
        for text in out:
            if self.seq > C.SEQ_MAX:
                self.dropped += 1
                continue
            self.pending.append((self.seq, text))
            self.seq += 1

    def add_line(self, text):
        """The shipper's own line (the final counters), through the same filters as any other."""
        try:
            forms = mask_forms(self.root)
            t, kind = filter_line(text.encode(), forms)
        except Exception:   # noqa: BLE001
            return
        if t is not None and self.seq <= C.SEQ_MAX:
            self.pending.append((self.seq, t))
            self.seq += 1

    def heartbeat(self):
        """pf#3349 (ernst A2): the fixed line `hb <n>` every HEARTBEAT_SECONDS, through the same filters as any line. The reader tells a silent box from a quiet one by it."""
        if self.now() - self.hb_at < HEARTBEAT_SECONDS:
            return False
        self.hb_at = self.now()
        self.hb_n += 1
        self.add_line("hb %d" % self.hb_n)
        return True

    # -- send --------------------------------------------------------------------------------------------------------------------
    def post(self, seq0, lines, timeout):
        """One POST. Returns the HTTP status, or 0 when the call itself failed. No redirect is followed: a 3xx is a status like another."""
        body = json.dumps({"seq0": seq0, "lines": lines}, ensure_ascii=True, separators=(",", ":")).encode("ascii")
        u = urllib.parse.urlsplit(self.base)
        conn = None
        try:
            if u.scheme == "https":
                conn = http.client.HTTPSConnection(u.hostname, u.port or 443, timeout=timeout, context=ssl.create_default_context())
            else:
                conn = http.client.HTTPConnection(u.hostname, u.port or 80, timeout=timeout)
            conn.request("POST", C.PATH_PREFIX + self.stem, body=body,
                         headers={"Authorization": "Bearer " + self.bearer, "Content-Type": "application/json", "Content-Length": str(len(body))})
            r = conn.getresponse()
            r.read(1024)
            return r.status
        except Exception:   # noqa: BLE001
            return 0
        finally:
            if conn is not None:
                try:
                    conn.close()
                except Exception:   # noqa: BLE001
                    pass

    def flush(self, final=False, deadline=None):
        """Send the pending lines in batches of 50. A non-final flush sends at most one batch and keeps the 5 s spacing (the Worker rate is
        12 requests per 60 s per stem). Returns True when nothing is left pending."""
        while self.pending:
            t = self.now()
            if not final and self.last_post is not None and t - self.last_post < C.FLUSH_SECONDS - 0.2:
                return False
            if final and deadline is not None and t >= deadline:
                return False
            batch = self.pending[:C.MAX_LINES]
            tmo = POST_TIMEOUT if deadline is None else max(0.5, min(POST_TIMEOUT, deadline - t))
            st = self.post(batch[0][0], [x[1] for x in batch], tmo)
            self.last_post = self.now()
            if st == 204:
                self.sent += len(batch)
                del self.pending[:len(batch)]
                self.fails = 0
            elif st == 401 and self.now() - self.t0 < EARLY_401_SECONDS:
                self.log_err("POST status 401 early: batch kept")
                return False
            elif st in (400, 413):
                self.log_err("POST status %d: batch dropped (the Worker refused it)" % st)
                self.dropped += len(batch)
                del self.pending[:len(batch)]
            else:
                self.fails += 1
                self.log_err("POST status %d: failure %d of %d" % (st, self.fails, MAX_FAILS))
                if self.fails >= MAX_FAILS:
                    self.dropped += len(batch)
                    del self.pending[:len(batch)]
                    self.fails = 0
                if not final:
                    return False
            if not final:
                return not self.pending
        return True

    def stats(self):
        return {"sent": self.sent, "dropped": self.dropped, "withheld": self.withheld, "batches_withheld": self.batches_withheld}

    def write_stats(self):
        try:
            fd = os.open(os.path.join(self.root, "stream.stats"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                json.dump(self.stats(), f)
        except OSError:
            pass

    def final(self):
        """The last flush, bounded to EXIT_FLUSH_SECONDS: drain the spool, send, add the counters line, send it."""
        deadline = self.now() + C.EXIT_FLUSH_SECONDS - 1
        self.intake()
        self.flush(final=True, deadline=deadline)
        s = self.stats()
        self.add_line("boxlog: sent=%d dropped=%d withheld=%d batches_withheld=%d (this line is the last)" % (s["sent"], s["dropped"], s["withheld"], s["batches_withheld"]))
        self.flush(final=True, deadline=deadline)
        self.write_stats()

    def run(self, parent):
        """The loop. Ends when stream.stop exists, when the parent job is gone, or on SIGTERM."""
        stop = {"flag": False}
        signal.signal(signal.SIGTERM, lambda *a: stop.update(flag=True))
        last = self.now()
        while not stop["flag"] and not os.path.exists(os.path.join(self.root, "stream.stop")) and os.getppid() == parent:
            self.intake()
            self.heartbeat()
            if len(self.pending) >= C.MAX_LINES or (self.pending and self.now() - last >= C.FLUSH_SECONDS):
                self.flush()
                last = self.now()
            self.write_stats()
            time.sleep(0.25)
        self.final()


def main(argv):
    if len(argv) != 3 or argv[1] != "--root" or not os.path.isdir(argv[2]):
        print("usage: boxlog_ship.py --root DIR", file=sys.stderr)
        return 2
    try:
        sh = Shipper(argv[2])
        if not sh.configure():
            return 0
        sh.run(os.getppid())
    except Exception as e:   # noqa: BLE001 - a failed stream never fails the box
        print("boxlog_ship: stopped (%s)" % type(e).__name__, file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
