#!/usr/bin/env python3
"""#1291: redact credentials from collected conformance files, in place, before they leave the box.

A failing request's dump (Axios in the WooCommerce suite, Playwright's error context) can print credentials:
  - URL userinfo:  https://admin:<password>@host/...   becomes   https://admin:***@host/...
  - an Authorization header, in any quoting:  Authorization: Basic <token>  /  'authorization': 'Basic <token>'  /
    "authorization":"Bearer <token>"   becomes   ... Basic ***  (or Bearer ***)
  - a WordPress auth cookie (#1573: a dead admin cookie was committed in a report once): the value of
    wordpress_logged_in_<hash>=, wordpress_sec_<hash>= (and other wordpress_*_<hash>=), wp-settings-<n>= and
    wp-settings-time-<n>=, and the whole value of a Cookie or Set-Cookie header, becomes ***.
  - a secret-named key (#1630): password: '<v>', "password":"<v>", admin_password=<v>, consumer_key=<v>, token: <v>,
    in a config echo, a JSON body, a query string or a PHP array (#4176: =>), keeps its original quoting.
    The replacement is ***, '***' or "***".
  - common WordPress nonce fields and the X-WP-Nonce header become ***. HTML input fields
    with name within 512 characters before value and URL-encoded equals signs are also covered.
A pattern is never the gate (TM-WC1202 T14). Two more layers, both opt-in so the collect step keeps its old behaviour:
  --values-file F   a file of known secret values, one per line. Every occurrence of each value is masked in four
                    encodings: raw, URL-encoded (quote and quote_plus), JSON-escaped, and base64 of the value at all 3
                    byte alignments (standard and urlsafe, padding stripped). The 3 alignments find the value inside
                    ANY longer base64 string, so user:value (the Basic shape) is masked for any user name.
  --enforce         an ALLOWLIST of what may leave the box: .log .json .txt that hold text, plus the harness rows file by its exact name (rows-<name>.jsonl). Any other file (a trace
                    zip, a HAR, a storage state, a video, a screenshot, an unknown type) is DELETED from a walked
                    directory, because redact cannot scan it. Prints the count by extension, never a value.
Usage: redact.py [--values-file F] [--enforce] <file or directory>...  Directories are walked.
Escapes (#5097): a shape or a known value can be visible only after the escapes of a file are decoded (a title with a colour code in any JSON file or
log). So both masks also read a decoded copy of the WHOLE text of each file, and mask the matching places of the text as it stands. A run of
backslashes before an escape code is one escape, so JSON text inside a string is decoded in the same pass, and no quote pairs are used (a file that
was cut at either end reads the same). A decoded copy that has new escapes is decoded again, at most DEPTH times; scan.py takes a file with an escape
left after that as not clean (`escape-too-deep`). Text near a few key names is also read as a JSON parser reads it (#5136). Limit: a file cut in the middle of a known value keeps the first part of the value.
The order of masking (#3375): each round reads a text two ways and joins the places of both.
  alone    every pattern, in its widest form, on the SAME text, so the value that one takes can never hide the key that another one needs.
  in turn  the narrow forms, each on the text that the ones before it masked, as before #3375: a mask can take away what stopped a value. A wider form
           stays out of this, so it can never take a key name from a later pattern.
Rounds are repeated on the masked text until nothing more is found (at most PASSES), so a second run changes nothing. When something is still found
after PASSES rounds, everything from its first place to the end of the text is masked.
The bounds (#3375): the time of redact_text grows with the length of the text, not with its square. A user flag counts when a curl or wget word stands
before it on the same line (a line that ends in a backslash goes on), at any distance. In a test report (lines that start with "title":) such a word in a
title also counts for the titles that are indented deeper under it, up to the next title with the same or a smaller indent, because a report prints a
suite title and a test title on two lines.
An escaped test name (failure_rows.encode_name, then JSON, as the count file of the repeats holds it) is read again by redact_text. An unquoted curl
password therefore ends before a \\xNN, \\uNNNN or \\UNNNNNNNN escape (two backslashes in the text): the name in the report and the name in the
count file stay the same.
Known limits. Not masked:
  - The part of an unquoted secret-key value from a backslash before a quote, a slash, white space or one of b f n r t u on.
  - httpie: --auth user:pw and -a user:pw.
  - A scheme URL whose password holds a slash, a space or a quote.
  - A login with no scheme whose password holds : / or @ (user:pw@host). A host with no dot, port, tcp( or unix( (user:pw@name/db) is not seen as a host.
  - A password of more than 256 characters: a curl pair keeps the part after the first 256, and a login with no scheme is not masked.
  - An unquoted curl password that starts with one of the escapes above, and the part of one from such an escape on.
  - A curl password in its own quotes that starts with white space, a comma or a closing bracket, or that has no closing quote.
Masked although it is no secret (the box log shipper then withholds the whole line): mailto:name@example.org, From:name@example.org,
MAIL_FROM:name@example.org, curl --user-agent=probe:1.0, and any -u a:b that stands after a curl or wget word on one line (a line that follows one
that ends in a backslash counts as the same line).
An open quote and the same quote later on the line can take the text between them, and then a JSON line loses a key or an item. That needs a command
that was cut. No pattern can tell a JSON line from a log line, so this masks more, never less.
Without --enforce a binary file (a NUL in its first 8 KiB, or a zip/png/webm/jpeg/gz) is left untouched: a trace.zip cannot be
redacted without rewriting it, so traces stay on the laptop (docs/engineering/conformance.md). Prints one summary line.
Exit 0, or 2 when a path is missing or a value file is unreadable (a collect step must STOP).
"""
import base64
import bisect
import functools
import html
import itertools
import json
import os
import re
import sys
import urllib.parse

