#!/usr/bin/env python3
"""Offline preflight of every conformance job planned for a round (#2546, epic #2548 item 5, gate from #2506).

    bash tests/conformance/preflight.sh --plan <plan.json>

One command, on the laptop, with NO network and NO credentials. It exits 1 and names each failed check; a window opens
only after it exits 0. Per job it runs these checks (the name of each is what the report prints):

  plan                 the plan file is well formed (lanes, prefixes, boxes)
  shell-syntax         `bash -n` of the job text under /bin/bash (macOS: bash 3.2)
  shellcheck           shellcheck of the job text, warnings and up
  job-size             the job text fits the broker's MAX_JOB_BYTES, read from the broker source (a job over it is refused at the
                       queue, after the window opened: the mr1214 RC1 defect, every job 96 KB against a 65536-byte cap)
  box-outputs          tools/box/box.py's own outputs_error passes the broker's BOX_OUTPUTS for the job text (the mr1214 RC1 defect: the
                       broker asked for results.tgz?, box-job.sh ships out.tgz, every create refused)
  creds-contract       the dry-run creds.env is built from the broker's own contract (broker.py PUBLIC_KEYS + SECRET_KEYS, parallel.box_env of
                       the box stem): no key the broker never hands out (the mr1214 RC1 defect: a fake BROWSER_RUN_TOKEN and no box names hid a job
                       that refused every real creds file, exit 19, and died under set -u without BROWSER_RUN_TOKEN)
  locals-clobber       no function's local is assigned by a function it calls (bash scopes locals dynamically: the b05 defect,
                       a step() helper whose locals a callee overwrote, so the evidence was lost)
  dry-run              the job runs to the end of finalize against fakes (Cloudflare API, R2, the sites, Azure MySQL and the
                       broker's credential hand-out); it must exit 0, and every evidence file the arms name must be in the
                       shipped output
  token-grants         no setting that the box really gets (read at each product call of the dry run) needs a permission that the token of its
                       kind does not have: WP_VECTORIZE_SEARCH, AI=1, MYSQL_CA_CERTIFICATE_ID (pf#5126)
  token-budget         the job's time budget fits the token the broker will mint AND MUST 7's 24 h cap (#2450; the b09 defect)
  fixtures             every fixture object the job names is in the fixture inventory (the b10 defect)
  lane-prefix          every resource name the job creates starts with its lane prefix
  box-stack            the box makes and removes its state bucket (and, on a WfP kind, the shared pieces) and never touches pf-purge-budget (#2548 MUST 4, 12)
  no-pf-mysql-test     no job, plan or credential names `pf-mysql-test` (the live ggc.sh database) or a forbidden name
  broker-caps          the broker's box caps (global and per lane) cover the planned boxes plus retries (the b14 defect: the
                       cap counts the HIGHEST reserved box number, not how many boxes ran)
  no-network           the fakes were never asked for something they do not model, and no real credential reached them
  lead-files           the plan names the lead's lanes.json and one kinds.json per lane (`lead_files`), each a readable
                       regular file, and the broker directory holds its source files: the receipt hashes all of them
                       (receipt_format 3, MUST 21), so a lanes.json, kinds.json or broker file changed after the preflight
                       refuses the broker's start

WHAT IT CANNOT SEE (stated, so a green is read for what it is): the fakes answer what box-job.sh asked for when this was
written, not what Cloudflare, R2, Azure or the box's Ubuntu would answer; the fixture inventory is a list the lead made from a
read-back, not the live bucket; the broker is modelled from the plan's own cap numbers, not read from the installed broker; a
defect that only the real network, the real package mirrors or a real Playwright run shows is not found here.

The job text is whatever the round will paste on the box: a file (`script`), or the plan's `inputs` put in front of the repo's
tests/conformance/box-job.sh. Stdlib only; the shells it starts run with a scrubbed environment (no inherited token)."""
import argparse, datetime, json, os, re, shlex, shutil, socket, subprocess, sys, tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
FAKES = os.path.join(HERE, "preflight", "fakes")
sys.path.insert(0, HERE)
from preflight_checks import CHECK_KINDS
sys.path.insert(0, os.path.join(HERE, "preflight"))
import broker_adapter as ba   # the one file that holds the preflight's own rules (TM-MR1214 MUST 21)
sys.path.insert(0, os.path.join(HERE, "broker"))
sys.path.insert(0, os.path.join(HERE, "boxlog"))
import contract as boxlog_contract   # the box log URL, one constant (pf#3323)
import parallel as par   # the broker's OWN lane, caps and receipt functions: the preflight calls them and never copies them (MUST 21, #2562)
sys.path.append(os.path.join(HERE, "round"))
import kinds as round_kinds   # the permission list of each kind: what the box token is minted with (pf#5126)
TOKEN_CAP_S = ba.TOKEN_CAP_S
FORBIDDEN_DEFAULT = ["pf-mysql-test"]   # the live ggc.sh database server (epic #2548 item 1)
SUITE_ARMS = ("wp", "wc", "wc-api")
NET_ATTEMPTS = []


# ---- no network from this process: any socket use is recorded and refused --------------------------------------------
def _refuse(*a, **k):
    NET_ATTEMPTS.append("python socket call")
    raise OSError("preflight: no network")


socket.socket.connect = _refuse
socket.create_connection = _refuse
socket.getaddrinfo = _refuse


class Report:
    def __init__(self):
        self.rows = []

    def ok(self, name, detail=""):
        self.rows.append((True, name, detail))
        print("ok   %s%s" % (name, (": " + detail) if detail else ""))

    def fail(self, name, detail):
        self.rows.append((False, name, detail))
        print("FAIL %s: %s" % (name, detail))

    def check(self, name, problems, ok_detail=""):
        if problems:
            self.fail(name, "; ".join(problems))
        else:
            self.ok(name, ok_detail)

    @property
    def failed(self):
        return [r for r in self.rows if not r[0]]


