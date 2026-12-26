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
Without --enforce a binary file (a NUL in its first 8 KiB, or a zip/png/webm/jpeg/gz) is left untouched: a trace.zip cannot be
redacted without rewriting it, so traces stay on the laptop (docs/engineering/conformance.md). Prints one summary line.
Exit 0, or 2 when a path is missing or a value file is unreadable (a collect step must STOP).
"""
import base64
import json
import os
import re
import sys
import urllib.parse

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
BINARY_EXT = (".zip", ".png", ".webm", ".jpg", ".jpeg", ".gz", ".tgz")
ALLOW_EXT = (".log", ".json", ".txt")
# RULING S2H3: the ONE .jsonl that may leave the box is the harness rows file, by its exact name (rows-<slug>.jsonl, rows-<site>.jsonl).
# Any other .jsonl is not allowlisted. The file is still text and is still read by the value and shape layers (and by scan.py).
ROWS_NAME = re.compile(r"rows-[A-Za-z0-9][A-Za-z0-9._-]*\.jsonl")
MIN_VALUE = 6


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


def secret_spans(s):
    """(start, end) of each part of s that redact_text hides, as places in s itself. s must hold no NUL character. For a caller that joins these
    with the spans of another mask, so that neither mask reads a text the other one has cut (tests/ci/failure_text.py)."""
    def nul(n):
        return "\0" * n
    # The second read is the key, nonce and cookie-header shapes on s as it is, with no earlier stage in front of them. Spans may overlap.
    return [m.span() for out in (redact_text(s, nul)[0], _mask_shapes(s, nul)[0]) for m in re.finditer("\0+", out)]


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
    """Every form of one secret value the job may print: raw, URL-encoded, JSON-escaped, base64 (T14)."""
    forms = {v, urllib.parse.quote(v, safe=""), urllib.parse.quote_plus(v), json.dumps(v)[1:-1],
             json.dumps(v, ensure_ascii=False)[1:-1]}
    forms |= b64_alignments(v)
    return sorted((f for f in forms if len(f) >= MIN_VALUE), key=len, reverse=True)


def load_values(path):
    """One value per line. A value shorter than MIN_VALUE is refused (ValueError): it would mask by accident or not at all."""
    vals = []
    with open(path, encoding="utf-8", errors="surrogateescape") as source:
        lines = source.read().splitlines()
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
    out, n = mask_values(text, forms)   # by value first: a known secret inside a pattern match is gone before the shapes run
    out, k = redact_text(out)
    n += k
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
