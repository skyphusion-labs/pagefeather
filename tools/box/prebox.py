#!/usr/bin/env python3
"""The pre-box check (#2571, #2549): every Cloudflare call the box would make FIRST, made from the operator's machine in about 10 seconds, so a wrong token,
CA id or database login stops here and not after a 20 to 40 minute box build. Stdlib only. No credential is read from a fixed path and none is printed.

  python3 -I tools/box/prebox.py <run> --configs "<cfg list>" --prep <prep.sh> [--label <w5>] [--skip-inventory] [--lat <lat_cf.py>]

<run>        the BOX run name the marker is for (what `box.py create` gets, for example mr1214l-w5)
--label      1 to 8 letters and digits, used in the token and Hyperdrive names (default: <run> without a leading `mr1214l-`)
--configs    the same space list as the job's CONFIGS (a-c70 a-c100 wa-c100 b)
--prep       the prep script the box gets: its PF_SHA= line is what the marker is bound to (box.py create compares it)
--skip-inventory   only while another mr1214l box still runs (its names are not leftovers); the marker records `inventory: skipped`
--lat        lat_cf.py to call (default: the one beside this tools/box tree)
--job        the job script whose creds_keys_ok and WANT rules judge the creds file (default: the latency job.sh beside this tree); --scan: scan.py (default tests/conformance)

The operator's side, by environment (names, not secrets; the files and commands are the operator's, so no credential path lives in the repo):
  PREBOX_BASE_ENV    a KEY=value file: CLOUDFLARE_ACCOUNT_ID, AZ_MYSQL_HOST, HD_CA_CERT_ID and, per config, C70_* or C100_* (USER, PASSWORD, DATABASE)
  PREBOX_MINT_CMD    a command run as `<cmd> <name> <hours>`: mints the box token (the SAME six groups the box gets) for 10 minutes, writes the token to
                     $PREBOX_TOKEN_DIR/<name>.cf (mode 600) and prints one JSON line (stdout only):
                     {"minted": "<32 hex token id>", "groups": ["<the six group names>"], "expires": "YYYY-MM-DDTHH:MM:SSZ", "account": "<32 hex account id>"}
                     The pre-box judges "groups" (exactly the six of WANT_GROUPS), "expires" (at most 20 minutes away) and "account" (the account of the base env);
                     chain.py judges the same fields (6 hours) on the box token, so a mint command that omits one fails HERE, not at chain step 9.
  PREBOX_DEL_CMD     a command run as `<cmd> <token id>`: deletes that token and exits 0 ONLY when the read back says it is gone
  PREBOX_TOKEN_DIR   the directory of the token file

Steps, each named in the one failure line `PREBOX FAIL: <step>` (exit 3): local-check, creds-check (offline: the creds file the box will get, built as chain.py builds it,
judged by the job's own creds_keys_ok and the finalize's scan.py gather, on dummy values), mint, token-check, hyperdrive-create <db>, hyperdrive-verify <db>,
hyperdrive-delete <db>, inventory-clean, token-delete. The token is deleted (and the delete is itself a step) and its file removed on EVERY exit. The marker
`prebox-ok` in the run's state dir (BOX_STATE_DIR, default ~/scratch/box/<run>) is written ONLY when every step passed: run, PF_SHA, configs, UTC time.
`box.py create` refuses a latency job without a marker under 30 minutes old for the same run, sha and configs.
"""
import json, os, re, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import box  # noqa: E402

LAT_DEFAULT = os.path.join(HERE, "jobs", "mr1214-latency", "lat_cf.py")
CONFIGS_OK = ("a-c70", "a-c100", "wa-c100", "b")
# The id of an account CA certificate is a UUID WITH dashes (36 characters). lat_cf.py also accepts 32 hex, and a Hyperdrive create with that form answered
# an error on box w2; so the pre-box refuses it before any call (the job and the README state the same).
CA_UUID = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
SPRINT_HOST = "rc1212-mysql.mysql.database.azure.com"
ACCOUNT_RE = r"32ce15b8[0-9a-f]{24}"
WANT_GROUPS = {"Workers Scripts Write", "Workers KV Storage Write", "Workers R2 Storage Write", "Hyperdrive Write", "Workers Observability Read",
               "Account: SSL and Certificates Read"}
PREBOX_MAX_LIFE_S = 20 * 60
VALUE_CHARS = re.compile(r"^[A-Za-z0-9_.:@+/=-]*$")  # what the job's creds_keys_ok accepts in a value
TOKEN_HOURS = "0.17"
HD_ORIGIN_LIMIT = "60"  # the product default since #2597 (site cap 70); the job sets the same value, so a pass here proves the limit the box will set


