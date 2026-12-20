#!/usr/bin/env python3
"""tests/live/cli_matrix.py (#3459): a re-runnable driver for the published pagefeather CLI.

  run    --cases FILE --out FILE.jsonl --vantage LABEL [--only ID,...] [--version 0.7.1] [--npx-cmd CMD] [--record FILE]
  render --in A.jsonl [B.jsonl ...] --out FILE.md
  scan   --in FILE_OR_DIR... --needles-from ENVFILE...

Python 3 standard library only. Run it as `python3 -I tests/live/cli_matrix.py`.
tests/live/README.md says how to use it. tests/ci/cli_matrix_test.py proves it offline.

Safety controls (ernst threat model on #3458):
  N1  Every Cloudflare account id in a cases file is hashed and checked against the frozen lists below. No id is in
      this repository. Before the first case of an account group, the driver asks the API which accounts the group's
      token can see, and it refuses the group unless the answer is exactly the expected id.
  N2  A case that writes names a site that matches SITE_RE, and that name is in its argv. A delete runs only on a
      site that an earlier case of the same run added, or that a --record file lists. One function runs every delete.
  N7  Render reads a closed set of fields. Scan looks for staged secret values and their base64 in files.
No environment value is ever written to the out file, the logs or the rendered table."""
import argparse
import base64
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import time
import urllib.error
import urllib.request

# Frozen account hashes (sha256 of the lowercase 32-hex Cloudflare account id). The labels are for messages only.
FROZEN_ALLOWED = {
    "teststrummer": "5cfe31e3e5e6ff1e5a312bbd3847345284821c5c3d2624b411e608c65f88fce8",
    "testmackaye": "4f253fa0d5762336f46b8863a8a1f22d7acb3a4552f684150ef6c88c5dd732d8",
    "prod": "e95220a56f4320c1520f8bf0539d88efefac6112b1ae2992bb4765aae5e2ac98",
}
FROZEN_DENY = {
    "test2": "81b23e532dac0c09731c240cc48daa8a1f4653d5bf11cf4836d4a1775ed4508a",
    "conformance-free": "331efbd5feb8a7e2065f9b06aaf6b2d3b69cee928e826fe0a7dbeabaaeff8f20",
    "conformance-test": "1fc8f85017cc45455f7070c9c08e195d0cd1ad5d3b7983fe0083d7aae0238c86",
}
# The test module may replace these two names. Nothing else reads the frozen copies.
ALLOWED_HASHES = dict(FROZEN_ALLOWED)
DENY_HASHES = dict(FROZEN_DENY)

CF_API_DEFAULT = "https://api.cloudflare.com/client/v4"
SITE_RE = re.compile(r"^ls1220-[a-z0-9]{1,16}$")
ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$")
VANTAGE_RE = re.compile(r"^[A-Za-z0-9 _.:-]{1,64}$")
VERSION_RE = re.compile(r"^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$")
ACCT_RE = re.compile(r"^[0-9a-f]{32}$")
NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
VAR_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")
FAMILIES = ("site", "db", "auth", "preflight", "edge", "onboard", "upstash")
BASE_ENV = ("PATH", "HOME", "TMPDIR", "LANG")
DELETE_PAIRS = (("site", "remove"), ("edge", "teardown"), ("db", "delete"))
DELETE_FLAGS = ("--yes", "--delete-data")
ENVELOPE_KEYS = {"schema", "ok", "code", "command", "site", "result", "error"}
DASHES = ("\u2013", "\u2014")
ROW_FIELDS = ("id", "edge", "plan", "family", "verb", "command", "expect_exit", "exit", "exit_ok", "envelope_ok",
              "envelope_reason", "error_kind", "error_message", "readback", "readback_note", "vantage", "version",
              "started_utc", "duration_s", "status", "site", "not_run_reason")


class FileRefused(Exception):
    """The whole cases file is refused before any case runs."""


class CaseRefused(Exception):
    """One case is refused and recorded as a failure."""


def sha(s):
    return hashlib.sha256(s.encode()).hexdigest()


def eprint(*a):
    print(*a, file=sys.stderr)


# ---- secrets: needles and scrubbing -------------------------------------------------------------------------

def needles_for(value):
    """The value, its base64 (padded, unpadded, urlsafe). Empty values are no needle."""
    if not value:
        return []
    raw = value.encode()
    out = {value}
    for enc in (base64.b64encode, base64.urlsafe_b64encode):
        b = enc(raw).decode()
        out.add(b)
        out.add(b.rstrip("="))
    return [x for x in out if x]