# Each pattern starts at a fixed text or at the start of a run, and reads a run one time: the cost of redact_text grows with the length of the text (#3375).
# A scheme URL: the look behind asks for one scheme character, so a long run of them is not read from each of its starts. A password with `@` goes to the last one.
_URL_HEAD = r"((?<=[A-Za-z0-9+.-])://)([^/\s:@\"'<>]+):(?!\*\*\*@)"
URL = re.compile(_URL_HEAD + r"([^@\s\"'<>/]+(?:@[^@\s\"'<>/?#]*(?=@))*)@")
_URL_NARROW = re.compile(_URL_HEAD + r"([^@\s\"'<>/]+)@")
_SCHEME_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+.-")
_SCHEME_START = re.compile(r"\b[A-Za-z]")
# pf#3361: a user flag that carries a user and password (short or long flag, space, = or quote). Only the password goes. _curl_spans asks for the curl or wget word.
# The flag cluster ends in `u`, or the pair is attached behind its FIRST `u`: one way to read each cluster.
# White space stands before the flag, or a report's `"title": "`: a test title can START with the flag, and the count file of the repeats holds it behind ` > `.
_FLAG_HEAD = r"(?i)((?:\s|(?<=\"title\": \"))(?:(?:-[A-Za-z]*(?<=u)(?![A-Za-z])|--user|--http-user|--ftp-user|--proxy-user)(?:\s+|=)?|-[A-TV-Z]*u(?=[A-Za-z]))"
_ESCAPED_STARS = r"(?:\\{1,4}x2a){3}"   # `***` as an escaped test name holds it (failure_rows.encode_name, then JSON): masked already
# a QUOTED pair (a plain quote, or a JSON-escaped one): the opening quote is kept in group 2 and 3, and the password runs to the SAME closing quote, so a space or the other quote inside it goes too (ernst #3373 B1, B2)
CURL_UQ = re.compile(_FLAG_HEAD + r"(\\?)([\"'])[^\s:\"'\\]*:)(?!\*\*\*)(?!" + _ESCAPED_STARS + r"\2\3)((?:(?!\2\3)[^\n]){1,256})(?=\2\3)")   # the closing quote MUST exist (ernst #3373 B4): without it the mask would run to the line end and break the JSON around it
# unquoted. The wide form takes a backslash pair that is not a quote or a JSON line end as part of the password (ernst #3373, item 7 of pf#3375)
_UNQUOTED_HEAD = _FLAG_HEAD + r"(?:\\?[\"'])?[^\s:\"'\\]*:)(?!\*\*\*)"
_NAME_ESCAPE = r"(?-i:x[0-9a-f]{2}|u[0-9a-f]{4}|U[0-9a-f]{8})"   # behind two backslashes: a character of an escaped test name, which ends the password
CURL_U = re.compile(_UNQUOTED_HEAD + r"((?:[^\s\"'\\]|\\\\(?!" + _NAME_ESCAPE + r")[^\s\"'\\]|\\[^\s\"'\\nrt]){1,256})")
# a password in its own quotes, behind the colon: the same closing quote MUST exist. A pair that only ends a JSON string (`"-u a:","x"`) is not one
CURL_UPQ = re.compile(_FLAG_HEAD + r"[^\s:\"'\\]*:(\\?)([\"']))(?!\*\*\*)(?!" + _ESCAPED_STARS + r"\2\3)(?![\s,\]}])((?:(?!\2\3)[^\n]){1,256})(?=\2\3)")
_CURL_U_NARROW = re.compile(_UNQUOTED_HEAD + r"([^\s\"'\\]{1,256})")
_NEAR = 200   # the distance from a curl word to its flag in the narrow form
_CURL_WORD = re.compile(r"(?i)\b(?:curl|wget)\b")
_LINE_END = re.compile(r"(?<!\\)(?<!\\\r)\n")   # a newline behind a backslash continues the line
_TITLE_LINE = re.compile(r"(?m)^([ \t]*)\"title\"[ \t]*:[^\n]*")
# user:pw@host with no scheme: the host must look like one (a dotted name, localhost, a bracket, name:port, tcp( or unix( ), so a label like p:<hook>@<priority> is not a password (ernst #3373 B3).
# The match starts at the start of a run; _bare_spans says which runs count.
_BARE_HEAD = r"(?<![A-Za-z0-9._~%-])([A-Za-z0-9._~%-]+:)(?!\*\*\*@)([^\s@:/\"'<>]{1,256})@(?=(?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]|localhost\b|\["
BARE_USERINFO = re.compile(_BARE_HEAD + r"|(?:tcp|unix)\(|[A-Za-z][A-Za-z0-9-]*:[0-9]{1,5}(?![A-Za-z0-9_.])))")
_BARE_NARROW = re.compile(_BARE_HEAD + r"))")
_NO_START = re.compile(r"[\w/.:@%-]")
# The white space around the optional quote is one run, or a run, a quote and a run: two open runs side by side cost the square of a long one.
AUTH = re.compile(r"(?i)(authorization[\"']?\s*[:=]\s*(?:[\"']\s*)?(?:basic|bearer)\s+)([A-Za-z0-9+/=._~-]{4,})")
_SCHEME_WORDS = ("basic", "bearer")
_AUTH_MORE = re.compile(r"\s+([A-Za-z0-9+/=._~-]{4,})")
# The name is read one time: a run that ends in 16 hex characters and `=`.
COOKIE_NAMED = re.compile(r"(\bwordpress_[a-z0-9_]*(?<=[0-9a-f]{16})=)(?!\*\*\*)([^;\s\"'<>,\\]+)")
COOKIE_SETTINGS = re.compile(r"(\bwp-settings(?:-time)?-\d+=)(?!\*\*\*)([^;\s\"'<>,\\]+)")
COOKIE_HDR = re.compile(r"(?i)(\b(?:set-)?cookie[\"']?\s*[:=]\s*[\"']?)([^\"'\r\n]{4,})")
COOKIE_PAIR = re.compile(r"(?<![A-Za-z0-9_.%-])([A-Za-z0-9_.%-]+=)(?!\*\*\*)([^;\s\"'<>,\\]+)")
# #1630: key (with an optional prefix or suffix and quote, a JSON-escaped quote too), the separator, the opening quote, then the value.
_Q = r"(?:\\?[\"'])?"
# The key words of the two shapes below. tests/ci/failure_text.py reads them too (#4176): a key added here is kept there with no other change.
SECRET_KEYS = r"password|passwd|pwd|secret|token|api[_-]?key|consumer[_-]?key"
NONCE_KEYS = r"nonce|security"
# The arrow of a PHP array is ONE separator: `'key' => 'v'` (var_export), `[key] => v`, `[key:protected] => v`, `[key:Class:private] => v` (print_r)
# and `["key"]=> string(11) "v"` (var_dump). The class of a private property is found by the `:private]` after it, never by a count of its own
# characters: a namespaced class name is long. The bound keeps the cost linear. The type word of var_dump is either read or not there, so a
# masked value cannot make the shape go back and take the type word as the value.
_TYPE = r"(?:string\([0-9]{1,9}\)\s*|(?!string\([0-9]{1,9}\)))"
_ARROW = r"(?:(?::protected|:[^\]\s]{0,300}:private)?\])?\s*=>\s*" + _TYPE
# A shape is group 1, the key and the separator, and then a look ahead for a value of 3 characters or more. The value itself is read by _spans,
# to the next character that cannot be part of it.
_END = r"\"'\s,;&}\])\\"
# #5136: a backslash is part of a secret value when no escape of JSON or PHP can start with what follows it (`\qx`, `C:\Keys\x`). Before a
# quote, a slash, one of bfnrtu, white space or the end it still ends the value, and so does the `\\xNN` of an escaped test name. The nonce
# shapes keep the old rule.
_AFTER_END = r"[\"'/bfnrtu\s]|$"
_NOT_AFTER = _AFTER_END + r"|(?<=\\\\)(?:x[0-9a-f]{2}|U[0-9a-f]{8})"
_SECRET_CHAR = r"(?:[^" + _END + r"]|(?<!\\)\\+(?!\\|" + _NOT_AFTER + r"))"
_SECRET_END = re.compile(r"[\"'\s,;&}\])]|(?<!\\)\\+(?=" + _NOT_AFTER + r")(?!\\)")
_VALUE = r"(?=" + _SECRET_CHAR + r"{3})"
# `=>***` that is already masked, and nothing more: `>***` with more text behind it is a value.
_DONE = r"(?!\*\*\*|>\*\*\*(?![^" + _END + r"]))"
# The name is one whole run of name characters that holds a key word: the lookbehind gives one start per run and the lookahead reads the run once.
# So the cost is linear in the line. A pattern with an open prefix and suffix around the key word costs the cube of a long run of key words (#4176).
# What stands before the run is kept either way, so no value is masked less.
_KEY = r"(?<![\w.-])(?=[\w.-]*(?:" + SECRET_KEYS + r"))[\w.-]+" + _Q
# #5200: a bare JSON true, false or null after a key is not a secret, and `***` in its place breaks the file.
SECRET_KV = re.compile(r"(?i)(" + _KEY + r"\s*[:=]\s*" + _Q + r")" + _DONE + r"(?!(?<![\"'])(?-i:true|false|null)(?![^\s,}\]]))" + _VALUE)
SECRET_ARROW = re.compile(r"(?i)(" + _KEY + _ARROW + _Q + r")(?!\*\*\*)" + _VALUE)
_NONCE_START = r"(?i)(?:(?<![\w.-])|(?<=%26)|(?<=%3F))("
_NONCE_NAME = _Q + r"(?:_wpnonce(?:_[\w-]+)?|_ajax_nonce(?:-[\w-]+)?|[\w-]*_nonce|ajax_nonce|closedpostboxesnonce|x-wp-nonce|" + NONCE_KEYS + r")" + _Q
_NONCE_END = re.compile("[" + _END + r"<>]|%26")
_NONCE_CHAR = r"(?:[^%" + _END + r"<>]|%(?!26))"
_NONCE_VALUE = r"(?!\*\*\*)(?=" + _NONCE_CHAR + r"{3})"
WP_NONCE = re.compile(
    _NONCE_START + _NONCE_NAME
    + r"\s*(?:[:=]|%3D)\s*" + _Q
    + r"|\bname\s*=\s*[\"'](?:_wpnonce(?:_[\w-]+)?|_ajax_nonce|nonce|security|woocommerce-[\w-]+-nonce)[\"'][^<>]{0,512}?\svalue\s*=\s*[\"'])"
    + _NONCE_VALUE)