class Fail(Exception):
    pass


def read_env_file(path):
    """KEY=value lines (an `export ` prefix and quotes are allowed), as a dict. Values are never printed."""
    out = {}
    try:
        for line in open(path):
            line = line.strip()
            if line.startswith("export "):
                line = line[7:].lstrip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            out[k.strip()] = v.strip().strip("'\"")
    except OSError:
        raise Fail("local-check: PREBOX_BASE_ENV cannot be read")
    return out


def dbs_of(configs):
    out = []
    for c in configs:
        d = {"a-c70": "c70", "a-c100": "c100", "wa-c100": "c100"}.get(c)
        if d and d not in out:
            out.append(d)
    return out


def local_check(run, label, configs, env):
    """Every check that needs no call. A failure names the step and the KEY, never a value."""
    if not re.fullmatch(r"[a-z0-9-]{1,40}", run) or not run.replace("-", "").isalnum():
        raise Fail("local-check: the run is not letters, digits and dashes")
    if not re.fullmatch(r"[a-z0-9]{1,8}", label):
        raise Fail("local-check: the label is not 1 to 8 letters and digits")
    if not configs or any(c not in CONFIGS_OK for c in configs) or len(set(configs)) != len(configs):
        raise Fail("local-check: --configs must be distinct names from: %s" % " ".join(CONFIGS_OK))
    need = ["CLOUDFLARE_ACCOUNT_ID"]
    if dbs_of(configs):
        need += ["AZ_MYSQL_HOST", "HD_CA_CERT_ID"]
    for d in dbs_of(configs):
        need += ["%s_%s" % (d.upper(), k) for k in ("USER", "PASSWORD", "DATABASE")]
    missing = [k for k in need if not env.get(k)]
    if missing:
        raise Fail("local-check: PREBOX_BASE_ENV lacks %s" % " ".join(missing))
    if not re.fullmatch(ACCOUNT_RE, env["CLOUDFLARE_ACCOUNT_ID"]):
        raise Fail("local-check: CLOUDFLARE_ACCOUNT_ID is not this org's account (the 32 hex id that starts 32ce15b8)")
    if dbs_of(configs):
        if not CA_UUID.fullmatch(env["HD_CA_CERT_ID"]):
            raise Fail("local-check: HD_CA_CERT_ID is not a UUID with dashes (36 characters): a 32 hex id fails the Hyperdrive create (box w2)")
        if env["AZ_MYSQL_HOST"] != SPRINT_HOST:
            raise Fail("local-check: AZ_MYSQL_HOST is not the exact sprint host")


# ---- the creds file the box will get (#2571, box w5): ONLY the keys the job WANTs for its CONFIGS, built here exactly as the chain's release builds it, and judged by the
# job's OWN functions (creds_keys_ok and the WANT rules, read out of job.sh), then by the same `scan.py gather` call the job's finalize makes. Box w5 died because the
# whole base env (it holds the C70_* keys) was released for CONFIGS=wa-c100: creds_keys_ok stopped at "a key that is not in the fixed list", and the finalize then hid why.
JOB_DEFAULT = os.path.join(HERE, "jobs", "mr1214-latency", "job.sh")
SCAN_DEFAULT = os.path.join(HERE, "..", "..", "tests", "conformance", "scan.py")


def _job_script(job_text, configs, tail):
    """A bash script made of the job's own `has*` helpers, `creds_keys_ok` and the WANT rules, with CONFIGS set, then `tail`. Nothing else of the job runs."""
    fns = re.findall(r"^(?:has|has_a|has_plain_a|has_c100)\(\) \{.*$", job_text, re.M)
    m = re.search(r"^creds_keys_ok\(\) \{\n.*?^\}\n", job_text, re.M | re.S)
    want = re.findall(r"^(?:WANT=.*|has\w* [^\n]*&& WANT=.*)$", job_text, re.M)
    if not m or len(fns) < 4 or not want:
        raise Fail("creds-check: job.sh has no creds_keys_ok, has* helpers or WANT rules to read")
    return "set -u\nCONFIGS=%s\n%s\n%s\n%s\n%s\n" % (box._sh(" ".join(configs)), "\n".join(fns), m.group(0), "\n".join(want), tail)