# ---- the plan --------------------------------------------------------------------------------------------------------
def load_plan(path):
    """Returns (plan, problems). Every problem is a sentence the lead can act on."""
    problems = []
    try:
        plan = json.load(open(path))
    except (OSError, ValueError) as e:
        return None, ["plan file unreadable or not JSON: %s" % e]
    rnd = plan.get("round")
    if not isinstance(rnd, str) or not rnd:
        problems.append("round is missing (the round tag, for example cq7k2m)")
    # TM-MR1214 MUST 2 and 21: the lanes, accounts, prefixes and caps come from the lead's lanes.json, read by the broker's own parser (#2562).
    # The plan adds only what the broker does not hold: per lane retries and token_ttl_s; per JOB the mysql_host (one MySQL server per box that runs at once, CR #2659); shared_hosts.
    plan_dir = os.path.dirname(os.path.abspath(path))
    lf = plan.get("lead_files")
    lp = lf.get("lanes_json") if isinstance(lf, dict) else None
    plan["_lanes_bytes"], plan["_lanes"] = None, None
    if not isinstance(lp, str):
        problems.append('lead_files.lanes_json is missing: the plan names the lead\'s lanes.json, the broker\'s own file (MUST 2, 21)')
    else:
        try:
            plan["_lanes"], plan["_lanes_bytes"] = par.read_lanes(os.path.abspath(lp if os.path.isabs(lp) else os.path.join(plan_dir, lp)))
        except par.Refused as e:
            problems.append("lanes.json is refused by the broker's own parser: %s" % e)
    lanes = plan.get("lanes")
    if not isinstance(lanes, dict) or not lanes:
        problems.append("lanes is missing: name each lane of lanes.json the round uses, with its retries and token_ttl_s")
        lanes = {}
    notobj = sorted(str(ln) for ln, l in lanes.items() if not isinstance(l, dict))
    if notobj:
        problems.append("lane %s: each lane is an object with retries and token_ttl_s" % ", ".join(notobj))
        return plan, problems
    for ln, l in lanes.items():
        bad = sorted(set(l) - {"retries", "token_ttl_s"})
        if bad:
            problems.append("lane %s: %s come from lanes.json, not the plan (MUST 2) or belong on the job (mysql_host: each box names its own); the lane holds retries and token_ttl_s only" % (ln, ", ".join(bad)))
        for k in ("retries", "token_ttl_s"):
            if k in l and (not isinstance(l[k], int) or isinstance(l[k], bool)):
                problems.append("lane %s: %s must be a whole number" % (ln, k))
        if plan["_lanes"] is not None:
            try:
                bl = plan["_lanes"].lane(ln)
            except par.Refused as e:
                problems.append("lane %s: %s" % (ln, e))
            else:
                l["account"], l["prefix"] = bl.account, bl.prefix
    br = plan.get("broker")
    if not isinstance(br, dict):
        problems.append('broker is missing or not an object: {"other_users_hyperdrive": <the count of Hyperdrive configs the baseline holds>} (MUST 9)')
        plan["broker"] = br = {}
    for k in [k for k in br if k != "other_users_hyperdrive"]:
        problems.append("broker.%s: the caps come from lanes.json (max_boxes, parallel), not the plan (MUST 21); the plan holds broker.other_users_hyperdrive only" % k)
    ou = br.get("other_users_hyperdrive")
    if not isinstance(ou, int) or isinstance(ou, bool) or ou < 0:
        problems.append("broker.other_users_hyperdrive is required: a whole number, 0 or more, the Hyperdrive configs the account's baseline already holds (MUST 9)")
    seen = set()
    for j in plan.get("jobs", []):
        n = j.get("name")
        if not n or n in seen:
            problems.append("job name missing or used twice: %r" % n)
        seen.add(n)
        if j.get("lane") not in lanes:
            problems.append("job %s: lane %r is not in lanes" % (n, j.get("lane")))
        if bool(j.get("script")) == bool(j.get("inputs") is not None):
            problems.append("job %s: give exactly one of script (a job text file) or inputs (a header for box-job.sh)" % n)
        lp = (lanes.get(j.get("lane"), {}) or {}).get("prefix", "")
        box = j.get("box")
        if not isinstance(box, str) or not par.STEM_RE.fullmatch(box) or not box.startswith(lp):
            problems.append("job %s: box must be the lane prefix and bNN (for example cq7k2mp-b01)" % n)
    if not plan.get("jobs"):
        problems.append("jobs is empty: nothing is planned")
    problems += host_problems(plan)
    return plan, problems


def plan_hosts(plan):
    """{job name: mysql_host} for the jobs that name one."""
    return {j.get("name"): j["mysql_host"] for j in plan.get("jobs", []) if isinstance(j, dict) and "mysql_host" in j}


def host_problems(plan):
    """MUST 17, 21: the host is bound per JOB, and the broker's own rule decides (parallel.check_hosts, imported, not copied: the exact set of six, the deny of pf-mysql* first, one host per box unless
    the plan marks it in shared_hosts). A job that uses Azure (MYSQL_PROVIDER=azure) names its host; a job that does not use Azure names none."""
    probs = []
    shared = plan.get("shared_hosts", [])
    assign = {}
    for j in plan.get("jobs", []):
        if not isinstance(j, dict):
            continue
        az = isinstance(j.get("inputs"), dict) and j["inputs"].get("MYSQL_PROVIDER") == "azure"
        has = "mysql_host" in j
        if az and not has:
            probs.append("job %s: MYSQL_PROVIDER is azure and the job names no mysql_host: each box names its own database host (MUST 17)" % j.get("name"))
        if has and not az and isinstance(j.get("inputs"), dict):
            probs.append("job %s: mysql_host on a job that does not use MYSQL_PROVIDER=azure" % j.get("name"))
        if has or az:
            assign[j.get("box") or j.get("name")] = j.get("mysql_host")
    try:
        par.check_hosts(assign, shared)
    except par.Refused as e:
        probs.append("hosts: %s (the broker's parallel.check_hosts, MUST 17)" % e)
    return probs


def lane_stem(prefix):
    return prefix.rstrip("-")


def box_number(box):
    m = re.search(r"-b([0-9]+)$", box)
    return int(m.group(1)) if m else None


# ---- the job text ----------------------------------------------------------------------------------------------------
ASSIGN = re.compile(r"""^(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$""")


def build_text(job, plan_dir):
    if job.get("script"):
        p = os.path.join(plan_dir, job["script"])
        return open(p).read()
    head = ["# preflight header: the plan's inputs for job %s" % job["name"]]
    for k, v in sorted(job["inputs"].items()):
        head.append("%s='%s'" % (k, str(v).replace("'", "'\\''")))   # always quoted: SITE_KIND=b-dosql unquoted reads as arithmetic to shellcheck
    body = open(os.path.join(HERE, "box-job.sh")).read()
    # the header goes after the shebang line, as the lead pastes it
    first, rest = body.split("\n", 1)
    return first + "\n" + "\n".join(head) + "\n" + rest


def unquote(v):
    v = v.strip()
    try:
        parts = shlex.split(v, comments=True)
    except ValueError:
        return v
    return " ".join(parts)


def job_inputs(text):
    """The value each input has when the job starts: the header lines (assignments before the first command), else the
    NAME=${NAME:-default} default of the script."""
    vals, header_done = {}, False
    for line in text.splitlines()[1:]:
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        m = ASSIGN.match(s)
        if m and not header_done and "${" not in m.group(2) and "$(" not in m.group(2):
            vals[m.group(1)] = unquote(m.group(2))
            continue
        header_done = True
    for m in re.finditer(r"^([A-Z][A-Z0-9_]*)=\$\{\1:-([^}]*)\}", text, re.M):
        if "$" not in m.group(2):   # a default that is itself an expansion (SITE_WP=${SITE_TAG}a) is derived below
            vals.setdefault(m.group(1), m.group(2))
    tag = vals.get("SITE_TAG", "bl1203")
    for k, x in (("SITE_WP", "a"), ("SITE_WC", "b"), ("SITE_WCAPI", "c"), ("SITE_STORE", "d")):
        vals.setdefault(k, tag + x)
    return vals


def token_budget(inp):
    """The time the token must outlive: the formula of box-job.sh (suite arms at ARM_SECS plus 6540 s of repeat runs each (#4732), serial 1800, cache 2700, import 5400, upgrade 3600, latency 900, 7200, and the three 600 s limits of the last step)."""
    arms = inp.get("ARMS", "wp wc wc-api").split()
    secs = int(inp.get("ARM_SECS", "36000"))
    return sum(a in SUITE_ARMS for a in arms) * (secs + 6540) + (1800 if "serial" in arms else 0) + (2700 if "cache" in arms else 0) + (5400 if "import" in arms else 0) + (3600 if "upgrade" in arms else 0) + (900 if "latency" in arms else 0) + 3 * 600 + 7200


