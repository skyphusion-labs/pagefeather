#!/usr/bin/env python3
"""The masks of a failure summary (#4176, TM-RP1226 N14, N15): one error text and one request path, from hostile input to publishable form.

The input is text a test suite, a plugin or a site under test wrote. The output of clean_text is one line of at most TEXT_MAX characters of
`A-Za-z0-9 ._,:()=/-` with no `::`, so it can hold no link, mention, issue reference, HTML, backtick or workflow command. The masks are the
ones the repository has: redact.redact_text (cookies, auth, nonces, secret-named keys) and runner.top_error_reason (URLs, userinfo, long tokens,
the alphabet). This module adds what N15 names on top: a host with no scheme, an IP address, a mail address, a query, a fragment, a box stem or
site tag, and characters that hide a value from a mask (ANSI codes, bidi and zero-width characters, URL encoding).

Both functions count what they mask, and both are a FIXED POINT on their own output: clean_text(out) is (out, 0). The strict parser of the
committed file holds every text and path to that, so a value typed into the file by hand is refused.

Limit: the masks match shapes. A secret with no known shape (letters only, under 20 characters) is masked only when it is given in `forms`.
Limit: a fingerprint is a plain SHA-256. A short value of no known shape in a message can be guessed from it; the sites of a round are throwaway
and are deleted after it (#4808).
Stdlib only; runs under `python3 -I`.
"""
import hashlib
import os
import re
import sys
import unicodedata
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "conformance"))
import redact as RD  # noqa: E402
import runner as RN  # noqa: E402