def job_want(job_path, configs):
    """The key names the job WANTs for these configs: the job's own rules run under bash."""
    text = open(job_path).read()
    p = subprocess.run(["bash", "-c", _job_script(text, configs, 'printf "%s\\n" "$WANT"')], capture_output=True, text=True)
    if p.returncode != 0 or not p.stdout.strip():
        raise Fail("creds-check: the job's WANT rules did not run")
    return p.stdout.split()


def creds_text(want, source):
    """The creds.env text: exactly the WANT keys, in order, values from `source` (a dict). A wanted key the source lacks is a Fail naming the key; the keys of the
    source that the job does not want are NEVER written (the base env holds C70_* and C100_* both)."""
    missing = [k for k in want if not source.get(k)]
    if missing:
        raise Fail("creds-check: the base env lacks %s" % " ".join(missing))
    return "".join("%s=%s\n" % (k, source[k]) for k in want)


def creds_keys_message(job_path, configs, text):
    """None when the job's creds_keys_ok accepts this creds text for these configs, else its one message (key names and line numbers, never a value)."""
    jt = open(job_path).read()
    d = tempfile.mkdtemp(prefix="credsck.")
    try:
        f = os.path.join(d, "creds.env")
        fd = os.open(f, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600); os.write(fd, text.encode()); os.close(fd)
        p = subprocess.run(["bash", "-c", _job_script(jt, configs, 'creds_keys_ok "$1" "$WANT"'), "bash", f], capture_output=True, text=True)
        return None if p.returncode == 0 else (p.stdout + p.stderr).strip().splitlines()[0][:200]
    finally:
        subprocess.run(["rm", "-rf", d])


def gather_check(job_path, text, scan_py):
    """The job's finalize `scan.py gather` call (its --need and --env names are read out of job.sh), run on the would-be creds with the environment the job has after it
    sourced them. A refusal is a Fail with scan.py's own line."""
    jt = open(job_path).read()
    m = re.search(r'scan\.py" gather --out "\$vf" --need (\S+) --env (\S+) --env-file', jt)
    if not m:
        raise Fail("creds-check: job.sh has no scan.py gather call to repeat")
    if not os.path.isfile(scan_py):
        raise Fail("creds-check: scan.py is not at %s" % scan_py)
    env = {k: v for k, v in os.environ.items() if k not in ("CLOUDFLARE_API_TOKEN", "C70_PASSWORD", "C100_PASSWORD")}
    for line in text.splitlines():
        k, _, v = line.partition("=")
        env[k] = v
    d = tempfile.mkdtemp(prefix="gathck.")
    try:
        f = os.path.join(d, "creds.env"); fd = os.open(f, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600); os.write(fd, text.encode()); os.close(fd)
        p = subprocess.run([sys.executable, "-I", scan_py, "gather", "--out", os.path.join(d, "vals"), "--need", m.group(1), "--env", m.group(2), "--env-file", f], env=env, capture_output=True, text=True)
        if p.returncode != 0:
            raise Fail("creds-check: scan.py gather refuses (%s)" % ((p.stderr.strip().splitlines() or ["no message"])[-1][:160]))
    finally:
        subprocess.run(["rm", "-rf", d])


def min_value_len(scan_py):
    """The shortest secret the finalize's gather accepts: redact.MIN_VALUE, read from redact.py beside scan.py."""
    try:
        m = re.search(r"^MIN_VALUE\s*=\s*(\d+)", open(os.path.join(os.path.dirname(os.path.abspath(scan_py)), "redact.py")).read(), re.M)
    except OSError:
        m = None
    if not m:
        raise Fail("creds-check: redact.py has no MIN_VALUE to judge the secrets by")
    return int(m.group(1))


def real_values_check(want, base, scan_py):
    """The REAL values of the base env (never printed, never their text in a message): a character outside the job's value set, or a secret-named value shorter than
    redact.MIN_VALUE, is refused here and not at the chain's release or the job's finalize. The token is a dummy at this point (it is minted later)."""
    short = min_value_len(scan_py)
    for k in want:
        if k == "CLOUDFLARE_API_TOKEN":
            continue
        v = base.get(k, "")
        if not VALUE_CHARS.match(v):
            raise Fail("creds-check: the value of %s has a character outside A-Za-z0-9_.:@+/=-" % k)
        if re.search(r"PASS|SECRET|TOKEN|KEY|PW", k) and len(v) < short:
            raise Fail("creds-check: the value of %s is shorter than %d characters" % (k, short))