# ---- token grants ----------------------------------------------------------------------------------------------------
# pf#5126: a box token holds only the permissions of its kind (kinds.PERMISSIONS), so a setting that needs one more fails with a 403 in the middle of a round.
# Each entry: (setting, is it on, site kinds or None for all, needs). One need is a tuple of names, and any one of them is enough.
_SSL = ("SSL and Certificates Read", "SSL and Certificates Write")
SETTING_GRANTS = (
    ("WP_VECTORIZE_SEARCH", lambda v: v != "off", None, (("Vectorize Write",), ("Workers AI Read",))),   # by the code, not measured (deploy/wfp/README.md)
    ("AI", lambda v: v == "1", None, (("Workers AI Read",),)),                                           # the [ai] binding of deploy/render-conf.sh; not measured
    ("MYSQL_CA_CERTIFICATE_ID", lambda v: True, ("a", "approach-a"), (_SSL,)),                            # a Hyperdrive create with a CA id (pf#2549: HTTP 403 without it)
)


def check_grants(job, inp, res):
    """A list of problems. The settings are the ones each product call of the dry run got (settings.log, written by the fake deploy/deploy.sh and
    deploy/wfp/site), so an input, a creds key and a line of box-job.sh all count, and only when they reach the product."""
    try:
        lines = open(os.path.join(res["root"], "settings.log")).read().splitlines()
    except (OSError, TypeError):
        lines = []
    if not any(x.startswith("call ") for x in lines):
        return ["could not measure: the dry run recorded no product call"]
    got = {}   # every value of every call: one call that has the setting on is enough
    for x in lines:
        if not x.startswith("call ") and "=" in x:
            name, value = x.split("=", 1)
            got.setdefault(name, []).append(value)
    site_kind = inp.get("SITE_KIND", "b-dosql")
    kind = round_kinds.BY_NAME.get(job["name"])
    probs = []
    for name, on, site_kinds, needs in SETTING_GRANTS:
        if not any(on(v) for v in got.get(name, ())) or (site_kinds and site_kind not in site_kinds):
            continue
        if kind is None:
            probs.append("the box gets %s and no permission list is known for job %s (kinds.py)" % (name, job["name"]))
            continue
        have = round_kinds.PERMISSIONS[kind.kindkey]
        missing = [" or ".join(n) for n in needs if not set(n) & set(have)]
        if missing:
            probs.append("the box gets %s and the token of kind %s has no %s (tests/conformance/round/kinds.py)" % (name, kind.kindkey, ", no ".join(missing)))
    return probs


# ---- static checks ---------------------------------------------------------------------------------------------------
def check_syntax(text, work):
    p = os.path.join(work, "job-syntax.sh")
    open(p, "w").write(text)
    r = subprocess.run(["/bin/bash", "-n", p], capture_output=True, text=True, env=scrubbed_env())
    ver = subprocess.run(["/bin/bash", "-c", "echo $BASH_VERSION"], capture_output=True, text=True).stdout.strip()
    return ([r.stderr.strip().splitlines()[0]] if r.returncode else []), "/bin/bash %s" % ver


def check_shellcheck(text, work):
    exe = shutil.which("shellcheck")
    if not exe:
        return ["shellcheck is not installed: a missing tool is a failure, never a skip"]
    p = os.path.join(work, "job-lint.sh")
    open(p, "w").write(text)
    r = subprocess.run([exe, "-s", "bash", "-S", "warning", "-f", "gcc", "-e", "SC1090,SC1091", p], capture_output=True, text=True)
    lines = [l.replace(p, "job", 1) for l in r.stdout.splitlines() if l.strip()]
    return lines[:5] + (["... %d more" % (len(lines) - 5)] if len(lines) > 5 else [])


DOCS = {}   # function name -> the comment on its definition line (a callee that sets a caller's local says so there)
FUNC_DEF = re.compile(r"^\s*([A-Za-z_][A-Za-z0-9_]*)\(\)\s*\{(.*)$")


def parse_functions(text):
    """name -> body text. A one-line function ends on its own line; a longer one at the first `}` in column 0."""
    lines, funcs, i = text.splitlines(), {}, 0
    DOCS.clear()
    while i < len(lines):
        m = FUNC_DEF.match(lines[i])
        if not m:
            i += 1
            continue
        name, rest = m.group(1), m.group(2)
        DOCS[name] = rest.split(" #", 1)[1] if " #" in rest else ""
        code = rest.split(" #")[0].rstrip()
        if code.endswith("}") and code.count("{") + 1 == code.count("}"):
            funcs[name] = rest
            i += 1
            continue
        body, i = [rest], i + 1
        while i < len(lines) and not lines[i].startswith("}"):
            body.append(lines[i])
            i += 1
        funcs[name] = "\n".join(body)
        i += 1
    return funcs


def locals_of(body):
    out = set()
    for m in re.finditer(r"\b(?:local|declare|typeset)\s+((?:-\w+\s+)*)([^;&|\n]*)", body):
        for tok in m.group(2).split():
            n = tok.split("=")[0]
            if re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", n):
                out.add(n)
    return out


def assigned_of(body):
    """Names assigned at the start of a statement (NAME=value, export NAME=value, for NAME in)."""
    out = set()
    for m in re.finditer(r"(?:^|[;&|({]|\bthen\b|\bdo\b|\belse\b)\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\+?=", body, re.M):
        out.add(m.group(1))
    for m in re.finditer(r"\bfor\s+([A-Za-z_][A-Za-z0-9_]*)\s+in\b", body):
        out.add(m.group(1))
    return out


def check_locals_clobber(text):
    funcs = parse_functions(text)
    info = {n: (locals_of(b), assigned_of(b) - locals_of(b)) for n, b in funcs.items()}
    probs = []
    for f, (lc, _) in sorted(info.items()):
        if not lc:
            continue
        # every function f may call, directly or through others
        seen, todo = set(), [f]
        while todo:
            cur = todo.pop()
            for g in funcs:
                if g != cur and g not in seen and re.search(r"(?<![A-Za-z0-9_-])%s(?![A-Za-z0-9_-])" % re.escape(g), funcs[cur]):
                    seen.add(g)
                    todo.append(g)
        for g in sorted(seen - {f}):
            for v in sorted(lc & info[g][1]):
                if re.search(r"\b%s\b" % re.escape(v), DOCS.get(g, "")):
                    continue   # documented out-parameter: the callee's definition comment names the variable it sets
                probs.append("%s() has local %s, and %s() (which it calls) assigns %s without local: it overwrites the caller's value (if that is meant, say so in the comment on the definition of %s)" % (f, v, g, v, g))
    return probs


# ---- the dry run -----------------------------------------------------------------------------------------------------
def scrubbed_env(extra=None):
    """The shells the preflight starts: a minimal environment. No token or key of the caller is inherited."""
    env = {"PATH": "/usr/bin:/bin:/usr/sbin:/sbin", "LANG": "C", "LC_ALL": "C", "HOME": tempfile.gettempdir()}
    env.update(extra or {})
    return env


def build_tree(scratch):
    """The template tree a fake `git clone` copies: the repo under test (tracked files plus new ones), then the fakes."""
    tree = os.path.join(scratch, "tree")
    r = subprocess.run(["git", "-C", REPO, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], capture_output=True)
    files = [f for f in r.stdout.decode().split("\0") if f] if r.returncode == 0 else []
    if not files:
        for d, ds, fs in os.walk(REPO):
            ds[:] = [x for x in ds if x not in (".git", "node_modules")]
            files += [os.path.relpath(os.path.join(d, f), REPO) for f in fs]
    for f in files:
        src = os.path.join(REPO, f)
        if not os.path.isfile(src):
            continue
        dst = os.path.join(tree, f)
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy2(src, dst)
    missing = []
    ov = os.path.join(FAKES, "overlay")
    for d, _, fs in os.walk(ov):
        for f in fs:
            rel = os.path.relpath(os.path.join(d, f), ov)
            if not os.path.exists(os.path.join(REPO, rel)):
                missing.append(rel)
                continue
            shutil.copy2(os.path.join(d, f), os.path.join(tree, rel))
    return tree, missing