NONCE_ARROW = re.compile(_NONCE_START + _NONCE_NAME + _ARROW + _Q + r")" + _NONCE_VALUE)
_HAS_KEY = re.compile(r"(?i)(?:" + SECRET_KEYS + r")")
_HAS_NONCE = re.compile(r"(?i)(?:nonce|" + NONCE_KEYS + r")")
BINARY_EXT = (".zip", ".png", ".webm", ".jpg", ".jpeg", ".gz", ".tgz")
ALLOW_EXT = (".log", ".json", ".txt")
# RULING S2H3: the ONE .jsonl that may leave the box is the harness rows file, by its exact name (rows-<slug>.jsonl, rows-<site>.jsonl).
# Any other .jsonl is not allowlisted. The file is still text and is still read by the value and shape layers (and by scan.py).
ROWS_NAME = re.compile(r"rows-[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl")
MIN_VALUE = 6
PASSES = 8   # the most rounds of redact_text; a text with nothing to mask takes one round, most others two


def _spans(s, rx, stop):
    """(start, end) of the value of every match of rx, at EVERY key: the search starts again at the value, not after it, so a value can never
    hide the key behind it (`[password] => [token] => v`, where print_r printed nothing for the first value). A value that starts inside the
    value before it ends where that one ends, so each value is read one time and the cost stays linear."""
    out, pos, end = [], 0, 0
    while True:
        m = rx.search(s, pos)
        if m is None:
            return out
        pos = m.end(1)
        if pos >= end:
            t = stop.search(s, pos)
            end = t.start() if t else len(s)
        out.append((pos, end))