def creds_dryrun(job_path, configs, base, scan_py):
    """Offline, seconds: the creds file as release() will build it (dummy values), the REAL values of the base env judged, then the job's creds_keys_ok, then the finalize's gather."""
    try:
        want = job_want(job_path, configs)
    except OSError:
        raise Fail("creds-check: the job script cannot be read")
    real_values_check(want, base, scan_py)
    dummy = "dummy" + "x" * 30
    src = {k: dummy for k in set(base) | {"CLOUDFLARE_API_TOKEN"}}
    text = creds_text(want, src)
    msg = creds_keys_message(job_path, configs, text)
    if msg:
        raise Fail("creds-check: the job's creds_keys_ok refuses the creds file: %s" % msg)
    gather_check(job_path, text, scan_py)


def chain_left(expires):
    """Seconds from now to an ISO UTC time, or None when it does not read."""
    import calendar
    try:
        return calendar.timegm(time.strptime(str(expires), "%Y-%m-%dT%H:%M:%SZ")) - time.time()
    except ValueError:
        return None


def run_cmd(argv, env, step, capture=False):
    """Run a command and return (rc, stdout). Output the operator needs goes through; a secret is in the environment only, never argv."""
    p = subprocess.run(argv, env=env, stdout=subprocess.PIPE if capture else None, stderr=None, text=True)
    return p.returncode, (p.stdout or "")


