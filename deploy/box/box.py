#!/usr/bin/env python3
"""A throwaway Vultr box for a heavy job, with a one-shot creds handoff (#1327). Stdlib only.

  box.py create  <run> <job-script> [--creds | --creds-late --untrusted <file> [--prep <file>]]
                                                make the firewall (one sentinel rule: no inbound), then the box.
                                                --creds-late: <untrusted> runs FIRST as a non-root user with no creds; <job-script>
                                                runs as root only after build-done and the creds (see build_userdata).
                                                A run name that already has an ids.json is refused.
  box.py release <run> <creds-file>             put the creds at the box's ONE presigned GET, wait for its read marker,
                                                delete them (always, even on Ctrl-C), read back 404 (a HEAD that still finds
                                                them FAILS). A --creds-late run is REFUSED unless build-done reads 200 and
                                                FAILED and done read 404.
  box.py status  <run>                          the box's markers in R2 (started, build-done, creds-read, done, FAILED)
  box.py fetch   <run> <out-dir>                download the box's outputs
  box.py destroy <run>                          delete the instance, then the firewall; read both back gone; read the creds
                                                object (delete it if there) and fail unless it reads 404

The job script runs as root on Ubuntu 24.04 from cloud-init. It writes its outputs to /root/out/ (each file there is PUT
to R2 at the end) and may read /root/creds.env (present only with --creds, after release). The user-data carries ONLY
presigned urls: build_userdata refuses it if any creds value, or its base64, is in it (the user-data stays readable from
the Vultr API and the instance metadata for the box's whole life).

Environment: VULTR_API_KEY; BOX_CREDS_FILE (every value is checked against the user-data) and BOX_PUBLIC_KEYS (names of
its keys that are identifiers, exempt; #1405); BOX_R2_ENDPOINT, BOX_R2_BUCKET, BOX_R2_KEY_ID, BOX_R2_SECRET (an R2 S3 key for the results
bucket); BOX_REGION (lax), BOX_PLAN (vhf-3c-8gb). State (ids) goes to $BOX_STATE_DIR (default ~/scratch/box/<run>).
"""
import base64, json, os, re, secrets as _secrets, sys, time, urllib.error, urllib.parse, urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import presign as _presign  # noqa: E402

PREFIX = "box/"  # results and markers live under <bucket>/box/<run>/
MARKERS = ("started", "build-done", "creds-read", "done", "FAILED")


class SecretInUserData(Exception):
    """A creds value (or its base64) is in the user-data. The message never repeats the value."""


class S3:
    """R2 by presigned urls only: the key never leaves this process; every request is a presigned url."""
    def __init__(self, endpoint, bucket, key_id, secret):
        self.ep, self.bucket, self.kid, self.sec = endpoint, bucket, key_id, secret

    def presign(self, method, key, expires_s):
        return _presign.presign(method, self.ep, self.bucket, key, self.kid, self.sec, expires_s)

    def _do(self, method, key, data=None):
        r = urllib.request.Request(self.presign(method, key, 300), data=data, method=method)
        try:
            with urllib.request.urlopen(r, timeout=120) as x:
                return x.status, x.read()
        except urllib.error.HTTPError as e:
            return e.code, b""
        except (urllib.error.URLError, OSError):  # a network error is "not answered" (0), never an exception that skips a delete
            return 0, b""

    def put(self, key, data): return self._do("PUT", key, data)[0]
    def get(self, key): return self._do("GET", key)
    def delete(self, key): return self._do("DELETE", key)[0]
    def head(self, key): return self._do("HEAD", key)[0]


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