TEXT_MAX = 140
PATH_MAX = 160
PATH_PARTS = 12
_RAW_CUT = 8000     # characters of one message that are read at all
_LINE_CUT = 600     # characters of each picked line. The lines are picked and cut BEFORE any shape runs.
FULL_MAX = _RAW_CUT  # a longer message gets no fingerprint: a message is never cut and then hashed, and the time of the masks stays small (#4808)
ELEMENTS = 4        # element lines kept of one strict mode violation
NO_SHA = ("secret", "unread")   # what stands for a fingerprint: the message holds a secret, or it was not read
_ELEMENT = re.compile(r"[0-9]{1,2}\) <")
# The two masks of an element line only (#4808). A `value` attribute goes up to the last quote of its kind on the line, so a quote inside it shows nothing;
# with no closing quote it goes to the end of the line. The WordPress application password shape is six groups of 4: prose of six such words has it too, so
# it is not a mask of every text.
_VALUE_ATTR = re.compile(r"(?i)(?<![\w-])value\s*=\s*(?:\"(?:.*\"|.*)|'(?:.*'|.*)|[^\s>]+)")
_APP_PASSWORD = re.compile(r"(?<![A-Za-z0-9])(?:[A-Za-z0-9]{4} ){5}[A-Za-z0-9]{4}(?![A-Za-z0-9])")
_RUN_MAX = 64       # no longer unbroken run of word characters reaches any shape: the cost of each shape on a long run stays bounded
_LONG_WORD = re.compile(r"[\w.%%-]{%d,}" % (_RUN_MAX + 1))
# The words of a long run that a shape keys on, from the lists redact.py and runner.py build their shapes of (never a copy). The longest first: at one place the longest word wins.
_KEY_WORD = re.compile(r"(?i)" + "|".join(sorted(set(RD.SECRET_KEYS.split("|") + RD.NONCE_KEYS.split("|") + RN._ERR_SECRET_KEYS.split("|")), key=lambda w: (-len(w), w))))
# `basic` and `bearer` key on the space AFTER them, so they count only at the end of a run that no `:` or `=` follows.
_AUTH_END = re.compile(r"(?i)(?:" + RN._ERR_AUTH_WORDS + r")$")
_SPACE_VALUE = re.compile(r"\s+(?![\s:=])")
# The error classes are runner.py's closed list. `timeout` is a TIME LIMIT and nothing else (classify): an expect() that waited and got a wrong value is not one.
CLASSES = tuple(n for n, _ in RN._ERR_CLASSES) + ("other",)
_OLD_WAIT = "waiting for expect("   # an older Playwright says `Timed out <n>ms waiting for expect(...)` for a wrong value
_TIME_LIMIT = re.compile(r"(?i)\bTimeoutError\b|\btimeout\b.{0,80}\bexceeded\b|\btimed out\b|\bETIMEDOUT\b")
MARKERS = ("(url)", "(secret)", "(long)", "(x)", "(host)", "(ip)", "(mail)", "(query)")
# A mark as a value of redact.py: whole, or without the `)` that ends a value there. Masked again, the text would grow each pass and be lost as `(x)`.
_MARKED = frozenset(MARKERS) | frozenset(m[:-1] for m in MARKERS)
_ANSI = re.compile(r"\x1b\][^\x07\x1b]{0,2000}(?:\x07|\x1b\\)|\x1b\[[0-9;?]{0,32}[ -/]{0,4}[@-~]|\x1b.")
_MS = re.compile(r"(?<![A-Za-z0-9])([0-9]{1,7})ms(?![A-Za-z0-9])")
_QUERY = re.compile(r"\?[^\s\"'<>=?]{0,200}=[^\s\"'<>]{0,2000}")
_FRAGMENT = re.compile(r"(?<=[A-Za-z0-9/._-])#[^\s\"'<>]{1,2000}")
_MAIL = re.compile(r"(?<![^\s\"'<>(\[=:,;/])[^\s@\"'<>(\[=:,;/]{1,64}@[A-Za-z0-9.-]{1,253}")
_STEM = re.compile(r"(?i)(?:wp-|site-)?(?<![A-Za-z0-9])cq[a-z0-9]{4}[pw](?!(?!b[0-9]{2})[A-Za-z0-9]{3})[A-Za-z0-9_-]{0,60}")   # a stem (`cq..p-b01`) and a site name of it (`cq..pb01a`)
_IPV4 = re.compile(r"(?<![0-9])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![0-9])(?::[0-9]{1,5})?")
_IPV6 = re.compile(r"(?<![A-Za-z0-9])(?:[0-9A-Fa-f]{0,4}:){3,7}[0-9A-Fa-f]{0,4}(?![A-Za-z0-9])|(?<![A-Za-z0-9])(?:[0-9A-Fa-f]{1,4}:){0,6}:(?::[0-9A-Fa-f]{1,4}){1,7}(?![A-Za-z0-9])")
_LOCALHOST = re.compile(r"(?i)(?<![A-Za-z0-9-])localhost(?::[0-9]{1,5})?(?![A-Za-z0-9-])")
# A host with no scheme: dotted labels that end in a label that starts with a letter. Each repeat ends in a dot, so the match cannot backtrack across labels.
# A dot before and a `_` after do NOT end the search: `.shop.example.com` (a cookie domain) and `example.com_backup` are hosts.
_HOST = re.compile(r"(?<![A-Za-z0-9_-])(?:[A-Za-z0-9_-]{1,63}\.){1,12}[A-Za-z][A-Za-z0-9-]{1,23}(?![A-Za-z0-9-])(?::[0-9]{1,5})?")
_FILE_SUFFIX = ("js", "mjs", "cjs", "ts", "tsx", "jsx", "json", "php", "css", "png", "jpg", "jpeg", "gif", "svg", "webp", "txt", "html", "xml")
# The one middle part a file name of three parts may have (`upload.spec.ts`, `jquery.min.js`). A host with a file suffix is still a host.
_FILE_MIDDLE = ("test", "spec", "min", "setup", "config", "d", "module", "block", "asset")
# The matcher chains of an expect() message (`).not.toBeVisible`, `).resolves.toBe`): no top-level domain has this `to` and a capital.
_CHAIN = re.compile(r"(?:(?:resolves|rejects)\.)?(?:not\.)?to[A-Z][A-Za-z]{1,40}")
# A second look that shares no rule with the masks: the strict parser refuses a text or path that still holds an IPv4 or a domain of the estate.
_RESIDUE = re.compile(r"(?i)(?<![0-9])[0-9]{1,3}(?:\.[0-9]{1,3}){3}(?![0-9])|\.(?:workers\.dev|pages\.dev|azure\.com|azurewebsites\.net|windows\.net|psdb\.cloud)(?![A-Za-z0-9-])")
# The dotted names of Playwright and JavaScript that an error text holds. An exact list: every other dotted name is taken for a host.
_CALLS = frozenset(["Object.is"] + ["%s.%s" % (o, m) for o in ("page", "locator", "frame", "frameLocator", "elementHandle", "browserContext", "apiRequestContext", "expect", "browser", "keyboard", "mouse")
                                    for m in ("goto", "click", "dblclick", "fill", "type", "press", "check", "uncheck", "hover", "focus", "reload", "evaluate", "selectOption", "selectText",
                                              "setInputFiles", "waitFor", "waitForURL", "waitForEvent", "waitForResponse", "waitForRequest", "waitForFunction", "waitForSelector", "waitForLoadState",
                                              "innerText", "textContent", "newContext", "getAttribute", "inputValue", "isVisible", "count", "screenshot", "get", "post", "put", "patch", "delete", "fetch", "launch", "newPage", "close", "poll", "soft")])