def _stars(_n):
    return "***"


@functools.lru_cache(maxsize=4)   # #5097: one round reads the same text up to three times
def _shape_spans(s):
    """The places of the values of the key, nonce and cookie-header shapes."""
    # #5097: each shape reads the whole text, so it runs only when the text holds what every match of it holds: a key word, and for an arrow `=>`
    key, nonce, arrow = _HAS_KEY.search(s), _HAS_NONCE.search(s), "=>" in s
    spans = []
    for held, rx, stop in ((key, SECRET_KV, _SECRET_END), (key and arrow, SECRET_ARROW, _SECRET_END), (nonce, WP_NONCE, _NONCE_END), (nonce and arrow, NONCE_ARROW, _NONCE_END)):
        if held:
            spans += _spans(s, rx, stop)
    # every name=value pair of a Cookie or Set-Cookie header loses its value; the names stay, so the shape is readable
    for h in COOKIE_HDR.finditer(s):
        spans += [q.span(2) for q in COOKIE_PAIR.finditer(s, h.start(2), h.end(2))]
    return tuple(spans)


def _accepted(s, rx, counts):
    """The place of the last group of each match of rx that counts(match) takes. A match that does not count hides nothing: the search goes on one character later."""
    out, pos = [], 0
    while True:
        m = rx.search(s, pos)
        if m is None:
            return out
        if counts(m):
            out.append(m.span(m.re.groups))
            pos = m.end()
        else:
            pos = m.start() + 1


def _curl_spans(s, rx, near=False):
    """The passwords of the user flags of rx that stand behind a curl or wget word. The words, line ends and title lines are each found one time.
    near: the narrow form, one flag for each word, at most _NEAR characters behind it on the same line."""
    ends = [m.end() for m in _CURL_WORD.finditer(s)]
    if not ends:
        return []
    breaks = [] if near else [m.start() for m in _LINE_END.finditer(s)]
    starts, stops, under, open_titles = [], [], [], []   # open_titles: (indent, a curl word here or above) of the titles that hold the next one
    for t in [] if near else _TITLE_LINE.finditer(s):
        indent = len(t.group(1))
        while open_titles and open_titles[-1][0] >= indent:
            open_titles.pop()
        above = bool(open_titles) and open_titles[-1][1]
        k = bisect.bisect_right(ends, t.start())
        open_titles.append((indent, above or (k < len(ends) and ends[k] <= t.end())))
        starts.append(t.start())
        stops.append(t.end())
        under.append(above)

    def under_a_curl_title(p):
        t = bisect.bisect_right(starts, p) - 1
        return t >= 0 and p < stops[t] and under[t]

    used = [0]   # near: where the last match ended. A word before that is used up

    def behind(m):
        p = m.start()
        i = bisect.bisect_right(ends, p) - 1
        if i < 0:
            return False
        if near:
            if ends[i] < max(p - _NEAR, used[0] + 3) or "\n" in s[ends[i]:p]:
                return False
            used[0] = m.end()
            return True
        k = bisect.bisect_left(breaks, p)
        return k == 0 or breaks[k - 1] < ends[i] or under_a_curl_title(p)

    return _accepted(s, rx, behind)


def _bare_spans(s, rx=BARE_USERINFO, near=False):
    def login(m):
        at = m.start()
        if at == 0 or not _NO_START.match(s[at - 1]):
            return True
        if "~" in m.group(1)[:-2]:   # the user can start behind a `~` of the run
            return True
        return not near and s[max(0, at - 2):at] == "//" and s[max(0, at - 3):at - 2] != ":"   # //user:pw@host with no scheme

    return _accepted(s, rx, login)


def _last_groups(s, rx):
    return [m.span(m.re.groups) for m in rx.finditer(s)]   # the LAST group of each pattern is the secret


def _auth_spans(s):
    """The values of the authorization headers. The search starts again at each value, and a value that is a scheme word takes the word after it too."""
    out, pos = [], 0
    while True:
        m = AUTH.search(s, pos)
        if m is None:
            return out
        pos = m.start(2)
        a, b = m.span(2)
        out.append((a, b))
        while s[a:b].lower() in _SCHEME_WORDS:
            n = _AUTH_MORE.match(s, b)
            if n is None:
                break
            a, b = n.span(1)
            out.append((a, b))