def build_userdata(job_script, puts, get, secrets, outputs_note=True, late=False, untrusted=None, prep=None, outputs=(), tune=None):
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
    The operator runs `release` only after the build-done marker (and `release` refuses before it)."""
    t = dict(build_timeout_s=7200, creds_polls=240, creds_poll_s=15)
    t.update(tune or {})
    puts_decl = " ".join("[%s]=%s" % (n, _sh(u)) for n, u in sorted(puts.items()))
    b64 = lambda x: _sh(base64.b64encode(x.encode()).decode())
    req = " ".join(_sh(o) for o in outputs)
    lines = [
        "#!/bin/bash",
        "# deploy/box user-data (#1327): presigned urls only, no credential.",
        "exec > /root/box.log 2>&1",
        "# cloud-init runs user-data with no HOME; a set -u job that reads it would stop (#1405).",
        "export HOME=/root",
        "set -m",  # each background job gets its own process group, so a kill reaches its children (ernst N2)
        "declare -A PUT=( %s )" % puts_decl,
        'put() { [ -n "${PUT[$2]:-}" ] || { echo "no put url for $2"; return 0; }; curl -fsS --retry 3 -T "$1" "${PUT[$2]}" > /dev/null || echo "put failed: $2"; }',
        'mark() { date -u +%FT%TZ > /root/.m; put /root/.m "$1"; }',
        "REQ=( %s )" % req,
        # finish <rc>: ONE exit path. The creds file is removed, every output is shipped, a required output that is absent or empty
        # turns rc into 1 (pc1202 M6), and the terminal marker is written.
        'finish() { local rc=$1 jrc=$1 f; rm -f /root/creds.env /root/creds.env.part /root/get.cfg',
        '  for f in /root/out/*; do [ -f "$f" ] && put "$f" "out/$(basename "$f")"; done',
        '  for f in "${REQ[@]}"; do [ -s "/root/out/$f" ] || { echo "required output missing or empty: $f"; rc=1; }; done',
        '  echo "job script rc $jrc, final rc $rc"; put /root/box.log box.log; [ "$rc" = 0 ] && mark done || mark FAILED; exit "$rc"; }',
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
        "mkdir -p /root/out; mark started",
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
            "  mark build-done",
        ] + poll("  ") + [
            "  if [ -s /root/creds.env ]; then mark creds-read; bash /root/job.sh; finish $?; else echo 'no creds.env'; finish 1; fi",
            "fi",
            "finish 1",
        ]
    elif get:
        lines += poll("") + [
            '[ -s /root/creds.env ] || { echo "no creds.env"; finish 1; }',
            "mark creds-read",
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


def run_markers(st, key):
    """The markers already in R2 under this run name (HEAD must read 404 for each; anything else counts as present, fail
    closed). A reused name reads the old run's `done` as the new run's (#1668, TM-BL1203 MUST 15)."""
    return [m for m in MARKERS if st.head("%s/%s" % (key, m)) != 404]


def _sh(s):
    return "'" + str(s).replace("'", "'\\''") + "'"


def release(st, run, creds_bytes, wait_s=3600, poll_s=15, _skip_delete_for_test=False, late=False, creds_name="creds.env"):
    """Put the creds at <run>/<creds_name>, wait for <run>/creds-read, then delete the creds and read back 404.
    The creds are deleted whether or not the box read them, and whether or not this function is interrupted (Ctrl-C, a network
    error): the delete is in a finally. ok only when read AND the HEAD after is 404.
    late (B1): a --creds-late run is REFUSED, nothing put, unless build-done reads 200 and FAILED and done read 404. A box
    whose build failed, or has not finished, never gets the creds."""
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


class Vultr:
    def __init__(self, key, base="https://api.vultr.com/v2"):
        self.key, self.base = key, base

    def call(self, method, path, body=None):
        r = urllib.request.Request(self.base + path, data=None if body is None else json.dumps(body).encode(), method=method,
                                   headers={"Authorization": "Bearer " + self.key, "Content-Type": "application/json"})
        try:
            with urllib.request.urlopen(r, timeout=60) as x:
                b = x.read().decode()
                return x.status, (json.loads(b) if b.strip() else {})
        except urllib.error.HTTPError as e:
            return e.code, {}


def create(api, label, user_data, region, plan, os_id=2284, v6_wait_s=60, v6_poll_s=5):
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
    st, inst = api.call("POST", "/instances", {"region": region, "plan": plan, "os_id": os_id, "label": label, "hostname": label,
                                               "firewall_group_id": fwid, "backups": "disabled", "tags": [label], "enable_ipv6": False,
                                               "user_data": base64.b64encode(user_data.encode()).decode()})
    if st not in (200, 201, 202):
        api.call("DELETE", "/firewalls/" + fwid)
        raise SystemExit("instance create: HTTP %s (the firewall is deleted)" % st)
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
        d = destroy(api, iid, fwid, settle_s=v6_poll_s)
        raise SystemExit("the box %s an IPv6 address (%s); it is destroyed (ok=%s) and the run stops"
                         % ("has" if v6 else "did not report", "v6_main_ip set" if v6 else "no read-back", d["ok"]))
    return {"instance": iid, "firewall": fwid, "hourly_usd": p.get("hourly_cost"), "v6_main_ip": v6 or ""}


def destroy(api, instance_id, firewall_id, settle_s=20, st=None, creds_key=None):
    """Delete the instance, then the firewall; read both back gone. With st and creds_key it also reads the creds object: if it is
    there it is deleted, and the destroy FAILS unless the object then reads 404 (M3: an interrupted release must not leave it)."""
    out = {"instance_delete": api.call("DELETE", "/instances/" + instance_id)[0] if instance_id else None}
    time.sleep(settle_s)  # Vultr detaches the firewall from a deleted instance a few seconds later
    out["firewall_delete"] = api.call("DELETE", "/firewalls/" + firewall_id)[0] if firewall_id else None
    _, i = api.call("GET", "/instances?per_page=500")
    _, f = api.call("GET", "/firewalls?per_page=500")
    out["instance_left"] = any(x.get("id") == instance_id for x in i.get("instances") or [])
    out["firewall_left"] = any(x.get("id") == firewall_id for x in f.get("firewall_groups") or [])
    out["ok"] = not out["instance_left"] and not out["firewall_left"]
    if st is not None and creds_key:
        out["creds_found"] = st.head(creds_key) != 404
        if out["creds_found"]:
            st.delete(creds_key)
        out["creds_left"] = st.head(creds_key) != 404
        out["ok"] = out["ok"] and not out["creds_left"]
    return out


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


def creds_values(path, public=""):
    """The values of a creds file that the user-data check must refuse, and the public keys it did not find.
    Fail closed: every value is checked, unless its key is named in `public` (BOX_PUBLIC_KEYS: space-separated names of
    known identifiers, such as ACCOUNT_ID or a site name). No name pattern decides it, because a
    secret can sit under any name (a DATABASE_URL with a password in it). Returns (values, listed keys absent from the file)."""
    pub = set(public.split())
    vals, seen = [], set()
    for line in open(path):
        line = line.strip()
        if line.startswith("export "):
            line = line[7:].lstrip()
        if line and not line.startswith("#") and "=" in line:
            k, v = line.split("=", 1)
            k = k.strip(); seen.add(k)
            if k not in pub:
                vals.append(v.strip().strip("'\""))
    return vals, sorted(pub - seen)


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
        used = run_markers(st, key)
        if used:
            print("run name %s was used before (markers present or unreadable: %s): pick a new name, nothing was created" % (run, " ".join(used)), file=sys.stderr); return 3
        if os.path.exists(os.path.join(d, "ids.json")):
            print("run %s already has an ids.json in %s: refused (a second create would lose the first box's ids and reuse its urls)" % (run, d), file=sys.stderr); return 2
        flags = argv[4:]
        def opt(name):
            return open(flags[flags.index(name) + 1]).read() if name in flags else None
        job = open(argv[3]).read(); late = "--creds-late" in flags; want_creds = "--creds" in flags or late
        untrusted, prep = opt("--untrusted"), opt("--prep")
        if late and untrusted is None:
            print("--creds-late needs --untrusted <file>", file=sys.stderr); return 2
        exp = 6 * 86400 - 60
        why = outputs_error(os.environ.get("BOX_OUTPUTS", ""), job)
        if why:
            print(why, file=sys.stderr); return 2
        outs, opt_outs = split_outputs(os.environ.get("BOX_OUTPUTS", ""))
        if "out.tgz" in opt_outs:
            print("out.tgz is the required output of the conformance job and cannot be optional (out.tgz?): refused, nothing created", file=sys.stderr); return 2
        names = list(MARKERS) + ["box.log"] + ["out/" + n for n in outs + opt_outs]
        puts = {n: st.presign("PUT", "%s/%s" % (key, n), exp) for n in names}
        # the creds object has a key no other run shares, and its GET url outlives the build limit, the creds poll and a margin, not 6 days
        creds_name = "creds-%s.env" % _secrets.token_hex(8)
        get = st.presign("GET", "%s/%s" % (key, creds_name), 7200 + 3600 + 1800) if want_creds else None
        creds_vals = []
        if late and not os.environ.get("BOX_CREDS_FILE"):
            print("note: no BOX_CREDS_FILE: the user-data check covers only the R2 secret and the Vultr key, not the creds you will release", file=sys.stderr)
        if os.environ.get("BOX_CREDS_FILE"):
            creds_vals, absent = creds_values(os.environ["BOX_CREDS_FILE"], os.environ.get("BOX_PUBLIC_KEYS", ""))
            if absent:
                print("note: BOX_PUBLIC_KEYS names %s, not in BOX_CREDS_FILE" % " ".join(absent), file=sys.stderr)
        secrets = [os.environ["BOX_R2_SECRET"], os.environ["VULTR_API_KEY"]] + creds_vals
        ud = build_userdata(job, puts, get, secrets, late=late, untrusted=untrusted, prep=prep, outputs=outs)
        r = create(Vultr(os.environ["VULTR_API_KEY"]), "pfbox-" + run, ud, os.environ.get("BOX_REGION", "lax"), os.environ.get("BOX_PLAN", "vhf-3c-8gb"))
        r.update(late=late, creds_name=creds_name)
        json.dump(r, open(os.path.join(d, "ids.json"), "w"))
        print("created", r, "user-data bytes", len(ud)); return 0
    if cmd == "release":
        ids = _ids(d)
        r = release(st, key, open(argv[3], "rb").read(), late=bool(ids.get("late")), creds_name=ids["creds_name"])
        print("release", {k: v for k, v in r.items()}); return 0 if r["ok"] else 1
    if cmd == "status":
        for m in MARKERS: print(m, st.head("%s/%s" % (key, m)) == 200)  # build-done is set only by --creds-late
        return 0
    if cmd == "fetch":
        why = outputs_error(os.environ.get("BOX_OUTPUTS", ""))
        if why:
            print(why, file=sys.stderr); return 2
        od = argv[3]; os.makedirs(od, exist_ok=True)
        for n in ["box.log"] + ["out/" + x for x in sum(split_outputs(os.environ.get("BOX_OUTPUTS", "")), [])]:
            code, body = st.get("%s/%s" % (key, n))
            if code == 200: open(os.path.join(od, n.replace("/", "_")), "wb").write(body)
            print(n, code)
        return 0
    if cmd == "destroy":
        ids = _ids(d)
        r = destroy(Vultr(os.environ["VULTR_API_KEY"]), ids["instance"], ids["firewall"], st=st, creds_key="%s/%s" % (key, ids.get("creds_name", "creds.env")))
        print("destroy", r); return 0 if r["ok"] else 1
    print(__doc__, file=sys.stderr); return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