def parse_env_file(path, env_name=None):
    """Return [(NAME, value)]. A bare one-line token needs env_name. Names only reach messages, never values."""
    with open(path, "r", encoding="utf-8") as f:
        text = f.read()
    if env_name is not None:
        if not NAME_RE.match(env_name):
            raise FileRefused("env_name is not a variable name")
        val = text.strip()
        return [(env_name, val)] if val else []
    pairs = []
    lines = [ln.strip() for ln in text.splitlines() if ln.strip() and not ln.strip().startswith("#")]
    for ln in lines:
        if ln.startswith("export "):
            ln = ln[7:].strip()
        m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", ln)
        if not m:
            continue
        v = m.group(2).strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
            v = v[1:-1]
        pairs.append((m.group(1), v))
    return pairs


def bare_needles(path):
    """For scan: a file with one non-comment line and no NAME= prefix is a bare token."""
    with open(path, "r", encoding="utf-8") as f:
        lines = [ln.strip() for ln in f.read().splitlines() if ln.strip() and not ln.strip().startswith("#")]
    out = []
    for ln in lines:
        if ln.startswith("export "):
            ln = ln[7:].strip()
        m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", ln)
        if m:
            v = m.group(2).strip()
            if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                v = v[1:-1]
            out.extend(needles_for(v))
        elif len(lines) == 1:
            out.extend(needles_for(ln))
    return out


class Scrubber:
    def __init__(self):
        self.needles = set()

    def add_value(self, value):
        for n in needles_for(value):
            self.needles.add(n)

    def __call__(self, text):
        if not isinstance(text, str):
            return text
        for n in sorted(self.needles, key=len, reverse=True):
            if n in text:
                text = text.replace(n, "[REDACTED]")
        return text


# ---- the cases file ------------------------------------------------------------------------------------------

def load_cases(path):
    with open(path, "r", encoding="utf-8") as f:
        doc = json.load(f)
    if not isinstance(doc, dict) or not isinstance(doc.get("cases"), list):
        raise FileRefused("cases file needs an object with a cases list")
    accounts = doc.get("accounts", {})
    if not isinstance(accounts, dict):
        raise FileRefused("accounts must be an object of label to id")
    return accounts, doc["cases"]


def check_accounts(accounts):
    for label, aid in accounts.items():
        if not isinstance(aid, str) or not ACCT_RE.match(aid):
            raise FileRefused("account %r is not a 32-hex id" % label)
        h = sha(aid)
        for dl, dh in DENY_HASHES.items():
            if h == dh:
                raise FileRefused("account %r is on the deny list (%s)" % (label, dl))
        if h not in ALLOWED_HASHES.values():
            raise FileRefused("account %r is not on the allowlist" % label)


def delete_kind(argv, verb=""):
    """True when argv or the verb field is a delete. This is the one test for 'is a delete'."""
    words = [str(a) for a in argv[1:]] if argv else []
    for a in words:
        if a in DELETE_FLAGS or a.startswith("--delete-data="):
            return True
    for first, second in DELETE_PAIRS:
        for i in range(len(words) - 1):
            if words[i] == first and words[i + 1] == second:
                return True
    v = str(verb).split()
    for first, second in DELETE_PAIRS:
        if len(v) >= 2 and v[0] == first and v[1] == second:
            return True
    return False


def validate_cases(accounts, cases):
    seen = set()
    for c in cases:
        if not isinstance(c, dict):
            raise FileRefused("a case is not an object")
        cid = c.get("id")
        if not isinstance(cid, str) or not ID_RE.match(cid):
            raise FileRefused("a case id is missing or has bad characters")
        if cid in seen:
            raise FileRefused("duplicate case id %s" % cid)
        seen.add(cid)
        if c.get("family") is not None and c["family"] not in FAMILIES:
            raise FileRefused("case %s has an unknown family" % cid)
        argv = c.get("argv")
        if not isinstance(argv, list) or not argv or not all(isinstance(a, str) for a in argv) or argv[0] != "pagefeather":
            raise FileRefused("case %s argv must be a list that starts with the word pagefeather" % cid)
        rb = c.get("readback")
        if rb is not None and (not isinstance(rb, list) or not rb or rb[0] != "pagefeather"
                               or not all(isinstance(a, str) for a in rb)):
            raise FileRefused("case %s readback must be an argv list that starts with pagefeather" % cid)
        acct = c.get("account")
        if acct is not None and acct not in accounts:
            raise FileRefused("case %s names an account that the header does not list" % cid)
        if c.get("not_run"):
            continue
        if c.get("writes") or delete_kind(argv, c.get("verb", "")):
            site = c.get("site")
            if not isinstance(site, str) or not SITE_RE.match(site):
                raise FileRefused("case %s writes or deletes and needs a site named ls1220-<1 to 16 of a-z0-9>" % cid)
            if not any(site in a for a in argv):
                raise FileRefused("case %s argv does not contain its site name" % cid)
            if acct is None:
                raise FileRefused("case %s writes and needs an account" % cid)


