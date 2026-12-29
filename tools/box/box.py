#!/usr/bin/env python3
"""A throwaway Vultr box for a heavy job, with a one-shot creds handoff (#1327). Stdlib only.

  box.py create  <run> <job-script> [--creds | --creds-late --untrusted <file> [--prep <file>] [--creds2]]
                                                make the firewall (one sentinel rule: no inbound), then the box.
                                                --creds-late: <untrusted> runs FIRST as a non-root user with no creds; <job-script>
                                                runs as root only after build-done and the creds (see build_userdata).
                                                A run name that already has an ids.json is refused.
                                                A refused instance create is named by a fixed word, never by the Vultr text. A 400 or 429 is retried once, after a
                                                pause, only when the instance list reads 200 and shows no instance with the label (see docs in README.md, #4058).
                                                PRE-BOX GATE (#2571): a job script that holds the line `# BOX_PREBOX: required` (the mr1214 latency job) is created
                                                only when `prebox-ok` in the run's state dir was written by `prebox.py` for the SAME run, the SAME PF_SHA (the
                                                `PF_SHA=` line of --prep) and the SAME CONFIGS (the `CONFIGS=` line of the job), under 30 minutes ago. Otherwise create
                                                refuses, before any call, and names why. `--no-prebox "<reason>"` bypasses it: loud on stderr and appended to
                                                `prebox-bypass.log` in the state dir, never silent. The marker is a guard against forgetting, not a security boundary.
  box.py release <run> <creds-file>             put the creds at the box's ONE presigned GET, wait for its read marker,
                                                delete them (always, even on Ctrl-C), read back 404 (a HEAD that still finds
                                                them FAILS). A --creds-late run is REFUSED unless build-done reads 200 and
                                                FAILED and done read 404.
                                                OPEN ROUND (#4771): `create` and `release` of a CONFORMANCE run (roundgate.py says which) are
                                                refused while the round lock is held or cannot be read (ROUND_READ_TOKEN). `--despite-open-round "<reason>"` goes on past a held lock, `--despite-unreadable-lock "<reason>"` past an unreadable one:
                                                printed and appended to `round-guard-bypass.log` in the state dir. Other runs read nothing.
  box.py release2 <run> <creds2-file>           (--creds2 runs) the SECOND one-shot release, at the step the job chooses: the delete token for the remove.
                                                REFUSED, nothing put, unless build-done, creds-read and wants-creds2 read 200 and creds2-read, FAILED and done
                                                read 404, the instance (ids.json) reads active and running in the Vultr API, and destroy has not run. It puts at
                                                the creds2 key only, stops waiting the moment FAILED or done appears, deletes in a finally, and passes only on
                                                creds2-read 200 AND a HEAD 404 after. Run it by hand, once wants-creds2 reads 200 (TM-FR1208-BOX 15).
  box.py status  <run>                          the box's markers in R2 (started, build-done, creds-read, wants-creds2, creds2-read, done, FAILED), then ONE line
                                                `progress ...` from progress.json (the job puts it every 60 s: state, cfg, cell, elapsed, requests, 5xx, aborts,
                                                client errors, age, a stop reason). A missing or unreadable object prints `progress none` or `progress unreadable`;
                                                a lead's watcher stops on `state=stopped`, `state=cell-stopped` or a `stop=` field (#2571).
  box.py wait    <run> [--timeout S] [--interval S]
                                                poll the `done` and `FAILED` markers (only those two, read exactly as `status` reads them: a marker is there only
                                                when its HEAD is 200) every --interval seconds (default 30) for at most --timeout seconds (default 18000, 5 h).
                                                Exit 0 and the line `wait <run>: done` once `done` is there; exit 1 and `wait <run>: FAILED` once `FAILED` is there
                                                (FAILED wins when both are); exit 3 and `wait <run>: timeout ...` (the last HEAD status of each marker) when neither
                                                came in time; exit 2 for a bad argument. One line on stdout, nothing else. It reads markers only, it never fetches or destroys.
  box.py fetch   <run> <out-dir>                download the box's outputs
  box.py destroy <run>                          delete the instance, then the firewall; read both back gone; read the creds
                                                objects (creds and creds2; delete any that is there) and fail unless each reads 404;
                                                writes the `destroyed` flag first, after which release and release2 refuse

The job script runs as root on Ubuntu 24.04 from cloud-init. It writes its outputs to /root/out/ (each file there is PUT
to R2 at the end) and may read /root/creds.env (present only with --creds, after release). The user-data carries ONLY
presigned urls: build_userdata refuses it if any creds value, or its base64, is in it (the user-data stays readable from
the Vultr API and the instance metadata for the box's whole life).

Environment: VULTR_API_KEY; BOX_CREDS_FILE and BOX_CREDS2_FILE (every value is checked against the user-data and the job) and BOX_PUBLIC_KEYS (names of
its keys that are identifiers, exempt; #1405); BOX_R2_ENDPOINT, BOX_R2_BUCKET, BOX_R2_KEY_ID, BOX_R2_SECRET (an R2 S3 key for the results
bucket); BOX_REGION (lax), BOX_PLAN (vhf-3c-8gb); BOX_STARTED_WAIT_S (optional startup wait); BOX_R2_KEY_WAIT_S (how long create waits for a fresh R2 key to answer 404 on <run>/keyprobe, default 120); BOX_BUILD_TIMEOUT_S (untrusted build, default 7200); BOX_JOB_TIMEOUT_S (--creds2 only: the limit on the whole job, default 10800). State (ids) goes to $BOX_STATE_DIR (default ~/scratch/box/<run>).
"""
import base64, calendar, http.client, json, os, re, secrets as _secrets, sys, time, urllib.error, urllib.parse, urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import presign as _presign  # noqa: E402
import roundgate  # noqa: E402

PREFIX = "box/"  # results and markers live under <bucket>/box/<run>/
MARKERS = ("started", "build-done", "creds-read", "wants-creds2", "creds2-read", "done", "FAILED")
CREDS2_MARKERS = ("wants-creds2", "creds2-read")  # presigned only for a --creds2 run
# creds2 (#1972, TM-FR1208-BOX): the names of the keys of a creds2 file are a FIXED list (never a name pattern). The two creds files share no key name.
CREDS2_KEYS = ("PS_REMOVE_TOKEN_ID", "PS_REMOVE_TOKEN")
CONFORMANCE_OUTPUTS = "out.tgz STOP.txt?"
DEFAULT_TUNE = dict(build_timeout_s=7200, creds_polls=240, creds_poll_s=15, job_timeout_s=10800, creds2_polls=240, creds2_poll_s=15, put_retry_s=5)
MAX_URL_LIFE_S = 12 * 3600  # a creds2 url never lives longer than this (TM 7); create refuses a derived life past it

# The pre-box gate (#2571). tools/box/prebox.py writes PREBOX_MARKER in the run's state dir after every check passed; create reads it.
PREBOX_MARKER = "prebox-ok"
PREBOX_MAX_AGE_S = 30 * 60
PREBOX_REQUIRED = re.compile(r"^# BOX_PREBOX: required$", re.M)
PREBOX_SHA = re.compile(r"^PF_SHA=([0-9a-f]{40})$", re.M)
PREBOX_CONFIGS = re.compile(r'^CONFIGS="([^"\n]*)"$', re.M)


def prebox_facts(job_text, prep_text):
    """(sha, configs) a prebox marker must match: the PF_SHA= line of the prep script and the CONFIGS="..." line of the job, or None for one that is not there."""
    s = PREBOX_SHA.search(prep_text or "")
    c = PREBOX_CONFIGS.search(job_text or "")
    return (s.group(1) if s else None), (c.group(1).split() if c else None)


def write_prebox_marker(state_dir, run, sha, configs, inventory="clean", now=None):
    now = int(time.time() if now is None else now)
    doc = {"run": run, "sha": sha, "configs": list(configs), "inventory": inventory, "at": now, "at_utc": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now))}
    path = os.path.join(state_dir, PREBOX_MARKER)
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(doc, fh)
        fh.write("\n")
    os.replace(tmp, path)
    return doc