def read_env_file(p):
    out = {}
    try:
        for l in open(p):
            if "=" in l and not l.startswith("#"):
                k, v = l.strip().split("=", 1)
                out[k] = v
    except OSError:
        pass
    return out


def broker_creds_keys():
    """(public keys, secret keys) of the broker's creds contract, read from broker.py's source (PUBLIC_KEYS, SECRET_KEYS and the tuples they are built
    from). The broker's validate_creds refuses any other key, so this IS what a box can get (mr1214 #2548, ernst sweep 4). Raises ValueError when unreadable."""
    import ast
    tree = ast.parse(open(os.path.join(BROKER_DIR, "broker.py")).read())
    env = {}

    def ev(n):
        if isinstance(n, ast.Constant) and isinstance(n.value, str):
            return n.value
        if isinstance(n, ast.Tuple):
            return tuple(ev(e) for e in n.elts)
        if isinstance(n, ast.Name) and n.id in env:
            return env[n.id]
        if isinstance(n, ast.BinOp) and isinstance(n.op, ast.Add):
            return ev(n.left) + ev(n.right)
        raise ValueError("not a literal")
    for st in tree.body:
        if isinstance(st, ast.Assign) and len(st.targets) == 1 and isinstance(st.targets[0], ast.Name):
            try:
                env[st.targets[0].id] = ev(st.value)
            except ValueError:
                pass
    pub, sec, bl = env.get("PUBLIC_KEYS"), env.get("SECRET_KEYS"), env.get("BOXLOG_KEYS")
    if not isinstance(pub, tuple) or not isinstance(sec, tuple) or not pub or not sec:
        raise ValueError("PUBLIC_KEYS or SECRET_KEYS not found in broker.py")
    if not isinstance(bl, tuple) or not bl:
        raise ValueError("BOXLOG_KEYS not found in broker.py")
    return pub + tuple(k for k in bl if k not in pub), sec   # BOXLOG_KEYS are keys the broker hands a box when the stream is on (pf#3323)


def fake_creds(job, lane, inp):
    """What the broker would hand the box, as fakes: shaped like the real keys, valued so no real service accepts them. Built from the broker's OWN
    contract (mr1214 #2548, ernst sweep 4): the job-account token and id, the box names of parallel.box_env(box stem), and for an azure MySQL job the
    Azure triple. Never a key the broker does not hand out (a fake BROWSER_RUN_TOKEN hid a job that died under set -u on every real box);
    check_creds_contract holds the result to broker.py's PUBLIC_KEYS + SECRET_KEYS."""
    acct = (lane["account"] + "0123456789abcdef0123456789abcdef")[:32]
    c = {"CLOUDFLARE_API_TOKEN": "pfpreflight-token-" + "a" * 20, "CLOUDFLARE_ACCOUNT_ID": acct}
    c["BOXLOG_TOKEN"] = "0" * 64                    # the pair the broker hands every box of a round whose boxlog deploy read ok: the box-job.sh allowlist must take it
    c["BOXLOG_URL"] = boxlog_contract.URL
    try:
        c.update(par.box_env(job.get("box")))
    except Exception:
        pass   # a box that is no stem is refused by the plan grammar; the creds-contract check names it too
    kind = inp.get("SITE_KIND", "b-dosql")
    if kind not in ("b-dosql", "paid-dosql") and inp.get("MYSQL_PROVIDER", "planetscale") == "azure":   # the two tiers with no MySQL; the broker hands no PlanetScale key this sprint
        # the box makes its own databases and users from the triple (box-job.sh az_provision) and derives MYSQL_HOST, PLACEMENT and the per-arm MYSQL_* keys
        c["AZ_MYSQL_HOST"] = job["mysql_host"]
        c["AZ_MYSQL_ADMIN_USER"] = "pfpreflightadm"
        c["AZ_MYSQL_ADMIN_PASSWORD"] = "pfpreflightAdminPw" + "0123456789" * 3
    for k, v in job.get("creds", {}).items():
        if v is None:
            c.pop(k, None)   # a plan job may take a key AWAY (a box that the broker did not give it)
        else:
            c[k] = v
    return c


def check_creds_contract(job, lane, inp):
    """A list of problems: a key of the fake creds that the broker never hands a box (not in broker.py PUBLIC_KEYS + SECRET_KEYS), a box with no
    box_env names, or could not measure. The dry run then runs on exactly what a real box gets."""
    try:
        pub, sec = broker_creds_keys()
    except Exception as e:
        return ["the broker's PUBLIC_KEYS and SECRET_KEYS could not be read from %s (%s): could not measure" % (os.path.join(BROKER_DIR, "broker.py"), e)]
    c = fake_creds(job, lane, inp)
    probs = ["creds key %s is not one the broker hands a box (broker.py PUBLIC_KEYS + SECRET_KEYS)" % k for k in sorted(c) if k not in set(pub) | set(sec)]
    try:
        want = par.box_env(job.get("box"))
    except Exception:
        return probs   # a box that is not a broker stem: the broker-accepts-receipt self-check refuses it (verify_receipt), by name
    probs += ["creds key %s is not the broker's value for box %s" % (k, job.get("box")) for k in sorted(want) if c.get(k) != want[k]]
    return probs


def run_dry(job, lane, plan, text, inp, scratch, tree, fixtures_file):
    """Runs the job text to the end of finalize. Returns a dict: rc, out (name -> text), raw, netlog, budget_logged."""
    root = os.path.join(scratch, "job-" + job["name"])
    for d in ("out", "home", "tmp", "mysql-state"):
        os.makedirs(os.path.join(root, d))
    jp = os.path.join(root, "job.sh")
    open(jp, "w").write(text)
    with open(os.path.join(root, "creds.env"), "w") as f:
        for k, v in fake_creds(job, lane, inp).items():
            f.write("%s=%s\n" % (k, v))
    os.chmod(os.path.join(root, "creds.env"), 0o600)
    netlog = os.path.join(root, "netlog.txt")
    open(netlog, "w").close()
    py = os.path.dirname(shutil.which("python3") or "/usr/bin/python3")
    env = scrubbed_env({
        "PATH": os.pathsep.join([os.path.join(FAKES, "bin"), py, "/usr/bin", "/bin", "/usr/sbin", "/sbin"]),
        "HOME": os.path.join(root, "home"), "TMPDIR": os.path.join(root, "tmp"),
        "NODESOURCE_SRC_DIR": os.path.join(root, "nodesource-src"),   # node_install reads the apt source dir for the nodesource file; the fake setup script writes it HERE, never into the real /etc/apt
        "BOX_ROOT": root, "BOX_OUT": os.path.join(root, "out"), "BOX_HOME": os.path.join(root, "home"),
        "PF_SHA": "0123456789abcdef0123456789abcdef01234567",
        "PF_PREFLIGHT_ROOT": root, "PF_PREFLIGHT_TREE": tree, "PF_PREFLIGHT_JOB": jp, "PF_PREFLIGHT_NETLOG": netlog,
        "FAKE_MYSQL_STATE": os.path.join(root, "mysql-state"),
        "PF_PREFLIGHT_UNREACHABLE": "1" if job.get("mysql_unreachable") else "",   # a plan job may say: the server's firewall has no rule for this box (the lead adds it after the box exists)
        "AZ_WAIT_S": "2", "AZ_WAIT_STEP_S": "1", "AZ_WAIT_TICK_S": "1",   # the real wait is 600 s; the dry run must not wait that long (the wait itself runs, with these bounds)
        "FAKE_MAX_CONNECTIONS": "1365",   # a General Purpose 8 GiB sprint server (three arms at 70 connections each do not fit the 171 of the fake default, a B1ms)
        "PF_PREFLIGHT_FIXTURES": fixtures_file, "PF_PREFLIGHT_TOKEN_TTL": str(job.get("token_ttl_s", lane.get("token_ttl_s", ba.NORMAL_LIFE_S))),
        "SITE_KIND": inp.get("SITE_KIND", "b-dosql"),
    })
    try:
        r = subprocess.run(["/bin/bash", jp], cwd=root, env=env, capture_output=True, text=True, timeout=int(os.environ.get("PF_PREFLIGHT_TIMEOUT", "300")))
        rc, err = r.returncode, (r.stderr or "")[-300:]
    except subprocess.TimeoutExpired:
        rc, err = 124, "the dry run did not finish in time"
    out = {}
    od = os.path.join(root, "out")
    for n in sorted(os.listdir(od)):
        try:
            out[n] = open(os.path.join(od, n), errors="replace").read()
        except OSError:
            pass
    raw = ""
    try:
        raw = open(os.path.join(root, "job.raw"), errors="replace").read()
    except OSError:
        pass
    return {"rc": rc, "err": err, "out": out, "raw": raw, "netlog": open(netlog).read().splitlines(), "root": root}