# ---- running one command -------------------------------------------------------------------------------------

def expand(argv, lookup):
    def rep(m):
        name = m.group(1)
        if name not in lookup:
            raise CaseRefused("unknown variable %s" % name)
        return lookup[name]
    return [VAR_RE.sub(rep, a) for a in argv]


def run_child(cmd, env, cwd, timeout):
    """The ONLY place that starts a child. A delete reaches it only through execute_delete."""
    t0 = time.time()
    try:
        p = subprocess.run(cmd, env=env, cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout)
        return p.returncode, p.stdout.decode("utf-8", "replace"), p.stderr.decode("utf-8", "replace"), time.time() - t0, None
    except subprocess.TimeoutExpired as e:
        so = (e.stdout or b"").decode("utf-8", "replace") if isinstance(e.stdout, bytes) else (e.stdout or "")
        se = (e.stderr or b"").decode("utf-8", "replace") if isinstance(e.stderr, bytes) else (e.stderr or "")
        return None, so, se, time.time() - t0, "timeout"
    except OSError as e:
        return None, "", "", time.time() - t0, "could not start: %s" % type(e).__name__


class Run:
    def __init__(self, npx_cmd, scrub, record_sites, version):
        self.npx = shlex.split(npx_cmd)
        self.scrub = scrub
        self.added = set(record_sites)
        self.captures = {}
        self.version = version

    def command(self, argv):
        return self.npx + argv[1:]

    def execute(self, argv, env, cwd, timeout):
        if delete_kind(argv):
            raise CaseRefused("a delete may run only through execute_delete")
        return run_child(self.command(argv), env, cwd, timeout)

    def execute_delete(self, case, argv, env, cwd, timeout):
        """The one function that runs any delete (SM-18, N2). The site must be one this run added or a record lists."""
        site = case.get("site")
        if not isinstance(site, str) or not SITE_RE.match(site):
            raise CaseRefused("refused: delete without an ls1220 site name")
        if not any(site in a for a in argv):
            raise CaseRefused("refused: delete argv does not contain the site name")
        if site not in self.added:
            raise CaseRefused("refused: delete of a site that no earlier case of this run added and no record lists")
        return run_child(self.command(argv), env, cwd, timeout)


def check_envelope(stdout, exit_code):
    """Return (envelope_ok, reason, parsed_or_None)."""
    try:
        o = json.loads(stdout)
    except ValueError:
        return False, "stdout is not one JSON object", None
    if not isinstance(o, dict):
        return False, "stdout is not one JSON object", None
    keys = set(o)
    if keys != ENVELOPE_KEYS:
        miss = sorted(ENVELOPE_KEYS - keys)
        extra = sorted(keys - ENVELOPE_KEYS)
        return False, "keys differ (missing %s, extra %s)" % (",".join(miss) or "none", ",".join(extra) or "none"), o
    sch = o["schema"]
    if isinstance(sch, bool) or sch != 1:
        return False, "schema is not 1", o
    if not isinstance(o["ok"], bool):
        return False, "ok is not a boolean", o
    code = o["code"]
    if isinstance(code, bool) or not isinstance(code, int):
        return False, "code is not an integer", o
    if o["ok"] is not (exit_code == 0):
        return False, "ok does not match the exit status", o
    if code != exit_code:
        return False, "code does not match the exit status", o
    err = o["error"]
    if o["ok"]:
        if err is not None:
            return False, "ok is true but error is not null", o
    else:
        if not isinstance(err, dict) or not isinstance(err.get("kind"), str) or not isinstance(err.get("message"), str):
            return False, "ok is false but error has no string kind and message", o
    return True, "", o