def prebox_error(job_text, prep_text, run, state_dir, now=None):
    """Why create must refuse for want of a fresh pre-box pass, or None. Only a job that holds `# BOX_PREBOX: required` is gated."""
    if not PREBOX_REQUIRED.search(job_text or ""):
        return None
    sha, configs = prebox_facts(job_text, prep_text)
    if sha is None:
        return "the job needs a pre-box pass, and --prep holds no PF_SHA=<40 hex> line to match it against"
    if configs is None:
        return 'the job needs a pre-box pass, and holds no CONFIGS="..." line (the operator step was not done)'
    path = os.path.join(state_dir, PREBOX_MARKER)
    try:
        m = json.load(open(path))
        if not isinstance(m, dict):
            raise ValueError("not an object")
    except OSError:
        return "no pre-box pass for this run (%s is missing): run tools/box/prebox.py first" % path
    except ValueError:
        return "the pre-box marker %s is unreadable: run tools/box/prebox.py again" % path
    now = time.time() if now is None else now
    if m.get("run") != run:
        return "the pre-box marker is for run %r, not %r" % (m.get("run"), run)
    if m.get("sha") != sha:
        return "the pre-box marker is for another PF_SHA (marker %s, prep %s): run prebox.py again" % (str(m.get("sha"))[:12], sha[:12])
    if m.get("configs") != configs:
        return "the pre-box marker is for other CONFIGS (marker %s, job %s): run prebox.py again" % (" ".join(map(str, m.get("configs") or [])), " ".join(configs))
    at = m.get("at")
    if not isinstance(at, (int, float)) or isinstance(at, bool):
        return "the pre-box marker has no time: run prebox.py again"
    age = now - at
    if age < -60:
        return "the pre-box marker is dated in the future: run prebox.py again"
    if age > PREBOX_MAX_AGE_S:
        return "the pre-box marker is %d min old (the limit is %d): run prebox.py again" % (age // 60, PREBOX_MAX_AGE_S // 60)
    return None


def _clean(v, n=120):
    """A value from the box, made safe to print: printable ASCII only, cut to n."""
    return "".join(ch if 32 <= ord(ch) < 127 else "?" for ch in str(v))[:n]


def progress_line(st, key, now=None):
    """The one `progress ...` line of `status`, from progress.json: never raises (a missing, unreadable or odd object is a line, not a crash)."""
    code, body = st.get("%s/progress.json" % key)
    if code == 404:
        return "progress none (no progress.json yet)"
    if code != 200:
        return "progress unreadable (HTTP %s)" % code
    try:
        d = json.loads(body.decode("utf-8", "replace"))
        if not isinstance(d, dict):
            raise ValueError("not an object")
    except ValueError:
        return "progress unreadable (not JSON)"
    age = ""
    try:
        age = " age=%ds" % max(0, int((time.time() if now is None else now) - calendar.timegm(time.strptime(str(d.get("at")), "%Y-%m-%dT%H:%M:%SZ"))))
    except (ValueError, OverflowError):
        age = " age=unknown"
    stop = _clean(d.get("stop", ""))
    return "progress state=%s cfg=%s cell=%s elapsed=%ss requests=%s 5xx=%s aborts=%s client_errors=%s%s%s" % (
        _clean(d.get("state", "?")), _clean(d.get("cfg", "")), _clean(d.get("cell", "")), _clean(d.get("elapsed_s", "?")), _clean(d.get("requests", "?")),
        _clean(d.get("e5xx", "?")), _clean(d.get("aborts", "?")), _clean(d.get("client_errors", "?")), age, (" stop=%s" % stop) if stop else "")

PUT_REQUEST = r'''put_request() {
  local max_time=$1 retry_time=$2 code attempt
  shift 2
  for ((attempt=1; attempt<=6; attempt++)); do
    code=$(curl -q -fsS --retry 3 --retry-max-time "$retry_time" --max-time "$max_time" -o /dev/null -w '%{http_code}' "$@" 2>/dev/null) && return 0
    [ "$code" = 403 ] && [ "$attempt" -lt 6 ] || return 1
    sleep __PUT_RETRY_S__
  done
  return 1
}'''


def creds2_life(t):
    """The life, in seconds, of the creds2 GET url (it is signed at create): the build limit, the creds poll, the limit on the whole job and 30 min.
    The creds2 poll is inside the job (need-creds2 runs in it), so the job limit already covers it: no term of its own (ernst, review of #1974).
    Derived, never a constant (TM 7)."""
    return int(t["build_timeout_s"] + t["creds_polls"] * t["creds_poll_s"] + t["job_timeout_s"] + 1800)


def keys_error(text, allowed):
    """Why a creds file is refused by its key NAMES (the fixed list `allowed`, each once, KEY=value lines), or None. The reason names a LINE number, never a value:
    a line that is not KEY=value can be a whole bare secret (TM 4, TM 14)."""
    seen = set()
    for n, line in enumerate(text.splitlines(), 1):
        if not line.strip():
            continue
        m = re.fullmatch(r"([A-Za-z_][A-Za-z0-9_]*)=(.*)", line)
        if not m:
            return "line %d is not KEY=value" % n
        if m.group(1) not in allowed:
            return "line %d has a key that is not in the fixed list" % n
        if m.group(1) in seen:
            return "line %d repeats a key of the list" % n
        seen.add(m.group(1))
    for k in allowed:
        if k not in seen:
            return "the key %s of the list is missing" % k
    return None


def holds_keys(text, names):
    """The number of the first line of `text` whose key is one of `names`, or None (names a line, never a value)."""
    for n, line in enumerate(text.splitlines(), 1):
        m = re.match(r"(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=", line.strip())
        if m and m.group(1) in names:
            return n
    return None


class SecretInUserData(Exception):
    """A creds value (or its base64) is in the user-data. The message never repeats the value."""


class S3:
    """R2 by presigned urls only: the key never leaves this process; every request is a presigned url."""
    def __init__(self, endpoint, bucket, key_id, secret):
        self.ep, self.bucket, self.kid, self.sec = endpoint, bucket, key_id, secret

    def presign(self, method, key, expires_s):
        return _presign.presign(method, self.ep, self.bucket, key, self.kid, self.sec, expires_s)

    def _do(self, method, key, data=None, timeout=120):
        r = urllib.request.Request(self.presign(method, key, 300), data=data, method=method)
        try:
            with urllib.request.urlopen(r, timeout=timeout) as x:
                return x.status, x.read()
        except urllib.error.HTTPError as e:
            return e.code, b""
        except (urllib.error.URLError, OSError):  # a network error is "not answered" (0), never an exception that skips a delete
            return 0, b""

    def put(self, key, data, timeout=120): return self._do("PUT", key, data, timeout=timeout)[0]
    def get(self, key): return self._do("GET", key)
    def delete(self, key): return self._do("DELETE", key)[0]
    def head(self, key, timeout=120): return self._do("HEAD", key, timeout=timeout)[0]


def wait_started(st, key, wait_s):
    deadline = time.monotonic() + wait_s
    while (remaining := deadline - time.monotonic()) > 0:
        if st.head(key + "/started", timeout=min(10, remaining)) == 200:
            return True
        time.sleep(max(0, min(5, deadline - time.monotonic())))
    return False


def results_probe_error(st, key):
    """Check the R2 key without writing a run marker or storing any credentials."""
    probe = "%s/.write-check-%s" % (key, _secrets.token_hex(8))
    put = st.put(probe, b"Pagefeather results probe\n")
    if not 200 <= put < 300:
        return "PUT HTTP %d" % put
    try:
        head = st.head(probe)
    finally:
        delete = st.delete(probe)
        gone = st.head(probe)
    if head != 200 or not 200 <= delete < 300 or gone != 404:
        status = "HEAD HTTP %d, DELETE HTTP %d, final HEAD HTTP %d" % (head, delete, gone)
        if gone != 404:
            return "%s. Probe object %r may still exist" % (status, probe)
        if not 200 <= delete < 300:
            return "%s. Probe object %r is absent" % (status, probe)
        return status
    return None


def split_outputs(spec):
    """BOX_OUTPUTS -> (required, optional). A name ending in ? is OPTIONAL (R3): it gets a presigned PUT and is fetched when the job
    wrote it, but its absence does not fail the box. Every other name is required (pc1202 M6)."""
    names = [n for n in spec.split() if n]
    return [n for n in names if not n.endswith("?")], [n[:-1] for n in names if n.endswith("?") and len(n) > 1]


OUT_NAME = re.compile(r"[A-Za-z0-9._-]+\??")


def outputs_error(spec, job_text=None):
    """RV11 N13: why a BOX_OUTPUTS spec is refused, or None. Every token is a plain file name ([A-Za-z0-9._-]+, no `..`) with at most ONE trailing ? (so `out.tgz??`, `./out.tgz?` and a lone `?` are refused,
    not read as some other name). When the job script names out.tgz (the conformance job and the s2 job both ship it), out.tgz must be a REQUIRED output: an optional or absent one would let a box
    that shipped nothing end `done`."""
    for t in spec.split():
        if not OUT_NAME.fullmatch(t) or ".." in t or t.rstrip("?") == ".":
            return "BOX_OUTPUTS token %r is not a plain file name ([A-Za-z0-9._-]+, no .., at most one trailing ?): refused, nothing created" % t
    if job_text is not None and "out.tgz" in job_text and "out.tgz" not in split_outputs(spec)[0]:
        return "the job script names out.tgz, so BOX_OUTPUTS must list out.tgz as a REQUIRED output (no trailing ?): refused, nothing created"
    return None


def build_userdata(job_script, puts, get, secrets, outputs_note=True, late=False, untrusted=None, prep=None, outputs=(), tune=None, creds2=None, placement=None):
    """The cloud-init script: mark started, (if get) obtain creds.env, run the job, PUT /root/out/*.
    puts: {name: presigned PUT url} (markers and output files); get: the presigned GET for the creds, or None.
    outputs: names the job MUST leave in /root/out/, each non-empty; an absent or empty one marks FAILED (the job's own exit
    status is not trusted to say so; pc1202 M6).
    late (pc1202, TM-PC1202 MUST 3 and M5): the untrusted phase runs FIRST and the creds arrive only after it. Order on the box:
      1. root: make user `pfjob`, close /root and /var/lib/cloud to others, REJECT pfjob's traffic to the metadata address, and
         check all three from pfjob's side (a check that fails stops the box with FAILED);
      2. root: `prep` (optional, no creds: pinned installs of the tools the trusted job will run);
      3. pfjob: `untrusted` under a time limit (tune build_timeout_s, default 2 h). Native code (unzip, fetch, build) runs here;
         it cannot read the user-data, the presigned urls, /root, or the creds. The wall checks each have a positive control from root;
      4. root: lock pfjob, drop its cron and at jobs, end its user manager and lingering, REJECT its traffic, kill every process, read back
         zero of each (else FAILED), THEN write the `build-done` marker. Only root writes it;
      5. root: poll the creds GET, write the creds to a part file, chmod 600, rename to /root/creds.env, mark creds-read;
      6. root: `job_script` (the trusted post-creds job). Files pfjob left (in /home/pfjob) are DATA to it, never code to run
         as root with the creds.
    A build that exits non-zero, or hits the time limit, gets no creds poll at all and the box ends FAILED.
    The operator runs `release` only after the build-done marker (and `release` refuses before it).
    creds2 (#1972, TM-FR1208-BOX): {get, puts: {wants-creds2, creds2-read}, deadline: epoch}. The trusted job then runs under a time limit
    (tune job_timeout_s) and may call /root/need-creds2 ONCE: it checks the deadline, writes wants-creds2, polls the creds2 GET, checks the key names
    of what arrived (the fixed list CREDS2_KEYS), places /root/creds2.env through a .part file (0600) and writes creds2-read. The three urls live in
    /root/creds2.d (0700, files 0600, read with curl -K): in no argv and no environment, and `finish` removes the directory and the creds2 files on every exit path."""
    t = dict(DEFAULT_TUNE)
    t.update(tune or {})
    puts_decl = " ".join("[%s]=%s" % (n, _sh(u)) for n, u in sorted(puts.items()))
    b64 = lambda x: _sh(base64.b64encode(x.encode()).decode())
    req = " ".join(_sh(o) for o in outputs)
    lines = [
        "#!/bin/bash",
        "# tools/box user-data (#1327): presigned urls only, no credential.",
        "exec > /root/box.log 2>&1",
        "# cloud-init runs user-data with no HOME; a set -u job that reads it would stop (#1405).",
        "export HOME=/root",
        *(["export BOX_REGION=%s BOX_PLAN=%s" % tuple(map(_sh, placement))] if placement else []),
        "set -m",  # each background job gets its own process group, so a kill reaches its children (ernst N2)
        "declare -A PUT=( %s )" % puts_decl,
        PUT_REQUEST.replace("__PUT_RETRY_S__", _sh(str(t["put_retry_s"]))),
        # Results and logs can take longer than the short marker writes (#2133).
        'put() { local max_time=15 retry_time=60; [ -n "${PUT[$2]:-}" ] || { echo "no put url for $2"; return 0; }; '
        'case "$2" in out/*|box.log) max_time=300; retry_time=300 ;; esac; '
        'put_request "$max_time" "$retry_time" -T "$1" "${PUT[$2]}" || { echo "put failed: $2"; return 1; }; }',
        'mark() { date -u +%FT%TZ > /root/.m; put /root/.m "$1"; }',
        "REQ=( %s )" % req,
        # finish <rc>: ONE exit path. The creds file is removed, every output is shipped, a required output that is absent or empty
        # turns rc into 1 (pc1202 M6), and the terminal marker is written.
        'finish() { local rc=$1 jrc=$1 f; rm -f /root/creds.env /root/creds.env.part /root/get.cfg /root/progress.cfg /root/creds2.env /root/creds2.env.part; rm -rf /root/creds2.d',
        '  for f in /root/out/*; do if [ -f "$f" ]; then put "$f" "out/$(basename "$f")" || rc=1; fi; done',
        '  for f in "${REQ[@]}"; do [ -s "/root/out/$f" ] || { echo "required output missing or empty: $f"; rc=1; }; done',
        '  echo "job script rc $jrc, final rc $rc"; put /root/box.log box.log || rc=1; if [ "$rc" = 0 ]; then mark done || rc=1; fi; [ "$rc" = 0 ] || mark FAILED; exit "$rc"; }',
        # M7 (ernst RV2 M7): after the untrusted phase root closes every way pfjob could run again, then READS BACK that none is left.
        # reap: lock the account, deny cron and at, drop its crontab and at jobs, end its systemd user manager and lingering, REJECT all its
        # traffic, kill every process (real uid and effective uid).
        'reap() { usermod -L -s /usr/sbin/nologin pfjob; passwd -l pfjob > /dev/null 2>&1',
        '  loginctl disable-linger pfjob 2>/dev/null; loginctl terminate-user pfjob 2>/dev/null',
        '  crontab -r -u pfjob 2>/dev/null; rm -f /var/spool/cron/crontabs/pfjob',
        "  atq > /root/atq.txt 2>/dev/null; for j in $(awk '$NF==\"pfjob\" {print $1}' /root/atq.txt); do atrm \"$j\"; done",
        '  iptables -I OUTPUT -m owner --uid-owner pfjob -j REJECT',
        '  for i in $(seq 1 10); do pkill -KILL -u pfjob; pkill -KILL -U pfjob; if ! pgrep -u pfjob > /dev/null && ! pgrep -U pfjob > /dev/null; then break; fi; sleep 1; done; }',
        # reap_check: zero pfjob processes, cron entries, at jobs and user-manager entries, or it returns 1 (the run is FAILED)
        'reap_check() { local bad=0',
        "  if pgrep -u pfjob > /dev/null; then echo 'pfjob process (euid) survives the kill'; bad=1; fi",
        "  if pgrep -U pfjob > /dev/null; then echo 'pfjob process (ruid) survives the kill'; bad=1; fi",
        "  if [ -e /var/spool/cron/crontabs/pfjob ]; then echo 'pfjob has a cron entry'; bad=1; fi",
        "  atq > /root/atq.txt 2>/dev/null; if [ -n \"$(awk '$NF==\"pfjob\"' /root/atq.txt)\" ]; then echo 'pfjob has an at job'; bad=1; fi",
        "  loginctl list-users --no-legend > /root/lu.txt 2>/dev/null; if [ -n \"$(awk '$2==\"pfjob\"' /root/lu.txt)\" ]; then echo 'pfjob has a systemd user manager'; bad=1; fi",
        "  if [ -e /var/lib/systemd/linger/pfjob ]; then echo 'pfjob has lingering enabled'; bad=1; fi",
        '  return $bad; }',
        # the progress.json url (#2571): a root-only curl -K file the trusted job reads (url and the file to upload), never an argv, a variable or the environment
        *([": > /root/progress.cfg; chmod 600 /root/progress.cfg",
           "printf 'url = \"%%s\"\\nupload-file = \"/root/progress.json\"\\n' %s >> /root/progress.cfg" % _sh(puts["progress.json"])] if "progress.json" in puts else []),
        "mkdir -p /root/out; mark started || finish 1",
        "echo %s | base64 -d > /root/job.sh" % b64(job_script),
    ]
    poll = lambda ind: [
        ind + "GET_CREDS=%s" % _sh(get),
        # the url goes into a root-only 0600 config read with curl -K (printf is a builtin: the url is in no argv), deleted after the fetch
        ind + ': > /root/get.cfg; chmod 600 /root/get.cfg; printf \'url = "%s"\\n\' "$GET_CREDS" >> /root/get.cfg',
        ind + 'for i in $(seq 1 %d); do curl -fsS -K /root/get.cfg -o /root/creds.env.part 2>/dev/null && [ -s /root/creds.env.part ] && break; rm -f /root/creds.env.part; sleep %s; done' % (t["creds_polls"], t["creds_poll_s"]),
        ind + 'rm -f /root/get.cfg',
        ind + '[ -s /root/creds.env.part ] && chmod 600 /root/creds.env.part && mv /root/creds.env.part /root/creds.env',
    ]
    if creds2 and not late:
        raise ValueError("creds2 needs a late run: the order assumes build-done, creds-read, then the job")
    if creds2:
        lines += need_creds2_lines(creds2, t)
    if late:
        if not get or untrusted is None:
            raise ValueError("late needs a creds GET and an untrusted script")
        lines += [
            "rm -f /root/build-done /root/creds.env",
            "useradd -m -s /bin/bash pfjob || { echo 'useradd failed'; finish 1; }",
            "chmod 700 /root; chmod -R go-rwx /var/lib/cloud 2>/dev/null",
            "echo pfjob >> /etc/cron.deny; echo pfjob >> /etc/at.deny",
            "iptables -I OUTPUT -m owner --uid-owner pfjob -d 169.254.169.254 -j REJECT || { echo 'no metadata block'; finish 1; }",
            # M8 (ernst RV2 M8): a wall check passes when the read FAILS, so each needs a POSITIVE control from root first. If root cannot do
            # the thing, the pfjob denial proves nothing (a wrong path, a service that does not answer) and the box ends FAILED.
            "curl -s -m 5 -o /dev/null http://169.254.169.254/ || { echo 'control: root cannot reach the metadata service, so the pfjob check proves nothing'; finish 1; }",
            "[ -s /var/lib/cloud/instance/user-data.txt ] || { echo 'control: root cannot read a non-empty user-data'; finish 1; }",
            "[ -s /root/job.sh ] || { echo 'control: root cannot read a non-empty /root/job.sh'; finish 1; }",
            "grep -rIl X-Amz-Signature /var/lib/cloud /run/cloud-init /var/log /tmp > /root/sweep.root 2>/dev/null; [ -s /root/sweep.root ] || { echo 'control: the signed-url sweep finds nothing as root'; finish 1; }",
            # the checks are made from pfjob's side: they pass only when the wall holds
            "if runuser -u pfjob -- curl -s -m 5 -o /dev/null http://169.254.169.254/; then echo 'pfjob reaches the metadata service'; finish 1; fi",
            "if runuser -u pfjob -- cat /var/lib/cloud/instance/user-data.txt > /dev/null 2>&1; then echo 'pfjob reads the user-data'; finish 1; fi",
            "if runuser -u pfjob -- cat /root/job.sh > /dev/null 2>&1; then echo 'pfjob reads /root'; finish 1; fi",
            # the sweep finds a COPY of the signed urls the fixed paths above do not name; status above 2 means grep itself did not run
            "runuser -u pfjob -- grep -rIl X-Amz-Signature /var/lib/cloud /run/cloud-init /var/log /tmp > /root/sweep.pf 2>/dev/null; SRC=$?; if [ \"$SRC\" -gt 2 ] || [ -s /root/sweep.pf ]; then echo 'pfjob can read a copy of a signed url (or the sweep did not run)'; finish 1; fi",
        ]
        if prep:
            lines += ["echo %s | base64 -d > /root/prep.sh" % b64(prep), "bash /root/prep.sh || { echo 'prep failed'; finish 1; }"]
        lines += [
            "echo %s | base64 -d > /home/pfjob/build.sh" % b64(untrusted),
            "runuser -u pfjob -- mkdir -p /home/pfjob/work",
            "timeout -k 30 %d runuser -u pfjob -- bash /home/pfjob/build.sh; BRC=$?" % t["build_timeout_s"],
            "echo \"build rc $BRC\"",
            # nothing of pfjob may live past this line: root writes build-done only after the kill is read back
            "reap",
            "reap_check || BRC=1",
            'if [ "$BRC" = 0 ]; then',
            "  mark build-done || finish 1",
        ] + poll("  ") + [
            "  if [ -s /root/creds.env ]; then mark creds-read || finish 1; %s; finish $?; else echo 'no creds.env'; finish 1; fi" % (("timeout -k 30 %d bash /root/job.sh" % t["job_timeout_s"]) if creds2 else "bash /root/job.sh"),
            "fi",
            "finish 1",
        ]
    elif get:
        lines += poll("") + [
            '[ -s /root/creds.env ] || { echo "no creds.env"; finish 1; }',
            "mark creds-read || finish 1",
            "bash /root/job.sh; finish $?",
        ]
    else:
        lines += ["bash /root/job.sh; finish $?"]
    ud = "\n".join(lines) + "\n"
    hay = ud + "\n" + job_script + "\n" + (untrusted or "") + "\n" + (prep or "")  # scripts ride base64-encoded, so read them in clear too
    for v in secrets:
        v = str(v)
        if len(v) < 6:
            continue
        b = base64.b64encode(v.encode()).decode()
        if v in hay or b.rstrip("=") in hay:
            raise SecretInUserData("a creds value is in the user-data (refused; the creds go only by the presigned GET)")
    return ud


def need_creds2_lines(c2, t):
    """The user-data lines for a creds2 run: the url files (root only) and the /root/need-creds2 script the job calls. No url is in a variable, an argument or the environment:
    printf is a builtin and curl reads each url from a 0600 config (-K)."""
    d = "/root/creds2.d"
    out = ["mkdir -p %s; chmod 700 %s" % (d, d)]
    for name, url, up in (("get", c2["get"], False), ("want", c2["puts"]["wants-creds2"], True), ("read", c2["puts"]["creds2-read"], True)):
        out += [": > %s/%s.cfg; chmod 600 %s/%s.cfg" % (d, name, d, name),
                "printf 'url = \"%%s\"\\n' %s >> %s/%s.cfg" % (_sh(url), d, name)]
        if up:
            out.append("printf 'upload-file = \"/root/.m2\"\\n' >> %s/%s.cfg" % (d, name))
    out.append("echo %d > %s/deadline; chmod 600 %s/deadline" % (int(c2["deadline"]), d, d))
    out.append("cat > /root/need-creds2 <<'NEEDCREDS2EOF'")
    put_request = PUT_REQUEST.replace("__PUT_RETRY_S__", _sh(str(t["put_retry_s"])))
    out.append(NEED_CREDS2.replace("__PUT_REQUEST__", put_request).replace("__KEYS__", " ".join(CREDS2_KEYS)).replace("__POLLS__", str(int(t["creds2_polls"]))).replace("__POLL_S__", str(t["creds2_poll_s"])).rstrip("\n"))
    out += ["NEEDCREDS2EOF", "chmod 700 /root/need-creds2"]
    return out


NEED_CREDS2 = r'''#!/bin/bash
# need_creds2 (#1972, TM-FR1208-BOX). Called ONCE by the trusted job, at the step that needs the second creds. It prints fixed words only (box.log ships unscanned).
D=/root/creds2.d
fail() { echo "need_creds2: $1"; exit 1; }
__PUT_REQUEST__
[ -d "$D" ] || fail "no creds2 directory"
[ ! -e "$D/used" ] || fail "a second call is refused"
: > "$D/used"
DL=$(cat "$D/deadline" 2>/dev/null) || DL=0
[ "$(date +%s)" -lt "$DL" ] || fail "past the deadline of the creds2 url; nothing was asked"
date -u +%FT%TZ > /root/.m2
put_request 15 60 -K "$D/want.cfg" || fail "could not write the wants-creds2 marker"
rm -f /root/creds2.env.part
for i in $(seq 1 __POLLS__); do
  [ "$(date +%s)" -lt "$DL" ] || break
  curl -fsS -K "$D/get.cfg" -o /root/creds2.env.part 2>/dev/null && [ -s /root/creds2.env.part ] && break
  rm -f /root/creds2.env.part; sleep __POLL_S__
done
[ -s /root/creds2.env.part ] || fail "no creds2 arrived"
# the key names are a fixed list, read before the file is used: a refusal names a line number, never a value
n=0; seen=" "
while IFS= read -r line || [ -n "$line" ]; do
  n=$((n + 1)); [ -n "$line" ] || continue
  [[ $line =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || { rm -f /root/creds2.env.part; fail "creds2 line $n is not KEY=value"; }
  k=${BASH_REMATCH[1]}; v=${BASH_REMATCH[2]}
  case " __KEYS__ " in *" $k "*) ;; *) rm -f /root/creds2.env.part; fail "creds2 line $n has a key outside the fixed list";; esac
  case $seen in *" $k "*) rm -f /root/creds2.env.part; fail "creds2 line $n repeats a key";; esac
  seen="$seen$k "
  [[ $v =~ ^[A-Za-z0-9_.:@+/=-]*$ ]] || { rm -f /root/creds2.env.part; fail "creds2 line $n has a value with a character outside A-Za-z0-9_.:@+/=-"; }
done < /root/creds2.env.part
for k in __KEYS__; do case $seen in *" $k "*) ;; *) rm -f /root/creds2.env.part; fail "creds2 lacks the key $k";; esac; done
chmod 600 /root/creds2.env.part && mv /root/creds2.env.part /root/creds2.env || fail "could not place creds2.env"
date -u +%FT%TZ > /root/.m2
put_request 15 60 -K "$D/read.cfg" || { rm -f /root/creds2.env; fail "could not write the creds2-read marker"; }
rm -f "$D/get.cfg" "$D/want.cfg" "$D/read.cfg"
echo "need_creds2: ok"
'''


def run_markers(st, key):
    """The markers already in R2 under this run name (HEAD must read 404 for each; anything else counts as present, fail
    closed). A reused name reads the old run's `done` as the new run's (#1668, TM-BL1203 MUST 15)."""
    return [m for m in MARKERS if st.head("%s/%s" % (key, m)) != 404]


def wait_run(st, key, timeout_s, interval_s, sleep=time.sleep, clock=time.monotonic):
    """Poll the `done` and `FAILED` markers until one is there or timeout_s has passed. Returns (exit code, the one final line): 0 done, 1 FAILED, 3 timeout.
    A marker is there only when its HEAD reads 200, exactly as `status` prints `<marker> True` (so a 403, a 5xx or a network error is NOT a marker, and the
    timeout line shows the last status of each). A line that merely contains the word done, such as `done False`, is never read: no text is parsed.
    FAILED is read first, so a box with both markers is a failure. The markers are checked once before the limit is tested, so a timeout of 0 is one look."""
    deadline = clock() + timeout_s
    while True:
        failed, done = st.head("%s/FAILED" % key), st.head("%s/done" % key)
        if failed == 200:
            return 1, "wait %s: FAILED" % key.split("/")[-1]
        if done == 200:
            return 0, "wait %s: done" % key.split("/")[-1]
        if clock() + interval_s > deadline:
            return 3, "wait %s: timeout after %ss, last HEAD done=%s FAILED=%s (neither marker is there)" % (key.split("/")[-1], timeout_s, done, failed)
        sleep(interval_s)


def key_active_error(st, key, wait_s=120, poll_s=5, sleep=time.sleep, clock=time.monotonic):
    """A fresh R2 key answers 401 for a short while after it is minted, and run_markers would then read every marker as present (a run name used
    before), which names the wrong cause and burns a single-use name (box w7b). Wait, bounded, until a HEAD of <key>/keyprobe (never written by a run)
    reads 404. Returns None once it does, else the last status. run_markers itself stays fail closed."""
    deadline, last = clock() + wait_s, None
    while True:
        last = st.head("%s/keyprobe" % key)
        if last == 404:
            return None
        if clock() + poll_s > deadline:
            return last
        sleep(poll_s)


def _sh(s):
    return "'" + str(s).replace("'", "'\\''") + "'"


def release(st, run, creds_bytes, wait_s=3600, poll_s=15, _skip_delete_for_test=False, late=False, creds_name="creds.env", state_dir=None):
    """Put the creds at <run>/<creds_name>, wait for <run>/creds-read, then delete the creds and read back 404.
    The creds are deleted whether or not the box read them, and whether or not this function is interrupted (Ctrl-C, a network
    error): the delete is in a finally. ok only when read AND the HEAD after is 404.
    late (B1): a --creds-late run is REFUSED, nothing put, unless build-done reads 200 and FAILED and done read 404. A box
    whose build failed, or has not finished, never gets the creds."""
    if state_dir and os.path.exists(os.path.join(state_dir, "destroyed")):
        return {"put": None, "read": False, "refused": "destroy has run for this run (the destroyed flag)", "ok": False}
    ln = holds_keys(creds_bytes.decode("utf-8", "replace"), CREDS2_KEYS)  # TM 14: the delete token must not go to the box for the whole run
    if ln:
        return {"put": None, "read": False, "refused": "the creds file has a creds2 key on line %d: release takes creds1 only" % ln, "ok": False}
    k = "%s/%s" % (run, creds_name)
    if late:
        got = {m: st.head("%s/%s" % (run, m)) for m in ("build-done", "FAILED", "done")}
        if not (got["build-done"] == 200 and got["FAILED"] == 404 and got["done"] == 404):
            return {"put": None, "read": False, "refused": "late run: build-done/FAILED/done read %s/%s/%s, want 200/404/404" % (got["build-done"], got["FAILED"], got["done"]), "ok": False}
    out = {"put": None, "read": False}
    try:
        out["put"] = st.put(k, creds_bytes)
        end = time.time() + wait_s
        while time.time() < end:
            if st.head("%s/creds-read" % run) == 200:
                out["read"] = True
                break
            time.sleep(poll_s)
    finally:
        if not _skip_delete_for_test:
            out["delete"] = st.delete(k)
        out["head_after"] = st.head(k)
    out["ok"] = out["read"] and out["head_after"] == 404
    return out


def release2(st, run, creds_bytes, api, instance_id, state_dir, wait_s=3600, poll_s=15, _skip_delete_for_test=False, creds_name="creds2.env"):
    """The second one-shot release (#1972, TM-FR1208-BOX 10 to 14). Every gate is read BEFORE the put, and any answer but the wanted one refuses, nothing put:
      build-done 200, creds-read 200, wants-creds2 200, creds2-read 404 (one shot), FAILED 404, done 404; the instance of ids.json present, active and running in the
      Vultr API (a marker is only a PUT with a url that root on the box held: a copy of the user-data can write it after the box is gone); destroy has not run.
    The file's key names are the fixed creds2 list (a line number in the reason, never a value). It puts at the creds2 key ONLY. The wait stops at once when FAILED or
    done appears (the box is over; the token must not sit in R2). The delete is in a finally; ok only when creds2-read read 200 AND the HEAD after is 404."""
    def refuse(why):
        return {"put": None, "read": False, "refused": why, "ok": False}
    if os.path.exists(os.path.join(state_dir, "destroyed")):
        return refuse("destroy has run for this run (the destroyed flag)")
    why = keys_error(creds_bytes.decode("utf-8", "replace"), CREDS2_KEYS)
    if why:
        return refuse("the creds2 file is refused: " + why)
    want = {"build-done": 200, "creds-read": 200, "wants-creds2": 200, "creds2-read": 404, "FAILED": 404, "done": 404}
    got = {m: st.head("%s/%s" % (run, m)) for m in want}
    if got != want:
        return refuse("markers read %s, want %s" % (" ".join("%s=%s" % (m, got[m]) for m in want), " ".join("%s=%s" % (m, want[m]) for m in want)))
    code, inst = api.call("GET", "/instances/" + instance_id)
    i = inst.get("instance") or {}
    if code != 200 or i.get("id") != instance_id or i.get("status") != "active" or i.get("power_status") != "running":
        return refuse("the instance is not present, active and running in the Vultr API (HTTP %s)" % code)
    k = "%s/%s" % (run, creds_name)
    out = {"put": None, "read": False}
    try:
        out["put"] = st.put(k, creds_bytes)
        end = time.time() + wait_s
        while out["put"] in (200, 201, 204) and time.time() < end:
            if st.head("%s/creds2-read" % run) == 200:
                out["read"] = True
                break
            for m in ("FAILED", "done"):
                if st.head("%s/%s" % (run, m)) != 404:
                    out["stopped"] = m
            if "stopped" in out:
                break
            time.sleep(poll_s)
    finally:
        if not _skip_delete_for_test:
            out["delete"] = st.delete(k)
        out["head_after"] = st.head(k)
    out["ok"] = out["read"] and out["head_after"] == 404
    return out


# A refused instance create (#4058). The raw text of the Vultr answer is never printed: it becomes a fixed code word, and for a word that does not say enough a cleaned,
# bounded copy goes to the private results bucket. Every text below is quoted from a public report of the live API; add one only with its source.
ERR_READ_BYTES = 2048       # the most of an error answer that is read
ERR_TEXT_MAX = 200          # the most of it that is kept
CREATE_RETRY_PAUSE_S = 15
# 400 and 429 are answers that refuse the request, so no instance is being made. A 5xx or no answer leaves the outcome unknown: a list read right after could miss
# an instance that appears later, and a second create would then make a second box. They are not retried.
RETRY_STATUSES = (400, 429)
CREATE_REREAD_PAUSE_S = 30   # after a status that is no definite refusal: the wait before the second read of the list
LIST_TIMEOUT_S = 30          # socket limit of the label read, so that create() stays inside the 900 s create limit of the conformance broker


def definite_refusal(status):
    """A 4xx says that Vultr refused the request, so it made no instance. 408, a 5xx and no answer say nothing: an instance can still appear."""
    return 400 <= status < 500 and status != 408


VULTR_REFUSALS = {
    "Invalid plan chosen.": "invalid-plan",   # vultr/terraform-provider-vultr issue 377, vultr/vultr-cli issue 385
    "Cannot add instance plan is not available in the selected region": "plan-not-in-region",   # trailofbits/algo issue 14712
    "Bad request.": "bad-request",   # vultr/ansible-collection-vultr issue 185
}
VULTR_REFUSAL_PREFIXES = (("Server add failed: ", "server-add-failed"),)   # vultr/terraform-provider-vultr issues 77 and 322
REFUSAL_WORDS = tuple(VULTR_REFUSALS.values()) + tuple(w for _, w in VULTR_REFUSAL_PREFIXES) + ("no-answer", "other")
KEEP_TEXT_WORDS = ("server-add-failed", "other")   # the rest of the text is what tells these apart
NET_ERRORS = (OSError, ValueError, http.client.HTTPException)


def error_field(raw):
    """The `error` string of a Vultr error answer, or the answer itself when it is not that shape (or was cut)."""
    try:
        value = json.loads(raw)["error"]
    except (ValueError, TypeError, KeyError):
        return raw
    return value if isinstance(value, str) else raw


def refusal_word(status, raw):
    if not status:
        return "no-answer"
    text = error_field(raw).strip()
    if text in VULTR_REFUSALS:
        return VULTR_REFUSALS[text]
    return next((word for prefix, word in VULTR_REFUSAL_PREFIXES if text.startswith(prefix)), "other")


def clean_vultr_text(raw, secrets=()):
    """A bounded copy of an error text with nothing in it that could be a secret or an address: the known values, urls, email and IP addresses, and every long run
    of token characters are removed BEFORE the cut, so a cut cannot leave half of one."""
    text = " ".join("".join(c if 32 <= ord(c) < 127 else " " for c in error_field(raw)).split())
    for value in sorted((v for v in secrets if v and len(v) >= 4), key=len, reverse=True):
        for form in (value, base64.b64encode(value.encode()).decode()):
            text = text.replace(form, "[redacted]")
    for pattern, mark in ((r"[A-Za-z][A-Za-z0-9+.-]*://\S+", "[url]"), (r"\S+@\S+", "[email]"), (r"(?<![A-Za-z0-9])(?<!\d\.)(?:\d{1,3}\.){3}\d{1,3}(?![A-Za-z0-9]|\.\d)", "[ip]"),
                          (r"(?i)(?<![\w:])(?:[0-9a-f]{0,4}:){3,7}[0-9a-f]{0,4}", "[ip]"), (r"[A-Za-z0-9+/=_-]{16,}", "[redacted]")):
        text = re.sub(pattern, mark, text)
    return text[:ERR_TEXT_MAX]


class Vultr:
    def __init__(self, key, base="https://api.vultr.com/v2"):
        self.key, self.base = key, base

    def call(self, method, path, body=None):
        r = urllib.request.Request(self.base + path, data=None if body is None else json.dumps(body).encode(), method=method,
                                   headers={"Authorization": "Bearer " + self.key, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(r, timeout=LIST_TIMEOUT_S if path.startswith("/instances?label=") else 60) as x:
                b = x.read().decode()
                return x.status, (json.loads(b) if b.strip() else {})
        except urllib.error.HTTPError as e:
            try:
                text = e.read(ERR_READ_BYTES).decode("utf-8", "replace")
            except NET_ERRORS:
                text = ""
            return e.code, {"_error_text": text}


def instances_with_label(api, label):
    """The instances whose label is exactly `label`, or None when the list cannot say (no 200, no list, or no match on a first page of several)."""
    try:
        code, body = api.call("GET", "/instances?label=%s&per_page=500" % urllib.parse.quote(label, safe=""))
    except NET_ERRORS:
        return None
    items = body.get("instances") if code == 200 else None
    if not isinstance(items, list):
        return None
    found = [x for x in items if x.get("label") == label]
    if not found and ((body.get("meta") or {}).get("links") or {}).get("next"):
        return None
    return found


def delete_quietly(api, path):
    try:
        return api.call("DELETE", path)[0] in (200, 204)
    except NET_ERRORS:
        return False


def refused_create(api, label, fwid, status, word, found, settle_s):
    """Clean up after a create that is not retried (any more) and return the one line that says what is left. An instance is destroyed only when it wears the
    firewall group THIS call made: that is the proof that this call made it. Any other instance with the label is named and kept, never deleted."""
    head = "instance create: HTTP %03d, reason %s, outcome " % (status, word)
    definite = definite_refusal(status)
    if found is None:
        gone = definite and delete_quietly(api, "/firewalls/" + fwid)
        return head + "list-unreadable: the instance list did not read, so an instance labelled %s may exist, check Vultr (firewall %s %s)" % (label, fwid, "deleted" if gone else "KEPT")
    if not found:
        if not definite:
            return head + "unknown: no instance has the label now, but Vultr may still make one: check Vultr for label %s; firewall %s is KEPT" % (label, fwid)
        if delete_quietly(api, "/firewalls/" + fwid):
            return head + "clean: no instance has the label and the firewall is deleted"
        return head + "firewall-kept: no instance has the label; firewall %s is KEPT, its delete failed" % fwid
    ours = [x.get("id") for x in found if x.get("firewall_group_id") == fwid and x.get("id")]
    others = [x.get("id") for x in found if x.get("id") not in ours]
    for iid in ours:
        delete_quietly(api, "/instances/" + iid)
    if ours:
        time.sleep(settle_s)   # Vultr detaches the firewall from a deleted instance a few seconds later
    after = instances_with_label(api, label)
    left = ours if after is None else [i for i in ours if i in [x.get("id") for x in after]]
    # a box of this call that is not proven gone keeps its firewall: an instance without one takes all inbound
    # nor after an unclear answer with no box of this call seen: it can still appear
    fw_gone = not left and (definite or bool(ours)) and delete_quietly(api, "/firewalls/" + fwid)
    kept = others + left
    if kept:
        return head + "instance-kept: KEPT instance %s labelled %s (firewall %s %s), check Vultr" % (" ".join(str(i) for i in kept), label, fwid, "deleted" if fw_gone else "KEPT")
    if not fw_gone:
        return head + "firewall-kept: the instance that was made is destroyed; firewall %s is KEPT, its delete failed" % fwid
    return head + "instance-destroyed: an instance was made; it and the firewall are deleted"


def create(api, label, user_data, region, plan, os_id=2284, v6_wait_s=60, v6_poll_s=5, secrets=(), on_refusal=None, retry_pause_s=CREATE_RETRY_PAUSE_S, settle_s=20, reread_pause_s=CREATE_REREAD_PAUSE_S):
    st, plans = api.call("GET", "/plans?type=all&per_page=500")
    p = next((x for x in plans.get("plans") or [] if x.get("id") == plan), None)
    if st != 200 or not p or region not in (p.get("locations") or []):
        raise SystemExit("plan %s is not offered in %s now (GET /plans: %s); read /regions/%s/availability before concluding why" % (plan, region, st, region))
    st, fw = api.call("POST", "/firewalls", {"description": label + " sentinel"})
    if st not in (200, 201):
        raise SystemExit("firewall create: HTTP %s" % st)
    fwid = fw["firewall_group"]["id"]
    # One rule that admits nothing real (an empty Vultr firewall group allows everything).
    api.call("POST", "/firewalls/%s/rules" % fwid, {"ip_type": "v4", "protocol": "tcp", "subnet": "192.0.2.1", "subnet_size": 32, "port": "1", "notes": "sentinel"})
    _, rules = api.call("GET", "/firewalls/%s/rules" % fwid)
    if len(rules.get("firewall_rules") or []) != 1:
        api.call("DELETE", "/firewalls/" + fwid)
        raise SystemExit("the sentinel rule did not read back; the firewall is deleted and no box was made")
    body = {"region": region, "plan": plan, "os_id": os_id, "label": label, "hostname": label,
            "firewall_group_id": fwid, "backups": "disabled", "tags": [label], "enable_ipv6": False,
            "user_data": base64.b64encode(user_data.encode()).decode()}
    for attempt in (1, 2):   # one retry at most, with the same firewall group
        try:
            st, inst = api.call("POST", "/instances", body)
        except NET_ERRORS:
            st, inst = 0, {}
        if st in (200, 201, 202):
            break
        raw = inst.get("_error_text", "")
        word = refusal_word(st, raw)
        if on_refusal is not None:
            try:
                on_refusal(attempt, st, word, clean_vultr_text(raw, secrets))
            except Exception:   # keeping the text must never stop the cleanup
                print("the Vultr error text could not be kept", file=sys.stderr)
        again = attempt == 1 and st in RETRY_STATUSES
        if again:
            time.sleep(retry_pause_s)
        found = instances_with_label(api, label)   # read after the pause: the retry goes only on a list that answers and shows none
        if again and found == []:
            print("instance create refused: HTTP %03d, reason %s; no instance has the label, one retry" % (st, word), file=sys.stderr)
            continue
        if found == [] and not definite_refusal(st):
            time.sleep(reread_pause_s)
            found = instances_with_label(api, label)
        raise SystemExit(refused_create(api, label, fwid, st, word, found, settle_s))
    iid = inst["instance"]["id"]
    # The sentinel rule is IPv4. No inbound must hold on IPv6 too, so the box gets no v6 address at all: asked for above
    # (enable_ipv6 false) and read back here. A box that has one is destroyed before it can matter.
    v6 = None
    for _ in range(int(v6_wait_s / max(v6_poll_s, 0.01)) + 1):
        st, b = api.call("GET", "/instances/" + iid)
        if st == 200 and "v6_main_ip" in (b.get("instance") or {}):
            v6 = (b["instance"].get("v6_main_ip") or "").strip()
            break
        time.sleep(v6_poll_s)
    if v6 is None or (v6 and v6 != "::"):
        d = destroy(api, iid, fwid, settle_s=v6_poll_s, label=label)
        raise SystemExit("the box %s an IPv6 address (%s); it is destroyed (ok=%s) and the run stops"
                         % ("has" if v6 else "did not report", "v6_main_ip set" if v6 else "no read-back", d["ok"]))
    return {"instance": iid, "firewall": fwid, "hourly_usd": p.get("hourly_cost"), "v6_main_ip": v6 or ""}


def destroy(api, instance_id, firewall_id, settle_s=20, st=None, creds_key=None, creds2_key=None, label=None):
    """Delete the instance, then the firewall; read both back gone. The firewall is deleted only when the instance list reads
    whole and holds neither the instance nor an instance with `label`: an instance with no firewall group takes all inbound (#4982). With st and creds_key it also reads the creds object: unless
    it reads 404 it is deleted. The destroy fails on an unreadable HEAD or if the final HEAD does not read 404."""
    out = {"instance_delete": api.call("DELETE", "/instances/" + instance_id)[0] if instance_id else None}
    time.sleep(settle_s)  # Vultr detaches the firewall from a deleted instance a few seconds later
    listed, i = api.call("GET", "/instances?per_page=500")
    rows = i.get("instances") if listed == 200 else None
    if not isinstance(rows, list) or ((i.get("meta") or {}).get("links") or {}).get("next"):
        rows = None   # not read: a short list is never read as a whole one
    out["instance_left"] = bool(instance_id or label) and (rows is None or any(
        (instance_id and x.get("id") == instance_id) or (label and x.get("label") == label) for x in rows))
    out["firewall_delete"] = api.call("DELETE", "/firewalls/" + firewall_id)[0] if firewall_id and not out["instance_left"] else None
    _, f = api.call("GET", "/firewalls?per_page=500")
    out["firewall_left"] = any(x.get("id") == firewall_id for x in f.get("firewall_groups") or [])
    out["ok"] = not out["instance_left"] and not out["firewall_left"]
    if st is not None:
        for label, key in (("creds", creds_key), ("creds2", creds2_key)):
            if not key:
                continue
            before = st.head(key)
            if before != 404:
                st.delete(key)
            after = st.head(key)
            states = {200: "present", 404: "absent"}
            out[label + "_before"] = {"state": states.get(before, "unreadable"), "status": before}
            out[label + "_after"] = {"state": states.get(after, "unreadable"), "status": after}
            # Keep the old fields for callers. An unreadable HEAD leaves the answer unknown.
            out[label + "_found"] = before == 200 if before in states else None
            out[label + "_left"] = after == 200 if after in states else None
            out["ok"] = out["ok"] and before in states and after == 404
    return out


def destroy_run(api, st, ids, directory, key):
    # Block credential release before teardown starts.
    with open(os.path.join(directory, "destroyed"), "w") as marker:
        marker.write(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()) + "\n")
    return destroy(api, ids["instance"], ids["firewall"], st=st, label="pfbox-" + key[len(PREFIX):],
                   creds_key="%s/%s" % (key, ids.get("creds_name", "creds.env")),
                   creds2_key=("%s/%s" % (key, ids["creds2_name"])) if ids.get("creds2_name") else None)


def _env_s3():
    e = os.environ
    return S3(e["BOX_R2_ENDPOINT"], e["BOX_R2_BUCKET"], e["BOX_R2_KEY_ID"], e["BOX_R2_SECRET"])


def _state(run):
    d = os.environ.get("BOX_STATE_DIR") or os.path.expanduser("~/scratch/box/" + run)
    os.makedirs(d, mode=0o700, exist_ok=True)
    return d


def _ids(d):
    """ids.json of the run, or stop: release and destroy act on what create recorded (the late flag, the creds key)."""
    try:
        return json.load(open(os.path.join(d, "ids.json")))
    except (OSError, ValueError):
        raise SystemExit("no readable ids.json in %s: run create first (release and destroy need the late flag and the creds key it records)" % d)


def creds_values(path, public="", *, endpoint=""):
    """The values of a creds file that the user-data check must refuse, and the public keys it did not find.
    Fail closed: every value is checked, unless its key is named in `public` (BOX_PUBLIC_KEYS: space-separated names of
    known identifiers, such as ACCOUNT_ID or a site name). No name pattern decides it, because a
    secret can sit under any name (a DATABASE_URL with a password in it). Returns (values, listed keys absent from the file)."""
    pub = set(public.split())
    host = urllib.parse.urlparse(endpoint).hostname or ""
    account = re.fullmatch(r"([0-9a-f]{32})\.r2\.cloudflarestorage\.com", host)
    vals, seen = [], set()
    for line in open(path):
        line = line.strip()
        if line.startswith("export "):
            line = line[7:].lstrip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            k = k.strip(); seen.add(k)
            value = v.strip().strip("'\"")
            if k not in pub and not (k == "CLOUDFLARE_ACCOUNT_ID" and account and value == account[1]):
                vals.append(value)
    return vals, sorted(pub - seen)


def _text(path):
    """The text of a file for the round guard, or "" for one that cannot be read (the step that needs it fails on its own)."""
    try:
        with open(path, errors="replace") as fh:
            return fh.read()
    except OSError:
        return ""


def main(argv):
    if len(argv) < 3:
        print(__doc__, file=sys.stderr); return 2
    cmd, run = argv[1], argv[2]
    if not run.replace("-", "").isalnum():
        print("run must be letters, digits and dashes", file=sys.stderr); return 2
    st, d, key = _env_s3(), _state(run), "%s%s" % (PREFIX, run)
    if cmd == "create":
        need = os.environ.get("BOX_RUN_MUST_CONTAIN", "")  # a sprint tag every run name must carry (TM-BL1203 MUST 3)
        if need and need not in run:
            print("run name %s does not contain %s (BOX_RUN_MUST_CONTAIN): refused" % (run, need), file=sys.stderr); return 2
        flags = argv[4:]
        def opt(name):
            return open(flags[flags.index(name) + 1]).read() if name in flags else None
        job = open(argv[3]).read(); late = "--creds-late" in flags; want_creds = "--creds" in flags or late; creds2 = "--creds2" in flags
        untrusted, prep = opt("--untrusted"), opt("--prep")
        # the pre-box gate (#2571): refused before any call. --no-prebox "<reason>" is the loud, logged bypass.
        why_prebox = prebox_error(job, prep, run, d)
        if why_prebox and "--no-prebox" in flags:
            reason = flags[flags.index("--no-prebox") + 1] if flags.index("--no-prebox") + 1 < len(flags) else ""
            if not reason.strip() or reason.startswith("--"):
                print('--no-prebox needs a reason: --no-prebox "<why>": refused, nothing created', file=sys.stderr); return 2
            sha_b = (prebox_facts(job, prep)[0] or "unknown")
            line = "%s run=%s sha=%s PREBOX BYPASSED (%s): %s" % (time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), run, sha_b, _clean(why_prebox, 200), _clean(reason, 200))
            print("PREBOX BYPASSED: " + line, file=sys.stderr)
            with open(os.path.join(d, "prebox-bypass.log"), "a") as fh:
                fh.write(line + "\n")
        elif why_prebox:
            print("pre-box check refused the create: %s. Nothing was created. (A bypass is --no-prebox \"<reason>\": logged, never silent.)" % why_prebox, file=sys.stderr); return 2
        stop = roundgate.check(run, flags, d, texts=(job, untrusted, prep), creds=(_text(os.environ.get("BOX_CREDS_FILE", "")),))  # before any call that starts the box
        if stop is not None:
            return stop
        key_wait = os.environ.get("BOX_R2_KEY_WAIT_S", "120")
        if not re.fullmatch(r"[0-9]{1,3}", key_wait) or int(key_wait) > 600:
            print("BOX_R2_KEY_WAIT_S must be from 0 to 600 seconds: refused, nothing created", file=sys.stderr); return 2
        not_active = key_active_error(st, key, wait_s=int(key_wait))
        if not_active is not None:
            print("the R2 key is not active: HEAD %s/keyprobe still reads %s after the wait (it must read 404): nothing was created, the run name is unused" % (key, not_active), file=sys.stderr); return 3
        used = run_markers(st, key)
        if used:
            print("run name %s was used before (markers present or unreadable: %s): pick a new name, nothing was created" % (run, " ".join(used)), file=sys.stderr); return 3
        if os.path.exists(os.path.join(d, "ids.json")):
            print("run %s already has an ids.json in %s: refused (a second create would lose the first box's ids and reuse its urls)" % (run, d), file=sys.stderr); return 2

        if late and untrusted is None:
            print("--creds-late needs --untrusted <file>", file=sys.stderr); return 2
        if creds2 and not late:
            print("--creds2 needs --creds-late (the second release comes after build-done and creds-read)", file=sys.stderr); return 2
        startup_wait = os.environ.get("BOX_STARTED_WAIT_S", "0")
        if not re.fullmatch(r"[0-9]{1,4}", startup_wait) or int(startup_wait) > 3600:
            print("BOX_STARTED_WAIT_S must be from 0 to 3600 seconds: refused, nothing created", file=sys.stderr)
            return 2
        startup_wait = int(startup_wait)
        tune = {}
        bt = os.environ.get("BOX_BUILD_TIMEOUT_S")
        if bt is not None:
            if not re.fullmatch(r"[0-9]{1,5}", bt) or not 60 <= int(bt) <= 21600:
                print("BOX_BUILD_TIMEOUT_S must be from 60 to 21600 seconds: refused, nothing created", file=sys.stderr)
                return 2
            tune["build_timeout_s"] = int(bt)
        if creds2 and os.environ.get("BOX_JOB_TIMEOUT_S") is not None:
            jt = os.environ["BOX_JOB_TIMEOUT_S"]
            if not jt.isdigit() or int(jt) < 60:
                print("BOX_JOB_TIMEOUT_S is not a whole number of seconds, 60 or more: refused, nothing created", file=sys.stderr); return 2
            tune["job_timeout_s"] = int(jt)
        life = creds2_life(dict(DEFAULT_TUNE, **tune)) if creds2 else 0
        if creds2 and life > MAX_URL_LIFE_S:
            print("the creds2 url life is %d s, past the 12 h cap (%d s): lower BOX_BUILD_TIMEOUT_S or BOX_JOB_TIMEOUT_S; refused, nothing created" % (life, MAX_URL_LIFE_S), file=sys.stderr); return 2
        exp = 6 * 86400 - 60
        outputs = os.environ.get("BOX_OUTPUTS", CONFORMANCE_OUTPUTS if "out.tgz" in job else "")
        why = outputs_error(outputs, job)
        if why:
            print(why, file=sys.stderr); return 2
        outs, opt_outs = split_outputs(outputs)
        if "out.tgz" in opt_outs:
            print("out.tgz is the required output of the conformance job and cannot be optional (out.tgz?): refused, nothing created", file=sys.stderr); return 2
        # the creds2 markers get their own short-lived urls, below
        names = [m for m in MARKERS if m not in CREDS2_MARKERS] + ["box.log", "progress.json"] + ["out/" + n for n in outs + opt_outs]
        puts = {n: st.presign("PUT", "%s/%s" % (key, n), exp) for n in names}
        # the creds object has a key no other run shares, and its GET url outlives the build limit, the creds poll and a margin, not 6 days
        creds_name = "creds-%s.env" % _secrets.token_hex(8)
        get = st.presign("GET", "%s/%s" % (key, creds_name), tune.get("build_timeout_s", DEFAULT_TUNE["build_timeout_s"]) + 3600 + 1800) if want_creds else None
        c2 = creds2_name = None
        if creds2:
            creds2_name = "creds2-%s.env" % _secrets.token_hex(8)  # a key no other run shares; the urls live `life` seconds, not 6 days
            c2 = dict(get=st.presign("GET", "%s/%s" % (key, creds2_name), life), puts={m: st.presign("PUT", "%s/%s" % (key, m), life) for m in CREDS2_MARKERS}, deadline=int(time.time()) + life - 60)
        creds_vals = []
        if late and not os.environ.get("BOX_CREDS_FILE"):
            print("note: no BOX_CREDS_FILE: the user-data check covers only the R2 secret and the Vultr key, not the creds you will release", file=sys.stderr)
        if os.environ.get("BOX_CREDS_FILE"):
            creds_vals, absent = creds_values(os.environ["BOX_CREDS_FILE"], os.environ.get("BOX_PUBLIC_KEYS", ""), endpoint=os.environ.get("BOX_R2_ENDPOINT", ""))
            if absent:
                print("note: BOX_PUBLIC_KEYS names %s, not in BOX_CREDS_FILE" % " ".join(absent), file=sys.stderr)
        creds2_vals = []
        if creds2 and not os.environ.get("BOX_CREDS2_FILE"):
            print("note: no BOX_CREDS2_FILE: the user-data check covers only the R2 secret, the Vultr key and creds1, not the creds2 you will release", file=sys.stderr)
        if os.environ.get("BOX_CREDS2_FILE"):  # fail closed: every value is checked, the file is read here and an unreadable file stops the create
            creds2_vals, absent2 = creds_values(os.environ["BOX_CREDS2_FILE"], os.environ.get("BOX_PUBLIC_KEYS", ""), endpoint=os.environ.get("BOX_R2_ENDPOINT", ""))
            if absent2:
                print("note: BOX_PUBLIC_KEYS names %s, not in BOX_CREDS2_FILE" % " ".join(absent2), file=sys.stderr)
        secrets = [os.environ["BOX_R2_SECRET"], os.environ["VULTR_API_KEY"]] + creds_vals + creds2_vals
        region = os.environ.get("BOX_REGION", "lax")
        plan = os.environ.get("BOX_PLAN", "vhf-3c-8gb")
        ud = build_userdata(job, puts, get, secrets, late=late, untrusted=untrusted, prep=prep, outputs=outs, tune=tune or None, creds2=c2, placement=(region, plan))
        probe_error = results_probe_error(st, key)
        if probe_error:
            print("R2 results key could not pass the write check (%s). No Vultr resources were created." % probe_error, file=sys.stderr)
            return 3
        api = Vultr(os.environ["VULTR_API_KEY"])
        kept = []

        def keep_refusal(attempt, status, word, text):
            if word not in KEEP_TEXT_WORDS:
                return
            kept.append("attempt %d: HTTP %03d, reason %s: %s" % (attempt, status, word, text or "(empty answer)"))
            where = "create-refusal/%s.txt" % run   # outside box/<run>/, which teardown purges
            code = st.put(where, ("\n".join(kept) + "\n").encode(), timeout=10)
            print("the cleaned Vultr text %s in the results bucket at %s" % ("is" if code in (200, 201, 204) else "could NOT be kept (HTTP %s)" % code, where), file=sys.stderr)

        r = create(api, "pfbox-" + run, ud, region, plan, secrets=secrets, on_refusal=keep_refusal)
        r.update(late=late, creds_name=creds_name)
        if creds2:
            r.update(creds2_name=creds2_name, creds2_wait_s=int(DEFAULT_TUNE["creds2_polls"] * DEFAULT_TUNE["creds2_poll_s"]) + 60, creds2_life_s=life)
        json.dump(r, open(os.path.join(d, "ids.json"), "w"))
        if startup_wait and not wait_started(st, key, startup_wait):
            print("startup marker unreadable after %d seconds: destroying %s" % (startup_wait, run), file=sys.stderr)
            result = destroy_run(api, st, r, d, key)
            print("destroy", result)
            if not result["ok"]:
                print("teardown was not confirmed. Run box.py destroy %s and check both IDs." % run, file=sys.stderr)
            return 1
        print("created", r, "user-data bytes", len(ud)); return 0
    if cmd == "release":
        ids = _ids(d)
        stop = roundgate.check(run, argv[4:], d, creds=(_text(argv[3]),), release=True)  # the creds are what let the box into the account
        if stop is not None:
            return stop
        r = release(st, key, open(argv[3], "rb").read(), late=bool(ids.get("late")), creds_name=ids["creds_name"], state_dir=d)
        print("release", {k: v for k, v in r.items()}); return 0 if r["ok"] else 1
    if cmd == "release2":
        ids = _ids(d)
        if not ids.get("creds2_name"):
            print("run %s was not made with --creds2: nothing to release" % run, file=sys.stderr); return 2
        r = release2(st, key, open(argv[3], "rb").read(), Vultr(os.environ["VULTR_API_KEY"]), ids["instance"], d, wait_s=ids.get("creds2_wait_s", 3660), creds_name=ids["creds2_name"])
        print("release2", {k: v for k, v in r.items()}); return 0 if r["ok"] else 1
    if cmd == "status":
        for m in MARKERS: print(m, st.head("%s/%s" % (key, m)) == 200)  # build-done is set only by --creds-late
        print(progress_line(st, key))
        return 0
    if cmd == "wait":
        flags = argv[3:]; vals = {"--timeout": 18000, "--interval": 30}
        while flags:
            if flags[0] not in vals or len(flags) < 2 or not re.fullmatch(r"[0-9]{1,6}", flags[1]):
                print("usage: box.py wait <run> [--timeout S] [--interval S] (whole seconds): refused", file=sys.stderr); return 2
            vals[flags[0]] = int(flags[1]); flags = flags[2:]
        if vals["--interval"] < 1:
            print("--interval must be at least 1 second: refused", file=sys.stderr); return 2
        rc, line = wait_run(st, key, vals["--timeout"], vals["--interval"])
        print(line); return rc
    if cmd == "fetch":
        outputs = os.environ.get("BOX_OUTPUTS", CONFORMANCE_OUTPUTS)
        why = outputs_error(outputs)
        if why:
            print(why, file=sys.stderr); return 2
        od = argv[3]; os.makedirs(od, exist_ok=True)
        for n in ["box.log"] + ["out/" + x for x in sum(split_outputs(outputs), [])]:
            code, body = st.get("%s/%s" % (key, n))
            if code == 200: open(os.path.join(od, n.replace("/", "_")), "wb").write(body)
            print(n, code)
        return 0
    if cmd == "destroy":
        ids = _ids(d)
        r = destroy_run(Vultr(os.environ["VULTR_API_KEY"]), st, ids, d, key)
        print("destroy", r); return 0 if r["ok"] else 1
    print(__doc__, file=sys.stderr); return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