def _narrow_urls(s):
    """The passwords of the URLs whose scheme starts with a letter, as before #3375. No two scheme runs overlap, so each is read one time."""
    out = []
    for m in _URL_NARROW.finditer(s):
        at = i = m.end(1) - 3   # where `://` stands
        while i and s[i - 1] in _SCHEME_CHARS:
            i -= 1
        if _SCHEME_START.search(s, i, at):
            out.append(m.span(m.re.groups))
    return out


# every pattern, in its widest form
_ALONE = (
    lambda s: _last_groups(s, URL),
    lambda s: _curl_spans(s, CURL_UQ),
    lambda s: _curl_spans(s, CURL_U),
    lambda s: _curl_spans(s, CURL_UPQ),
    _bare_spans,
    _auth_spans,
    lambda s: _last_groups(s, COOKIE_NAMED),
    lambda s: _last_groups(s, COOKIE_SETTINGS),
    _shape_spans,
)
# the narrow forms, in the order they ran before #3375
_IN_TURN = (
    _narrow_urls,
    lambda s: _curl_spans(s, CURL_UQ, near=True),
    lambda s: _curl_spans(s, _CURL_U_NARROW, near=True),
    lambda s: _bare_spans(s, _BARE_NARROW, near=True),
    lambda s: _last_groups(s, AUTH),
    lambda s: _last_groups(s, COOKIE_NAMED),
    lambda s: _last_groups(s, COOKIE_SETTINGS),
    _shape_spans,
    _shape_spans,   # a second time: a nonce input reaches its value over a bounded distance, and a mask before it makes that distance shorter
)


def _join(spans):
    """spans sorted, with the ones that overlap joined."""
    out = []
    for a, b in sorted(spans):
        if out and a < out[-1][1]:
            out[-1] = (out[-1][0], max(out[-1][1], b))
        else:
            out.append((a, b))
    return out


def _cut_out(s, spans, mask):
    out, end = [], 0
    for a, b in spans:
        out += [s[end:a], mask(b - a)]
        end = b
    out.append(s[end:])
    return "".join(out)


def _places_in(spans, found):
    """The places `found` of _cut_out(s, spans, _stars), as places of s. A place that touches a mask takes all that the mask stands for."""
    firsts, shifts, shift = [], [0], 0
    for a, b in spans:
        firsts.append(a - shift)
        shift += b - a - 3
        shifts.append(shift)

    def back(p, is_end):
        i = bisect.bisect_left(firsts, p) if is_end else bisect.bisect_right(firsts, p)   # the masks that start before p
        if i and p < firsts[i - 1] + 3 + is_end:
            return spans[i - 1][1 if is_end else 0]
        return p + shifts[i]

    return [(back(a, False), back(b, True)) for a, b in found]


def _read(s):
    """(start, end) of every secret that one round finds in s."""
    spans, chain, text = [], [], s
    for stage in _ALONE:
        spans += stage(s)
    for stage in _IN_TURN:
        found = [(a, b) for a, b in stage(text) if not _is_mask(text, a, b)]
        if found:
            chain = _join(chain + _places_in(chain, found))
            text = _cut_out(s, chain, _stars)
    return _join(spans + chain)


def secret_spans(s):
    return list(_secret_spans(s))


@functools.lru_cache(maxsize=1)   # mask_text asks again for the text that redact_text just read
def _secret_spans(s):
    """(start, end) of each part of s that redact_text hides, as places in s itself. For a caller that joins these with the spans of another mask,
    so that neither mask reads a text the other one has cut (tests/ci/failure_text.py)."""
    spans, text = [], s
    for _ in range(PASSES):
        found = [(a, b) for a, b in _read(text) if not _is_mask(text, a, b)]
        if not found:
            break
        spans = _join(spans + _places_in(spans, found))
        text = _cut_out(s, spans, _stars)
    else:   # the rounds are used up: with something still to find, nothing from there on is kept
        found = [a for a, b in _read(text) if not _is_mask(text, a, b)]
        if found:
            spans = _join(spans + _places_in(spans, [(min(found), len(text))]))
    return tuple(spans)


def redact_text(s, mask=_stars):
    """Returns (text, count). Only the secret part changes; a clean text comes back identical. mask(n) is what stands for n secret characters."""
    spans = secret_spans(s)
    return _cut_out(s, spans, mask), len(spans)