def expected_evidence(inp):
    arms = inp.get("ARMS", "wp wc wc-api").split()
    need = ["conditions.txt", "resources.txt", "job.log", "finalize.log"]
    if "upgrade" in arms:   # mr1214 #2547: the upgrade row (box-job.sh ARMS=upgrade) ships these, and no suite report
        need += ["upgrade-before.json", "upgrade-after.json", "upgrade-seed.log", "upgrade-check.log", "upgrade-deploy.log"]
    for a in arms:
        if a in SUITE_ARMS:
            need += ["report-%s.json" % a, "results-%s.json" % a, "run-%s.log" % a, "seed-%s.log" % a, "prepare-%s.log" % a]
        elif a == "serial":
            need.append("serial.csv.txt")
        elif a == "cache":
            need += ["cache-check.log.txt", "oc-evidence.json"]
        elif a == "import":
            need.append("import-result.txt")
        elif a == "latency":
            need.append("latency.txt")
    return need


def check_dry_run(res, inp):
    probs = []
    stop = res["out"].get("STOP.txt")
    if stop:
        probs.append("the job stopped: " + " ".join(stop.split())[:300])
    elif res["rc"] != 0 and not res["out"]:
        reason = [l for l in res["raw"].splitlines() if "REFUSED" in l or "FAILED" in l or "refused" in l]
        probs.append("exit %d, nothing shipped%s" % (res["rc"], (": " + reason[-1][:300]) if reason else ""))
    elif res["rc"] != 0:
        probs.append("exit %d%s" % (res["rc"], (": " + [l for l in res["raw"].splitlines() if "job FAILED" in l][-1][:300]) if "job FAILED" in res["raw"] else ""))
    if inp.get("MYSQL_PROVIDER") == "azure" and inp.get("SITE_KIND", "b-dosql") != "b-dosql" and not stop:
        made = len(re.findall(r"az_db_[A-Z]+_exit:0", res["raw"]))
        gone = len(re.findall(r"az_drop_[a-z0-9]+_exit:0", res["raw"]))
        if made < 1 or made != gone or "STILL THERE" in res["raw"]:
            probs.append("azure databases: %d made and %d dropped and read back gone (the box makes its own, and finalize drops every one)" % (made, gone))
        arms = inp.get("ARMS", "wp wc wc-api").split()
        store = any(a in arms for a in ("serial", "cache", "latency"))   # box-job.sh store_needed (pagefeather#3512)
        cond = res["out"].get("conditions.txt", "")
        if store and not re.search(r"sample store \(store site [^ ;]+; the wp site [^ ]+ is a clean WordPress with no store\): loaded into", cond):
            probs.append("azure store site: conditions.txt does not say the job loaded the sample store into the store site (no lead can preload a database the box makes itself)")
        if not store and re.search(r"sample store .*: loaded into", cond):
            probs.append("azure: no arm needs the store, yet conditions.txt says the job loaded a sample store (the clean wp site must never carry one)")
    if not stop and res["out"]:
        lost = [f for f in expected_evidence(inp) if not res["out"].get(f, "").strip()]
        if lost:
            probs.append("evidence missing or empty in the shipped output: " + ", ".join(lost))
    return probs


def check_budget(inp, lane, job, res):
    probs, b = [], token_budget(inp)
    ttl = int(job.get("token_ttl_s", lane.get("token_ttl_s", ba.NORMAL_LIFE_S)))
    p = ba.token_life_problem(b, ttl, job.get("token_life_reason"))
    if p:
        probs.append(p)
    if res is not None:
        m = re.search(r"token budget: (\d+) s", res["raw"])
        if m and int(m.group(1)) != b:
            probs.append("the job logs a budget of %s s, the preflight computed %d s: the model of box-job.sh has drifted, fix preflight.py" % (m.group(1), b))
        if not m and not res["out"].get("STOP.txt"):
            probs.append("the dry run never logged its token budget: the budget line was not reached")
    return probs, "%d s (%.1f h) of a %d s token" % (b, b / 3600.0, ttl)


def sample_store_key():
    env = read_env_file(os.path.join(REPO, "tests", "fixtures", "sample-store.env"))
    return ("%s/%s" % (env["SAMPLE_STORE_BUCKET"], env["SAMPLE_STORE_KEY"])) if "SAMPLE_STORE_BUCKET" in env and "SAMPLE_STORE_KEY" in env else None


def fixture_names(job, text):
    names = set(job.get("fixtures", []))
    k = sample_store_key()
    if k:
        names.add(k)
        bucket = k.split("/", 1)[0]
        for m in re.finditer(r"\bsample-store/[A-Za-z0-9._-]+", text):
            names.add("%s/%s" % (bucket, m.group(0)))
    return sorted(names)


def check_fixtures(names, inventory, res):
    probs = ["%s is not in the fixture inventory" % n for n in names if n not in inventory]
    if res is not None and not res["out"].get("STOP.txt") and "fixture fetch FAILED" in res["raw"] and not probs:
        probs.append("the dry run could not fetch its fixture, though the inventory lists the name: " + "; ".join(names))
    return probs


