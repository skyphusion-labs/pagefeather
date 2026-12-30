#!/usr/bin/env python3
"""The pre-push and pre-tar scan for conformance outputs (#1630, TM-WC1202 T14). Exit non-zero means DO NOT SHIP.

  scan.py check  [--values-file F] <dir>...         control first, then scan. 0 clean, 1 finding, 3 control failed.
  scan.py scan   [--values-file F] <dir>...         scan only
  scan.py control                                            the positive control alone
  scan.py vet    [--env NAME,...] [--env-file F]... [--lines-file F]...   the early check of #5200: exit 2 and the NAME when a secret holds a
                 character outside A-Za-z0-9_.- ; it writes nothing. `gather` checks the same, after it wrote the values file
  scan.py gather --out F [--need NAME,...] [--env NAME,...] [--env-file F]... [--lines-file F]...   build a values file (mode 600);
                 a --need variable that is unset or empty is a STOP (exit 2): a run with no creds would ship with the scan "clean"

A finding is one of: a file that is not an allowlisted text file (.log .json .txt); a known secret value in any of
its encodings (redact.encodings); a credential shape that redact.py would still change; or an escape that is left after
redact.DEPTH passes of the decode (`escape-too-deep`). The value and shape findings are also searched in a decoded
copy of each file, with the same function as the masks of redact.py (#5097). Limit: a key in one string and its value,
starting with a quote, in the next string is not seen. A repeats-<arm>.json or
summary-<arm>.json file holds test names in the escaped form of failure_rows.encode_name, so each of its names is also
decoded and searched in the same two ways (#4770, #5097); a file whose names cannot all be decoded is a finding too.
A report-<arm>.json with a JSON string that cannot be decoded is a finding too (#5097). The report names the file
and the class, never a value. Limit of the decode of the names: a key in one part of a name (the parts are joined by
" > ") with its value in the next part is not seen by the shape rules. A scan that found nothing proves nothing until its control has FOUND a planted canary
of every class in the same run: `check` runs that control first and exits 3 if any canary is missed, or if the clean
file is flagged. gather masks the values of secret-named keys (PASS, SECRET, TOKEN, KEY, PW) of env files, plus every
line of a lines file, plus named env vars; a secret-named value shorter than 6 characters stops it (exit 2).
"""
import json
import os
import re
import secrets
import shutil
import sys
import tempfile

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import redact

SECRET_NAME = re.compile(r"(?i)pass|secret|token|key|pw")
SKIP_NAME = re.compile(r"(?i)account_id")
PLAIN = re.compile(r"[A-Za-z0-9_.-]+")  # #5200: every written form of such a value is the value itself or one that redact.py makes
REPEATS_FILE = re.compile(r"repeats-.*\.json\Z", re.DOTALL)
SUMMARY_FILE = re.compile(r"summary-.*\.json\Z", re.DOTALL)


def _failure_rows():
    """tests/ci/failure_rows, or None where only the files of this directory were copied. Here, not at the top: only a repeats file needs it."""
    sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "ci"))
    try:
        import failure_rows
        return failure_rows
    except ImportError:
        return None
    finally:
        sys.path.pop(0)


def decoded_names(text, key="names"):
    """The plain test names of a repeats file (key "names") or a summary file (key "failures"), or None when the file or one of its names cannot be read. Never a partial list."""
    rows = _failure_rows()
    if rows is None:
        return None
    try:
        names = [e["name"] for e in json.loads(text)[key]]
        if not all(rows.valid_name(n) for n in names):
            return None
        return [rows.decode_name(n) for n in names]
    except (ValueError, KeyError, TypeError, RecursionError):
        return None


