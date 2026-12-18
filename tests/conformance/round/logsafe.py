#!/usr/bin/env python3
"""What START may print (#2761; ernst TM-CA1216 MUST 25). The repo is public: every job log and summary is world-readable. Stdlib only; `python3 -I`.

  mask_forms(v)        the forms GitHub does not mask by itself: the value, its base64 (standard, urlsafe, with and without padding) and its percent-encoding. (GitHub masks the exact value only.)
  Out.mask(*values)    prints `::add-mask::<form>` for each form BEFORE the value is used for anything else (25a). A value of fewer than 6 characters is refused (a short mask hides other text).
  Out.say(text)        one log line; ids cut to 8 characters (25c), text cut and stripped to printable ASCII, workflow commands (`::`) and `@` and backticks and `#` removed.
  Out.refuse(step, code, detail=None)   the ONE way a refusal reaches the log and the job summary: a step name, fixed code and optional detail, never an exception string (25e).
  masking_cf(cf, out)  wraps broker.cf: the answer of a token CREATE (POST .../tokens) is masked the moment it returns, before the broker stores or uses its `value`.

No shell tracing, no response dump and no verbose curl exist in START: a test greps the source for each.
"""
import base64
import os
import re
import sys
import urllib.parse

ID_RUN = re.compile(r"(?<![0-9A-Fa-f])([0-9A-Fa-f]{8})(?:[0-9A-Fa-f]{24,}|-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12})(?![0-9A-Fa-f])")
CODE_RE = re.compile(r"^[A-Z][A-Z0-9_]{2,47}$")
STEP_RE = re.compile(r"^[a-z][a-z0-9_.-]{1,39}$")
DETAIL_RE = re.compile(r"(?!.{200})[a-z0-9-]+(?: [a-z0-9-]+){0,23}")   # fixed words, at most 24 and under 200 characters (the broker refusal code of #3060 names every non-empty check)
MIN_MASK = 6


def mask_forms(v):
    if isinstance(v, bytes):
        v = v.decode("utf-8", "replace")
    b = v.encode("utf-8")
    forms = {v, base64.b64encode(b).decode(), base64.urlsafe_b64encode(b).decode(), base64.b64encode(b).decode().rstrip("="), base64.urlsafe_b64encode(b).decode().rstrip("="),
             urllib.parse.quote(v, safe=""), urllib.parse.quote(v, safe="/")}
    return sorted(f for f in forms if f)


def clip_ids(text):
    return ID_RUN.sub(lambda m: m.group(1), str(text))


def clean(text, n=160):
    """Printable ASCII, no workflow command, no mention (@), no issue reference (#), no backtick, cut to n characters, ids cut to 8."""
    t = clip_ids(text)
    t = "".join(c for c in t if 32 <= ord(c) < 127)
    t = t.replace("::", ":").replace("@", "").replace("#", "").replace("`", "")
    return t[:n]


class Out:
    def __init__(self, stream=None, summary_path=None):
        self.stream = stream if stream is not None else sys.stdout
        self.summary_path = summary_path if summary_path is not None else os.environ.get("GITHUB_STEP_SUMMARY")
        self.masked = set()

    def _w(self, line):
        self.stream.write(line + "\n")
        self.stream.flush()

    def mask(self, *values):
        for v in values:
            if v is None or v == "":
                continue
            if len(str(v)) < MIN_MASK:
                raise ValueError("a value too short to mask safely")
            for f in mask_forms(v):
                if f not in self.masked:
                    self.masked.add(f)
                    for part in f.splitlines():     # add-mask takes one line per command
                        if part:
                            self._w("::add-mask::" + part)

    def say(self, text):
        self._w(clean(text))

    def refuse(self, step, code, detail=None):
        step = step if isinstance(step, str) and STEP_RE.fullmatch(step) else "unknown"
        code = code if isinstance(code, str) and CODE_RE.fullmatch(code) else "UNCODED"
        if not isinstance(detail, str) or not DETAIL_RE.fullmatch(detail):
            detail = None
        self._w("REFUSED step=%s code=%s" % (step, code) + (" detail=" + detail if detail else ""))
        suffix = ", detail `%s`" % detail if detail else ""
        self.summary("START refused at step `%s`, code `%s`%s. Nothing it made is left, or the round is open and COLLECT sweeps it." % (step, code, suffix))

    def summary(self, text):
        if not self.summary_path:
            return
        try:
            with open(self.summary_path, "a") as f:
                f.write(clean(text, 400) + "\n")
        except OSError:
            pass


def masking_cf(cf, out):
    """Wraps broker.cf(tok, method, path, body). A POST whose path ends in /tokens returns a new token VALUE: mask it (all forms) before the caller sees the answer."""
    def wrapped(tok, method, path, body=None):
        c, d = cf(tok, method, path, body)
        if method == "POST" and path.split("?")[0].endswith("/tokens") and isinstance(d, dict):
            r = d.get("result")
            if isinstance(r, dict) and isinstance(r.get("value"), str) and r["value"]:
                out.mask(r["value"])
        return c, d
    return wrapped