def created_names(inp, res, job):
    """Every name the job makes, from its inputs, from the resources file it ships and from the fakes' own record of every
    create and delete call (MUST 21). (kind, name) pairs."""
    names = []
    for k in ("SITE_WP", "SITE_WC", "SITE_WCAPI", "SITE_STORE", "NAMESPACE", "SITEMAP_TITLE", "OUTBOUND_NAME", "STATE_BUCKET_NAME"):
        if inp.get(k):
            names.append((k, inp[k]))
    names.append(("box", job["box"]))
    try:
        names += sorted(par.box_env(job["box"]).items())   # the broker's names are the job's names (box-job.sh broker_names)
    except Exception:
        pass
    rs = (res or {}).get("out", {}).get("resources.txt", "")
    for line in rs.splitlines():
        m = re.match(r"^(site|hyperdrive-config|kv-namespace|r2-bucket|worker)\s+(\S+)", line)
        if m:
            names.append((m.group(1), m.group(2)))
        m = re.match(r"^terraform-state env:/([^/]+)/", line)
        if m:
            names.append(("terraform-state", m.group(1)))
        m = re.match(r"^mysql-database (\S+) user (\S+)", line)
        if m:
            names += [("mysql-database", m.group(1)), ("mysql-user", m.group(2))]
    if res:
        try:
            for line in open(os.path.join(res["root"], "calls.log")):
                f = line.split()
                if len(f) >= 3 and f[0] in ("create", "delete"):
                    names.append(("%s %s call" % (f[0], f[1]), f[2]))
        except OSError:
            pass
    return names


def check_box_stack(job, res, inp):
    """mr1214 #2548, MUST 4 and 12: a broker-named box MAKES the names the broker gave it (the state bucket; for a WfP kind also the namespace, the site map, the outbound
    Worker and the probe) and REMOVES every one, each by a recorded create and delete call (the fakes write calls.log). pf-purge-budget is the lead's resident: no create and
    no delete call may name it. This is what the b02 and b05 boxes lacked: nothing made the names, and the dry run could not tell."""
    if not res:
        return []
    probs, calls = [], []
    try:
        for line in open(os.path.join(res["root"], "calls.log")):
            f = line.split()
            if len(f) >= 3 and f[0] in ("create", "delete"):
                calls.append((f[0], f[1], f[2]))
    except OSError:
        pass
    try:
        env = par.box_env(job["box"])
    except Exception:
        return []   # a box that is no stem is refused by the plan grammar and the creds-contract check
    want = [("r2-bucket", env["WFP_STATE_BUCKET"])]
    if inp.get("SITE_KIND", "b-dosql") not in ("approach-a", "paid-dosql"):
        want += [("namespace", env["NAMESPACE"]), ("kv-namespace", env["WFP_SITEMAP_TITLE"]), ("worker", env["WFP_OUTBOUND"]), ("worker", env["WFP_PROBE"])]
    for kind, name in want:
        if ("create", kind, name) not in calls:
            probs.append("the box never created its %s %s (nothing else makes it)" % (kind, name))
        elif ("delete", kind, name) not in calls:
            probs.append("the box created its %s %s and never removed it" % (kind, name))
        elif calls.index(("create", kind, name)) > calls.index(("delete", kind, name)):
            probs.append("the box removed its %s %s before it created it" % (kind, name))
    for c in calls:
        if c[2] == "pf-purge-budget":
            probs.append("%s %s pf-purge-budget: it is the lead's resident account singleton (MUST 12), a box never creates or removes it" % (c[0], c[1]))
    return probs


def check_owned(names, stem):
    """MUST 4: the broker's one `owned` decides. A default stack name (wp-wfp, wp-dispatch, wp-on-cf-tfstate) is not owned."""
    return ["%s %s is not a name box %s owns" % (k, n, stem) for k, n in names if not ba.owned(ba.box_stem(stem), n)]


def check_forbidden(job, text, plan, res, forbidden, lane):
    blobs = [("job text", text), ("plan job entry", json.dumps(job))]
    if res:
        blobs += [("creds the broker handed out", open(os.path.join(res["root"], "creds.env")).read()), ("dry-run log", res["raw"])]
        blobs += [("shipped " + n, t) for n, t in res["out"].items()]
    probs = []
    for label, blob in blobs:
        for f in ba.live_server_refs(blob, forbidden):
            probs.append("%s names %s" % (label, f))
    host = job.get("mysql_host")   # MUST 17: the job's own sprint host (None for a job that uses no Azure: then any MYSQL_HOST is wrong)
    for m in re.finditer(r"MYSQL_HOST=([^\s'\"]+)", text + json.dumps(job.get("creds", {})).replace('": "', "=")):
        if m.group(1) != host and "$" not in m.group(1):
            probs.append("a MYSQL_HOST that is not this job's sprint host %s (MUST 17): %s" % (host, m.group(1)[:60]))
    return probs


ZONE_VAR = re.compile(r"^\s*(?:export\s+)?(WFP_ZONE_ID|WFP_SUBDOMAIN|WFP_SAAS_[A-Z_]+|WFP_CUSTOM_DOMAIN|SHARED_DISPATCHER)=\S", re.M)


def check_zone(text, job):
    if job.get("zone_kind"):
        return []
    return ["%s is set in the job: a zone variable is for a serial zone kind (lane P, zone_kind true in the plan) only (MUST 9, TM W2)" % m.group(1) for m in ZONE_VAR.finditer(text)]


def check_caps(plan, lanes_boxes):
    """lanes_boxes: lane -> list of (job name, box name). The caps are the broker's own: parallel.check_caps and parallel.check_hyperdrive_room read them from lanes.json (MUST 9, 21).
    The cap counts the HIGHEST reserved number (rc1212: b09 to b13 were tools boxes, so b14 was refused although few boxes had run), so a lane plans max(number, count) boxes."""
    probs, notes = [], []
    resident = plan["broker"]["other_users_hyperdrive"]
    for g, boxes in sorted(lanes_boxes.items()):
        retries = plan["lanes"][g].get("retries", 0)
        need = max(max(box_number(b) for _, b in boxes), len(boxes))
        try:
            c = par.check_caps(plan["_lanes"], g, need, retries)
            par.check_hyperdrive_room(plan["_lanes"], g, resident)
            notes.append("%s needs %d of cap %d" % (g, need + retries, c["max_boxes"]))
        except par.Refused as e:
            probs.append("lane %s: boxes %s with %d retries: %s" % (g, ", ".join(sorted(b for _, b in boxes)), retries, e))
    seen = {}
    for ln, boxes in lanes_boxes.items():
        for jn, b in boxes:
            if b in seen:
                probs.append("box name %s is used by jobs %s and %s: run names are single-use" % (b, seen[b], jn))
            seen[b] = jn
    return probs, "; ".join(notes)


# ---- the receipt (TM-MR1214 MUST 21) ---------------------------------------------------------------------------------
def sha(b):
    import hashlib
    return hashlib.sha256(b if isinstance(b, bytes) else b.encode()).hexdigest()


BROKER_DIR = os.path.join(HERE, "broker")


def broker_job_cap():
    """The broker's MAX_JOB_BYTES, read from broker.py's source (not imported: the broker reads lead files at import). None if not found."""
    try:
        m = re.search(r"^MAX_JOB_BYTES = (\d+)\b", open(os.path.join(BROKER_DIR, "broker.py")).read(), re.M)
    except OSError:
        return None
    return int(m.group(1)) if m else None


def check_job_size(text, cap):
    """A list of problems: the job's bytes (UTF-8, as the broker reads the queue file) over the broker's cap, or a cap that could not be read."""
    if cap is None:
        return ["the broker's MAX_JOB_BYTES could not be read from %s: could not measure" % os.path.join(BROKER_DIR, "broker.py")]
    n = len(text.encode())
    return [] if n <= cap else ["the job is %d bytes; the broker refuses a job over %d (MAX_JOB_BYTES)" % (n, cap)]


def broker_box_outputs():
    """The broker's BOX_OUTPUTS literal, read from broker.py's source. None if not found."""
    try:
        m = re.search(r'^BOX_OUTPUTS = "([^"]*)"', open(os.path.join(BROKER_DIR, "broker.py")).read(), re.M)
    except OSError:
        return None
    return m.group(1) if m else None