# #5097: a file can hold JSON text, also JSON text inside a string, and a pattern over it can stop at an escape that the plain text does not
# have. So the masks also read the whole text with its escapes decoded, in every file. A run of backslashes before an escape code is read as ONE
# escape, so one pass takes off any number of levels. No quote is paired and nothing is parsed: a file that was cut is read too. A further pass
# runs only when a decoded escape made a new one (`\u005c` is a backslash); after DEPTH passes the scan reports what is left.
_ESCAPE = re.compile(r'(?<!\\)\\+(?:u([dD][89abAB][0-9a-fA-F]{2})\\+u([dD][c-fC-F][0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|(["/bfnrt]))')
_CONTROL = {"b": "\b", "f": "\f", "n": "\n", "r": "\r", "t": "\t"}
_KEEP = re.compile(r'((?<!\\)(?:\\\\)*"|[\r\n])')   # a quote that ends or starts a string, and a line end: a mask never takes them
DEPTH = 4
# The reading as written (#5097): the letter escapes stay, and each run of backslashes is one. The known values are searched in it, so a
# literal backslash before a letter is not taken for an escape.
_AS_WRITTEN = re.compile(r'(?<!\\)\\+(?:u([dD][89abAB][0-9a-fA-F]{2})\\+u([dD][c-fC-F][0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|(["/]))|(?<!\\)\\{2,}')
# The second reading of the shapes (#5136): as a JSON parser reads, two backslashes are one backslash, at most DEPTH times. So a real tab or
# line end behind a key is read, and the key is not cut. It runs only when the text as written holds a key that the first reading would cut at
# its first letter (a backslash, the word, a separator), and the shapes read only the text around each such key: its time goes with their number.
# A long run of backslashes is taken in even blocks, each in one match: a repeat of a pair would keep a state for each pair.
_PARSED = re.compile(r'\\{4096}|\\{64}|\\{4}|\\(?:u([dD][89abAB][0-9a-fA-F]{2})\\u([dD][c-fC-F][0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|(["/bfnrt])|\\)')
# The earlier reading is kept beside the new one: the shapes over the text as written, when it has one of these two keys after a backslash.
_CUT_KEY = re.compile(r"\\(?:t(?i:oken)|n(?i:once))")
_EATEN_KEY = re.compile(r"\\(?:t(?i:oken)|n(?i:once)|name)[\w.-]{0,64}(?:\\[bfnrt]|[\"'\]\s]){0,16}[:=]")
# The text around such a key that the shapes read: at least these many characters, then on to white space. So an edge never cuts a word, a mask
# or a value, and a match reads the same characters around it as in the whole text.
_BEFORE, _AFTER = 200, 2000
_SPACE = re.compile(r"\s")
# What makes a place a secret that is still shown. A part of stars, quotes and white space only is not one.
_SHOWN = re.compile(r"[^*\"' \\\r\n\t]")
_MASKED_VALUE = re.compile(r"(?:[\"'\s=:]|\\[bfnrt]|\x1b\[[0-9;]*m){0,16}\*\*\*(?=[\"'\s,;&}\])]|$)")
# A report must also hold only strings that can be decoded (scan.py). The strings are found by their quotes, so a cut report is read too.
REPORT_NAME = re.compile(r"report-.*\.json\Z", re.DOTALL)
_LITERAL = re.compile(r'"([^"\\]*(?:\\.[^"\\]*)*)("|\\?\Z)', re.DOTALL)
_CUT_ESCAPE = re.compile(r"(?<!\\)((?:\\\\)*)\\(?:u[0-9a-fA-F]{0,3})?\Z")


def decoded_literals(text):
    """The decoded form of each string literal of text that has an escape. None for one that cannot be decoded."""
    out = []
    for m in _LITERAL.finditer(text):
        if "\\" not in m.group(0):
            continue
        body = m.group(1) if m.group(2) == '"' else _CUT_ESCAPE.sub(r"\1", m.group(1))
        try:
            out.append(json.loads('"%s"' % body, strict=False))
        except ValueError:
            out.append(None)
    return out


def _flatten(s, escape=_ESCAPE):
    """(s with its escapes decoded, a function from a span of it to the span of s), or None when s has no escape."""
    out, at, froms, tos, wide, end, size = [], [], [], [], [], 0, 0
    for m in escape.finditer(s):
        high, low, code, char = m.groups()
        n = 1   # the characters that this match stands for
        if escape is _PARSED and m.end() - m.start() > 2 and s.startswith("\\\\", m.end() - 2):   # a run of pairs: each is one backslash
            n = (m.end() - m.start()) // 2
            c = "\\" * n
        elif high:
            c = chr(0x10000 + ((int(high, 16) - 0xD800) << 10) + (int(low, 16) - 0xDC00))
        else:
            c = chr(int(code, 16)) if code else _CONTROL.get(char, char) if char else "\\"
        out += [s[end:m.start()], c]
        size += m.start() - end
        at.append(size)
        froms.append(m.start())
        end = m.end()
        tos.append(end)
        wide.append(n)
        size += n
    if not at:
        return None
    out.append(s[end:])

    def place(p):   # the span of s of the character p of the decoded text
        i = bisect.bisect_right(at, p) - 1
        if i < 0:
            return p, p + 1
        if p < at[i] + wide[i]:
            if wide[i] == 1:
                return froms[i], tos[i]
            q = froms[i] + 2 * (p - at[i])
            return q, q + 2
        q = tos[i] + p - at[i] - wide[i]
        return q, q + 1

    return "".join(out), lambda a, b: (place(a)[0], place(b - 1)[1])


def _levels(text, escape):
    """The decoded texts of text, one for each pass and at most DEPTH, each with a function from a span of it to the span of text."""
    places = []
    for _pass in range(DEPTH):
        flat = _flatten(text, escape)
        if flat is None:
            return
        text, back = flat
        places.append(back)

        def source(a, b, steps=tuple(places)):
            for step in reversed(steps):
                a, b = step(a, b)
            return a, b

        yield text, source


def _shown_spans(read, source):
    """The places of the source that the shapes find in the reading `read`, without what is masked already."""
    return [source(a, b) for a, b in secret_spans(read) if _still_shown(read, a, b)]


def _windows(read, places):
    """The parts of read around the places (start, end), which are in order: _BEFORE and _AFTER characters, and on to white space."""
    windows = []
    for start, end in places:
        done = windows[-1][1] if windows else 0   # the edges are searched past it only, so each character is read one time
        a, b = max(0, start - _BEFORE), end + _AFTER
        while a > done and not read[a - 1].isspace():
            a -= 1
        if b > done:
            space = _SPACE.search(read, b)
            b = space.start() if space else len(read)
        if windows and a <= done:
            windows[-1][1] = max(done, b)
        else:
            windows.append([a, b])
    return windows