def scan_file(path, forms, patterns=True):
    """Returns a sorted list of finding classes for one file ([] = clean)."""
    out = []
    if not redact.allowed(path):
        return ["not-allowlisted"]
    text = open(path, "rb").read().decode("utf-8", "surrogateescape")
    texts, parts = [text], [text]
    values, shapes, deep = redact.decoded_spans(text, forms, patterns)   # #5097: the decoded readings, of every file
    if deep:
        out.append("escape-too-deep")
    base = os.path.basename(path)
    if redact.REPORT_NAME.match(base):
        if None in redact.decoded_literals(text):
            out.append("name-not-decoded")
    elif REPEATS_FILE.match(base) or SUMMARY_FILE.match(base):
        names = decoded_names(text, "names" if REPEATS_FILE.match(base) else "failures")
        if names is None:
            out.append("name-not-decoded")
        else:
            texts += names
            # the patterns read each part of a name alone, as redact.py reads the report: one title on each line. A value can hold " > ", so the
            # known values are searched in the whole name.
            parts += [part for name in names for part in name.split(" > ")]
    if forms and (values or any(redact.mask_values(t, forms)[1] for t in texts)):
        out.append("known-value")
    if patterns and (shapes or any(redact.redact_text(t)[1] for t in parts)):
        out.append("credential-shape")
    return out


def scan_tree(dirs, forms, patterns=True):
    """{relative path: [classes]} for every file with a finding. A symlink (to a file OR a directory), a FIFO, a socket and a
    device are findings."""
    found = {}
    for d in dirs:
        for root, ds, ns in os.walk(d):
            for n in ns + [x for x in ds if os.path.islink(os.path.join(root, x))]:
                p = os.path.join(root, n)
                rel = os.path.relpath(p, d)
                if os.path.islink(p):
                    found[rel] = ["symlink"]
                elif not os.path.isfile(p):
                    found[rel] = ["not-a-regular-file"]
                else:
                    c = scan_file(p, forms, patterns)
                    if c:
                        found[rel] = c
    return found