def check_box_outputs(text):
    """A list of problems: tools/box/box.py's outputs_error(broker BOX_OUTPUTS, job text), or could not measure."""
    spec = broker_box_outputs()
    if spec is None:
        return ["the broker's BOX_OUTPUTS could not be read from %s: could not measure" % os.path.join(BROKER_DIR, "broker.py")]
    bp = os.path.normpath(os.path.join(HERE, "..", "..", "tools", "box", "box.py"))
    try:
        import importlib.util
        sp = importlib.util.spec_from_file_location("pf_box_for_preflight", bp)
        m = importlib.util.module_from_spec(sp); sp.loader.exec_module(m)
        why = m.outputs_error(spec, text)
    except Exception as e:
        return ["tools/box/box.py outputs_error could not be run (%s): could not measure" % e]
    return [] if why is None else ["box.py refuses the broker's BOX_OUTPUTS %r for this job: %s" % (spec, why)]


def broker_hashes():
    """{file name: sha256} of every *.py file of the broker directory (receipt broker_sha256; the broker hashes the same set)."""
    out = {}
    for fn in sorted(os.listdir(BROKER_DIR)) if os.path.isdir(BROKER_DIR) else []:
        p = os.path.join(BROKER_DIR, fn)
        if fn.endswith(".py") and os.path.isfile(p):
            out[fn] = sha(open(p, "rb").read())
    return out


def lead_files(plan, plan_dir):
    """(lanes_bytes, {lane: kinds bytes}, problems). The lanes bytes are the ones the broker's parser read in load_plan (the receipt hashes the bytes that were parsed). `lead_files` is
    {"lanes_json": path, "kinds": {lane: path}}; a path is absolute or relative to the plan. Every lane of the plan needs its kinds.json; a missing, unreadable or empty file, or a link,
    is a problem (no receipt is written)."""
    lf = plan.get("lead_files")
    probs = []
    if not isinstance(lf, dict) or not isinstance(lf.get("kinds"), dict) or plan.get("_lanes_bytes") is None:
        return None, {}, ['lead_files is missing or its lanes.json was refused: {"lanes_json": path, "kinds": {lane: path}} (the receipt hashes the lead\'s lanes.json and each kinds.json, MUST 21)']

    def rd(p, what):
        q = p if os.path.isabs(p) else os.path.join(plan_dir, p)
        if not os.path.isfile(q) or os.path.islink(q) or os.path.getsize(q) == 0:
            probs.append("%s is not a non-empty regular file: %s" % (what, p))
            return None
        return open(q, "rb").read()
    kinds = {}
    for ln in sorted(plan.get("lanes", {})):
        p = lf["kinds"].get(ln)
        if not isinstance(p, str):
            probs.append("lead_files.kinds names no kinds.json for lane %s" % ln)
            continue
        kinds[ln] = rd(p, "lead_files.kinds.%s" % ln)
    extra = sorted(set(lf["kinds"]) - set(plan.get("lanes", {})))
    if extra:
        probs.append("lead_files.kinds names lanes that are not in the plan: %s" % ", ".join(extra))
    if not broker_hashes():
        probs.append("the broker directory holds no source file: %s" % BROKER_DIR)
    return plan["_lanes_bytes"], kinds, probs


def file_bytes(plan, lead):
    """The bytes the receipt hashes and the broker re-reads (the dict parallel.verify_receipt takes as file_bytes). One read, used for the hashes and for the self-check."""
    rb = lambda *p: open(os.path.join(HERE, *p), "rb").read()
    bf = {fn: open(os.path.join(BROKER_DIR, fn), "rb").read() for fn in sorted(broker_hashes())}
    return {"rules_sha256": rb("preflight", "broker_adapter.py"), "preflight_sha256": open(os.path.abspath(__file__), "rb").read(), "box_job_sha256": rb("box-job.sh"),
            "broker_files": bf, "lanes_file": lead[0]}


def receipt_inputs(plan, texts, lead, fb):
    """What the receipt covers: receipt format 3, exactly parallel.RECEIPT_KEYS (the broker's own list), in the broker's lane and caps model (#2562). `lanes` holds, for each lane the
    plan uses, the lanes.json letter with its full account id and prefix (from lanes.json) and the plan's retries; `caps.lanes.<letter>` holds max_boxes and parallel as lanes.json installs
    them. The hashes cover the same bytes the broker re-reads: broker source files, the lanes.json bytes it parsed, each lane's kinds.json, and three files of this tree."""
    lanes_b, kinds_b = lead[:2]
    L = plan["_lanes"]
    rl = {ln: {"account": l["account"], "prefix": l["prefix"], "retries": l.get("retries", 0)} for ln, l in sorted(plan["lanes"].items())}
    caps = {"lanes": {ln: {"max_boxes": L.lane(ln).max_boxes, "parallel": L.lane(ln).parallel} for ln in sorted(plan["lanes"])}}
    rcpt = {
        "receipt_format": par.RECEIPT_FORMAT,
        "broker_sha256": {fn: sha(v) for fn, v in sorted(fb["broker_files"].items())},
        "lanes_file_sha256": sha(lanes_b),
        "kinds_sha256": {ln: sha(v) for ln, v in sorted(kinds_b.items())},
        "round": plan["round"],
        "jobs": {n: sha(t) for n, t in sorted(texts.items())},
        "boxes": {j["name"]: j["box"] for j in sorted(plan["jobs"], key=lambda j: j["name"])},
        "hosts": dict(sorted(plan_hosts(plan).items())),
        "shared_hosts": sorted(plan.get("shared_hosts", [])),
        "kinds": {n: job_inputs(t).get("SITE_KIND", "b-dosql") for n, t in sorted(texts.items())},
        "lanes": rl,
        "caps": caps,
        "broker_path": ba.SOURCE,
        "lanes_sha256": sha(par.canonical(rl)),
        "caps_sha256": sha(par.canonical(caps)),
        "fixtures_sha256": sha(json.dumps(sorted(plan.get("fixtures", {}).get("objects", [])), separators=(",", ":"))),
        "rules": ba.SOURCE,
        "rules_sha256": sha(fb["rules_sha256"]),
        "preflight_sha256": sha(fb["preflight_sha256"]),
        "box_job_sha256": sha(fb["box_job_sha256"]),
    }
    return rcpt


def make_wrapper(plan, texts, lead, fb):
    """The ONE receipt object of a run: built from one read of every file (fb), verified by broker_accepts, then written as it is (checks and created_utc are set at the write)."""
    inp = receipt_inputs(plan, texts, lead, fb)
    return {"receipt": inp, "digest": par.receipt_digest(inp), "checks": 0, "failed": 0, "caps": inp["caps"], "created_utc": "", "result": "pass"}


def broker_accepts(plan, wrapper, lead, fb):
    """The self-check (MUST 21): the broker's own parallel.verify_receipt, for every lane the plan uses, against the bytes (fb) the receipt was made from. Returns the problems.
    It proves the format, keys, digest, box stems, single-use boxes and cap arithmetic. It cannot prove the broker reads the same lanes.json and kinds.json: that is decided at the broker start."""
    probs = []
    for ln in sorted(plan["lanes"]):
        try:
            par.verify_receipt(wrapper, plan["_lanes"], ln, dict(fb, kinds_file=lead[1][ln]))
        except par.Refused as e:
            probs.append("the broker would refuse the receipt for lane %s: %s" % (ln, e))
    return probs