def dotted(obj, path):
    cur = obj
    for part in path.split("."):
        if isinstance(cur, dict) and part in cur:
            cur = cur[part]
        elif isinstance(cur, list) and part.isdigit() and int(part) < len(cur):
            cur = cur[int(part)]
        else:
            return None
    return cur


def utc_now():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def base_row(case, vantage, version):
    return {
        "id": case["id"], "edge": case.get("edge"), "plan": case.get("plan"), "family": case.get("family"),
        "verb": case.get("verb"), "command": None, "expect_exit": case.get("expect_exit", 0), "exit": None,
        "exit_ok": False, "envelope_ok": None, "envelope_reason": "", "error_kind": None, "error_message": None,
        "readback": "none", "readback_note": None, "vantage": vantage, "version": version,
        "started_utc": utc_now(), "duration_s": 0.0, "status": "fail", "site": case.get("site"), "not_run_reason": None,
    }


def want_exits(case):
    e = case.get("expect_exit", 0)
    return e if isinstance(e, list) else [e]


# ---- N1 -----------------------------------------------------------------------------------------------------

def check_group(cf_api, token, expected_id):
    """GET /accounts with the group's token; the answer must be exactly the expected id."""
    if not token:
        raise CaseRefused("refused: the account group has no CLOUDFLARE_API_TOKEN to check")
    req = urllib.request.Request(cf_api + "/accounts", headers={"Authorization": "Bearer " + token})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            body = json.loads(r.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError) as e:
        raise CaseRefused("refused: the account check failed (%s)" % type(e).__name__)
    res = body.get("result") if isinstance(body, dict) else None
    ids = [x.get("id") for x in res if isinstance(x, dict)] if isinstance(res, list) else None
    if ids is None or len(ids) != 1 or str(ids[0]).lower() != expected_id.lower():
        raise CaseRefused("refused: the token does not see exactly the expected account")


def cf_api_ok(url):
    return url == CF_API_DEFAULT or re.match(r"^http://127\.0\.0\.1:[0-9]+$", url) is not None


# ---- run ----------------------------------------------------------------------------------------------------

def child_env(case, accounts, scrub, captures_env):
    env = {}
    for k in BASE_ENV:
        if k in os.environ:
            env[k] = os.environ[k]
    for k in case.get("env_pass", []) or []:
        if not NAME_RE.match(str(k)):
            raise CaseRefused("env_pass has a bad name")
        if k in os.environ:
            env[k] = os.environ[k]
    for spec in case.get("env_files", []) or []:
        path, name = (spec, None) if isinstance(spec, str) else (spec.get("path"), spec.get("env_name"))
        if not isinstance(path, str):
            raise CaseRefused("env_files entry has no path")
        try:
            for k, v in parse_env_file(os.path.expanduser(path), name):
                env[k] = v
                scrub.add_value(v)
        except OSError:
            raise CaseRefused("env file could not be read")
    env.pop("CLOUDFLARE_ACCOUNT_ID", None)
    acct = case.get("account")
    if acct is not None:
        env["CLOUDFLARE_ACCOUNT_ID"] = accounts[acct]
    return env


def preload_needles(cases, scrub):
    """Every env value of every case is a needle before the first child starts."""
    for c in cases:
        if c.get("not_run"):
            continue
        for spec in c.get("env_files", []) or []:
            path, name = (spec, None) if isinstance(spec, str) else (spec.get("path"), spec.get("env_name"))
            try:
                for _, v in parse_env_file(os.path.expanduser(path), name):
                    scrub.add_value(v)
            except (OSError, TypeError, FileNotFoundError, FileRefused):
                pass


def write_log(logdir, cid, suffix, text):
    p = os.path.join(logdir, "%s.%s" % (cid, suffix))
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)