def _eaten_spans(read, source):
    """The places of the source that the shapes find around the eaten keys of the reading `read`."""
    # A second round reads the masked text: at a key with a mask, no value is left.
    keys = (m.span() for m in _EATEN_KEY.finditer(read) if not _MASKED_VALUE.match(read, m.end()))
    return [span for a, b in _windows(read, keys) for span in _shown_spans(read[a:b], lambda c, d, a=a: source(a + c, a + d))]


def _still_shown(s, a, b):
    return _SHOWN.search(s, a, b) is not None


def _is_mask(s, a, b):
    """s[a:b] == "***" with no copy of the part: a value can be most of a long line, and one is found at each of its keys."""
    return b - a == 3 and s.startswith("***", a)


def decoded_spans(text, forms, patterns=True):
    """(known values, credential shapes, too deep): the spans of text that the two masks find only in the decoded readings of it. too deep:
    an escape is left after DEPTH passes, so the text is not known to be clean."""
    values, shapes = [], []
    plain, written = [], []
    for f in forms:
        flat = _flatten(f)
        plain.append(flat[0] if flat else f)
        flat = _flatten(f, _AS_WRITTEN)
        written.append(flat[0] if flat else f)

    def find(read, fs, place):
        for f in fs:
            a = read.find(f) if len(f) >= MIN_VALUE else -1
            while a >= 0:
                values.append(place(a, a + len(f)))
                a = read.find(f, a + len(f))

    flat = _flatten(text, _AS_WRITTEN)
    if flat:
        find(flat[0], written, flat[1])
        if patterns and _CUT_KEY.search(text):
            shapes += _shown_spans(*flat)
        if patterns and _EATEN_KEY.search(flat[0]):
            for read, source in _levels(text, _PARSED):
                shapes += _eaten_spans(read, source)
    last, passes = text, 0
    for passes, (last, source) in enumerate(_levels(text, _ESCAPE), 1):
        find(last, plain, source)
        if patterns:
            shapes += _shown_spans(last, source)
    return values, shapes, passes == DEPTH and _ESCAPE.search(last) is not None


def _cut_keeping(s, spans):
    """s with *** for each part of each span. The quotes and line ends stay, so a JSON file stays one."""
    out, end = [], 0
    for a, b in spans:
        out.append(s[end:a])
        out += [p if i % 2 or not p.strip() else "***" for i, p in enumerate(_KEEP.split(s[a:b]))]
        end = b
    out.append(s[end:])
    return "".join(out)


def _ahead(text, spans, forms):
    """What the decoded readings find in text outside `spans`, as places of text with those spans cut out. The first mask of a value can run on
    through a backslash and take a key with it; after the cut, no reading finds the value of that key. So they read the text before the cut too,
    around each mask that takes a backslash and nowhere else."""
    found = []
    for a, b in _windows(text, [(a, b) for a, b in spans if text.find("\\", a, b) >= 0]):
        values, shapes, _deep = decoded_spans(text[a:b], forms)
        found += [(a + c, a + d) for c, d in values + shapes]
    if not found:
        return []
    starts = [a for a, _b in spans]
    cut = list(itertools.accumulate((b - a - 3 for a, b in spans), initial=0))   # how much shorter the text is behind each span
    out = []
    for a, b in _join(found):
        i = bisect.bisect_right(starts, a) - 1
        if i >= 0:
            a = max(a, spans[i][1])
        i += 1
        while a < b:
            end = min(b, starts[i]) if i < len(spans) else b
            if end > a and _still_shown(text, a, end):
                out.append((a - cut[i], end - cut[i]))
            if end == b:
                break
            a, i = spans[i][1], i + 1
    return out


def mask_text(text, forms):
    """(text, count): the two masks over the text as it stands, then over its decoded readings, until nothing changes. The names of the failure
    summary and of the repeat counts are made with this function, so they are the names of the redacted report. A second round runs only when a
    decoded reading held something: the time of the failure summary step is short, and redact_text already runs until it finds nothing more."""
    total = 0
    for _round in range(PASSES):
        text, n = mask_values(text, forms)   # by value first: a known secret inside a pattern match is gone before the shapes run
        before = text
        text, k = redact_text(text)
        ahead = _ahead(before, secret_spans(before), forms) if k else []   # the same places that were just cut
        total += n + k
        values, shapes, _deep = decoded_spans(text, forms)
        spans = _join(values + shapes + ahead)
        if not spans:
            break
        text = _cut_keeping(text, spans)
        total += len(spans)
    return text, total