def write_receipt(path, body, nchecks):
    body["checks"] = nchecks
    body["created_utc"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    tmp = path + ".tmp"
    open(tmp, "w").write(json.dumps(body, indent=2, sort_keys=True) + "\n")
    os.replace(tmp, path)
    return body["digest"]


# ---- main ------------------------------------------------------------------------------------------------------------
def main(argv=None):
    ap = argparse.ArgumentParser(description="Offline preflight of the conformance jobs of a round (#2546).")
    ap.add_argument("--plan", required=True, help="the round plan, JSON (see tests/conformance/preflight/plan.example.json)")
    ap.add_argument("--only", help="check one job by name (no receipt is written)")
    ap.add_argument("--keep", action="store_true", help="keep the scratch directory (each dry-run root) and print its path")
    ap.add_argument("--receipt", help="where to write the receipt on a pass (default: preflight-receipt.json beside the plan)")
    a = ap.parse_args(argv)
    rep = Report()
    plan, probs = load_plan(a.plan)
    rep.check("plan", probs, "round %s, %d lane(s), %d job(s)" % (plan.get("round"), len(plan.get("lanes", {})), len(plan.get("jobs", []))) if plan else "")
    if probs:
        return finish(rep)
    plan_dir = os.path.dirname(os.path.abspath(a.plan))
    scratch = tempfile.mkdtemp(prefix="pf-preflight-")
    texts = {}
    try:
        inv = set(plan.get("fixtures", {}).get("objects", []))
        invf = plan.get("fixtures", {}).get("inventory_file")
        if invf:
            inv |= {l.strip() for l in open(os.path.join(plan_dir, invf)) if l.strip() and not l.startswith("#")}
        fixtures_file = os.path.join(scratch, "fixtures.txt")
        open(fixtures_file, "w").write("\n".join(sorted(inv)) + "\n")
        tree, missing = build_tree(scratch)
        rep.check("fakes-match-repo", ["the fake of %s has no file in the repo: the job calls a path that moved" % m for m in missing], "every fake replaces a real file")
        forbidden = FORBIDDEN_DEFAULT + list(plan.get("forbidden_names", []))
        lanes_boxes = {}
        wrapper = None
        for job in plan["jobs"]:
            if a.only and job["name"] != a.only:
                continue
            lane = plan["lanes"][job["lane"]]
            n = job["name"]
            lanes_boxes.setdefault(job["lane"], []).append((n, job["box"]))
            try:
                text = build_text(job, plan_dir)
            except OSError as e:
                rep.fail("job %s" % n, "the job text could not be read: %s" % e)
                continue
            texts[n] = text
            inp = job_inputs(text)
            work = os.path.join(scratch, "work-" + n)
            os.makedirs(work)
            p, det = check_syntax(text, work)
            rep.check("shell-syntax %s" % n, p, det)
            rep.check("shellcheck %s" % n, check_shellcheck(text, work), "no warning")
            rep.check("box-outputs %s" % n, check_box_outputs(text), "box.py accepts the broker's BOX_OUTPUTS %r" % broker_box_outputs())
            rep.check("locals-clobber %s" % n, check_locals_clobber(text), "no local is assigned by a callee")
            rep.check("job-size %s" % n, check_job_size(text, broker_job_cap()), "%d bytes, within the broker's %s" % (len(text.encode()), broker_job_cap()))
            rep.check("creds-contract %s" % n, check_creds_contract(job, lane, inp), "the dry-run creds are the broker's key set, box names of %s" % job.get("box"))
            res = None
            if os.path.isfile("/bin/bash"):
                res = run_dry(job, lane, plan, text, inp, scratch, tree, fixtures_file)
                p = check_dry_run(res, inp)
                rep.check("dry-run %s" % n, p, "ran to the end of finalize, %d evidence file(s) shipped" % len(res["out"]))
            rep.check("token-grants %s" % n, check_grants(job, inp, res), "no setting of the box needs a permission its token does not have")
            bp, bd = check_budget(inp, lane, job, res)
            rep.check("token-budget %s" % n, bp, bd)
            names = fixture_names(job, text)
            rep.check("fixtures %s" % n, check_fixtures(names, inv, res), "%d fixture object(s) present" % len(names))
            created = created_names(inp, res, job)
            rep.check("box-stack %s" % n, check_box_stack(job, res, inp), "the state bucket%s made and removed by the box, no pf-purge-budget call" % ("" if inp.get("SITE_KIND", "b-dosql") in ("approach-a", "paid-dosql") else ", the shared pieces"))
            rep.check("owned-names %s" % n, check_owned(created, job["box"]), "%d name(s), every one owned by box %s" % (len(created), job["box"]))
            rep.check("lane-prefix %s" % n, ["%s %s does not start with the lane prefix %s" % (k, nm, lane["prefix"]) for k, nm in created if not (nm.startswith(lane["prefix"]) or nm.startswith(lane["prefix"].rstrip("-")) or any(nm.startswith(b + lane["prefix"].rstrip("-")) or nm.startswith(b + lane["prefix"]) for b in ba.OWNED_BASES))], "every name carries %s" % lane["prefix"])
            rep.check("no-pf-mysql-test %s" % n, check_forbidden(job, text, plan, res, forbidden, lane), "no forbidden name (%s), the sprint database host only" % ", ".join(forbidden))
            rep.check("zone-vars %s" % n, check_zone(text, job), "no zone variable")
            if res:
                rep.check("no-network %s" % n, ["the fakes were asked for something they do not model: " + x for x in res["netlog"]], "0 real calls")
        lead = lead_files(plan, plan_dir)
        rep.check("lead-files", lead[2], "lanes.json (parsed by the broker's parser) and %d kinds.json hashed, %d broker file(s)" % (len(lead[1]), len(broker_hashes())))
        if not a.only:
            cp = check_caps(plan, lanes_boxes)
            rep.check("broker-caps", cp[0], cp[1])
            if not rep.failed and not lead[2]:
                fb = file_bytes(plan, lead)
                wrapper = make_wrapper(plan, texts, lead, fb)
                rep.check("broker-accepts-receipt", broker_accepts(plan, wrapper, lead, fb),
                          "parallel.verify_receipt (the broker's own reader) accepts the receipt for lane(s) %s" % ", ".join(sorted(plan["lanes"])))
        if not a.only and wrapper is None and not rep.failed:
            rep.fail("broker-accepts-receipt", "the self-check did not run: no receipt is written")
        if NET_ATTEMPTS:
            rep.fail("no-network", "this process tried to use the network %d time(s)" % len(NET_ATTEMPTS))
        if a.keep:
            print("scratch kept: %s" % scratch)
        rc = finish(rep)
        if rc == 0 and not a.only:
            rpath = a.receipt or os.path.join(plan_dir, "preflight-receipt.json")
            print("receipt written: %s (digest %s)" % (rpath, write_receipt(rpath, wrapper, len(rep.rows))))
        return rc
    finally:
        if not a.keep:
            shutil.rmtree(scratch, ignore_errors=True)


def finish(rep):
    bad = rep.failed
    print("")
    if bad:
        print("PREFLIGHT FAILED: %d of %d check(s) failed. No window opens until it exits 0. No receipt is written." % (len(bad), len(rep.rows)))
        for _, n, d in bad:
            print("  - %s" % (n if n.partition(" ")[0] in CHECK_KINDS else "unlisted"))
        return 1
    print("PREFLIGHT PASSED: %d check(s). What it cannot see is listed in the head of tests/conformance/preflight.py." % len(rep.rows))
    return 0


if __name__ == "__main__":
    sys.exit(main())