def run_case(case, run, accounts, cf_api, checked, vantage, logdir):
    row = base_row(case, vantage, run.version)
    scrub = run.scrub
    if case.get("not_run"):
        row["status"] = "not_run"
        row["readback"] = "not_run"
        row["not_run_reason"] = scrub(str(case["not_run"]))[:200]
        row["command"] = scrub(" ".join(case["argv"]))
        return row
    try:
        env = child_env(case, accounts, scrub, run.captures)
        lookup = dict(env)
        lookup.update(run.captures)
        argv = expand(case["argv"], lookup)
        row["command"] = scrub(" ".join(argv + (["--json"] if case.get("json", True) else [])))
        acct = case.get("account")
        if acct is not None:
            key = (acct, env.get("CLOUDFLARE_API_TOKEN", ""))
            if key not in checked:
                check_group(cf_api, key[1], accounts[acct])
                checked.add(key)
        cwd = case.get("cwd")
        timeout = case.get("timeout_s", 900)
        is_del = delete_kind(argv, case.get("verb", ""))
        full = argv + (["--json"] if case.get("json", True) else [])
        if is_del:
            rc, so, se, dur, err = run.execute_delete(case, full, env, cwd, timeout)
        else:
            rc, so, se, dur, err = run.execute(full, env, cwd, timeout)
        if case.get("writes") and not is_del and case.get("site"):
            run.added.add(case["site"])
    except CaseRefused as e:
        row["envelope_reason"] = ""
        row["error_kind"] = "refused"
        row["error_message"] = scrub(str(e))[:200]
        row["status"] = "fail"
        return row
    row["duration_s"] = round(dur, 3)
    row["exit"] = rc
    row["exit_ok"] = rc is not None and rc in want_exits(case)
    write_log(logdir, case["id"], "out", scrub(so))
    write_log(logdir, case["id"], "err", scrub(se))
    if err:
        row["envelope_ok"] = False
        row["envelope_reason"] = err
    elif case.get("json", True):
        okv, reason, obj = check_envelope(so, rc)
        row["envelope_ok"] = okv
        row["envelope_reason"] = reason
        if obj is not None and isinstance(obj.get("error"), dict):
            e = obj["error"]
            row["error_kind"] = scrub(str(e.get("kind")))[:80] if "kind" in e else None
            row["error_message"] = scrub(str(e.get("message")))[:200] if "message" in e else None
        for var, path in (case.get("capture") or {}).items():
            if obj is not None and NAME_RE.match(var):
                val = dotted(obj, path)
                if val is not None:
                    run.captures[var] = str(val)
                    scrub.add_value(str(val))
    rb = case.get("readback")
    if rb is not None:
        if row["exit_ok"]:
            try:
                rbargv = expand(rb, lookup)
                rrc, rso, rse, _, rerr = run.execute(rbargv, env, cwd, timeout)
                row["readback"] = "pass" if rrc == 0 and not rerr else "fail"
                first = (rso.splitlines() or [""])[0]
                row["readback_note"] = scrub(first)[:200]
            except CaseRefused as e:
                row["readback"] = "fail"
                row["readback_note"] = scrub(str(e))[:200]
        else:
            row["readback"] = "not_run"
    good = row["exit_ok"] and row["envelope_ok"] is not False and row["readback"] in ("pass", "none")
    row["status"] = "pass" if good else "fail"
    return row


