#!/usr/bin/env python3
"""The lead's hand-off between two latency boxes as ONE command (#2571, from the lead kit's w5chain.sh). Stdlib only. It stops at the FIRST failed step and
names it: `CHAIN STOP: <step>: <why>` (exit 3). No step waits on a person.

  python3 -I tools/box/chain.py --new <run> --job <job.sh> --untrusted <untrusted.sh> --prep <prep.sh> --configs "<cfg list>"
                                [--old <run> --old-token-id <id>] [--prebox-label <w5>] [--out-dir <dir>] [--state-root <dir>]
                                [--az-rg <rg> --az-server <server>] [--build-cap-s N] [--old-cap-s N] [--poll-s N]

Steps, in order (a step that does not apply is skipped, and the line says so):
  create        box.py create <new> <job> --creds-late --untrusted --prep   (the pre-box gate of box.py applies: a fresh `prebox.py --skip-inventory` marker is
                                                                            needed while the old box still runs)
  azure-rule    the new box's IP from the Vultr API, the Azure MySQL firewall rule for it (az), read back
  new-build     wait for build-done of the new box (FAILED, or the cap, stops the chain)
  old-done      wait for done or FAILED of the old box (its own outputs come back either way), cap --old-cap-s (default 18000 s = 5 h: a four-cell latency job runs about 4 h 20 m, and the box token lives 6 h)
  old-fetch     box.py fetch <old>; out.tgz must be there and not empty
  old-destroy   box.py destroy <old> (both reads back are box.py's own)
  old-token     delete the old box's Cloudflare token (PREBOX_DEL_CMD <id>; exit 0 only when it reads back gone)
  prebox        the full pre-box (prebox.py, inventory clean: the account is empty now)
  mint          the new box's 6 hour token (PREBOX_MINT_CMD <name> 6), and the policy read back: exactly the six groups, life at most 6 h 10 min
  release       box.py release <new> <creds file>: ONLY the keys the job WANTs for its CONFIGS (read out of the job: a base env with C70_* keys never goes to a wa-c100 box),
                judged by the job's own creds_keys_ok before the put; the file is removed after, the token file too
The environment is the same as box.py and prebox.py (BOX_R2_*, VULTR_API_KEY, PREBOX_BASE_ENV, PREBOX_MINT_CMD, PREBOX_DEL_CMD, PREBOX_TOKEN_DIR); no credential path
is in this file. BOX_STATE_DIR is set per run from --state-root (default ~/scratch/box).
"""
import json, os, re, subprocess, sys, tempfile, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import box, prebox  # noqa: E402

BOXPY = os.path.join(HERE, "box.py")
PREBOXPY = os.path.join(HERE, "prebox.py")
WANT_GROUPS = prebox.WANT_GROUPS
MAX_LIFE_S = 6 * 3600 + 600
AZ_RG, AZ_SERVER = "rg-rc1212-mysql", "rc1212-mysql"


class Stop(Exception):
    def __init__(self, step, why):
        Exception.__init__(self, "%s: %s" % (step, why))
        self.step, self.why = step, why


class Real:
    """The effects. A test replaces this whole object."""
    def run(self, argv, env=None):
        p = subprocess.run(argv, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True)
        return p.returncode, p.stdout or ""

    def instance_ip(self, instance_id):
        st, j = box.Vultr(os.environ["VULTR_API_KEY"]).call("GET", "/instances/%s" % instance_id)
        return (j.get("instance") or {}).get("main_ip") if st == 200 else None

    def now(self): return time.time()
    def sleep(self, s): time.sleep(s)
    def say(self, line): print(line, flush=True)


def state_dir(a, run):
    return os.path.join(a["state_root"], run)


def box_run(a, d, sub, run, *rest):
    env = dict(os.environ, BOX_STATE_DIR=state_dir(a, run))
    return d.run([sys.executable, "-I", BOXPY, sub, run] + list(rest), env)


def status_of(a, d, run):
    """(markers dict, last output). A status call that fails is a stop at the caller: an unreadable status is not a state."""
    rc, out = box_run(a, d, "status", run)
    if rc != 0:
        raise Stop("status %s" % run, "box.py status exited %d" % rc)
    m = {}
    for line in out.splitlines():
        w = line.split()
        if len(w) == 2 and w[1] in ("True", "False"):
            m[w[0]] = (w[1] == "True")
    return m, out