def control():
    """Plant one canary per class in a temp dir; every one must be found, the clean file must not, and enforce+redact
    must leave a tree the scan calls clean. Returns a list of failures (empty = the control fired correctly)."""
    fails = []
    base = tempfile.mkdtemp(prefix="scan-control-")
    try:
        v = 'Cn"ry/p+w=%s' % secrets.token_hex(6)
        vf = os.path.join(base, "vals")
        open(vf, "w").write(v + "\n")
        forms = redact.all_forms([v])
        d = os.path.join(base, "tree")
        os.mkdir(d)
        import base64, urllib.parse
        plant = {
            "value-raw.log": "noise %s noise\n" % v,
            "value-urlenc.log": "noise %s noise\n" % urllib.parse.quote(v, safe=""),
            "value-json.json": '{"x": "%s"}\n' % json.dumps(v)[1:-1],
            "value-b64.txt": "noise %s noise\n" % base64.b64encode(v.encode()).decode(),
            "value-basic-b64.log": "noise %s noise\n" % base64.b64encode(("admin:" + v).encode()).decode(),
            "value-basic-b64-user7.log": "noise %s noise\n" % base64.b64encode(("shopmgr:" + v).encode()).decode(),
            "value-basic-b64-user6.log": "noise %s noise\n" % base64.b64encode(("user12:" + v).encode()).decode(),
            "shape-config-echo.log": "{ password: 'Zz9PlantedPw1' }\n",  # gitleaks:allow (a planted fake)
            "shape-query.log": "GET /x?consumer_key=ck_PlantedKey12&consumer_secret=cs_PlantedSec12\n",  # gitleaks:allow (a planted fake)
            "shape-basic.log": "Authorization: Basic cGxhbnRlZDpjYW5hcnk=\n",
            "shape-cookie.log": "cookie: wordpress_logged_in_27e2304b6d8f4e1f9d0a1b2c3d4e5f60=admin%7C1%7CPLANT%7Chm\n",
            "shape-url.log": "https://admin:PlantedPw99@host/x\n",
            "shape-nonce-query.log": "GET /wp-admin/post.php?action=trash&_wpnonce=1a2b3c4d5e\n",
            "shape-nonce-input.log": '<input name="_wpnonce" value="aabbccddee">\n',
            "shape-nonce-script.log": 'var wpApiSettings = {"nonce":"aabbccddee"};\n',
            "shape-nonce-ajax.log": 'action=save&_ajax_nonce=aabbccddee\n',
            "shape-nonce-security.log": 'action=save&security=aabbccddee\n',
            "shape-nonce-suffix.log": 'GET /?x=1&_wpnonce_custom=aabbccddee\n',
            "shape-nonce-encoded.log": 'data=_wpnonce%3Daabbccddee%26foo%3D1\n',
            "shape-nonce-redirect.log": 'redirect_to=%2Fwp-admin%2F%3F_wpnonce%3Daabbccddee\n',
            "shape-nonce-encoded-ampersand.log": 'r=a%26_wpnonce%3Daabbccddee%26next%3D1\n',
            "shape-nonce-prefixed.log": 'wc_ajax_nonce=aabbccddee&closedpostboxesnonce=1122334455\n',
            "shape-nonce-woocommerce-input.log": '<input name="woocommerce-cart-nonce" value="aabbccddee">\n',
            "shape-nonce-header.log": 'request headers: {"X-WP-Nonce": "5e4d3c2b1a"}\n',
        }
        for n, t in plant.items():
            open(os.path.join(d, n), "w").write(t)
        open(os.path.join(d, "rows-canary.jsonl"), "w").write('{"slug": "x", "note": "%s"}\n' % v)   # S2H3: a planted secret in a rows file
        open(os.path.join(d, "other.jsonl"), "w").write('{"slug": "x"}\n')                         # S2H3: any other .jsonl is not allowlisted
        open(os.path.join(d, "trace.zip"), "wb").write(b"PK\x03\x04" + b"\0" * 16)
        open(os.path.join(d, "binary.json"), "wb").write(b"\0\0{}")
        open(os.path.join(d, "clean.log"), "w").write("GET /wp-json/ 200 in 123 ms; Cookie check passes\n")
        # #5097: the decoded readings of a file, whatever its name (one level and two). redact.py --enforce masks the value and the shape, so
        # those stay for that step.
        escaped = "".join("\\u%04x" % ord(c) for c in v)
        written = "Cn\\Qa\\xq#" + secrets.token_hex(4)
        quotes = "Cn'Q\"l#" + secrets.token_hex(4)
        forms = redact.all_forms([v, written, quotes])
        open(vf, "a").write(written + "\n" + quotes + "\n")
        for n, t in (("results-value.json", '[{"title": "%s"}]' % escaped),
                     ("results-shape.json", '[{"title": "sends password: \\u001b[31mPlantedPw1"}]'),   # gitleaks:allow (a planted fake)
                     ("nested-value.log", json.dumps({"stdout": '{"title": "%s"}' % escaped})),
                     ("nested-shape.log", json.dumps({"stdout": json.dumps({"title": "sends password: \x1b[31mPlantedPw1"})})),   # gitleaks:allow (a planted fake)
                     ("deep-escape.log", "\\" + "u005c" * 5 + "u0041"),
                     ("written-value.log", json.dumps({"stdout": json.dumps({"title": written})})),
                     ("path-shape.log", json.dumps({"stdout": json.dumps({"title": "C:\\dir\\token=\tPlantedPw1"})})),   # gitleaks:allow (a planted fake)
                     ("nonce-shape.log", json.dumps({"t": "App\\nonce\n= PlantedPw1"})),   # gitleaks:allow (a planted fake)
                     ("name-shape.log", json.dumps({"t": 'x\\name="nonce" value="PlantedPw1"'})),   # gitleaks:allow (a planted fake)
                     ("literal-value.log", "value = '%s'\n" % repr(quotes)[1:-1]),
                     ("report-bad.json", '{"title": "a \\q"}'), ("report-clean.json", '{"title": "saves a \\"post\\""}')):
            open(os.path.join(d, n), "w").write(t)
        # #4770: the decoded names of a repeats or summary file. Without failure_rows there is nothing to prove: every repeats file is then a finding.
        rows, names = _failure_rows(), {}
        if rows is not None:
            for n, raw in (("repeats-value.json", "a > rejects " + v), ("repeats-shape.json", "a > sends password: \x1b[31mPlantedPw1"),   # gitleaks:allow (a planted fake)
                           ("repeats-clean.json", "a > saves a post")):
                names[n] = rows.encode_name(raw)
            names["repeats-bad.json"] = "a \\q"
            names.update({n.replace("repeats-", "summary-"): name for n, name in names.items()})
            for n, name in names.items():
                open(os.path.join(d, n), "w").write(json.dumps({"names" if n.startswith("repeats-") else "failures": [{"name": name}]}))
        planted = [n for n in names if not n.endswith("-clean.json")]
        found = scan_tree([d], forms)
        if "escape-too-deep" not in found.pop("deep-escape.log", []):
            fails.append("control: deep-escape.log was not refused as escape-too-deep")
        os.remove(os.path.join(d, "deep-escape.log"))   # redact.py cannot make it clean
        for n in [k for k in planted if k.endswith("-bad.json")] + ["report-bad.json"]:
            if "name-not-decoded" not in found.get(n, []):
                fails.append("control: %s was not refused as name-not-decoded" % n)
        for n in ("repeats-clean.json", "summary-clean.json", "report-clean.json"):
            if n in found:
                fails.append("control: the clean %s was flagged" % n)
        for n in list(plant) + ["trace.zip", "binary.json", "rows-canary.jsonl", "other.jsonl"]:
            if n not in found:
                fails.append("control: planted %s was NOT found" % n)
        if "clean.log" in found:
            fails.append("control: the clean file was flagged")
        if "known-value" not in found.get("rows-canary.jsonl", []):
            fails.append("control: the planted secret in a rows file was not found as a known value")
        if found.get("other.jsonl") != ["not-allowlisted"]:
            fails.append("control: another .jsonl was not refused as not-allowlisted")
        # the value layer must find the value canaries with every shape pattern OFF (it is not the patterns doing it)
        vonly = scan_tree([d], forms, patterns=False)
        for n in [k for k in plant if k.startswith("value-")]:
            if "known-value" not in vonly.get(n, []):
                fails.append("control: the value layer alone missed %s" % n)
        for n in [k for k in planted if k.endswith("-value.json")] + ["results-value.json", "nested-value.log", "written-value.log", "literal-value.log"]:
            if "known-value" not in vonly.get(n, []):
                fails.append("control: the value layer alone missed %s" % n)
        # the shape layer must find the shape canaries with no values loaded
        sonly = scan_tree([d], (), patterns=True)
        for n in [k for k in plant if k.startswith("shape-")]:
            if "credential-shape" not in sonly.get(n, []):
                fails.append("control: the shape layer alone missed %s" % n)
        for n in [k for k in planted if k.endswith("-shape.json")] + ["results-shape.json", "nested-shape.log", "path-shape.log", "nonce-shape.log", "name-shape.log"]:
            if "credential-shape" not in sonly.get(n, []):
                fails.append("control: the shape layer alone missed %s" % n)
        for n in planted + ["report-bad.json"]:   # redact.py does not mask an escaped name (repeats.py and summary_box.py do that before this scan)
            os.remove(os.path.join(d, n))
        # enforce + redact, then the scan must be clean and the allowlist must have removed the binaries
        rc = redact.main(["--values-file", vf, "--enforce", d])
        if rc != 0:
            fails.append("control: redact --enforce exited %s" % rc)
        left = scan_tree([d], forms)
        if left:
            fails.append("control: after redact --enforce the scan still finds %s" % sorted(left))
        if os.path.exists(os.path.join(d, "other.jsonl")):
            fails.append("control: another .jsonl survived --enforce")
        if os.path.exists(os.path.join(d, "trace.zip")) or os.path.exists(os.path.join(d, "binary.json")):
            fails.append("control: a binary file survived --enforce")
    finally:
        shutil.rmtree(base, ignore_errors=True)
    return fails