def cmd_run(a):
    if not VANTAGE_RE.match(a.vantage):
        eprint("vantage has bad characters")
        return 2
    if not VERSION_RE.match(a.version):
        eprint("version is not a release number")
        return 2
    if not cf_api_ok(a.cf_api):
        eprint("--cf-api may only be the default or a loopback http address")
        return 2
    try:
        accounts, cases = load_cases(a.cases)
        check_accounts(accounts)
        validate_cases(accounts, cases)
    except (FileRefused, OSError, ValueError) as e:
        eprint("cases file refused: %s" % (e if isinstance(e, FileRefused) else type(e).__name__))
        return 2
    record_sites = set()
    if a.record:
        try:
            with open(a.record, "r", encoding="utf-8") as f:
                for ln in f:
                    if ln.strip():
                        r = json.loads(ln)
                        if (r.get("status") == "pass" and r.get("site") and not delete_kind(["pagefeather"] + str(r.get("verb", "")).split(), r.get("verb", ""))):
                            record_sites.add(r["site"])
        except (OSError, ValueError):
            eprint("record file could not be read")
            return 2
    only = set(a.only.split(",")) if a.only else None
    if only is not None:
        unknown = only - {c["id"] for c in cases}
        if unknown:
            eprint("--only names an id that is not in the file")
            return 2
    npx = a.npx_cmd or ("npx -y pagefeather@%s" % a.version)
    scrub = Scrubber()
    preload_needles(cases, scrub)
    run = Run(npx, scrub, record_sites, a.version)
    logdir = a.out + ".logs"
    os.makedirs(logdir, mode=0o700, exist_ok=True)
    os.chmod(logdir, 0o700)
    checked = set()
    failed = 0
    fd = os.open(a.out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        for c in cases:
            if only is not None and c["id"] not in only:
                continue
            row = run_case(c, run, accounts, a.cf_api, checked, a.vantage, logdir)
            out.write(json.dumps(row, sort_keys=True) + "\n")
            out.flush()
            print("%-6s %s" % (row["status"], row["id"]))
            if row["status"] == "fail":
                failed += 1
    print("%d failed" % failed)
    return 1 if failed else 0


# ---- render (N7) --------------------------------------------------------------------------------------------

def cell(v):
    if v is None:
        return "-"
    if isinstance(v, bool):
        return "true" if v else "false"
    s = str(v)
    for d in DASHES:
        s = s.replace(d, "--")
    return s.replace("|", "/").replace("\n", " ").replace("\r", " ")


def cmd_render(a):
    rows = []
    for p in a.inputs:
        try:
            with open(p, "r", encoding="utf-8") as f:
                for ln in f:
                    if ln.strip():
                        rows.append(json.loads(ln))
        except (OSError, ValueError):
            eprint("could not read %s" % os.path.basename(p))
            return 2
    ran = [r for r in rows if r.get("status") != "not_run"]
    skipped = [r for r in rows if r.get("status") == "not_run"]
    lines = ["# CLI matrix", "", "| Id | Edge | Plan | Command | Expected exit | Exit | Envelope ok | Read-back | Vantage | Status |",
             "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    for r in ran:
        ee = r.get("expect_exit")
        ee = ",".join(str(x) for x in ee) if isinstance(ee, list) else ee
        env = r.get("envelope_ok")
        lines.append("| " + " | ".join([
            cell(r.get("id")), cell(r.get("edge")), cell(r.get("plan")), "`%s`" % cell(r.get("command")),
            cell(ee), cell(r.get("exit")), "n/a" if env is None else cell(env),
            cell(r.get("readback") if r.get("readback") in ("pass", "fail", "none", "not_run") else None),
            cell(r.get("vantage")), cell(r.get("status") if r.get("status") in ("pass", "fail") else None)]) + " |")
    lines += ["", "## Not run", "", "| Id | Edge | Plan | Verb | Reason |", "| --- | --- | --- | --- | --- |"]
    for r in skipped:
        lines.append("| " + " | ".join([cell(r.get("id")), cell(r.get("edge")), cell(r.get("plan")), cell(r.get("verb")),
                                        cell(r.get("not_run_reason"))]) + " |")
    text = "\n".join(lines) + "\n"
    with open(a.out, "w", encoding="utf-8") as f:
        f.write(text)
    return 0


# ---- scan (N7) ----------------------------------------------------------------------------------------------

def cmd_scan(a):
    needles = []
    for p in a.needles_from:
        try:
            needles.extend(bare_needles(p))
        except OSError:
            eprint("could not read a needles file")
            return 2
    needles = sorted({n for n in needles if n})
    if not needles:
        eprint("no needle found in the needles files; a scan with no needle proves nothing")
        return 2
    files = []
    for p in a.inputs:
        if os.path.isdir(p):
            for root, _, names in os.walk(p):
                files += [os.path.join(root, n) for n in sorted(names)]
        else:
            files.append(p)
    hit = 0
    for p in files:
        try:
            with open(p, "rb") as f:
                data = f.read()
        except OSError:
            eprint("could not read %s" % p)
            return 2
        for i, n in enumerate(needles):
            if n.encode() in data:
                print("FOUND needle %d of %d in %s" % (i, len(needles), p))
                hit += 1
    print("scanned %d file(s) with %d needle(s); %d hit(s)" % (len(files), len(needles), hit))
    return 1 if hit else 0


def main(argv=None):
    ap = argparse.ArgumentParser(prog="cli_matrix.py")
    sub = ap.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run")
    r.add_argument("--cases", required=True)
    r.add_argument("--out", required=True)
    r.add_argument("--vantage", required=True)
    r.add_argument("--only")
    r.add_argument("--version", default="0.7.1")
    r.add_argument("--npx-cmd", dest="npx_cmd")
    r.add_argument("--record")
    r.add_argument("--cf-api", dest="cf_api", default=CF_API_DEFAULT)
    d = sub.add_parser("render")
    d.add_argument("--in", dest="inputs", nargs="+", required=True)
    d.add_argument("--out", required=True)
    s = sub.add_parser("scan")
    s.add_argument("--in", dest="inputs", nargs="+", required=True)
    s.add_argument("--needles-from", dest="needles_from", nargs="+", required=True)
    a = ap.parse_args(argv)
    return {"run": cmd_run, "render": cmd_render, "scan": cmd_scan}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