_PART = re.compile(r"[A-Za-z0-9._-]{1,64}", re.ASCII)
_LONG_RUN = re.compile(r"[A-Za-z0-9+/=_-]{20,}")


def visible(s):
    """s without ANSI codes and without control, format (bidi, zero-width), surrogate and private-use characters. A newline and a tab stay."""
    s = _ANSI.sub("", s.replace("\r\n", "\n").replace("\r", "\n"))
    return "".join(c for c in s if c in "\n\t" or (" " if c in "\u2028\u2029" else unicodedata.category(c)[0]) != "C")


def classify(status, message):
    """The class of one failure, from runner.py's list. `timeout` when Playwright says the test timed out or the FIRST line names a time limit. The call log is not read:
    every expect() failure names its timeout there, and it is a wrong value."""
    lines = [l for l in visible(str(message)[:_RAW_CUT]).split("\n") if l.strip()]
    first = lines[0] if lines else ""
    if status == "timedOut" or (_TIME_LIMIT.search(first) and _OLD_WAIT not in first):
        return "timeout"
    return next((n for n, rx in RN._ERR_CLASSES if n != "timeout" and rx.search(first)), "other")


def residue(s):
    """True when s still holds an address or an estate domain, whatever the masks said of it."""
    return _RESIDUE.search(s) is not None


def _is_file(name):
    parts = name.split(".")
    return parts[-1].lower() in _FILE_SUFFIX and (len(parts) == 2 or (len(parts) == 3 and parts[1] in _FILE_MIDDLE))


def _host(m):
    name = m.group(0).split(":")[0]
    if name in _CALLS or _CHAIN.fullmatch(name) or _is_file(name):
        return m.group(0)
    return "(host)"


def _premask(line):
    """The masks this module adds, on one line. Returns (text, count)."""
    total = 0
    line = _MS.sub(r"\1 ms", line)   # not a mask: `120000ms` would read as a value to the letter-and-digit rule
    for rx, mark in ((_QUERY, "(query)"), (_FRAGMENT, ""), (RN._ERR_URL, "(url)"), (RN._ERR_USERINFO, "(url)"), (_MAIL, "(mail)"), (_STEM, "(x)"), (_IPV4, "(ip)"), (_IPV6, "(ip)"), (_LOCALHOST, "(host)")):
        line, n = rx.subn(mark, line)
        total += n
    seen = []

    def host(m):
        out = _host(m)
        if out != m.group(0):
            seen.append(1)
        return out
    line = _HOST.sub(host, line)
    return line, total + len(seen)


def _cut(s, n):
    """s cut to n characters. A cut string loses its last word, so a secret split by the cut cannot stay as a prefix."""
    if len(s) <= n:
        return s
    parts = s[:n].rsplit(None, 1)
    return parts[0] if len(parts) == 2 else "(long)"


def _marks(s):
    return sum(s.count(m) for m in MARKERS)


def _shorten(line):
    """line with each run over _RUN_MAX replaced by the key word it holds, else `(long)`. Returns (text, count)."""
    def one(m):
        auth = _AUTH_END.search(m.group(0))
        if auth and _SPACE_VALUE.match(m.string, m.end()):
            return auth.group(0)
        words = _KEY_WORD.findall(m.group(0))
        return words[-1] if words else "(long)"
    return _LONG_WORD.subn(one, line)


def _pick(lines):
    """The lines a summary is made of: the first, the two that say what an assertion wanted and got, and the later `Error:` line that says why (a real
    expect() failure has no `Received:` line). A thrown object starts with `{`: its `message:` line stands for it."""
    rest = lines[1:]
    head = lines[:1]
    if lines[0] == "{":
        head = [l for l in rest if l.startswith("message:")][:1] or head
    return head + [l for l in rest if l.startswith(("Expected", "Received"))][:2] + [l for l in rest if l.startswith("Error:")][:1]