def file_lines(path):
    """#5200: the lines of a file as bash cuts them: at \n only. A byte that is not UTF-8 stays as it is."""
    with open(path, encoding="utf-8", errors="surrogateescape", newline="") as fh:
        return fh.read().split("\n")


def collect(env_names, env_files, lines_files):
    """[(name, value)] of every known secret value, or None after a STOP line."""
    named = []
    for n in env_names:
        v = os.environ.get(n, "")
        if v:
            named.append((n, v))
    for f in env_files:
        if not os.path.exists(f):
            continue
        for line in file_lines(f):
            line = line.strip(" \t")
            if line.startswith("export "):
                line = line[7:]
            if "=" not in line:
                continue
            k, v = line.split("=", 1)
            v = v.strip(" \t").strip("'\"")
            if v and SECRET_NAME.search(k) and not SKIP_NAME.search(k):
                if len(v) < redact.MIN_VALUE:
                    print("scan: STOP: a secret-named value (%s) is shorter than %d characters" % (k, redact.MIN_VALUE), file=sys.stderr)
                    return None
                named.append((k, v))
    for f in lines_files:
        if os.path.exists(f):
            for number, line in enumerate(file_lines(f), 1):
                if line:
                    if len(line) < redact.MIN_VALUE:
                        print("scan: STOP: a value in %s is shorter than %d characters" % (os.path.basename(f), redact.MIN_VALUE), file=sys.stderr)
                        return None
                    named.append(("line %d of %s" % (number, os.path.basename(f)), line))
    return named


