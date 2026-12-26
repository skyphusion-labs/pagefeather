#!/usr/bin/env python3
"""The patterns and redact_text of redact.py as they were at d473b741, before #3375. Frozen: redact_bounds_test.py compares the masks of
redact.py with these, so that no value they masked is left unmasked. Nothing else reads this file. Do not change it."""
import re


URL = re.compile(r"(\b[A-Za-z][A-Za-z0-9+.-]*://)([^/\s:@\"'<>]+):(?!\*\*\*@)([^@\s\"'<>/]+)@")
# pf#3361: a curl or wget line whose user flag carries a user and password (short or long flag, space, = or quote), and the same pair before an @host with no scheme. Only the password goes.
_CURL_HEAD = r"(?i)(\b(?:curl|wget)\b[^\n]{0,200}?\s(?:-[A-Za-z]*u|--user|--http-user|--ftp-user)(?:\s+|=)?"   # {0,200}: a bound, so a long line with no flag cannot cost quadratic time (pf#3375)
# a QUOTED pair (a plain quote, or a JSON-escaped one): the opening quote is kept in group 2 and 3, and the password runs to the SAME closing quote, so a space or the other quote inside it goes too (ernst #3373 B1, B2)
CURL_UQ = re.compile(_CURL_HEAD + r"(\\?)([\"'])[^\s:\"'\\]*:)(?!\*\*\*)((?:(?!\2\3)[^\n]){1,256})(?=\2\3)")   # the closing quote MUST exist (ernst #3373 B4): without it the mask would run to the line end and break the JSON around it
CURL_U = re.compile(_CURL_HEAD + r"(?:\\?[\"'])?[^\s:\"'\\]*:)(?!\*\*\*)([^\s\"'\\]{1,256})")
# user:pw@host with no scheme: the host must look like one (a dotted name, localhost, or a bracket), so a label like p:<hook>@<priority> is not a password (ernst #3373 B3)
BARE_USERINFO = re.compile(r"(?<![\w/.:@%-])([A-Za-z0-9._~%-]+:)(?!\*\*\*@)([^\s@:/\"'<>]{1,256})@(?=(?:[A-Za-z0-9-]+\.[A-Za-z0-9.-]+|localhost\b|\[))")
# The white space around the optional quote is one run, or a run, a quote and a run: two open runs side by side cost the square of a long one.
AUTH = re.compile(r"(?i)(authorization[\"']?\s*[:=]\s*(?:[\"']\s*)?(?:basic|bearer)\s+)([A-Za-z0-9+/=._~-]{4,})")
COOKIE_NAMED = re.compile(r"(\bwordpress_[a-z_]*?_?[0-9a-f]{16,}=)(?!\*\*\*)([^;\s\"'<>,\\]+)")
COOKIE_SETTINGS = re.compile(r"(\bwp-settings(?:-time)?-\d+=)(?!\*\*\*)([^;\s\"'<>,\\]+)")
COOKIE_HDR = re.compile(r"(?i)(\b(?:set-)?cookie[\"']?\s*[:=]\s*[\"']?)([^\"'\r\n]{4,})")
COOKIE_PAIR = re.compile(r"([A-Za-z0-9_.%-]+=)(?!\*\*\*)([^;\s\"'<>,\\]+)")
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
_SECRET_END = re.compile("[" + _END + "]")
_VALUE = r"(?=[^" + _END + r"]{3})"
# `=>***` that is already masked, and nothing more: `>***` with more text behind it is a value.
_DONE = r"(?!\*\*\*|>\*\*\*(?![^" + _END + r"]))"
# The name is one whole run of name characters that holds a key word: the lookbehind gives one start per run and the lookahead reads the run once.
# So the cost is linear in the line. A pattern with an open prefix and suffix around the key word costs the cube of a long run of key words (#4176).
# What stands before the run is kept either way, so no value is masked less.
_KEY = r"(?<![\w.-])(?=[\w.-]*(?:" + SECRET_KEYS + r"))[\w.-]+" + _Q
SECRET_KV = re.compile(r"(?i)(" + _KEY + r"\s*[:=]\s*" + _Q + r")" + _DONE + _VALUE)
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


def _mask_shapes(s, mask):
    """(text, count) with the values of the key, nonce and cookie-header shapes masked. All shapes read the SAME text, so the value one shape
    takes can never hide the key another shape needs (`password => nonce: v`)."""
    spans = _spans(s, SECRET_KV, _SECRET_END) + _spans(s, SECRET_ARROW, _SECRET_END) + _spans(s, WP_NONCE, _NONCE_END) + _spans(s, NONCE_ARROW, _NONCE_END)
    # every name=value pair of a Cookie or Set-Cookie header loses its value; the names stay, so the shape is readable
    for h in COOKIE_HDR.finditer(s):
        spans += [q.span(2) for q in COOKIE_PAIR.finditer(s, h.start(2), h.end(2))]
    merged = []
    for a, b in sorted(spans):
        if merged and a < merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], b)
        else:
            merged.append([a, b])
    out, end = [], 0
    for a, b in merged:
        out += [s[end:a], mask(b - a)]
        end = b
    out.append(s[end:])
    return "".join(out), len(merged)


def redact_text(s, mask=_stars):
    """Returns (text, count). Only the secret part changes; a clean text comes back identical. mask(n) is what stands for n secret characters."""
    def hide(m):
        a, b = m.span(m.re.groups)   # the LAST group of each pattern below is the secret
        return m.string[m.start():a] + mask(b - a) + m.string[b:m.end()]

    s, a = URL.subn(hide, s)
    s, h = CURL_UQ.subn(hide, s)
    s, h2 = CURL_U.subn(hide, s)
    h += h2
    s, i = BARE_USERINFO.subn(hide, s)
    s, b = AUTH.subn(hide, s)
    s, c = COOKIE_NAMED.subn(hide, s)
    s, d = COOKIE_SETTINGS.subn(hide, s)
    s, f = _mask_shapes(s, mask)
    # A second time on the masked text: a nonce input reaches its value over a bounded distance, and a mask before it makes that distance shorter.
    g = 0
    if f:
        s, g = _mask_shapes(s, mask)
    return s, a + b + c + d + f + g + h + i