def b64_alignments(v):
    """The base64 text that every encoding of v INSIDE a longer string contains, at the 3 alignments of v mod 3 (RV-1629b
    B3b). Encoding k filler bytes + v, the first 0/2/3 characters depend on the filler and the last characters depend on
    what follows v, so they are cut. What is left is the same whatever the user name or the next byte is."""
    b = v.encode("utf-8", "surrogateescape")
    out = set()
    for k, skip in ((0, 0), (1, 2), (2, 3)):
        raw = b"\0" * k + b
        keep = len(raw) % 3                            # trailing chars decided by v alone: a partial group of r bytes keeps r
        for enc in (base64.b64encode, base64.urlsafe_b64encode):
            t = enc(raw).decode().rstrip("=")
            full = (len(raw) // 3) * 4
            out.add(t[skip:full + keep])
    return out


def encodings(v):
    """Every form of one secret value the job may print: raw, URL-encoded, JSON-escaped, base64 (T14), and what the box's
    writers make of a value with a quote, a backslash or a markup character (#5136): a Python or PHP literal, HTML
    text, and a URL of a URL or of JSON text."""
    forms = {v, urllib.parse.quote(v, safe=""), urllib.parse.quote_plus(v), json.dumps(v)[1:-1],
             json.dumps(v, ensure_ascii=False)[1:-1], json.dumps(v)[1:-1].replace("/", "\\/")}
    # A value of letters, digits, - and _ is the same in all of these, so this costs nothing for the job's own values.
    escaped = html.escape(v)
    url = urllib.parse.quote(v, safe="")
    forms |= {repr(v)[1:-1], repr(v.encode("utf-8", "surrogateescape"))[2:-1], v.replace("\\", "\\\\").replace("'", "\\'"),
              html.escape(v, quote=False), escaped, escaped.replace("&#x27;", "&#039;"),
              urllib.parse.quote(v, safe="!'()*"), urllib.parse.quote(url, safe=""),
              urllib.parse.quote(json.dumps(v)[1:-1], safe="")}
    forms |= b64_alignments(v)
    return sorted((f for f in forms if len(f) >= MIN_VALUE), key=len, reverse=True)


def load_values(path):
    """One value per line. A value shorter than MIN_VALUE is refused (ValueError): it would mask by accident or not at all."""
    vals = []
    with open(path, encoding="utf-8", errors="surrogateescape", newline="") as source:
        lines = source.read().split("\n")   # one value per line, cut at \n only: the other break characters belong to the value
    for line in lines:
        if not line:
            continue
        if len(line) < MIN_VALUE:
            raise ValueError("a secret value shorter than %d characters in %s" % (MIN_VALUE, os.path.basename(path)))
        vals.append(line)
    return vals


def all_forms(values):
    out = []
    for v in values:
        out += encodings(v)
    return sorted(set(out), key=len, reverse=True)


def mask_values(s, forms):
    n = 0
    for f in forms:
        if f in s:
            n += s.count(f)
            s = s.replace(f, "***")
    return s, n


def is_binary(path):
    if path.lower().endswith(BINARY_EXT):
        return True
    with open(path, "rb") as f:
        return b"\0" in f.read(8192)


def redact_file(path, forms=()):
    if is_binary(path):
        return 0
    # Close the input before replacing it, including on read failure.
    with open(path, "rb") as source:
        raw = source.read()
    text = raw.decode("utf-8", "surrogateescape")
    out, n = mask_text(text, forms)
    if n:
        tmp = path + ".redact-tmp"
        with open(tmp, "wb") as f:
            f.write(out.encode("utf-8", "surrogateescape"))
        os.chmod(tmp, os.stat(path).st_mode & 0o777)
        os.replace(tmp, path)
    return n


def allowed(path):
    """True when the file may leave the box: an allowlisted extension (or the exact harness rows-<name>.jsonl) AND text (no NUL in the first 8 KiB)."""
    base = os.path.basename(path)
    return (path.lower().endswith(ALLOW_EXT) or ROWS_NAME.fullmatch(base) is not None) and not is_binary(path)


def walk_entries(top):
    """Every entry under top that is not a real directory: files, symlinks (a symlink to a directory too: os.walk lists it
    among the directories and never enters it), FIFOs. N2: those two were invisible to --enforce and to the scan."""
    out = []
    for d, ds, ns in os.walk(top):
        out += [os.path.join(d, n) for n in ns]
        out += [os.path.join(d, n) for n in ds if os.path.islink(os.path.join(d, n))]
    return out


def main(argv):
    values_file, enforce, paths = None, False, []
    it = iter(argv)
    for a in it:
        if a == "--values-file":
            values_file = next(it, None)
        elif a == "--enforce":
            enforce = True
        else:
            paths.append(a)
    if not paths:
        print("usage: redact.py [--values-file F] [--enforce] <file or directory>...", file=sys.stderr)
        return 2
    forms = ()
    if values_file:
        try:
            forms = all_forms(load_values(values_file))
        except (OSError, ValueError) as e:
            print("redact: STOP: %s" % e, file=sys.stderr)
            return 2
    files, total, changed, dropped = 0, 0, 0, {}
    for p in paths:
        if not os.path.exists(p):
            print("redact: STOP: no such path %s" % p, file=sys.stderr)
            return 2
        paths_ = [p] if os.path.isfile(p) else walk_entries(p)
        for f in paths_:
            if os.path.islink(f) or not os.path.isfile(f):   # a symlink (to a file or a directory), a FIFO, a socket, a device
                if enforce:
                    kind = "(symlink)" if os.path.islink(f) else "(not a regular file)"
                    os.unlink(f)
                    dropped[kind] = dropped.get(kind, 0) + 1
                continue
            if enforce and not allowed(f):
                ext = os.path.splitext(f)[1].lower() or "(none)"
                os.unlink(f)
                dropped[ext] = dropped.get(ext, 0) + 1
                continue
            files += 1
            n = redact_file(f, forms)
            total += n
            changed += 1 if n else 0
    print("redact: %d credential matches redacted in %d of %d files" % (total, changed, files))
    if dropped:
        print("redact: refused to ship (not an allowlisted text file), deleted: %s" % ", ".join("%s x%d" % kv for kv in sorted(dropped.items())))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