def progress_of(out):
    for line in out.splitlines():
        if line.startswith("progress "):
            return line
    return ""


def wait_for(a, d, run, names, cap_s, step, stop_on=("FAILED",), say_progress=False):
    """Poll status until one of `names` is True. A marker in `stop_on` stops the chain; the cap stops it. Returns the markers."""
    end = d.now() + cap_s
    last = ""
    while True:
        m, out = status_of(a, d, run)
        pl = progress_of(out)
        if say_progress and pl and pl != last:
            d.say(pl); last = pl
        for s in stop_on:
            if m.get(s):
                raise Stop(step, "%s reads %s" % (run, s))
        if any(m.get(n) for n in names):
            return m
        if d.now() > end:
            raise Stop(step, "%s did not reach %s within %d s" % (run, "/".join(names), cap_s))
        d.sleep(a["poll_s"])


def read_ids(a, run):
    try:
        return json.load(open(os.path.join(state_dir(a, run), "ids.json")))
    except (OSError, ValueError):
        raise Stop("azure-rule", "no readable ids.json for %s" % run)


def run_chain(a, d=None):
    d = d or Real()
    steps = []

    def step(name, fn, applies=True):
        if not applies:
            d.say("CHAIN step %s: skipped (no --old)" % name); return
        t = time.strftime("%H:%M:%SZ", time.gmtime(d.now()))
        fn()
        d.say("%s CHAIN step %s ok" % (t, name))

    new, old = a["new"], a.get("old")
    label = a.get("prebox_label") or (new[len("mr1214l-"):] if new.startswith("mr1214l-") else new)

    def create():
        rc, out = box_run(a, d, "create", new, a["job"], "--creds-late", "--untrusted", a["untrusted"], "--prep", a["prep"])
        d.say(out.strip().splitlines()[-1] if out.strip() else "")
        if rc != 0:
            raise Stop("create", "box.py create %s exited %d" % (new, rc))

    def azure_rule():
        ids = read_ids(a, new)
        ip = d.instance_ip(ids.get("instance"))
        if not isinstance(ip, str) or not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+", ip) or ip == "0.0.0.0":
            raise Stop("azure-rule", "the new box has no assigned IP (%s)" % ip)
        rc, out = d.run(["az", "mysql", "flexible-server", "firewall-rule", "create", "-g", a["az_rg"], "-n", a["az_server"], "--rule-name", new,
                         "--start-ip-address", ip, "--end-ip-address", ip, "-o", "none"], dict(os.environ))
        if rc != 0:
            raise Stop("azure-rule", "az firewall-rule create exited %d" % rc)
        rc, out = d.run(["az", "mysql", "flexible-server", "firewall-rule", "show", "-g", a["az_rg"], "-n", a["az_server"], "--rule-name", new,
                         "--query", "startIpAddress", "-o", "tsv"], dict(os.environ))
        if rc != 0 or out.strip() != ip:
            raise Stop("azure-rule", "the rule did not read back as the box's IP")

    def new_build():
        wait_for(a, d, new, ("build-done",), a["build_cap_s"], "new-build")

    def old_done():
        wait_for(a, d, old, ("done", "FAILED"), a["old_cap_s"], "old-done", stop_on=(), say_progress=True)

    def old_fetch():
        os.makedirs(a["out_dir"], exist_ok=True)
        rc, out = box_run(a, d, "fetch", old, a["out_dir"])
        if rc != 0:
            raise Stop("old-fetch", "box.py fetch exited %d" % rc)
        f = os.path.join(a["out_dir"], "out_out.tgz")  # box.py fetch names out/out.tgz as out_out.tgz
        if not (os.path.isfile(f) and os.path.getsize(f) > 0):
            raise Stop("old-fetch", "out.tgz of %s is missing or empty (%s)" % (old, f))

    def old_destroy():
        rc, out = box_run(a, d, "destroy", old)
        if rc != 0:
            raise Stop("old-destroy", "box.py destroy exited %d (box.py's own read backs name the rest)" % rc)
        # the old box's IP goes back to the provider's pool: its Azure firewall rule goes now, and a read back says it is gone
        rc, out = d.run(["az", "mysql", "flexible-server", "firewall-rule", "delete", "-g", a["az_rg"], "-n", a["az_server"], "--rule-name", old, "--yes"], dict(os.environ))
        if rc != 0:
            raise Stop("old-destroy", "az firewall-rule delete of %s exited %d: the rule may still let the old IP in" % (old, rc))
        rc, out = d.run(["az", "mysql", "flexible-server", "firewall-rule", "list", "-g", a["az_rg"], "-n", a["az_server"], "--query", "[?name=='%s'] | length(@)" % old, "-o", "tsv"], dict(os.environ))
        if rc != 0 or out.strip() != "0":   # gone only when az answered (exit 0) and counted none; "az could not answer" is not "gone"
            raise Stop("old-destroy", "the Azure firewall rule %s is not read back gone after the delete (az exit %d, count %r)" % (old, rc, out.strip()[:20]))

    def old_token():
        if not a.get("old_token_id"):
            raise Stop("old-token", "--old-token-id is needed with --old")
        rc, out = d.run(os.environ.get("PREBOX_DEL_CMD", "false").split() + [a["old_token_id"]], dict(os.environ))
        if rc != 0:
            raise Stop("old-token", "the delete of token %s was not confirmed" % a["old_token_id"][:8])

    def do_prebox():
        rc, out = d.run([sys.executable, "-I", PREBOXPY, new, "--label", label, "--configs", a["configs"], "--prep", a["prep"]], dict(os.environ, BOX_STATE_DIR=state_dir(a, new)))
        d.say(out.strip().splitlines()[-1] if out.strip() else "")
        if rc != 0:
            raise Stop("prebox", "prebox.py exited %d (its PREBOX FAIL line names the step)" % rc)

    token = {}

    def base_account():
        try:
            return prebox.read_env_file(os.environ.get("PREBOX_BASE_ENV", ""))["CLOUDFLARE_ACCOUNT_ID"]
        except (prebox.Fail, KeyError):
            return None

    def token_path():
        return os.path.join(os.environ.get("PREBOX_TOKEN_DIR", ""), "%s-cf.cf" % new)

    def rm_token_file():
        try:
            os.remove(token_path())
        except OSError:
            pass

    def drop_token(tid, why):
        """Delete the token now; the stop line names its id, and says so when the delete was not confirmed (the token stays alive)."""
        rc, out = d.run(os.environ.get("PREBOX_DEL_CMD", "false").split() + [tid], dict(os.environ))
        return "%s; token %s %s" % (why, tid, "deleted" if rc == 0 else "NOT confirmed deleted: it is LIVE, delete it by id")

    def mint():
        name = "%s-cf" % new
        rc, out = d.run(os.environ.get("PREBOX_MINT_CMD", "false").split() + [name, "6"], dict(os.environ))
        m = None
        for line in reversed(out.strip().splitlines()):   # the merged stderr may add a line after the JSON line: take the JSON line, wherever it sits
            try:
                j = json.loads(line)
            except ValueError:
                continue
            if isinstance(j, dict) and isinstance(j.get("minted"), str):
                m = j; break
        if m is None:
            rm_token_file()
            raise Stop("mint", "the mint command printed no token id")
        tid = m["minted"]
        token.update(id=tid, name=name)
        bad = None
        if rc != 0:
            bad = "the mint command exited %d" % rc
        elif set(m.get("groups") or []) != WANT_GROUPS or len(m.get("groups") or []) != 6:
            bad = "the token holds other groups than the six"
        elif base_account() is None:
            bad = "the account of the base env is not readable, so the token account cannot be checked"
        elif m.get("account") != base_account():
            bad = "the token is not on the account of the base env (the mint output has no \"account\", or another one)"
        else:
            left = calendar_left(m.get("expires"), d.now())
            if left is None or left > MAX_LIFE_S:
                bad = "the token life is not read, or is over 6 h 10 min"
        if bad:
            rm_token_file()
            raise Stop("mint policy", drop_token(tid, bad))   # a token that failed the policy is deleted now, and the stop line says whether it is gone

    def release():
        try:
            release_inner()
        except Stop as e:
            raise Stop(e.step, drop_token(token["id"], e.why))   # the box did not get the token: it is deleted now, and the stop line names its id

    def release_inner():
        tfile = os.path.join(os.environ.get("PREBOX_TOKEN_DIR", ""), token["name"] + ".cf")
        cf = None
        try:
            src = prebox.read_env_file(os.environ["PREBOX_BASE_ENV"])
            src["CLOUDFLARE_API_TOKEN"] = open(tfile).read().strip()
            # ONLY the keys the job WANTs for its CONFIGS (box w5: the whole base env, with the C70_* keys, made creds_keys_ok stop the job at once, rc 19)
            try:
                text = prebox.creds_text(prebox.job_want(a["job"], a["configs"].split()), src)
            except (prebox.Fail, OSError) as e:
                raise Stop("release", "the creds file cannot be built: %s" % e)
            bad = prebox.creds_keys_message(a["job"], a["configs"].split(), text)
            if bad:
                raise Stop("release", "the job's creds_keys_ok would refuse the creds file: %s" % bad)
            fd, cf = tempfile.mkstemp(prefix="chain-creds.")
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w") as fh:
                fh.write(text)
            env = dict(os.environ, BOX_STATE_DIR=state_dir(a, new), BOX_CREDS_FILE=cf)
            rc, out = d.run([sys.executable, "-I", BOXPY, "release", new, cf], env)
            d.say(out.strip().splitlines()[-1] if out.strip() else "")
            if rc != 0:
                raise Stop("release", "box.py release exited %d" % rc)
        except (OSError, KeyError, prebox.Fail):
            raise Stop("release", "the base env or the token file could not be read")
        finally:
            for f in (cf, tfile):
                try:
                    if f: os.remove(f)
                except OSError:
                    pass

    step("create", create)
    step("azure-rule", azure_rule)
    step("new-build", new_build)
    step("old-done", old_done, bool(old))
    step("old-fetch", old_fetch, bool(old))
    step("old-destroy", old_destroy, bool(old))
    step("old-token", old_token, bool(old))
    step("prebox", do_prebox)
    step("mint", mint)
    step("release", release)
    d.say("CHAIN OK: %s is running; token %s" % (new, token.get("id", "?")[:8]))
    return 0