def main(argv):
    args = list(argv)
    if len(args) < 1 or args[0].startswith("-"):
        print(__doc__, file=sys.stderr); return 2

    def opt(name, default=None):
        if name in args:
            i = args.index(name)
            return args[i + 1] if i + 1 < len(args) else default
        return default
    run = args[0]
    label = opt("--label") or (run[len("mr1214l-"):] if run.startswith("mr1214l-") else run)
    configs = (opt("--configs") or "").split()
    prep_path = opt("--prep")
    lat = opt("--lat", LAT_DEFAULT)
    skip_inv = "--skip-inventory" in args
    state_dir = os.environ.get("BOX_STATE_DIR") or os.path.expanduser("~/scratch/box/" + run)
    try:
        os.makedirs(state_dir, mode=0o700, exist_ok=True)
    except OSError:
        print("PREBOX FAIL: local-check: the state dir cannot be made"); return 3
    marker = os.path.join(state_dir, box.PREBOX_MARKER)
    try:
        os.remove(marker)  # a failed run must leave NO marker, an older pass included
    except FileNotFoundError:
        pass
    token_id = None
    token_file = None
    work = tempfile.mkdtemp(prefix="prebox.")
    failure = None
    inventory = "skipped" if skip_inv else "clean"
    try:
        try:
            if not prep_path:
                raise Fail("local-check: --prep <prep.sh> is required (its PF_SHA= line binds the marker)")
            try:
                sha = box.PREBOX_SHA.search(open(prep_path).read())
            except OSError:
                raise Fail("local-check: --prep cannot be read")
            if not sha:
                raise Fail("local-check: --prep holds no PF_SHA=<40 hex> line")
            sha = sha.group(1)
            for k in ("PREBOX_BASE_ENV", "PREBOX_MINT_CMD", "PREBOX_DEL_CMD", "PREBOX_TOKEN_DIR"):
                if not os.environ.get(k):
                    raise Fail("local-check: %s is not set" % k)
            if not os.path.isfile(lat):
                raise Fail("local-check: lat_cf.py is not at %s" % lat)
            base = read_env_file(os.environ["PREBOX_BASE_ENV"])
            local_check(run, label, configs, base)
            creds_dryrun(opt("--job", JOB_DEFAULT), configs, base, opt("--scan", SCAN_DEFAULT))
            print("pre-box %s: configs %s, sha %s" % (run, " ".join(configs), sha[:12]))
            # mint: a short token by the SAME path the box token comes from (the operator's command)
            name = "mr1214l-pb%s" % label
            tfile = os.path.join(os.environ["PREBOX_TOKEN_DIR"], name + ".cf")
            token_file = tfile
            rc, out = run_cmd(os.environ["PREBOX_MINT_CMD"].split() + [name, TOKEN_HOURS], dict(os.environ), "mint", capture=True)
            m = None
            try:
                m = json.loads(out.strip().splitlines()[-1]) if out.strip() else None
            except ValueError:
                m = None
            if isinstance(m, dict) and isinstance(m.get("minted"), str) and re.fullmatch(r"[0-9a-f]{32}", m["minted"]):
                token_id = m["minted"]  # set first: a token that was made is deleted on every exit, even when the rest of the mint step failed
            if rc != 0 or token_id is None:
                raise Fail("mint: the mint command failed or printed no token id")
            if set(m.get("groups") or []) != WANT_GROUPS or len(m.get("groups") or []) != 6:
                raise Fail("mint: the token does not hold exactly the six groups (the mint output has no \"groups\" or the wrong ones)")
            left = chain_left(m.get("expires"))
            if left is None or left > PREBOX_MAX_LIFE_S:
                raise Fail("mint: the mint output has no readable \"expires\", or it is more than 20 minutes away")
            if m.get("account") != base["CLOUDFLARE_ACCOUNT_ID"]:
                raise Fail("mint: the token is not on the account of the base env (the mint output has no \"account\" or another one)")
            try:
                tok = open(tfile).read().strip()
            except OSError:
                raise Fail("mint: the token file is not at PREBOX_TOKEN_DIR/%s.cf" % name)
            if not tok:
                raise Fail("mint: the token file is empty")
            env = dict(os.environ, CLOUDFLARE_API_TOKEN=tok, CLOUDFLARE_ACCOUNT_ID=base["CLOUDFLARE_ACCOUNT_ID"])
            for k in ("AZ_MYSQL_HOST", "HD_CA_CERT_ID", "C70_PASSWORD", "C100_PASSWORD"):
                if k in base:
                    env[k] = base[k]
            ca = base.get("HD_CA_CERT_ID")
            latc = [sys.executable, "-I", lat]
            wfp = ["--wfp"] if any(c.startswith("wa-") for c in configs) else []
            rc, _ = run_cmd(latc + ["token-check"] + (["--ca-id", ca] if ca else []) + wfp, env, "token-check")
            if rc != 0:
                raise Fail("token-check")
            made = os.path.join(work, "made.txt")
            open(made, "w").close()
            for d in dbs_of(configs):
                u, db, pv = base[d.upper() + "_USER"], base[d.upper() + "_DATABASE"], d.upper() + "_PASSWORD"
                rc, out = run_cmd(latc + ["hyperdrive-create", "mr1214l-hdpb" + d, "--host", base["AZ_MYSQL_HOST"], "--port", "3306", "--database", db, "--user", u,
                                          "--password-env", pv, "--ca-id", ca, "--origin-connection-limit", HD_ORIGIN_LIMIT, "--made-file", made], env, "hyperdrive-create", capture=True)
                hid = out.strip().splitlines()[-1].strip() if out.strip() else ""
                if rc != 0 or not hid:
                    raise Fail("hyperdrive-create %s" % d)
                vrc, _ = run_cmd(latc + ["hyperdrive-verify", hid, "--ca-id", ca, "--user", u, "--database", db, "--origin-connection-limit", HD_ORIGIN_LIMIT], env, "hyperdrive-verify")
                drc, _ = run_cmd(latc + ["hyperdrive-delete", hid, "--made-file", made], env, "hyperdrive-delete")  # always: a verify that failed must not leave the config
                if vrc != 0:
                    raise Fail("hyperdrive-verify %s%s" % (d, "" if drc == 0 else " (and the delete failed: config id %s is left, remove it by name)" % hid))
                if drc != 0:
                    raise Fail("hyperdrive-delete %s (config id %s is left, remove it by name)" % (d, hid))
            if skip_inv:
                print("inventory-clean: SKIPPED (another box is live)")
            else:
                rc, _ = run_cmd(latc + ["inventory-clean"], env, "inventory-clean", capture=True)
                if rc != 0:
                    run_cmd(latc + ["inventory"], env, "inventory")
                    raise Fail("inventory-clean: owned names are left on the account")
        except Fail as e:
            failure = str(e)
    finally:
        # the token is deleted on EVERY exit, and the delete is a step of its own: a token left alive fails the pre-box
        if token_id:
            rc, _ = run_cmd(os.environ.get("PREBOX_DEL_CMD", "false").split() + [token_id], dict(os.environ), "token-delete")
            if rc != 0:
                failure = (failure + "; " if failure else "") + "token-delete: the token %s was NOT confirmed deleted: delete it by hand" % token_id[:8]
        if token_file:
            try:
                os.remove(token_file)
            except OSError:
                pass
        subprocess.run(["rm", "-rf", work])
    if failure:
        print("PREBOX FAIL: %s" % failure)
        return 3
    doc = box.write_prebox_marker(state_dir, run, sha, configs, inventory)
    print("PREBOX OK: run=%s sha=%s configs=%s inventory=%s at=%s" % (doc["run"], doc["sha"], " ".join(doc["configs"]), doc["inventory"], doc["at_utc"]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