def _pass(raw, forms):
    s = _cut(raw, _RAW_CUT)
    for _ in range(3):
        s = urllib.parse.unquote(s)
    s = visible(s)
    count = 0
    if forms:
        s, count = RD.mask_values(s, forms)
    lines = [l.strip() for l in s.split("\n") if l.strip()]
    if not lines:
        return "", count
    picked = []
    for line in _pick(lines):
        line, n = _shorten(_cut(line, _LINE_CUT))
        picked.append(line)
        count += n
    s = "\n".join(picked)
    # redact.py and runner.py read the SAME unmasked text: after the mask of one of them, a key of the other that stood as a value is gone, and the
    # value behind it stays (`password => auth = v`). They run BEFORE the host mask: a dotted key (`config.auth`) looks like a host, and as `(host)` it is no key.
    keyed = RN.mask_keys(s, [(a, b) for a, b in RD.secret_spans(s) if s[a:b] not in _MARKED])
    if keyed != s:
        count += max(1, _marks(keyed) - _marks(s))
    line = " / ".join(l.strip() for l in keyed.replace("***", "(secret)").split("\n") if l.strip())
    line, n = _premask(line)
    count += n
    if not line.strip():
        return "", count
    out = RN.top_error_reason({"message": line}).split(": ", 1)[1]
    return out, count + max(0, _marks(out) - _marks(line))


def clean_text(raw, forms=()):
    """(text, masked) for one error message. Never raises on a string. A text that comes back unchanged masked nothing: its count is 0."""
    if not isinstance(raw, str):
        return "", 0
    text, count = _pass(raw, forms)
    for _ in range(4):
        again, n = _pass(text, forms)
        if again == text:
            return text, count if text != raw else 0
        text, count = again, count + n
    return "(x)", count + 1   # no fixed point: publish nothing of it


def _bad_part(p):
    if p == "(x)":
        return False
    if _PART.fullmatch(p) is None or _LONG_RUN.search(p) or _STEM.search(p) or _IPV4.search(p):
        return True
    if any(re.search(r"[0-9]", t) and re.search(r"[A-Za-z]", t) for t in re.findall(r"[A-Za-z0-9]{8,}", p)):
        return True
    return any(_host(m) == "(host)" for m in _HOST.finditer(p)) or p.lower() == "localhost"


def clean_path(raw, forms=()):
    """(path, masked) for the path of one request. It is cut at the first `?` or `#` BEFORE any other step. A part that fails N15 becomes `(x)`."""
    if not isinstance(raw, str):
        return "/(x)", 1
    s = re.split(r"[?#]", raw, maxsplit=1)[0][:2000]
    parts = [p for p in s.split("/") if p]
    out, count = [], 0
    for p in parts[:PATH_PARTS]:
        if _bad_part(p) or any(f in p for f in forms):
            out.append("(x)")
            count += 0 if p == "(x)" else 1
        else:
            out.append(p)
    tail = "/" if s.endswith("/") and len(parts) <= PATH_PARTS and out else ""
    while len("/" + "/".join(out) + tail) > PATH_MAX:
        out.pop()
        tail = ""
    return "/" + "/".join(out) + tail, count


def _holds_secret(message, forms):
    """True when a mask of a secret would change the message, as written or as a reader sees it (no colour codes, URL decoded)."""
    seen = message
    for _ in range(3):
        seen = urllib.parse.unquote(seen)
    return any(RD.mask_values(t, forms)[1] or RD.secret_spans(t) or RN.mask_keys(t) != t for t in (message, visible(seen)))


def fingerprint(message, forms=()):
    """(sha, length) of the WHOLE message, as the report holds it (#4808). No fingerprint of a message with a secret: a hash of a short secret can be
    guessed. Then, and for a message that is not read, sha is a word of NO_SHA and length is None."""
    if not isinstance(message, str) or not message.strip() or len(message) > FULL_MAX:
        return "unread", None
    if _holds_secret(message, forms):
        return "secret", None
    return hashlib.sha256(message.encode("utf-8", "surrogatepass")).hexdigest(), len(message)


def element_lines(message, forms=()):
    """(lines, masked): the numbered element lines of a strict mode violation, at most ELEMENTS, each through clean_text. The call log is not read."""
    if not isinstance(message, str) or len(message) > FULL_MAX:
        return [], 0
    s, masked = RD.mask_values(visible(message), forms)
    if "strict mode violation" not in s:
        return [], 0
    out = []
    for line in s.split("Call log:", 1)[0].split("\n"):
        if len(out) < ELEMENTS and _ELEMENT.match(line.strip()):
            line, values = _VALUE_ATTR.subn("value=(secret)", line.strip())
            line, passwords = _APP_PASSWORD.subn("(secret)", line)
            text, n = clean_text(line, forms)
            masked += values + passwords + n
            if text and text != "(none)":
                out.append(text)
    return out, masked