def calendar_left(expires, now):
    """Seconds from `now` to an ISO UTC time, or None when it does not read."""
    import calendar
    try:
        return calendar.timegm(time.strptime(str(expires), "%Y-%m-%dT%H:%M:%SZ")) - now
    except ValueError:
        return None


def parse(argv):
    a = {"state_root": os.path.expanduser("~/scratch/box"), "az_rg": AZ_RG, "az_server": AZ_SERVER, "build_cap_s": 5400, "old_cap_s": 18000, "poll_s": 30}
    names = {"--new": "new", "--old": "old", "--old-token-id": "old_token_id", "--job": "job", "--untrusted": "untrusted", "--prep": "prep", "--configs": "configs",
             "--prebox-label": "prebox_label", "--out-dir": "out_dir", "--state-root": "state_root", "--az-rg": "az_rg", "--az-server": "az_server",
             "--build-cap-s": "build_cap_s", "--old-cap-s": "old_cap_s", "--poll-s": "poll_s"}
    i = 0
    while i < len(argv):
        k = argv[i]
        if k not in names or i + 1 >= len(argv):
            return None
        v = argv[i + 1]
        a[names[k]] = int(v) if names[k].endswith("_s") and v.isdigit() else v
        i += 2
    for k in ("new", "job", "untrusted", "prep", "configs"):
        if not a.get(k):
            return None
    if a.get("old") and not a.get("old_token_id"):
        return None
    a.setdefault("out_dir", "out-%s" % (a.get("old") or "old"))
    return a


def main(argv):
    a = parse(argv)
    if a is None:
        print(__doc__, file=sys.stderr); return 2
    try:
        return run_chain(a)
    except Stop as e:
        print("%s CHAIN STOP: %s" % (time.strftime("%H:%M:%SZ", time.gmtime()), e))
        return 3


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