def unplain(named):
    """#5200: one STOP line for each name whose value holds a character outside PLAIN: never the value, its length or the character."""
    bad = list(dict.fromkeys(n for n, v in named if not PLAIN.fullmatch(v)))
    for n in bad:
        print("scan: STOP: %s has another character: make a new password with only A-Za-z0-9_-." % n, file=sys.stderr)
    return bool(bad)


def vet(env_names, env_files, lines_files):
    """#5200: the early check of the values that gather reads later. Writes no file."""
    named = collect(env_names, env_files, lines_files)
    return 2 if named is None or unplain(named) else 0


def gather(out, env_names, env_files, lines_files, need=()):
    named = collect(env_names, env_files, lines_files)
    if named is None:
        return 2
    vals = [v for _name, v in named]
    missing = [n for n in need if not os.environ.get(n)]
    if missing:
        print("scan: STOP: the job must hold %s and does not: the scan would run with nothing to find" % ",".join(missing), file=sys.stderr)
        return 2
    fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8", errors="surrogateescape", newline="\n") as fh:
        for v in sorted(set(vals)):
            fh.write(v + "\n")
    if unplain(named):  # after the write: a caller that goes on still masks the value
        return 2
    print("scan: %d value(s) gathered" % len(set(vals)))
    return 0


def main(argv):
    if not argv:
        print(__doc__, file=sys.stderr)
        return 2
    cmd, rest = argv[0], argv[1:]
    opts = {"--values-file": None, "--out": None, "--env": "", "--need": ""}
    lists = {"--env-file": [], "--lines-file": []}
    dirs, it = [], iter(rest)
    for a in it:
        if a in opts:
            opts[a] = next(it, None)
        elif a in lists:
            lists[a].append(next(it, None))
        else:
            dirs.append(a)
    if cmd == "vet":
        return vet([x for x in opts["--env"].split(",") if x], lists["--env-file"], lists["--lines-file"])
    if cmd == "gather":
        if not opts["--out"]:
            return 2
        return gather(opts["--out"], [x for x in opts["--env"].split(",") if x], lists["--env-file"], lists["--lines-file"], [x for x in opts["--need"].split(",") if x])
    if cmd not in ("check", "scan", "control"):
        print("scan: unknown command %s" % cmd, file=sys.stderr)
        return 2
    if cmd in ("check", "control"):
        fails = control()
        for f in fails:
            print("scan: " + f, file=sys.stderr)
        if fails:
            print("scan: CONTROL FAILED: the scan cannot be trusted; nothing ships", file=sys.stderr)
            return 3
        print("scan: control ok (every planted canary class was found, the clean file was not)")
        if cmd == "control":
            return 0
    forms = ()
    if opts["--values-file"]:
        try:
            forms = redact.all_forms(redact.load_values(opts["--values-file"]))
        except (OSError, ValueError) as e:
            print("scan: STOP: %s" % e, file=sys.stderr)
            return 2
    if not dirs:
        return 2
    for d in dirs:
        if not os.path.isdir(d):
            print("scan: STOP: not a directory: %s" % d, file=sys.stderr)
            return 2
    found = scan_tree(dirs, forms)
    for rel, cls in sorted(found.items()):
        print("scan: FINDING %s: %s" % (rel, ",".join(cls)), file=sys.stderr)
    n = sum(len(fs) for _r, _d, fs in (w for d in dirs for w in os.walk(d)))
    print("scan: %d file(s) scanned, %d with a finding, %d value form(s) loaded" % (n, len(found), len(forms)))
    return 1 if found else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
