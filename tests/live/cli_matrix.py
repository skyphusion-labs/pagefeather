#!/usr/bin/env python3
"""tests/live/cli_matrix.py (#3459): a re-runnable driver for the published pagefeather CLI.

  run    --cases FILE --out NEWFILE.jsonl --vantage LABEL [--only ID,...] [--version 0.8.0] [--npx-cmd CMD] [--record FILE]
  render --in A.jsonl [B.jsonl ...] --out FILE.md
  scan   --in FILE_OR_DIR... --needles-from ENVFILE...

Python 3 standard library only. Run it as `python3 -I tests/live/cli_matrix.py`.
tests/live/README.md says how to use it. tests/ci/cli_matrix_test.py proves it offline.

Safety controls (ernst threat model on #3458). The design rule is DENY BY DEFAULT: the driver never trusts what a case says
about itself (`writes`, `verb`), and it never finds a delete by a list of spellings.
  N1  Every Cloudflare account id in a cases file is hashed and checked against the frozen lists below. No id is in
      this repository. Before the first case of an account group, the driver asks the API which accounts the group's
      token can see, and it refuses the group unless the answer is exactly the expected id. A case with a Cloudflare
      command, a Cloudflare variable, or any write needs an account. A case with no account gets no CLOUDFLARE_ variable.
  N2  classify() reads argv as the CLI does, from closed tables. A command or flag that no table lists refuses the file.
      Only the READ table is read-only. A write that is not in the ADD table is delete-class. A write needs an ls1220-
      site and a matching target. Provider confirmations can name a recorded resource. A delete-class write runs only on a
      site that an earlier case of the same run added, or that a --record file lists as an add. One function
      (execute_delete) runs every delete-class write.
  N7  Render reads a closed set of fields and refuses a 32-hex string. Scan looks for staged secret values, their
      base64 and 32-hex strings in files.
  N3  On the prod account (read from the frozen hash) edge setup and edge teardown --yes are refused.
  N4  A cloudflare-wfp write on prod needs the header cr_zone, an OPEN CR issue, the zone id in WFP_SAAS_ZONE_ID, and an
      allowlisted environment; a prod site write names its --edge; --domain is a subdomain of cr_zone.zone and
      --cust-zone hashes to the cr_zone (cr_zone.repo is in skyphusion-labs).
  N5  A Bunny add needs sqlite, or a planetscale-test labelled MySQL config. An --azure* flag is refused.
  N6  --source is a clean git checkout at the header source_sha; the pagefeather tarball matches tarball_shasum.
  N8  The case cwd and every path flag resolve (realpath) under the header scratch_root.
  N10 An upstash-management credential runs only with --vantage lead; a QStash write needs a schedule id of the ledger name
      in its own run directory; PlanetScale delete variables need header hashes and a database that an add row of this run made.
  SM-19  The driver writes a `started` row for a write before it starts the child, and never truncates the out file.
No environment value is ever written to the out file, the logs or the rendered table."""
import argparse
import base64
import contextlib
import hashlib
import io
import json
import os
import re
import shlex
import signal
import shutil
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request

# Frozen account hashes (sha256 of the lowercase 32-hex Cloudflare account id). The labels are for messages only.
# The tables below are the grammar of this one CLI release (#3496). A run with another --version is refused until the
# tables are read again for that release and this constant changes in the same pull request.
GRAMMAR_VERSION = "0.8.0"
# Published 0.8.0 tarball and source revision (#4723). Update with the grammar version.
PINNED_TARBALL_SHA256 = "5d7a09095fea49673a10c4d0ad19d30129c6c28dc9ccd057066638aaa9c5639c"
PINNED_SOURCE_SHA = "71214cd8cd38ab8c24c8dd063e4f852d181bf49a"
# Separate opt-in candidate for the 0.7.1 failure replay (#3755). Never label those bytes as published.
CANDIDATE_VERSION = "0.7.1"
CANDIDATE_SOURCE = "7b7e4b73da2bf0ee9a62a31fa2ab8117cb85091d"
CANDIDATE_SHA256 = "6f73b835132499636682bd5a1db1c3a5b9740d2061e69753cdc7dcac4dbb6eb9"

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
OVERRIDE_NAMES = ("npx-cmd", "pack-cmd", "gh-cmd", "cf-api")
SITE_RE = re.compile(r"ls1220-[a-z0-9]{1,16}")
ID_RE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")
VANTAGE_RE = re.compile(r"[A-Za-z0-9 _.:-]{1,64}")
VERSION_RE = re.compile(r"[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?")
ACCT_RE = re.compile(r"[0-9a-f]{32}")
NAME_RE = re.compile(r"[A-Za-z_][A-Za-z0-9_]*")
VAR_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}")
HEX_RUN = re.compile(r"[0-9a-fA-F]{32,}")
HEX32 = re.compile(r"(?<![0-9a-fA-F])[0-9a-fA-F]{32}(?![0-9a-fA-F])")
FAMILIES = ("site", "db", "auth", "preflight", "edge", "onboard", "upstash")
BASE_ENV = ("PATH", "HOME", "TMPDIR", "LANG")

# Only these exact environment settings may appear in output. Credential files
# are always scrubbed, even when a key or value appears in this table.
SAFE_ENV_VALUES = {"OBJECT_CACHE_L2": frozenset(("on", "off"))}

ENVELOPE_KEYS = {"schema", "ok", "code", "command", "site", "result", "error"}
DASHES = ("\u2013", "\u2014")
ROW_STATUS_WORDS = ("pass", "fail", "not_run", "started")

# ---- the closed grammar of the published CLI (0.8.0; pagefeather deploy/provision/grammar.mjs and bin/shell.mjs) ----
EDGE_NAMES = ("cloudflare", "cloudflare-wfp", "bunny", "azion", "fastedge", "wasmer")
RUNDIR_EDGES = ("bunny", "azion", "fastedge", "wasmer")
CF_EDGES = ("cloudflare", "cloudflare-wfp", "azion")  # an edge that takes a Cloudflare credential
VALUE_FLAGS = ("--edge", "--db", "--attach", "--create", "--state", "--profile", "--cloudflare-token-file", "--confirm",
               "--name", "--report", "--zone-name", "--ledger", "--out", "--version", "--from", "--token-file",
               "--admin-file", "--site-token-out", "--retry-file", "--placement", "--hyperdrive", "--domain", "--mode", "--cust-zone",
               "--kind", "--mysql-config", "--source", "--qstash-token-file", "--owner", "--admin-email", "--mysql-ca",
               "--azion-token-file", "--wordpress-archive", "--woocommerce-archive", "--woocommerce-url", "--site-url",
               "--snapshot", "--login-file", "--bundle", "--archive-dir", "--backup-max-age-hours",
               "--assets", "--bunny-key-file", "--terraform-upstash", "--qstash-region", "--public-assets", "--hostname",
               "--restore-bundle", "--smtp-plugin-relay", "--mail-allowed-to", "--alert-url-file", "--quiesce-script",
               "--admin-user", "--admin-app-password-file", "--region", "--cron", "--max-age-seconds",
               "--uploads-dir", "--uploads-out", "--from-origin")
BOOL_FLAGS = ("--preflight", "--json", "--yes", "--keep-data", "--delete-data", "--discard-database", "--discard-uploads",
              "--writes-paused", "--keep-source", "--resume", "--backup", "--dry-run", "--check", "--read-only", "--help",
              "--dcv-delegation", "--managed-mysql", "--public", "--woocommerce", "--guest-cache", "--prepare-only",
              "--qstash-external-schedules", "--verify-admin", "--diagnose", "--wasmer-volume", "--stage-only", "--verify-only",
              "--persistent-uploads")
DESTRUCTIVE_FLAGS = ("--yes", "--delete-data", "--keep-data", "--discard-database", "--discard-uploads")
SENSITIVE_VALUE_FLAGS = ("--confirm", "--name", "--state", "--ledger", "--edge")
READ, ADD, DELETE = "read", "add", "delete"
# Flags whose value is a path the CLI writes or reads in the run. Each must resolve under the header scratch_root (N8).
PATH_FLAGS = ("--state", "--out", "--token-file", "--site-token-out", "--admin-file", "--retry-file", "--report", "--ledger",
              "--azion-token-file", "--wordpress-archive", "--woocommerce-archive", "--snapshot", "--login-file", "--bundle",
              "--archive-dir", "--assets", "--public-assets", "--bunny-key-file", "--terraform-upstash", "--restore-bundle",
              "--alert-url-file", "--quiesce-script", "--qstash-token-file", "--admin-app-password-file", "--uploads-dir", "--uploads-out")
# Flags that only the bunny edge reads (0.8.0 deploy/bunny/cli.mjs and bunny-jobs.mjs). --snapshot is a path on azion and a
# switch on bunny; --archive-dir and --backup-max-age-hours are read by both edges.
BUNNY_FLAGS = ("--assets", "--bunny-key-file", "--terraform-upstash", "--qstash-region", "--public-assets", "--hostname",
               "--restore-bundle", "--smtp-plugin-relay", "--mail-allowed-to", "--alert-url-file", "--quiesce-script",
               "--admin-user", "--admin-app-password-file", "--region", "--cron", "--max-age-seconds", "--public",
               "--woocommerce", "--guest-cache", "--qstash-external-schedules", "--verify-admin",
               "--qstash-token-file")
# Bunny flags whose file holds a secret: under <scratch_root>/creds and an env_files entry, so the value is a scrub needle.
BUNNY_CRED_FLAGS = ("--bunny-key-file", "--qstash-token-file", "--admin-app-password-file", "--alert-url-file")
BUNNY_NAME_RE = re.compile(r"pf-edge-[a-f0-9]{16}")
HOST_RE = re.compile(r"[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?")
RELAY_RE = re.compile(r"[a-z0-9.-]{1,253}:[0-9]{1,5}")
MAIL_RE = re.compile(r"[A-Za-z0-9._+-]{1,64}@[a-z0-9.-]{1,253}")
# Wasmer verbs (0.8.0 deploy/wasmer/cli.mjs): the flags each verb takes among the ones the driver scopes (#3606). A scoped flag on
# any other Wasmer verb is refused by the CLI ("Unknown option"), and the driver refuses it too. --confirm is a remove flag only.
WASMER_SCOPED = ("--prepare-only", "--diagnose", "--wasmer-volume", "--stage-only", "--verify-only", "--persistent-uploads", "--uploads-dir",
                 "--uploads-out", "--from-origin", "--confirm", "--out", "--from")
WASMER_VERB_FLAGS = {"add": ("--persistent-uploads", "--prepare-only"), "resume": ("--stage-only",), "check": ("--diagnose",),
                     "backup": ("--out", "--uploads-dir", "--wasmer-volume"),
                     "restore": ("--from", "--uploads-out", "--from-origin"), "restore-uploads": ("--verify-only",),
                     "remove": ("--confirm",)}
# Flags that only the wasmer edge reads (0.8.0 deploy/wasmer/cli.mjs); anywhere else the driver refuses them.
WASMER_ONLY_FLAGS = ("--diagnose", "--wasmer-volume", "--stage-only", "--verify-only", "--persistent-uploads", "--uploads-dir",
                     "--uploads-out", "--from-origin")
# Wasmer verbs that change or read back a deployed app: delete-class, so only an app this run added (N2).
WASMER_DELETE_VERBS = ("update", "rollback", "backup", "restore", "resume", "restore-uploads", "remove")
# Words that only a Cloudflare edge has (0.8.0 grammar.mjs): refused on an account-free edge (#3599).
CF_ONLY_FLAGS = ("--hyperdrive", "--cust-zone", "--placement", "--dcv-delegation", "--domain", "--mode", "--zone-name")
CF_NAME_RE = re.compile(r"(?i)(cloudflare|cf_)")
# An edge that takes no Cloudflare credential, and the commands that reach it.
NOCF_EDGES = ("bunny", "wasmer", "fastedge")
NOCF_CMDS = ("site", "bunny", "bunny-jobs", "wasmer", "fastedge", "edge")
# Flags that only the azion edge reads (0.8.0 deploy/azion/cli.mjs). Anywhere else the driver refuses them.
AZION_FLAGS = ("--azion-token-file", "--wordpress-archive", "--woocommerce-archive", "--woocommerce-url", "--site-url",
               "--snapshot", "--login-file", "--bundle", "--archive-dir", "--backup-max-age-hours")
# The verbs of `pagefeather azion` as 0.8.0 lists them, with the class of each. update, rollback, backup and remove are
# delete-class (they change, restore or read back a deployed site); status and check are reads.
AZION_VERBS = {"setup": "add", "restore": "add", "build": "add", "add": "add", "update": "delete", "rollback": "delete",
               "backup": "delete", "remove": "delete", "status": "read", "check": "read"}
AZION_NAME_RE = re.compile(r"pf-azion-[a-z0-9-]{3,34}")
SRC_SHA_RE = re.compile(r"[0-9a-f]{40}")
TARBALL_RE = re.compile(r"[0-9a-f]{64}")
ZONE_RE = re.compile(r"[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?")
OWNER_RE = re.compile(r"[a-z0-9-]{1,39}")
LABEL_PS = "planetscale-test"
LABEL_UPSTASH = "upstash-management"
REPO_RE = re.compile(r"skyphusion-labs/[A-Za-z0-9_.-]{1,100}")
CR_REPO_DEFAULT = "skyphusion-labs/pagefeather"
# The QStash schedule ids that `bunny-jobs` makes in 0.8.0 are <ledger name>-wp-cron and <ledger name>-snapshot, and a
# ledger name is pf-edge- and 16 hex characters (the CLI refuses any other ledger).
SCHED_RE = re.compile(r"(pf-edge-[a-f0-9]{16})-(wp-cron|snapshot)")
UPSTASH_MEMBER_OK = ("UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN")
PS_VAR_RE = re.compile(r"DELETE_DATABASE|PSCALE_ORG|(PSCALE|PLANETSCALE)_[A-Z0-9_]*(DELETE|CONFIRM|ORG)[A-Z0-9_]*")
WFP_VAR_RE = re.compile(r"WFP_[A-Z0-9_]*|WP_HOSTNAME")
# The only names a prod WfP write may carry in its environment, besides the names that the header hashes (prod_env_sha256).
PRIVATE_ENV_KEYS = ("HOME", "TMPDIR", "XDG_CACHE_HOME", "npm_config_cache")
PROD_ENV_OK = BASE_ENV + PRIVATE_ENV_KEYS + ("CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID", "WFP_SAAS_ZONE_ID")


class FileRefused(Exception):
    """The whole cases file is refused before any case runs."""


class CaseRefused(Exception):
    """One case is refused and recorded as a failure."""


class ParseError(FileRefused):
    """argv is not in the closed grammar."""


def sha(s):
    return hashlib.sha256(s.encode()).hexdigest()


def eprint(*a):
    print(*a, file=sys.stderr)


# ---- secrets: needles and scrubbing -------------------------------------------------------------------------

def needles_for(value):
    """Return secret values, URL components and common encoded forms."""
    if not value:
        return []
    values = {value}
    if "://" in value:
        try:
            u = urllib.parse.urlsplit(value)
            for part in (u.password, u.hostname):
                if part:
                    values.add(part)
                    values.add(urllib.parse.unquote(part))
        except ValueError:
            pass
    out = set()
    for v in values:
        escaped = json.dumps(v, ensure_ascii=True)[1:-1]
        out.update((v, escaped, escaped.replace("/", r"\/"), urllib.parse.quote(v, safe=""),
                    urllib.parse.quote_plus(v, safe="")))
        raw = v.encode()
        for enc in (base64.b64encode, base64.urlsafe_b64encode):
            encoded = enc(raw).decode()
            out.add(encoded)
            out.add(encoded.rstrip("="))
    return [x for x in out if x]


# Config files opt in explicitly. Every other file is treated as a credential file.
SAFE_FILE_SETTINGS = {"EDGE": frozenset(("bunny", "wasmer", "azion", "cloudflare", "cloudflare-wfp", "fastedge")),
                      "OBJECT_CACHE_L2": frozenset(("on", "off"))}


def scrub_file_value(spec, name, value, scrub):
    config = isinstance(spec, dict) and spec.get("config") is True
    if not config or value not in SAFE_FILE_SETTINGS.get(name, ()):
        scrub.add_value(value)


def parse_env_file(path, env_name=None):
    """Return [(NAME, value)]. A bare one-line token needs env_name. Names only reach messages, never values."""
    with open(path, "r", encoding="utf-8") as f:
        text = f.read()
    if env_name is not None:
        if not NAME_RE.fullmatch(env_name):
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
    """Read a credential file for scan without printing any of its values."""
    with open(path, "r", encoding="utf-8") as f:
        text = f.read()
    values = []
    try:
        doc = json.loads(text)
    except ValueError:
        doc = None
    if isinstance(doc, (dict, list)):
        def strings(obj):
            if isinstance(obj, str):
                yield obj
            elif isinstance(obj, dict):
                for value in obj.values():
                    yield from strings(value)
            elif isinstance(obj, list):
                for value in obj:
                    yield from strings(value)
        values.extend(strings(doc))
    else:
        lines = [ln.strip() for ln in text.splitlines() if ln.strip() and not ln.strip().startswith("#")]
        for ln in lines:
            if ln.startswith("export "):
                ln = ln[7:].strip()
            m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)=(.*)$", ln)
            if m:
                v = m.group(2).strip()
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                    v = v[1:-1]
                values.append(v)
            elif not (ln.startswith("-----BEGIN ") or ln.startswith("-----END ")):
                values.append(ln)
        if any(ln.startswith("-----BEGIN ") for ln in lines):
            values.append(text.strip())
    return [n for value in values for n in needles_for(value)]


class Scrubber:
    """Replaces every needle with [REDACTED] and every run of 32 or more hex characters with its first 8 (N7)."""

    def __init__(self):
        self.needles = set()
        self.secrets = set()

    def add_value(self, value, secret=True):
        for n in needles_for(value):
            self.needles.add(n)
        if secret and value:
            self.secrets.add(value)

    def is_secret(self, value):
        return value in self.secrets

    def __call__(self, text):
        if not isinstance(text, str):
            return text
        for n in sorted(self.needles, key=len, reverse=True):
            if n in text:
                text = text.replace(n, "[REDACTED]")
        return HEX_RUN.sub(lambda m: m.group(0)[:8], text)


# ---- the grammar reader -------------------------------------------------------------------------------------

class Parsed:
    def __init__(self, kind, target, edge, cf, flags, sens):
        self.kind = kind
        self.target = target
        self.edge = edge
        self.cf = cf
        self.flags = flags
        self.sens = sens
        self.pos = []
        self.cmd = None
        self.tag = None
        self.edge_flag = None

    def first(self, flag):
        v = self.flags.get(flag)
        return v[0] if v else None

    def key(self):
        return (self.kind, self.target if self.kind != READ else None, self.edge, self.cf)


def bunny_words(words):
    """True when the words are for the bunny edge (the command word or --edge): --snapshot is then a switch, not a path."""
    if words and words[0] in ("bunny", "bunny-jobs"):
        return True
    return "--edge=bunny" in words or any(a == "--edge" and b == "bunny" for a, b in zip(words, words[1:]))


def scan_words(words):
    """Split argv into flags and positionals with the closed flag tables. Unknown flags and duplicates are refused."""
    flags = {}
    pos = []
    sens = []
    i = 0
    while i < len(words):
        a = words[i]
        if a == "--" or (a.startswith("-") and not a.startswith("--")):
            raise ParseError("argv has a bare -- or a short flag; no table lists it")
        if a.startswith("--"):
            name, eq, inline = a.partition("=")
            if name in flags:
                raise ParseError("flag %s is given twice" % name)
            if name.lower().startswith("--azure"):
                raise ParseError("an Azure fixture flag is refused (N5)")
            if name == "--snapshot" and not eq and bunny_words(words):
                flags[name] = [True]
            elif name in VALUE_FLAGS:
                if eq:
                    v = inline
                else:
                    i += 1
                    if i >= len(words) or words[i].startswith("--"):
                        raise ParseError("flag %s needs a value" % name)
                    v = words[i]
                if v == "":
                    raise ParseError("flag %s has an empty value" % name)
                flags[name] = [v]
                if name in SENSITIVE_VALUE_FLAGS:
                    sens.append(v)
            elif name in BOOL_FLAGS and not eq:
                flags[name] = [True]
            else:
                raise ParseError("flag %s is not in the table" % name)
        else:
            pos.append(a)
            sens.append(a)
        i += 1
    return flags, pos, sens


def base_of(path):
    return os.path.basename(path.rstrip("/")) if path else None


def classify(words):
    """classify_core plus the facts the cell rules (N3 to N10) need: the positionals, the command word, and setup or
    teardown as the CLI reads it."""
    p = _classify(words)
    flags, pos, _ = scan_words(words)
    p.pos = pos
    p.cmd = pos[0] if pos else None
    tag = None
    if pos and pos[0] == "edge" and len(pos) > 1:
        tag = pos[1]
    elif pos and pos[0] == "wfp" and len(pos) > 1 and pos[1] in ("setup", "teardown"):
        tag = pos[1]
    elif pos and pos[0] in RUNDIR_EDGES and len(pos) > 1 and pos[1] == "setup":
        tag = "setup"
    p.tag = tag
    p.edge_flag = flags["--edge"][0] if "--edge" in flags else None
    _scope_check(p)
    return p


def _scope_check(p):
    """#3496: --preflight, --dry-run and --check make a command a read only where 0.8.0 has that path. Elsewhere the
    CLI refuses the flag; the driver must not depend on that, so it refuses too."""
    fl, pos, cmd = p.flags, p.pos, p.cmd
    if "--preflight" in fl:
        if cmd in ("site", "worker"):
            ok_ = p.edge in ("cloudflare", "cloudflare-wfp")
        elif cmd == "wfp" and len(pos) > 1 and pos[1] == "site":
            ok_ = p.edge in ("cloudflare", "cloudflare-wfp")
        elif cmd == "edge" or (cmd == "wfp" and len(pos) > 1 and pos[1] in ("setup", "teardown")):
            ok_ = p.edge == "cloudflare-wfp"
        elif cmd == "db":
            ok_ = len(pos) >= 3 and pos[1] in ("create", "attach") and pos[2] in ("planetscale", "azure")
        else:
            ok_ = cmd == "preflight"
        if not ok_:
            raise ParseError("--preflight is a read only where 0.8.0 has a preflight path")
    for f in AZION_FLAGS:
        if f in fl:
            both = f in ("--snapshot", "--archive-dir", "--backup-max-age-hours")
            if p.edge != "azion" and not (both and p.edge == "bunny"):
                raise ParseError("an Azion flag needs the azion edge")
    if "--snapshot" in fl and (fl["--snapshot"][0] is True) != (p.edge == "bunny"):
        raise ParseError("--snapshot is a switch on bunny and a path on azion")
    if any(f in fl for f in WASMER_ONLY_FLAGS) and p.edge != "wasmer":
        raise ParseError("a Wasmer flag needs the wasmer edge")
    if "--prepare-only" in fl and not (p.edge == "bunny" or (p.edge == "wasmer" and wasmer_verb(p) == "add")):
        raise ParseError("--prepare-only needs a Bunny command or a Wasmer add")
    if any(f in fl for f in BUNNY_FLAGS) and p.edge != "bunny":
        raise ParseError("a Bunny flag needs the bunny edge")
    if "--dry-run" in fl and cmd not in ("db", "onboard"):
        raise ParseError("--dry-run is accepted only by db and onboard")
    if "--check" in fl and not (cmd == "onboard" and len(pos) > 1 and pos[1] in ("planetscale", "azure")):
        raise ParseError("--check is accepted only by onboard planetscale and onboard azure")


def _classify(words):
    """Read argv (without the leading word `pagefeather`) as the CLI does. Returns Parsed. Raises ParseError when argv is
    not in the closed grammar. Only the READ cases below are read-only; everything else is a write."""
    flags, pos, sens = scan_words(words)
    if "--profile" in flags:
        raise ParseError("--profile is refused")
    edge_flag = flags["--edge"][0] if "--edge" in flags else None
    if edge_flag is not None and edge_flag not in EDGE_NAMES:
        raise ParseError("--edge is not an edge")
    if not pos:
        raise ParseError("no command")
    cmd = pos[0]
    helping = "--help" in flags
    pre = "--preflight" in flags
    state = flags["--state"][0] if "--state" in flags else None
    kind, target, edge = None, None, edge_flag

    if cmd in ("site", "worker", "wfp"):
        rest = pos[1:]
        if cmd == "worker":
            edge = edge or "cloudflare"
        elif cmd == "wfp":
            if rest and rest[0] in ("setup", "teardown"):
                return _edge_cmd(rest[0], rest[1:], flags, sens, "cloudflare-wfp", state, helping, pre)
            if not rest or rest[0] != "site":
                raise ParseError("wfp takes site, setup or teardown")
            rest = rest[1:]
            edge = edge or "cloudflare-wfp"
        edge = edge or "cloudflare"
        if helping or pre:
            kind = READ
        else:
            if not rest:
                raise ParseError("site needs a verb")
            verb, a = rest[0], rest[1:]
            if verb == "list":
                # 0.8.0 `site list` also writes a missing local site record. It writes nothing to the account, so it stays a read;
                # the driver takes delete authority only from its own rows.
                if a:
                    raise ParseError("site list takes no site")
                kind = READ
            elif verb in ("status", "check"):
                kind, target = READ, _one(a)
            elif verb == "restore" and edge == "wasmer":
                kind, target = DELETE, _one(a)
            elif verb in ("add", "restore"):
                kind, target = ADD, _one(a)
            elif verb == "update" and edge == "wasmer":
                if len(a) != 2:
                    raise ParseError("site update --edge wasmer needs a site and the candidate directory")
                kind, target = DELETE, a[0]
            elif verb in ("update", "rollback", "backup", "remove"):
                kind, target = DELETE, _one(a)
            elif verb == "jobs":
                if len(a) != 2 or a[0] not in ("start", "check", "stop"):
                    raise ParseError("site jobs needs start, check or stop, and a site")
                kind, target = (READ if a[0] == "check" else DELETE), a[1]
            elif verb == "hostname":
                if len(a) != 2:
                    raise ParseError("site hostname needs a site and add or status")
                if a[1] in ("add", "status"):
                    name, sub = a[0], a[1]
                elif a[0] in ("add", "status"):
                    name, sub = a[1], a[0]
                else:
                    raise ParseError("site hostname needs add or status")
                kind = READ if sub == "status" and "--read-only" in flags else DELETE
                target = name
            else:
                raise ParseError("site verb %r is not in the table" % verb[:20])
    elif cmd in RUNDIR_EDGES:
        edge = cmd
        rest = pos[1:]
        if helping or pre:
            kind = READ
        else:
            limit = 3 if cmd == "wasmer" and rest and rest[0] in ("update", "restore", "restore-uploads") else 2
            if not rest or len(rest) > limit:
                raise ParseError("%s needs a verb and at most a run directory" % cmd)
            verb = rest[0]
            d = rest[1] if len(rest) > 1 else state
            target = base_of(d)
            if cmd == "azion":
                if verb not in AZION_VERBS:
                    raise ParseError("azion verb %r is not in the table" % verb[:20])
                kind = {"add": ADD, "delete": DELETE, "read": READ}[AZION_VERBS[verb]]
            elif cmd == "bunny" and verb in ("update", "rollback", "backup"):
                kind = DELETE
            elif cmd == "wasmer" and verb in WASMER_DELETE_VERBS:
                kind = DELETE
            elif verb in ("add", "setup"):
                kind = ADD
            elif verb == "remove":
                kind = DELETE
            elif verb in ("status", "check"):
                kind = READ
            else:
                raise ParseError("%s verb %r is not in the table" % (cmd, verb[:20]))
    elif cmd == "bunny-jobs":
        edge = "bunny"
        if helping or pre:
            kind = READ
        else:
            if len(pos) != 2 or pos[1] not in ("start", "check", "stop"):
                raise ParseError("bunny-jobs needs start, check or stop")
            ledger = flags["--ledger"][0] if "--ledger" in flags else None
            target = base_of(os.path.dirname(ledger)) if ledger else None
            kind = READ if pos[1] == "check" else DELETE
    elif cmd == "edge":
        return _edge_cmd(pos[1] if len(pos) > 1 else None, pos[2:], flags, sens, edge_flag, state, helping, pre)
    elif cmd == "db":
        edge = edge or "none"
        if helping or pre or "--dry-run" in flags:
            kind = READ
        else:
            if len(pos) != 3 or pos[1] not in ("create", "attach"):
                raise ParseError("db needs create or attach and a provider")
            kind = ADD
            target = flags["--name"][0] if "--name" in flags else None
    elif cmd == "onboard":
        edge = edge or "cloudflare"
        if helping or pre or "--dry-run" in flags or "--check" in flags:
            kind = READ
        else:
            if len(pos) != 2:
                raise ParseError("onboard needs a provider")
            kind = ADD
            target = flags["--name"][0] if "--name" in flags else None
    elif cmd == "preflight":
        edge = edge or "cloudflare"
        kind = READ
    elif cmd == "auth":
        if pos != ["auth", "cloudflare", "status"]:
            raise ParseError("only auth cloudflare status is in the table")
        edge = "cloudflare"
        kind = READ
    else:
        raise ParseError("command %r is not in the table" % cmd[:20])
    if helping or pre:
        kind = READ
    if kind == READ and not (helping or pre) and any(f in flags for f in DESTRUCTIVE_FLAGS):
        raise ParseError("a destructive flag on a read-only command is refused")
    cf = (edge in CF_EDGES) or ("--cloudflare-token-file" in flags) or cmd in ("auth", "onboard")
    return Parsed(kind, target, edge, cf, flags, sens)


def _one(a):
    if len(a) != 1:
        raise ParseError("the verb needs exactly one site")
    return a[0]


def _edge_cmd(verb, rest, flags, sens, edge_flag, state, helping, pre):
    if rest and not (helping or pre):
        raise ParseError("edge takes no further word")
    edge = edge_flag
    if helping or pre:
        return Parsed(READ, None, edge, edge in CF_EDGES or "--cloudflare-token-file" in flags, flags, sens)
    if verb not in ("setup", "teardown"):
        raise ParseError("edge needs setup or teardown")
    if edge not in ("cloudflare-wfp", "azion", "fastedge"):
        raise ParseError("edge needs --edge cloudflare-wfp, azion or fastedge")
    if verb == "teardown" and "--yes" not in flags:
        kind = READ  # a dry run
    else:
        kind = ADD if verb == "setup" else DELETE
    target = base_of(state) if kind != READ else None
    cf = edge in CF_EDGES or "--cloudflare-token-file" in flags
    return Parsed(kind, target, edge, cf, flags, sens)


# ---- the cases file ------------------------------------------------------------------------------------------

def load_cases(path):
    with open(path, "r", encoding="utf-8") as f:
        doc = json.load(f)
    if not isinstance(doc, dict) or not isinstance(doc.get("cases"), list):
        raise FileRefused("cases file needs an object with a cases list")
    accounts = doc.get("accounts", {})
    if not isinstance(accounts, dict):
        raise FileRefused("accounts must be an object of label to id")
    header = {k: doc[k] for k in ("scratch_root", "source_sha", "tarball_shasum", "cr_zone", "wasmer_owner", "prod_env_sha256",
                                   "planetscale_org_sha256", "bunny_names") if k in doc}
    return accounts, doc["cases"], header


def in_git_tree(path):
    d = path
    while True:
        if os.path.exists(os.path.join(d, ".git")):
            return True
        up = os.path.dirname(d)
        if up == d:
            return False
        d = up


def validate_header(header, candidate=False):
    """The header facts the cell rules need. Returns a normalised copy (scratch_root resolved with realpath)."""
    out = {}
    root = header.get("scratch_root")
    if root is not None:
        if not isinstance(root, str) or "${" in root or not os.path.isabs(os.path.expanduser(root)):
            raise FileRefused("scratch_root must be an absolute path")
        real = os.path.realpath(os.path.expanduser(root))
        if real == os.sep or not os.path.isdir(real):
            raise FileRefused("scratch_root must be an existing directory that is not /")
        if in_git_tree(real):
            raise FileRefused("scratch_root is inside a git work tree (N8)")
        if os.stat(real).st_mode & 0o077:
            raise FileRefused("scratch_root permissions must exclude group and other access (N8)")
        out["scratch_root"] = real
    sh = header.get("source_sha")
    if candidate and not (root and sh and header.get("tarball_shasum")):
        raise FileRefused("candidate needs scratch_root, source_sha and tarball_shasum (N6)")
    if sh is not None:
        if not isinstance(sh, str) or not SRC_SHA_RE.fullmatch(sh):
            raise FileRefused("source_sha must be 40 lowercase hex characters")
        if sh != (CANDIDATE_SOURCE if candidate else PINNED_SOURCE_SHA):
            raise FileRefused("source_sha does not match the pinned release source (N6)")
        out["source_sha"] = sh
    ts = header.get("tarball_shasum")
    if ts is not None:
        if not isinstance(ts, str) or not TARBALL_RE.fullmatch(ts):
            raise FileRefused("tarball_shasum must be a sha256 (64 lowercase hex characters)")
        if ts != (CANDIDATE_SHA256 if candidate else PINNED_TARBALL_SHA256):
            raise FileRefused("tarball_shasum does not match the pinned release tarball (N6)")
        out["tarball_shasum"] = ts
    cz = header.get("cr_zone")
    if cz is not None:
        base = {"zone", "issue", "zone_id_sha256"}
        if not isinstance(cz, dict) or set(cz) not in (base, base | {"repo"}) or not isinstance(cz["zone"], str) \
                or not ZONE_RE.fullmatch(cz["zone"]) or isinstance(cz["issue"], bool) or not isinstance(cz["issue"], int) \
                or cz["issue"] < 1 or not isinstance(cz["zone_id_sha256"], str) or not TARBALL_RE.fullmatch(cz["zone_id_sha256"]) \
                or ("repo" in cz and (not isinstance(cz["repo"], str) or not REPO_RE.fullmatch(cz["repo"]))):
            raise FileRefused("cr_zone must be {zone: a DNS name, issue: a number, zone_id_sha256: 64 hex, repo: optional owner/name}")
        out["cr_zone"] = cz
    pe = header.get("prod_env_sha256")
    if pe is not None:
        if not isinstance(pe, dict) or not all(isinstance(k, str) and NAME_RE.fullmatch(k) and isinstance(v, str)
                                               and TARBALL_RE.fullmatch(v) for k, v in pe.items()):
            raise FileRefused("prod_env_sha256 must map variable names to sha256 values")
        out["prod_env_sha256"] = pe
    po = header.get("planetscale_org_sha256")
    if po is not None:
        if not isinstance(po, str) or not TARBALL_RE.fullmatch(po):
            raise FileRefused("planetscale_org_sha256 must be a sha256 (64 lowercase hex characters)")
        out["planetscale_org_sha256"] = po
    bn = header.get("bunny_names")
    if bn is not None:
        if not isinstance(bn, dict) or not all(isinstance(k, str) and SITE_RE.fullmatch(k) and isinstance(v, str)
                                               and BUNNY_NAME_RE.fullmatch(v) for k, v in bn.items()) \
                or len(set(bn.values())) != len(bn):
            raise FileRefused("bunny_names must map ls1220 sites to distinct pf-edge-<16 hex> names")
        out["bunny_names"] = bn
    wo = header.get("wasmer_owner")
    if wo is not None:
        if not isinstance(wo, str) or not OWNER_RE.fullmatch(wo):
            raise FileRefused("wasmer_owner must match [a-z0-9-]{1,39}")
        out["wasmer_owner"] = wo
    return out


def check_accounts(accounts):
    for label, aid in accounts.items():
        if not isinstance(aid, str) or not ACCT_RE.fullmatch(aid):
            raise FileRefused("account %r is not a 32-hex id" % label)
        h = sha(aid)
        for dl, dh in DENY_HASHES.items():
            if h == dh:
                raise FileRefused("account %r is on the deny list (%s)" % (label, dl))
        if label not in ALLOWED_HASHES or h != ALLOWED_HASHES[label]:
            raise FileRefused("account label %r does not match its allowlist hash" % label)


def env_file_paths(case):
    out = []
    for spec in case.get("env_files", []) or []:
        out.append(spec if isinstance(spec, str) else spec.get("path"))
    return out


def is_prod(accounts, label):
    """Prod is read from the frozen hash of the id, never from the label the header gives it."""
    aid = accounts.get(label) if label is not None else None
    return isinstance(aid, str) and "prod" in ALLOWED_HASHES and sha(aid) == ALLOWED_HASHES["prod"]


def is_cf_name(k):
    """#3599: an environment name that may carry a Cloudflare credential: CLOUDFLARE* or CF_*, in any case."""
    return isinstance(k, str) and CF_NAME_RE.match(k) is not None


def zone_name_cmd(p):
    """#3587: the commands whose 0.8.0 grammar takes --zone-name: preflight wfp setup|teardown and edge (or wfp) setup|teardown
    on cloudflare-wfp. A site verb takes its zone from WFP_SAAS_ZONE_ID."""
    if p.cmd == "preflight":
        return len(p.pos) == 3 and p.pos[1] == "wfp" and p.pos[2] in ("setup", "teardown")
    if p.cmd in ("edge", "wfp"):
        return p.edge == "cloudflare-wfp" and p.tag in ("setup", "teardown")
    return False


def zone_problem(p, header, prod):
    zn = p.first("--zone-name")
    if zn is None:
        return None
    if not zone_name_cmd(p):
        return "--zone-name is accepted only by preflight wfp setup|teardown and edge setup|teardown --edge cloudflare-wfp; a site verb takes its zone from WFP_SAAS_ZONE_ID (#3587, N4)"
    if prod:
        cz = header.get("cr_zone")
        if not cz or zn != cz["zone"]:
            return "--zone-name on prod must equal cr_zone.zone (#3587, N4)"
    return None


def account_free_problem(p):
    """#3599: an account-free edge has no hostname verb and none of the Cloudflare-only flags."""
    if not account_free(p):
        return None
    if p.cmd == "site" and len(p.pos) > 1 and p.pos[1] == "hostname":
        return "site hostname is a Cloudflare WfP verb; an account-free edge has none (#3599)"
    for f in CF_ONLY_FLAGS:
        if f in p.flags:
            return "%s is a Cloudflare-only flag; an account-free edge refuses it (#3599)" % f
    return None


def account_free(p):
    """#3584: a command that reaches an edge with no Cloudflare credential (bunny, wasmer, fastedge), by the parsed argv and
    never by a claim in the case, and that takes no Cloudflare token flag, needs no Cloudflare account and no N1 check."""
    return p.edge in NOCF_EDGES and not p.cf and p.cmd in NOCF_CMDS


def wasmer_verb(p):
    """The Wasmer verb of `wasmer <verb>` or `site <verb> --edge wasmer`, else None."""
    if p.edge == "wasmer" and p.cmd in ("wasmer", "site") and len(p.pos) > 1:
        return p.pos[1]
    return None


WRONG_CONFIRM = "ls1220-wrong-confirm"  # outside the N2 site grammar: no run can have an app of this name (#3606, ernst M1)
PROBE_REMOVE_REFUSED = ("--delete-data", "--discard-database", "--discard-uploads", "--yes")


def wasmer_rundir(p):
    """The run directory a Wasmer command works on: the third word of `wasmer <verb> <run>`, or --state of the site form."""
    if p.edge != "wasmer":
        return None
    if p.cmd == "wasmer":
        return p.pos[2] if len(p.pos) > 2 else p.first("--state")
    if p.cmd == "site":
        return p.first("--state")
    return None


def probe_ok(case):
    """#3606: a refusal probe is a case that says so and expects exit 2. Only a probe may send a Wasmer remove with no or a wrong
    --confirm, or an add with --db sqlite. 0.8.0 refuses a bare remove, a remove with no --confirm and --db sqlite at parse, and a
    wrong --confirm in the installer (which compares it with the app of the run directory)."""
    e = case.get("expect_exit")
    return case.get("refusal_probe") is True and type(e) is int and e == 2


def wasmer_problem(case, p, header):
    """#3606: the Wasmer verb tables. A scoped flag outside its verbs is refused, --from-origin is an https URL, and
    --create wasmer is a Wasmer flag."""
    if p.edge != "wasmer":
        if p.first("--create") == "wasmer":
            return "--create wasmer needs the wasmer edge"
        return None
    verb = wasmer_verb(p)
    if verb is None:
        return None
    for f in WASMER_SCOPED:
        if f not in p.flags:
            continue
        allowed = WASMER_VERB_FLAGS.get(verb, ())
        if f == "--from" and p.cmd != "site":
            allowed = ()
        if f not in allowed:
            return "%s is not a flag of wasmer %s in 0.8.0 (the CLI refuses it); the driver refuses it too (#3606)" % (f, verb)
    if verb == "remove" and case.get("refusal_probe") is True:
        for f in PROBE_REMOVE_REFUSED:
            if f in p.flags:
                return "a refusal probe remove takes --keep-data or no mode flag, never %s (#3606)" % f
    url = p.first("--from-origin")
    if url is not None:
        if re.search(r"[\\\s\x00-\x1f\x7f?#]", url):
            return "--from-origin may not hold a backslash, whitespace, a control character, ? or #"
        try:
            u = urllib.parse.urlsplit(url)
            host = u.hostname or ""
            u.port
        except ValueError:
            return "--from-origin is not a URL"
        if u.scheme != "https" or u.username is not None or u.password is not None or not host or "${" in url:
            return "--from-origin must be an https URL with a host and no credentials"
        h = host.rstrip(".")
        if h == "localhost" or h.endswith(".localhost") or not re.fullmatch(r"[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z][a-z0-9-]*", h):
            return "--from-origin must be a DNS name, not an IP literal, a number or localhost (#3614)"
    return None


def labelled_paths(case, label):
    out = []
    for spec in case.get("env_files", []) or []:
        if isinstance(spec, dict) and spec.get("label") == label and isinstance(spec.get("path"), str):
            out.append(os.path.expanduser(spec["path"]))
    return out


def _real(raw):
    return os.path.realpath(os.path.expanduser(raw))


def env_carriers(case, name):
    """The env_files entries (and env_pass names) of a case that carry the variable `name`: a bare-token entry by its
    env_name, a NAME=VALUE file by the names inside it. Returns a list of (path or None, spec)."""
    out = []
    for spec in case.get("env_files", []) or []:
        path, ename = (spec, None) if isinstance(spec, str) else (spec.get("path"), spec.get("env_name"))
        if ename is not None:
            if ename == name:
                out.append((path, spec))
            continue
        try:
            if any(k == name for k, _ in parse_env_file(os.path.expanduser(path))):
                out.append((path, spec))
        except (OSError, TypeError, FileRefused):
            pass
    if name in (case.get("env_pass", []) or []):
        out.append((None, "env_pass"))
    return out


def azion_token_problem(case, entries):
    """Check every carrier before environment overrides can hide a shared value."""
    azion, cloudflare = set(), set()
    for key in case.get("env_pass") or []:
        if key == "CLOUDFLARE_API_TOKEN" and os.environ.get(key):
            cloudflare.add(os.environ[key].strip())
    for spec in entries:
        path, name = (spec, None) if isinstance(spec, str) else (spec.get("path"), spec.get("env_name"))
        try:
            pairs = parse_env_file(os.path.expanduser(path), name)
        except (OSError, TypeError, ValueError, FileRefused):
            return "cannot verify separate Azion and Cloudflare credentials (#3582)"
        for key, value in pairs:
            if isinstance(spec, dict) and spec.get("label") == "azion":
                azion.add(value.strip())
            if key.upper() == "CLOUDFLARE_API_TOKEN":
                cloudflare.add(value.strip())
    if azion & cloudflare:
        return "Azion and Cloudflare must use separate credentials (#3582)"
    return None


def azion_problem(case, p, header):
    """#3523, #3526: the Azion cell rules. Each token flag is bound to its own named env_files entry, secret files live
    under <scratch_root>/creds, the run is SQLite only, and the WooCommerce URL is a gateway host over https."""
    entries = [x for x in (case.get("env_files") or []) if isinstance(x, (str, dict))]
    az_real = {_real(x["path"]) for x in entries if isinstance(x, dict) and x.get("label") == "azion"
               and isinstance(x.get("path"), str)}
    other_real = {_real(x if isinstance(x, str) else x.get("path")) for x in entries
                  if (x if isinstance(x, str) else x.get("label")) != "azion"
                  and isinstance(x if isinstance(x, str) else x.get("path"), str)}
    if az_real & other_real:
        return "one file is listed as the azion entry and as another env_files entry (#3536)"
    for f in ("--db", "--attach", "--hyperdrive", "--create"):
        if p.first(f) is not None and not (f == "--db" and p.first(f) == "sqlite"):
            return "an Azion run is SQLite only; %s is refused (N5)" % f
    if p.first("--mysql-config") is not None:
        return "an Azion run is SQLite only; --mysql-config is refused (N5)"
    for f in ("--woocommerce-url", "--site-url"):
        url = p.first(f)
        if url is None:
            continue
        if re.search(r"[\\\s\x00-\x1f\x7f?#]", url):
            return "%s may not hold a backslash, whitespace, a control character, ? or # (#3531)" % f
        try:
            u = urllib.parse.urlsplit(url)
            host, port = u.hostname or "", u.port
        except ValueError:
            return "%s is not a URL" % f
        if u.scheme != "https" or u.username is not None or u.password is not None or port is not None or \
                not re.fullmatch(r"[a-z0-9.-]+", u.netloc):
            return "%s must be https with a plain host, no user, password or port (#3531)" % f
        if f == "--woocommerce-url" and not any(host.endswith(sfx) and len(host) > len(sfx) for sfx in (".workers.dev", ".azionedge.net")):
            return "--woocommerce-url must be https on a .workers.dev or .azionedge.net host (#3526)"
    root = header.get("scratch_root")
    creds = os.path.join(root, "creds") if isinstance(root, str) else None
    flags = (("--azion-token-file", "label azion"), ("--cloudflare-token-file", "env_name CLOUDFLARE_API_TOKEN"))
    for f, entry in flags:
        v = p.first(f)
        if v is None:
            continue
        if "${" in v or not os.path.isabs(os.path.expanduser(v)):
            return "%s must be an absolute path with no variable (N8)" % f
        if creds is None or not (_real(v) == creds or _real(v).startswith(creds + os.sep)):
            return "%s must resolve under <scratch_root>/creds (credential files, #3523)" % f
        if f == "--azion-token-file":
            ok_ = [_real(spec["path"]) for spec in (case.get("env_files") or []) if isinstance(spec, dict) and spec.get("label") == "azion"
                   and isinstance(spec.get("path"), str) and isinstance(spec.get("env_name"), str) and spec["env_name"] != "CLOUDFLARE_API_TOKEN"]
        else:
            ok_ = [_real(x) for x, spec in env_carriers(case, "CLOUDFLARE_API_TOKEN")
                   if isinstance(spec, dict) and x and spec.get("env_name") == "CLOUDFLARE_API_TOKEN" and spec.get("label") != "azion"]
        if _real(v) not in ok_:
            return "%s must be the env_files entry with %s (M1, M2)" % (f, entry)
    a, c = p.first("--azion-token-file"), p.first("--cloudflare-token-file")
    if a is not None and c is not None and _real(a) == _real(c):
        return "--azion-token-file and --cloudflare-token-file must be two different files (M2)"
    if c is not None:
        carriers = env_carriers(case, "CLOUDFLARE_API_TOKEN")
        if len(carriers) != 1:
            return "exactly one env_files entry may carry CLOUDFLARE_API_TOKEN on an Azion case (M1)"
    return azion_token_problem(case, entries)


def bunny_problem(case, p, header):
    """#3584: the Bunny cell rules. Secret files are under <scratch_root>/creds and are env_files entries; a write works in
    a run directory named like its site; the free-text flags are syntax-checked."""
    root = header.get("scratch_root")
    creds = os.path.join(root, "creds") if isinstance(root, str) else None
    entry_paths = [_real(x) for x in env_file_paths(case) if isinstance(x, str)]
    for f in BUNNY_CRED_FLAGS:
        v = p.first(f)
        if v is None:
            continue
        if "${" in v or not os.path.isabs(os.path.expanduser(v)):
            return "%s must be an absolute path with no variable (N8)" % f
        if creds is None or not (_real(v) == creds or _real(v).startswith(creds + os.sep)):
            return "%s must resolve under <scratch_root>/creds (credential files, #3584)" % f
        if _real(v) not in entry_paths:
            return "%s must be one of the case env_files, so its value is scrubbed (#3584)" % f
    for f, rx in (("--hostname", HOST_RE), ("--smtp-plugin-relay", RELAY_RE), ("--mail-allowed-to", MAIL_RE)):
        v = p.first(f)
        if v is not None and not rx.fullmatch(v):
            return "%s has a bad shape (#3584)" % f
    if p.kind != READ:
        if p.cmd == "bunny-jobs":
            if base_of(p.first("--ledger") or "") != "run.json":
                return "a bunny-jobs write needs --ledger <run-dir>/run.json (#3584)"
        elif p.cmd == "site":
            if p.first("--state") is None or base_of(p.first("--state")) != p.target:
                return "a bunny site write needs --state with a run directory named like the site (#3584)"
    names = header.get("bunny_names") or {}
    site = case.get("site")
    uid = case.get("upstash_id")
    m = SCHED_RE.fullmatch(uid) if isinstance(uid, str) else None
    if m and site in names and m.group(1) != names[site]:
        return "the name in upstash_id is not bunny_names for the site (#3584, N10)"
    return None


def bunny_identity(case, p, header, observed, after=False):
    """Only an add child may introduce a fresh name. Existing ledgers need an independent pin."""
    site = case["site"]
    pinned = (header.get("bunny_names") or {}).get(site)
    known = observed.get(site)
    path = ledger_file(p)
    if not path or under_problem(header, path):
        return None, "invalid Bunny run ledger path (#3598)"
    path = os.path.expanduser(path)
    if os.path.islink(path) or os.path.abspath(path) != os.path.realpath(path):
        return None, "Bunny run directory and ledger must not use symlinks (#3598)"
    if p.kind == ADD and not os.path.lexists(path):
        return None, None
    if not os.path.isfile(path):
        return None, "missing or invalid Bunny run ledger (#3598)"
    ledger, bad = load_ledger(p, header)
    if bad:
        return None, bad
    name = ledger.get("name") if isinstance(ledger, dict) else None
    if not isinstance(name, str) or not BUNNY_NAME_RE.fullmatch(name):
        return None, "the run ledger has no pf-edge-<16 hex> name (#3584)"
    for names in (observed, header.get("bunny_names") or {}):
        if any(other != site and value == name for other, value in names.items()):
            return None, "the Bunny ledger name belongs to another site (#3598)"
    if pinned is not None and name != pinned:
        return None, "the name in the run ledger is not bunny_names for the site (#3584)"
    if known is not None and name != known:
        return None, "the Bunny ledger name differs from the recorded add (#3598)"
    if known is None and not after and (p.kind != ADD or pinned is None):
        return None, "no recorded Bunny add owns this run ledger (#3598)"
    if p.first("--confirm") is not None and p.first("--confirm") != name:
        return None, "--confirm is not the name in the run ledger (#3584)"
    return name, None


def under_problem(header, raw):
    root = header.get("scratch_root")
    if root is None:
        return "the cases header has no scratch_root"
    if not isinstance(raw, str) or "${" in raw:
        return "a path may not hold a variable"
    path = os.path.expanduser(raw)
    if not os.path.isabs(path):
        return "a path must be absolute"
    real = os.path.realpath(path)
    if real != root and not real.startswith(root + os.sep):
        return "a path is outside the scratch_root"
    return None


def path_problem(case, p, header):
    """N8: the case cwd and every path flag resolve (realpath) under the header scratch_root."""
    items = []
    if case.get("cwd") is not None:
        items.append(("cwd", case["cwd"]))
    for f in PATH_FLAGS:
        if p.first(f) is not None and p.first(f) is not True:
            items.append((f, p.first(f)))
    if p.cmd in RUNDIR_EDGES and len(p.pos) > 2:
        items.append(("run directory", p.pos[2]))
    if p.edge == "wasmer":
        if (p.cmd == "wasmer" or (p.cmd == "site" and wasmer_verb(p) == "update")) and len(p.pos) > 3:
            items.append(("argument path", p.pos[3]))
        for f in ("--from",):
            if p.first(f) is not None and p.first(f) is not True:
                items.append((f, p.first(f)))
    for what, raw in items:
        bad = under_problem(header, raw)
        if bad:
            return "%s: %s (N8)" % (what, bad)
    return None


def jobs_verb(p):
    """start, check or stop when p is bunny-jobs or site jobs, else None."""
    if p.cmd == "bunny-jobs" and len(p.pos) > 1:
        return p.pos[1]
    if p.cmd in ("site", "worker") and len(p.pos) > 2 and p.pos[1] == "jobs":
        return p.pos[2]
    if p.cmd == "wfp" and len(p.pos) > 3 and p.pos[1] == "site" and p.pos[2] == "jobs":
        return p.pos[3]
    return None


def is_upstash_delete(case, p, env=None):
    """A delete-class command that can change schedules: jobs start or stop, --qstash-token-file,
    the family upstash, or (at spawn) QSTASH_TOKEN in the environment (#3507)."""
    if p.kind != DELETE:
        return False
    if "--qstash-token-file" in p.flags or case.get("family") == "upstash" or jobs_verb(p) in ("start", "stop"):
        return True
    return bool(env) and "QSTASH_TOKEN" in env


def is_hostname_write(p):
    if p.kind == READ:
        return False
    return (p.cmd in ("site", "worker") and len(p.pos) > 1 and p.pos[1] == "hostname") or \
        (p.cmd == "wfp" and len(p.pos) > 2 and p.pos[1] == "site" and p.pos[2] == "hostname")


def edge_problem(p, prod):
    """N4 (ernst M2): the 0.8.0 CLI reads the edge of a site from its record, so a prod site write with no --edge may be WfP."""
    if prod and p.kind != READ and p.cmd == "site" and p.edge_flag is None:
        return "a site write on prod needs an explicit --edge: the CLI reads the edge from the site record, so none may be WfP (N4)"
    return None


def cust_problem(p, header, prod):
    """N4 (ernst M5): on prod, --cust-zone is the zone of the cr_zone, shown by its hash (a literal value; no variable)."""
    v = p.first("--cust-zone")
    if not prod or v is None:
        return None
    cz = header.get("cr_zone")
    if not cz or sha(v) != cz["zone_id_sha256"]:
        return "--cust-zone on prod must hash to cr_zone.zone_id_sha256 (N4)"
    return None


def domain_problem(p, header, prod):
    """N4 (ernst M3): on prod, --domain is a subdomain of the cr_zone, and a hostname write has one."""
    if not prod or p.kind == READ:
        return None
    dom = p.first("--domain")
    if dom is None and not is_hostname_write(p):
        return None
    cz = header.get("cr_zone")
    if not cz:
        return "a hostname write on prod needs a cr_zone in the cases header (N4)"
    if dom is None:
        return "a hostname write on prod needs --domain (N4)"
    if not ZONE_RE.fullmatch(dom) or not dom.endswith("." + cz["zone"]):
        return "--domain on prod must be a subdomain of the cr_zone (N4)"
    return None


def env_problem(p, env, prod, header):
    """N4 (ernst M2, M3): what a prod write may carry in its environment. Names only are printed."""
    if not prod or p.kind == READ:
        return None
    if p.edge != "cloudflare-wfp":
        for k in env:
            if WFP_VAR_RE.fullmatch(k):
                return "a prod write that is not WfP may not carry %s in its environment (N4)" % k
        return None
    cz = header.get("cr_zone")
    zid = env.get("WFP_SAAS_ZONE_ID")
    if not cz or not zid or sha(zid) != cz["zone_id_sha256"]:
        return "a WfP write on prod needs WFP_SAAS_ZONE_ID in its environment to hash to the cr_zone (N4)"
    allow = header.get("prod_env_sha256") or {}
    for k, v in env.items():
        if k in PROD_ENV_OK or (k in allow and sha(v) == allow[k]):
            continue
        return "%s is not allowed in the environment of a prod WfP write (N4)" % k
    return None


def wasmer_prepare(p):
    return p.edge == "wasmer" and wasmer_verb(p) == "add" and p.first("--prepare-only") is not None


def created_database(p):
    """The database a PlanetScale create or add of this run makes: --name of `db create planetscale` and `onboard
    planetscale`, and the site of `site add --create planetscale` (the 0.8.0 teardown wants a database named like the site)."""
    if p.kind != ADD or wasmer_prepare(p):
        return None
    if p.cmd == "db" and len(p.pos) > 2 and p.pos[1] == "create" and p.pos[2] == "planetscale":
        name = p.first("--name")
    elif p.cmd == "onboard" and len(p.pos) > 1 and p.pos[1] == "planetscale":
        name = p.first("--name")
    elif p.first("--create") == "planetscale":
        name = p.target
    else:
        return None
    return name if isinstance(name, str) and name and "${" not in name else None


def ps_problem(p, env, header, databases, site):
    """N10 (ernst M4, #3508): the PlanetScale delete confirmation variables. DELETE_DATABASE must equal a database that the
    driver rows of this run recorded for the same site by db create or site add --create planetscale."""
    # The matrix derives the database from the case site. An explicit override
    # would make the recorded name differ from the database actually created.
    if any(key.upper() == "PS_DB_NAME" for key in env):
        return "PS_DB_NAME is refused; the matrix derives the database from the site (N10)"
    names = [k for k in env if PS_VAR_RE.fullmatch(k)]
    if not names:
        return None
    for k in names:
        if k not in ("DELETE_DATABASE", "PSCALE_ORG"):
            return "the PlanetScale variable %s is refused (N10)" % k
    want = header.get("planetscale_org_sha256")
    if want is None or "PSCALE_ORG" not in env or sha(env["PSCALE_ORG"]) != want:
        return "PSCALE_ORG must be set and hash to planetscale_org_sha256 in the cases header (N10)"
    if "DELETE_DATABASE" in env:
        # 0.8.0 ties the Hyperdrive and PlanetScale database name to the site.
        # A database recorded for a different site cannot confirm this removal.
        if not isinstance(site, str) or not SITE_RE.fullmatch(site) or p.cmd != "site" or len(p.pos) < 2 \
                or p.pos[1] != "remove" or p.target != site or env["DELETE_DATABASE"] != site \
                or (site, site) not in databases:
            return "DELETE_DATABASE is not the site database created by an add row of this run (N10)"
    return None


def cell_problem(case, p, accounts, header):
    """N3, N4, N5, N6, N8, N10 at read time of the file. Returns the first problem or None."""
    if "--site-token-out" in p.flags and not (p.pos[:2] == ["site", "restore"] and p.edge == "cloudflare"
                                              and "--token-file" not in p.flags):
        return "--site-token-out is only supported for a Cloudflare site restore without --token-file"
    prod = is_prod(accounts, case.get("account"))
    if prod and p.kind != READ and p.tag in ("setup", "teardown"):
        return "edge setup and edge teardown --yes are refused on the prod account (N3)"
    if prod and p.kind != READ and p.edge == "cloudflare-wfp":
        if not header.get("cr_zone"):
            return "a WfP write on prod needs a cr_zone in the cases header (N4)"
    bad = edge_problem(p, prod) or cust_problem(p, header, prod) or domain_problem(p, header, prod)
    if bad:
        return bad
    bad = zone_problem(p, header, prod) or account_free_problem(p)
    if bad:
        return bad
    bad = wasmer_problem(case, p, header)
    if bad:
        return bad
    if p.edge == "wasmer" and p.kind == ADD and p.first("--managed-mysql") is None:
        cfg = p.first("--mysql-config")
        created = p.first("--db") == "mysql" and p.first("--create") == "wasmer" and cfg is None and p.first("--attach") is None
        sqlite = p.first("--db") == "sqlite" and cfg is None and p.first("--create") is None and p.first("--attach") is None \
            and probe_ok(case)
        if not created and not sqlite and (cfg is None or os.path.expanduser(cfg) not in labelled_paths(case, LABEL_PS)):
            return ("a Wasmer add needs --managed-mysql, --db mysql --create wasmer, or a --mysql-config file labelled %s in "
                    "env_files (N5); --db sqlite is sent only by a refusal_probe case that expects exit 2" % LABEL_PS)
    if p.edge == "azion":
        bad = azion_problem(case, p, header)
        if bad:
            return bad
    if p.edge == "bunny":
        bad = bunny_problem(case, p, header)
        if bad:
            return bad
    if p.edge == "bunny" and p.kind == ADD:
        sqlite = (p.first("--kind") == "sqlite" or p.first("--db") == "sqlite") and p.first("--mysql-config") is None
        if not sqlite:
            cfg = p.first("--mysql-config") or (p.first("--attach") if p.first("--db") == "mysql" else None)
            if cfg is None or os.path.expanduser(cfg) not in labelled_paths(case, LABEL_PS):
                return "a Bunny add needs sqlite, or a --mysql-config file labelled %s in env_files (N5)" % LABEL_PS
    bad = path_problem(case, p, header)
    if bad:
        return bad
    if p.first("--source") is not None:
        if "source_sha" not in header:
            return "--source needs a source_sha in the cases header (N6)"
        if "${" in p.first("--source"):
            return "--source may not hold a variable (N6)"
    if "--qstash-token-file" in p.flags and os.path.expanduser(p.first("--qstash-token-file")) not in \
            [os.path.expanduser(x) for x in env_file_paths(case) if isinstance(x, str)]:
        return "--qstash-token-file must be one of the case env_files (N10)"
    if is_upstash_delete(case, p):
        uid = case.get("upstash_id")
        if not isinstance(uid, str) or not SCHED_RE.fullmatch(uid):
            return "a QStash write needs an upstash_id of the form pf-edge-<16 hex>-wp-cron or -snapshot (N10)"
    return None


def run_git(d, args):
    env = {"PATH": os.environ.get("PATH", ""), "GIT_OPTIONAL_LOCKS": "0"}
    try:
        r = subprocess.run(["git", "-C", d] + args, env=env, stdin=subprocess.DEVNULL, capture_output=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout.decode("utf-8", "replace").strip() if r.returncode == 0 else None


def source_problem(raw, want):
    """N6: --source is a clean git checkout (its own top level) whose HEAD is the pinned sha."""
    d = os.path.realpath(os.path.expanduser(raw))
    if run_git(d, ["rev-parse", "--show-toplevel"]) is None or os.path.realpath(run_git(d, ["rev-parse", "--show-toplevel"])) != d:
        return "--source is not the top level of a git checkout (N6)"
    if run_git(d, ["status", "--porcelain", "--ignored", "--untracked-files=all"]) != "":
        return "--source is not a clean checkout (N6)"
    if run_git(d, ["rev-parse", "HEAD"]) != want:
        return "--source HEAD is not the pinned source_sha (N6)"
    return None


def deep_has(obj, needle):
    if isinstance(obj, str):
        return obj == needle
    if isinstance(obj, dict):
        return any(deep_has(v, needle) for v in obj.values())
    if isinstance(obj, list):
        return any(deep_has(v, needle) for v in obj)
    return False


def ledger_file(p):
    """The run ledger a command works on: --ledger for bunny-jobs, else run.json of the run directory or --state."""
    if p.cmd == "bunny-jobs":
        return p.first("--ledger")
    d = p.pos[2] if p.cmd in RUNDIR_EDGES and len(p.pos) > 2 else p.first("--state")
    return os.path.join(d, "run.json") if d is not None else None


def load_ledger(p, header):
    path = ledger_file(p)
    if path is None:
        return None, "a delete needs a run directory or a ledger path to read the run record (N10)"
    bad = under_problem(header, path)
    if bad:
        return None, "ledger: %s (N10)" % bad
    try:
        with open(os.path.expanduser(path), "r", encoding="utf-8") as f:
            return json.load(f), None
    except (OSError, ValueError):
        return None, "the run ledger could not be read (N10)"


def ledger_problem(case, p, header):
    """N10: a QStash write names a schedule id <ledger name>-wp-cron or -snapshot, and that name is the `name` field of the
    ledger in the run directory of the case itself (N8 pins that directory; the add row of the site ties it to this run)."""
    uid = case.get("upstash_id")
    m = SCHED_RE.fullmatch(uid) if isinstance(uid, str) else None
    if not m:
        return "a QStash write needs an upstash_id of the form pf-edge-<16 hex>-wp-cron or -snapshot (N10)"
    ledger, bad = load_ledger(p, header)
    if bad:
        return bad
    if not isinstance(ledger, dict) or ledger.get("name") != m.group(1):
        return "the name in the run ledger is not the name in the QStash id (N10)"
    return None


def site_confirm_probe(case, p):
    """Only the fixed invalid name on a site remove with an explicit refusal expectation."""
    return (p.pos[:2] == ["site", "remove"] and p.edge in ("cloudflare", "cloudflare-wfp")
            and probe_ok(case) and p.first("--confirm") == WRONG_CONFIRM
            and "--delete-data" in p.flags and "--keep-data" not in p.flags
            and set(p.flags) <= {"--edge", "--delete-data", "--confirm"})


def azion_run(p):
    if p.cmd == "azion" and len(p.pos) == 3:
        return p.pos[2]
    if p.cmd == "site":
        return p.first("--state")
    return None


def azion_delete(p):
    return p.edge == "azion" and p.pos[1:2] == ["remove"] and "--delete-data" in p.flags


def azion_identity(case, p, accounts):
    """Bind a private run directory and its exact SQLite spec without logging either (#3854)."""
    directory = azion_run(p)
    if not directory or not os.path.isabs(directory) or directory.rstrip("/") != _real(directory) or base_of(directory) != case["site"]:
        raise CaseRefused("refused: wrong or linked Azion run directory")
    try:
        path = os.path.join(directory, "site.json")
        if not stat.S_ISREG(os.lstat(path).st_mode):
            raise ValueError
        with open(path, "rb", opener=lambda name, flags: os.open(name, flags | os.O_NOFOLLOW)) as f:
            data = f.read()
        spec = json.loads(data.decode("utf-8"))
        if not isinstance(spec, dict) or spec.get("account_id") != accounts[case["account"]] or spec.get("backend") != "sqlite":
            raise ValueError
        name = spec.get("name")
        if not isinstance(name, str) or not AZION_NAME_RE.fullmatch(name):
            raise ValueError
    except (OSError, ValueError, RecursionError):
        raise CaseRefused("refused: missing or invalid Azion site.json") from None
    if azion_delete(p) and name != p.first("--confirm"):
        raise CaseRefused("refused: --confirm differs from the Azion site.json name")
    return hashlib.sha256(os.fsencode(_real(directory)) + b"\0" + data).hexdigest()


def check_write(case, p, raw_argv, header=None):
    """N2: check the site, target and provider-specific confirmation rules."""
    cid = case["id"]
    site = case.get("site")
    if not isinstance(site, str) or not SITE_RE.fullmatch(site):
        raise CaseRefused("case %s is a write and needs a site named ls1220-<1 to 16 of a-z0-9>" % cid)
    if p.target != site:
        raise CaseRefused("case %s: the target the CLI reads is not its site" % cid)
    owner = (header or {}).get("wasmer_owner")
    for flag in ("--confirm", "--name"):
        v = p.first(flag)
        if flag == "--confirm" and azion_delete(p):
            if "--keep-data" in p.flags or not v or not AZION_NAME_RE.fullmatch(v):
                raise CaseRefused("case %s: Azion --delete-data requires --confirm pf-azion-<name> alone" % cid)
            if base_of(azion_run(p)) != site:
                raise CaseRefused("case %s: Azion removal needs the site's explicit run directory" % cid)
            continue
        if flag == "--confirm" and p.edge == "azion" and v is not None:
            raise CaseRefused("case %s: Azion --confirm requires remove --delete-data" % cid)
        if flag == "--confirm" and p.edge == "bunny" and v is not None:
            bn = ((header or {}).get("bunny_names") or {}).get(site)
            if not (v == bn if bn else BUNNY_NAME_RE.fullmatch(v) is not None):
                raise CaseRefused("case %s: a bunny --confirm is the run name pf-edge-<16 hex> (bunny_names when listed) (#3584)" % cid)
            continue
        want = site
        if flag == "--confirm" and site_confirm_probe(case, p):
            continue
        if flag == "--confirm" and p.edge == "wasmer":
            if owner is None:
                raise CaseRefused("case %s: a Wasmer write needs wasmer_owner in the cases header" % cid)
            want = owner + "/" + site
            if v is not None and v != want and probe_ok(case) and v == owner + "/" + WRONG_CONFIRM:
                continue  # #3606: a wrong --confirm of a refusal probe is a fixed word that is no app of any run
        if v is not None and v != want:
            raise CaseRefused("case %s: %s is not its %s" % (cid, flag, "owner/site" if want != site else "site"))
    if p.edge == "wasmer":
        if owner is None:
            raise CaseRefused("case %s: a Wasmer write needs wasmer_owner in the cases header" % cid)
        if p.kind == DELETE and wasmer_verb(p) == "remove" and p.first("--confirm") is None and not probe_ok(case):
            raise CaseRefused("case %s: wasmer remove needs --confirm <owner>/<site>" % cid)
        if p.kind == ADD and p.first("--owner") != owner:
            raise CaseRefused("case %s: wasmer add needs --owner equal to wasmer_owner" % cid)
        rd = wasmer_rundir(p)
        if wasmer_prepare(p) and not rd:
            raise CaseRefused("case %s: a Wasmer prepare needs an explicit run directory" % cid)
        if rd is not None and os.path.basename(os.path.realpath(os.path.expanduser(rd))) != site:
            raise CaseRefused("case %s: the Wasmer run directory is not the site's (symlinks resolved; #3614)" % cid)
    if p.first("--owner") is not None and p.edge != "wasmer":
        raise CaseRefused("case %s: --owner is a Wasmer flag" % cid)
    if p.first("--owner") is not None and p.first("--owner") != owner:
        raise CaseRefused("case %s: --owner is not wasmer_owner" % cid)
    if case.get("account") is None and not account_free(p):
        raise CaseRefused("case %s is a write and needs an account" % cid)
    for t in p.sens:
        if "${" in t:
            raise CaseRefused("case %s: a write may not take its target from a variable" % cid)


def validate_argv(case, argv, what, accounts, header):
    cid = case["id"]
    if not isinstance(argv, list) or not argv or not all(isinstance(a, str) for a in argv) or argv[0] != "pagefeather":
        raise FileRefused("case %s %s must be a list that starts with the word pagefeather" % (cid, what))
    p = classify(argv[1:])
    if what == "argv" and site_confirm_probe(case, p) and (case.get("readback") is not None or not case.get("json", True)):
        raise FileRefused("case %s: the confirmation probe requires JSON and its automatic read-back" % cid)
    if what == "argv" and case.get("json", True) and "--json" in p.flags:
        raise FileRefused("case %s: the driver adds --json; remove it from argv" % cid)
    if "--cloudflare-token-file" in p.flags:
        paths = [os.path.expanduser(x) for x in env_file_paths(case) if isinstance(x, str)]
        if os.path.expanduser(p.first("--cloudflare-token-file")) not in paths:
            raise FileRefused("case %s: --cloudflare-token-file must be one of the case env_files" % cid)
    if (p.cf or p.kind != READ) and case.get("account") is None and not account_free(p):
        raise FileRefused("case %s: a Cloudflare command or a write needs an account" % cid)
    if what == "readback" and p.kind != READ:
        raise FileRefused("case %s: a read-back must be read-only" % cid)
    bad = cell_problem(case, p, accounts, header)
    if bad:
        raise FileRefused("case %s: %s" % (cid, bad))
    if p.kind != READ:
        try:
            check_write(case, p, argv, header)
        except CaseRefused as e:
            raise FileRefused(str(e))
    return p


def validate_cases(accounts, cases, header):
    seen = set()
    log_names = set()
    for c in cases:
        if not isinstance(c, dict):
            raise FileRefused("a case is not an object")
        cid = c.get("id")
        if not isinstance(cid, str) or not ID_RE.fullmatch(cid):
            raise FileRefused("a case id is missing or has bad characters")
        if cid in seen:
            raise FileRefused("duplicate case id %s" % cid)
        seen.add(cid)
        # IDs may contain dots. Reserve both stems before any case runs,
        # including on case-insensitive filesystems.
        stems = {cid.lower()}
        if c.get("readback") is not None or probe_ok(c):
            stems.add(cid.lower() + ".readback")
        if stems & log_names:
            raise FileRefused("case %s has a conflicting log name" % cid)
        log_names.update(stems)
        if c.get("family") is not None and c["family"] not in FAMILIES:
            raise FileRefused("case %s has an unknown family" % cid)
        acct = c.get("account")
        if acct is not None and acct not in accounts:
            raise FileRefused("case %s names an account that the header does not list" % cid)
        for n in c.get("env_pass", []) or []:
            if not isinstance(n, str) or not NAME_RE.fullmatch(n):
                raise FileRefused("case %s env_pass has a bad name" % cid)
            if is_cf_name(n) and acct is None:
                raise FileRefused("case %s passes a Cloudflare variable and has no account" % cid)
        if not isinstance(c.get("argv"), list) or not c["argv"] or c["argv"][0] != "pagefeather":
            raise FileRefused("case %s argv must be a list that starts with the word pagefeather" % cid)
        captures = c.get("capture") or {}
        if not isinstance(captures, dict):
            raise FileRefused("case %s has an invalid capture" % cid)
        for var, spec in captures.items():
            path = spec.get("path") if isinstance(spec, dict) else spec
            secret = spec.get("secret", False) if isinstance(spec, dict) else False
            if not NAME_RE.fullmatch(var) or not isinstance(path, str) or not path or not isinstance(secret, bool):
                raise FileRefused("case %s has an invalid capture" % cid)
        if c.get("not_run"):
            continue
        if "scratch_root" not in header:
            raise FileRefused("case %s runs a command and the cases header has no scratch_root (N8)" % cid)
        c["_p"] = validate_argv(c, c.get("argv"), "argv", accounts, header)
        if c.get("readback") is not None:
            validate_argv(c, c["readback"], "readback", accounts, header)


# ---- running one command -------------------------------------------------------------------------------------

def expand(argv, lookup, scrub):
    def rep(m):
        name = m.group(1)
        if name not in lookup:
            raise CaseRefused("unknown variable %s" % name)
        if scrub.is_secret(lookup[name]):
            raise CaseRefused("variable %s holds a secret and may not go in argv" % name)
        return lookup[name]
    return [VAR_RE.sub(rep, a) for a in argv]


def stop_child_group(child, grace=0.5):
    """Stop the session created for this child, then reap the direct child."""
    deadline = time.monotonic() + grace
    stopped = True
    try:
        os.killpg(child.pid, signal.SIGTERM)
    except ProcessLookupError:
        pass
    except OSError:
        stopped = False
    try:
        out, err = child.communicate(timeout=grace)
    except subprocess.TimeoutExpired:
        out = err = b""
    # The direct child can exit while a descendant keeps running with closed
    # output streams. Check the group even if communicate already returned.
    try:
        os.killpg(child.pid, 0)
    except ProcessLookupError:
        pass
    except OSError:
        stopped = False
    else:
        time.sleep(max(0, deadline - time.monotonic()))
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except OSError:
            stopped = False
    try:
        out, err = child.communicate(timeout=1)
    except subprocess.TimeoutExpired as e:
        # A process outside the owned group may still hold a pipe. Do not
        # wait indefinitely or claim that cleanup succeeded.
        stopped = False
        out, err = e.stdout or out, e.stderr or err
        child.stdout.close()
        child.stderr.close()
        try:
            if child.poll() is None:
                child.kill()
            child.wait(timeout=1)
        except (subprocess.TimeoutExpired, OSError):
            stopped = False
    return out, err, stopped


def run_child(cmd, env, cwd, timeout):
    """The ONLY place that starts a child."""
    t0 = time.time()
    try:
        p = subprocess.Popen(cmd, env=env, cwd=cwd, stdin=subprocess.DEVNULL,
                             stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
        try:
            out, err = p.communicate(timeout=timeout)
            return p.returncode, out.decode("utf-8", "replace"), err.decode("utf-8", "replace"), time.time() - t0, None
        except subprocess.TimeoutExpired:
            out, err, stopped = stop_child_group(p)
            return None, out.decode("utf-8", "replace"), err.decode("utf-8", "replace"), time.time() - t0, (
                "timeout" if stopped else "timeout_cleanup_failed")
        except BaseException:
            stop_child_group(p)
            raise
    except OSError as e:
        return None, "", "", time.time() - t0, "could not start: %s" % type(e).__name__


class PreparationCleanupFailed(Exception):
    """A timed-out preparation left a child outside the owned group."""


def prepare_runtime(p, checkout, tmp):
    """Build only the inputs the published installer reads from its private source clone (#4158)."""
    if p.edge not in ("azion", "bunny") or len(p.pos) < 2:
        return
    bunny = p.edge == "bunny"
    adds = ("add",) if bunny else ("setup", "build", "restore", "add")
    # The classifier strips both words of "wfp site" before reading the verb.
    verb = p.pos[2] if p.pos[:2] == ["wfp", "site"] and len(p.pos) > 2 else p.pos[1]
    if not (p.kind == ADD and verb in adds or p.kind == DELETE and verb == "update"):
        return
    # No provider variables, inherited npm configuration, engine overrides or operator caches.
    env = {"PATH": os.environ.get("PATH", ""), **private_env_dirs(tmp)}
    runtime = os.path.join(checkout, "runtime")
    cmd = ["npm", "ci", "--ignore-scripts", "--include=optional", "--no-audit", "--no-fund"]
    def prepare(words):
        rc, _, _, _, error = run_child(words, env, runtime, 600)
        if error == "timeout_cleanup_failed":
            raise PreparationCleanupFailed()
        return rc

    if prepare(cmd) != 0:
        raise CaseRefused("refused: npm ci failed in the case runtime")
    if bunny:
        # Same loader as runtime/deno/prepare.sh, without rebuilding the operator's supplied fixture.
        if prepare(["bash", "prepare.sh"]) != 0:
            raise CaseRefused("refused: preparing the pinned Bunny loader failed")
        loader = os.path.join(runtime, "vendor", "php_8_3")
        try:
            shutil.copyfile(loader + ".js", loader + ".mjs")
        except OSError:
            raise CaseRefused("refused: could not stage the Bunny loader")


class Run:
    def __init__(self, npx_cmd, scrub, record_sites, version, accounts, header=None):
        # Resolve once from the driver, independent of cwd and the CLI source checkout.
        head = run_git(os.path.dirname(os.path.realpath(__file__)), ["rev-parse", "HEAD"])
        self.driver_sha = head[:12] if head and SRC_SHA_RE.fullmatch(head) else None
        self.npx = shlex.split(npx_cmd)
        self.scrub = scrub
        self.added = set(record_sites)
        self.wasmer_steps = {}  # In-memory only. A prepared target never grants cleanup authority.
        self.rundirs = {}  # site -> realpath of the Wasmer run directory its add used (#3614)
        self.bunny_dirs = {}  # site -> exact directory of the Bunny add in this run
        self.captures = {}
        self.version = version
        self.accounts = accounts
        self.checked = set()
        self.header = header or {}
        self.bunny_names = {}
        self.azion_specs = {}
        self.tarball = None
        self.cr_issue = None
        self.databases = set()
        self.overrides = None
        self.private_env = {}

    def guard(self, case, p, env=None):
        """N4, N6, N8 and N10 at the moment of the spawn: the disk and the environment may differ from the file."""
        prod = is_prod(self.accounts, case.get("account"))
        bad = path_problem(case, p, self.header)
        if bad is None and p.first("--source") is not None:
            bad = source_problem(p.first("--source"), self.header.get("source_sha"))
        if bad is None:
            bad = edge_problem(p, prod) or cust_problem(p, self.header, prod) or domain_problem(p, self.header, prod) \
                or zone_problem(p, self.header, prod) or account_free_problem(p)
        if bad is None and env is not None:
            bad = env_problem(p, env, prod, self.header) or ps_problem(p, env, self.header, self.databases, case.get("site"))
        if bad is None and p.edge == "bunny" and p.kind != READ:
            directory = self.bunny_dirs.get(case.get("site"))
            path = ledger_file(p)
            if directory and (not path or _real(os.path.dirname(path)) != directory):
                bad = "the Bunny run directory differs from the add of this site (#3511)"
        if bad is None and is_upstash_delete(case, p, env):
            bad = ledger_problem(case, p, self.header)
        if bad is None and p.edge == "bunny" and p.kind != READ:
            _, bad = bunny_identity(case, p, self.header, self.bunny_names)
        if bad:
            raise CaseRefused("refused: " + bad)

    def command(self, argv):
        return self.npx + argv[1:]

    @staticmethod
    def child_view(p, env):
        """#3532: an azion child reads the Cloudflare token from --cloudflare-token-file only. The entry serves the account
        check; it is not exported, so the CLI never sees two credential sources."""
        if p.edge == "azion":
            return {k: v for k, v in env.items() if k != "CLOUDFLARE_API_TOKEN"}
        if account_free(p):  # #3584: an edge with no Cloudflare credential never sees a Cloudflare variable
            return {k: v for k, v in env.items() if not is_cf_name(k)}
        return env

    @staticmethod
    def wasmer_directory(path):
        try:
            st = os.stat(path)
        except OSError:
            return None
        return (path, st.st_dev, st.st_ino) if stat.S_ISDIR(st.st_mode) else None

    def check_wasmer_identity(self, case, p):
        """Return the permitted one-shot restore step, if any. Normal writes still require an add."""
        verb = wasmer_verb(p)
        if verb is None or (p.kind not in (ADD, DELETE) and verb != "check"):
            return
        rd = wasmer_rundir(p)
        if not rd:
            raise CaseRefused("refused: a Wasmer site command needs an explicit --state run directory (#3616)")
        # A prepare-only candidate is local and cannot replace the deployed identity.
        if verb == "add" and p.first("--prepare-only") is not None:
            return
        actual = os.path.realpath(os.path.expanduser(rd))
        want = self.rundirs.get(case.get("site"))
        if want is not None and actual != want:
            raise CaseRefused("refused: the Wasmer run directory is not the one the add of this site used (#3616)")
        if verb != "add" and want is None:
            step = self.wasmer_steps.get(case.get("site"))
            action = "stage" if verb == "resume" and "--stage-only" in p.flags else verb
            if step and step == (action, self.wasmer_directory(actual)) and not case.get("refusal_probe"):
                return step if p.kind == DELETE else None
            raise CaseRefused("refused: no Wasmer add records this run directory (#3616)")

    def note_add(self, case, p):
        """An add of this run: its site may now be deleted, and its Wasmer run directory is the one later cases must use."""
        if p.edge == "bunny":
            path = ledger_file(p)
            if path:
                self.bunny_dirs.setdefault(case["site"], _real(os.path.dirname(path)))
        self.added.add(case["site"])
        rd = wasmer_rundir(p)
        if rd is not None:
            self.rundirs[case["site"]] = os.path.realpath(os.path.expanduser(rd))

    def execute(self, argv, json_flag, env, cwd, timeout, allow=(READ, ADD), case=None, before_launch=None):
        """Run a read or an add. A delete-class command is refused here and runs only in execute_delete."""
        p = classify(argv[1:])
        if p.kind not in allow:
            raise CaseRefused("refused: this command is not allowed in this place")
        self.guard(case or {}, p, env)
        self.check_wasmer_identity(case or {}, p)
        with self.case_source(p, argv) as args:
            if p.first("--source"):
                self.guard(case or {}, p, env)
            if before_launch is not None:
                before_launch()
            return run_child(self.command(args + (["--json"] if json_flag else [])), self.child_view(p, env), cwd, timeout)

    @contextlib.contextmanager
    def case_source(self, p, argv):
        """Keep generated dependencies private to one checked command."""
        source = p.first("--source")
        if source:
            # Each case gets a fresh checkout. The CLI may write ignored build
            # files into it, so never share it with subsequent cases.
            root = self.header.get("scratch_root")
            with tempfile.TemporaryDirectory(prefix="cli-matrix-source-", dir=root) as tmp:
                checkout = os.path.join(tmp, "source")
                git_env = {"PATH": os.environ.get("PATH", ""), "GIT_OPTIONAL_LOCKS": "0"}
                try:
                    subprocess.run(["git", "-c", "core.hooksPath=/dev/null", "clone", "--no-local",
                                    os.path.expanduser(source), checkout], env=git_env, stdin=subprocess.DEVNULL,
                                   capture_output=True, timeout=600, check=True)
                except (OSError, subprocess.SubprocessError):
                    raise CaseRefused("refused: could not create the case source checkout")
                bad = source_problem(checkout, self.header.get("source_sha"))
                if bad:
                    raise CaseRefused(bad)
                if self.version == GRAMMAR_VERSION and self.header["source_sha"] == PINNED_SOURCE_SHA:
                    prepare_runtime(p, checkout, tmp)
                if (run_git(checkout, ["rev-parse", "HEAD"]) != self.header["source_sha"]
                        or run_git(checkout, ["status", "--porcelain", "--untracked-files=all"]) != ""):
                    raise CaseRefused("refused: private source changed during preparation")
                args = list(argv)
                for i, arg in enumerate(args):
                    if arg == "--source":
                        args[i + 1] = checkout
                    elif arg.startswith("--source="):
                        args[i] = "--source=" + checkout
                yield args
        else:
            yield argv

    def execute_delete(self, case, argv, json_flag, env, cwd, timeout):
        """The one function that runs any delete-class write (SM-18, N2). It checks everything itself."""
        p = classify(argv[1:])
        if p.kind != DELETE:
            raise CaseRefused("refused: not a delete-class command")
        check_write(case, p, argv, self.header)
        self.guard(case, p, env)
        step = self.check_wasmer_identity(case, p)
        acct = case.get("account")
        if account_free(p) and acct is None:
            if any(is_cf_name(k) for k in env):
                raise CaseRefused("refused: an account-free delete has a Cloudflare variable in its environment")
        else:
            if acct not in self.accounts or env.get("CLOUDFLARE_ACCOUNT_ID") != self.accounts[acct]:
                raise CaseRefused("refused: the delete has no checked account")
            if (acct, env.get("CLOUDFLARE_API_TOKEN", "")) not in self.checked:
                raise CaseRefused("refused: the account group of this delete was not checked")
        if not step and case["site"] not in self.added:
            raise CaseRefused("refused: delete of a site that no earlier case of this run added and no record lists")
        rd = wasmer_rundir(p)
        want = self.rundirs.get(case["site"])
        if rd is not None and want is not None and os.path.realpath(os.path.expanduser(rd)) != want:
            raise CaseRefused("refused: the Wasmer run directory is not the one the add of this site used (#3614)")
        if azion_delete(p):
            if azion_identity(case, p, self.accounts) != self.azion_specs.get(case["site"]):
                raise CaseRefused("refused: no matching Azion add for this run directory and site.json")
        if step:
            del self.wasmer_steps[case["site"]]  # Consume before dispatch, including on timeout or failure.
        # All delete-class commands with --source get a fresh private clone (#4169).
        with self.case_source(p, argv) as args:
            if p.first("--source"):
                self.guard(case or {}, p, env)
            return run_child(self.command(args + (["--json"] if json_flag else [])), self.child_view(p, env), cwd, timeout)


def check_envelope(stdout, exit_code, made_allowed=False):
    """Return (envelope_ok, reason, parsed_or_None). made_allowed: the case is a real add that may also answer `made`."""
    try:
        o = json.loads(stdout)
    except ValueError:
        return False, "stdout is not one JSON object", None
    if not isinstance(o, dict):
        return False, "stdout is not one JSON object", None
    keys = set(o)
    if made_allowed and "made" in keys:
        if not isinstance(o["made"], list) or not all(isinstance(w, str) for w in o["made"]):
            return False, "made is not a list of strings", o
        keys.discard("made")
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
        "readback_exit": None, "readback_error": None,
        "readback": "none", "readback_note": None, "vantage": vantage, "version": version,
        "started_utc": utc_now(), "duration_s": 0.0, "status": "fail", "site": case.get("site"), "not_run_reason": None,
        "kind": None, "tarball": None, "cr_issue": None, "database": None, "overrides": None,
        "account": case.get("account"),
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
    return url == CF_API_DEFAULT or re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", url) is not None


# ---- run ----------------------------------------------------------------------------------------------------

def scrub_pass_value(name, value, scrub):
    """Treat an env_pass value as secret unless the exact setting is known safe."""
    if value not in SAFE_ENV_VALUES.get(name, ()):
        scrub.add_value(value)


def child_env(case, accounts, scrub):
    env = {}
    for k in BASE_ENV:
        if k in os.environ:
            env[k] = os.environ[k]
    for k in case.get("env_pass", []) or []:
        if not NAME_RE.fullmatch(str(k)):
            raise CaseRefused("env_pass has a bad name")
        if k in os.environ:
            env[k] = os.environ[k]
            if k not in BASE_ENV:
                scrub_pass_value(k, os.environ[k], scrub)
    for spec in case.get("env_files", []) or []:
        path, name = (spec, None) if isinstance(spec, str) else (spec.get("path"), spec.get("env_name"))
        if not isinstance(path, str):
            raise CaseRefused("env_files entry has no path")
        try:
            for k, v in parse_env_file(os.path.expanduser(path), name):
                env[k] = v
                scrub_file_value(spec, k, v, scrub)
        except OSError:
            raise CaseRefused("env file could not be read")
    env.pop("CLOUDFLARE_ACCOUNT_ID", None)
    acct = case.get("account")
    if acct is not None:
        env["CLOUDFLARE_ACCOUNT_ID"] = accounts[acct]
    elif any(is_cf_name(k) for k in env):
        raise CaseRefused("refused: the case has no account and a Cloudflare variable in its environment")
    return env


def preload_needles(cases, scrub):
    """Every env value of every case is a needle before the first child starts."""
    for c in cases:
        if c.get("not_run"):
            continue
        for spec in c.get("env_files", []) or []:
            path, name = (spec, None) if isinstance(spec, str) else (spec.get("path"), spec.get("env_name"))
            try:
                for k, v in parse_env_file(os.path.expanduser(path), name):
                    scrub_file_value(spec, k, v, scrub)
            except (OSError, TypeError, FileNotFoundError, FileRefused):
                pass
        for k in c.get("env_pass", []) or []:
            if isinstance(k, str) and k not in BASE_ENV and k in os.environ:
                scrub_pass_value(k, os.environ[k], scrub)


def write_log(logdir, cid, suffix, text):
    if not ID_RE.fullmatch(cid) or not re.fullmatch(r"[a-z.]+", suffix):
        raise OSError("invalid log name")
    dfd = os.open(logdir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        info = os.fstat(dfd)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise OSError("log directory must be private and owned by the current user")
        fd = os.open("%s.%s" % (cid, suffix), os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                     0o600, dir_fd=dfd)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
    finally:
        os.close(dfd)


def run_case(case, run, cf_api, vantage, logdir, emit):
    defer = False
    azion_spec = None
    row = base_row(case, vantage, run.version)
    row["driver_sha"] = run.driver_sha
    row["tarball"] = run.tarball
    if run.tarball == CANDIDATE_SHA256:
        row["candidate_sha"] = CANDIDATE_SOURCE
    row["cr_issue"] = run.cr_issue
    row["overrides"] = run.overrides
    scrub = run.scrub
    accounts = run.accounts
    if case.get("not_run"):
        row["status"] = "not_run"
        row["readback"] = "not_run"
        row["not_run_reason"] = scrub(str(case["not_run"]))[:200]
        row["command"] = scrub(" ".join(case["argv"]))
        return row
    static = case["_p"]
    row["kind"] = static.kind
    try:
        env = apply_private_env(child_env(case, accounts, scrub), run.private_env)
        lookup = dict(env)
        lookup.update(run.captures)
        argv = expand(case["argv"], lookup, scrub)
        jflag = bool(case.get("json", True))
        row["command"] = scrub(" ".join(argv + (["--json"] if jflag else [])))
        try:
            p = classify(argv[1:])
        except ParseError as e:
            raise CaseRefused("refused: the expanded argv is not in the grammar (%s)" % e)
        if p.key() != static.key():
            raise CaseRefused("refused: the expanded argv reads differently from the file")
        step = run.check_wasmer_identity(case, p)
        fresh = None
        if p.kind != READ:
            check_write(case, p, argv, run.header)
        acct = case.get("account")
        if acct is not None:
            key = (acct, env.get("CLOUDFLARE_API_TOKEN", ""))
            if key not in run.checked:
                check_group(cf_api, key[1], accounts[acct])
                run.checked.add(key)
        elif (p.cf or p.kind != READ) and not account_free(p):
            raise CaseRefused("refused: this command needs an account")
        cwd = case.get("cwd") or run.header.get("scratch_root")
        timeout = case.get("timeout_s", 900)
        if p.kind != READ:
            if p.kind == DELETE and not step and case["site"] not in run.added:
                raise CaseRefused("refused: delete of a site that no earlier case of this run added and no record lists")
            if p.edge == "azion" and p.kind == ADD and p.pos[1:2] == ["add"] and azion_run(p):
                azion_spec = azion_identity(case, p, accounts)
            row["database"] = created_database(p)
            if p.kind == ADD and p.edge == "bunny":
                row["bunny_pending"] = True  # Intent alone cannot authorize cleanup.
            if wasmer_prepare(p):
                row["prepared_only"] = True
                run.wasmer_steps.pop(case["site"], None)
                path = _real(wasmer_rundir(p))
                if case["site"] not in run.added and not os.path.lexists(path) and not case.get("refusal_probe"):
                    fresh = path
            if p.edge == "wasmer" and p.kind == ADD and not probe_ok(case) and p.first("--prepare-only") is None:
                row["wasmer_run_dir"] = os.path.realpath(os.path.expanduser(wasmer_rundir(p)))
            started = dict(row)
            started["status"] = "started"
            defer = p.kind == ADD and probe_ok(case) and not wasmer_prepare(p)

        authorize_add = p.kind == ADD and not defer and not wasmer_prepare(p) and not row.get("bunny_pending")
        if p.kind != READ and not authorize_add:
            emit(started)

        def record_launch():
            # Keep the SM-19 intent durable before launch, after source preparation.
            emit(started)
            run.note_add(case, p)
            if row["database"]:
                run.databases.add((case["site"], row["database"]))

        if p.kind == DELETE:
            rc, so, se, dur, err = run.execute_delete(case, argv, jflag, env, cwd, timeout)
        else:
            rc, so, se, dur, err = run.execute(argv, jflag, env, cwd, timeout, case=case,
                                               before_launch=record_launch if authorize_add else None)
    except PreparationCleanupFailed:
        row.update(status="fail", envelope_ok=False, envelope_reason="timeout_cleanup_failed",
                   error_kind="timeout_cleanup_failed", timeout_tree_stopped=False, stop_run=True)
        return row
    except CaseRefused as e:
        row["error_kind"] = "refused"
        row["error_message"] = scrub(str(e))[:200]
        row["status"] = "fail"
        return row
    if defer and rc != 2 and not row.get("bunny_pending"):
        run.note_add(case, p)
        if p.edge == "wasmer":
            row["wasmer_run_dir"] = run.rundirs[case["site"]]
        if row.get("database"):
            run.databases.add((case["site"], row["database"]))
    row["duration_s"] = round(dur, 3)
    row["exit"] = rc
    row["exit_ok"] = rc is not None and rc in want_exits(case)
    capture_error = None
    secret_capture = any(isinstance(spec, dict) and spec.get("secret") for spec in (case.get("capture") or {}).values())
    resolved_secrets = set()
    if not err and jflag and case.get("capture"):
        _, _, capture_obj = check_envelope(so, rc)
        if capture_obj is not None:
            for var, spec in case["capture"].items():
                path = spec["path"] if isinstance(spec, dict) else spec
                secret = isinstance(spec, dict) and spec.get("secret", False)
                val = dotted(capture_obj, path)
                if val is None:
                    continue
                value = str(val)
                if secret:
                    resolved_secrets.add(var)
                    scrub.add_value(value)
                    if len(value) < 8:
                        capture_error = "secret capture %s is shorter than 8 characters" % var
                        continue
                run.captures[var] = value
    unresolved = [var for var, spec in (case.get("capture") or {}).items()
                  if isinstance(spec, dict) and spec.get("secret") and var not in resolved_secrets]
    if unresolved:
        capture_error = "secret capture %s could not be read" % unresolved[0]
    # An unresolved secret cannot be scrubbed from either stream.
    write_log(logdir, case["id"], "out", "[REDACTED]" if secret_capture and capture_error else scrub(so))
    write_log(logdir, case["id"], "err", "[REDACTED]" if secret_capture and capture_error else scrub(se))
    if p.kind == ADD and p.edge == "bunny" and not (defer and rc == 2):
        name, bad = bunny_identity(case, p, run.header, run.bunny_names, after=True)
        if bad:
            row["error_kind"] = "refused"
            row["error_message"] = bad
            row["status"] = "fail"
            return row
        if name is not None:
            del row["bunny_pending"]
            run.note_add(case, p)
            row["bunny_name"] = name
            run.bunny_names[case["site"]] = name
    if err:
        row["envelope_ok"] = False
        row["envelope_reason"] = err
        if err == "timeout":
            row["timeout_tree_stopped"] = True
    elif jflag:
        # 0.8.0 adds the `made` list to a real `site add` (and `worker add`) on cloudflare. No other command has it.
        made_allowed = (run.version == GRAMMAR_VERSION and p.kind == ADD and p.edge == "cloudflare"
                        and p.cmd in ("site", "worker") and p.pos[1:2] == ["add"])
        okv, reason, obj = check_envelope(so, rc, made_allowed)
        row["envelope_ok"] = okv
        row["envelope_reason"] = reason
        if obj is not None and isinstance(obj.get("error"), dict):
            e = obj["error"]
            row["error_kind"] = scrub(str(e.get("kind")))[:80] if "kind" in e else None
            row["error_message"] = scrub(str(e.get("message")))[:200] if "message" in e else None
    if capture_error:
        row["error_kind"] = "refused"
        row["error_message"] = capture_error
        row["status"] = "fail"
        return row
    confirm_probe = site_confirm_probe(case, p)
    if confirm_probe:
        # A surprising result leaves the site state uncertain. Stop the run.
        row["stop_run"] = rc != 2 or bool(err)
        rb = ["pagefeather", "site", "status", case["site"], "--edge", p.edge]
        try:
            rrc, rso, rse, _, rerr = run.execute(rb, True, env, cwd, timeout, allow=(READ,), case=case)
            valid, _, obj = check_envelope(rso, rrc)
            present = valid and rrc == 0 and not rerr and obj.get("site") == case["site"]
        except (CaseRefused, ParseError):
            rrc, rso, rse, rerr, present = None, "", "", "refused", False
        row["readback_exit"] = rrc
        row["readback_error"] = scrub(rerr)[:200] if rerr else None
        row["readback"] = "pass" if present else "fail"
        write_log(logdir, case["id"], "readback.out", scrub(rso))
        write_log(logdir, case["id"], "readback.err", scrub(rse))
        row["stop_run"] = row["stop_run"] or not present
        if row["stop_run"]:
            row["status"] = "fail"
            return row
    rb = None if confirm_probe else case.get("readback")
    if rb is not None:
        if row["exit_ok"]:
            try:
                rbargv = expand(rb, lookup, scrub)
                # The read-back is a separate read. Never pass the delete confirmation to it.
                read_env = {k: v for k, v in env.items() if k != "DELETE_DATABASE"}
                rrc, rso, rse, _, rerr = run.execute(rbargv, False, read_env, cwd, timeout, allow=(READ,), case=case)
            except (CaseRefused, ParseError) as e:
                rrc, rso, rse, rerr = None, "", "", str(e)
            row["readback_exit"] = rrc
            row["readback_error"] = scrub(rerr)[:200] if rerr else None
            row["readback"] = "pass" if rrc == 0 and not rerr else "fail"
            stdout = scrub(rso)
            row["readback_note"] = (stdout.splitlines() or [row["readback_error"] or ""])[0][:200]
            write_log(logdir, case["id"], "readback.out", stdout)
            write_log(logdir, case["id"], "readback.err", scrub(rse))
        else:
            row["readback"] = "not_run"
    good = row["exit_ok"] and row["envelope_ok"] is not False and row["readback"] in ("pass", "none")
    row["status"] = "pass" if good else "fail"
    if good and rc == 0 and not err:
        if azion_spec is not None:
            row["azion_spec"] = azion_spec
            run.azion_specs[case["site"]] = azion_spec
        if fresh and _real(wasmer_rundir(p)) == fresh:
            directory = run.wasmer_directory(fresh)
            if directory:
                run.wasmer_steps[case["site"]] = ("stage", directory)
        elif step:
            following = {"stage": "restore", "restore": "resume", "resume": "check"}
            run.wasmer_steps[case["site"]] = (following[step[0]], step[1])
    return row


def load_record(path, bunny_names=None, azion_specs=None):
    """Sites from rows of an ADD (by the driver own `kind`), with status started, pass or fail."""
    sites = set()
    with open(path, "r", encoding="utf-8") as f:
        for ln in f:
            if ln.strip():
                r = json.loads(ln)
                if r.get("kind") == ADD and not r.get("prepared_only") and not r.get("bunny_pending") and r.get("status") in ("started", "pass", "fail") and isinstance(r.get("site"), str) \
                        and SITE_RE.fullmatch(r["site"]):
                    sites.add(r["site"])
                    if azion_specs is not None and "azion_spec" in r:
                        digest = r["azion_spec"]
                        if (r["status"] != "pass" or r.get("exit") != 0 or not isinstance(digest, str)
                                or not TARBALL_RE.fullmatch(digest) or azion_specs.setdefault(r["site"], digest) != digest):
                            raise ValueError("invalid or conflicting Azion identity")
                    if bunny_names is not None and r["status"] != "started" and "bunny_name" in r:
                        name = r["bunny_name"]
                        if (not isinstance(name, str) or not BUNNY_NAME_RE.fullmatch(name)
                                or bunny_names.setdefault(r["site"], name) != name):
                            raise ValueError("invalid or conflicting Bunny identity")
    return sites


def record_wasmer_dirs(path):
    """Restore explicit Wasmer identities from add rows. Conflicts cannot authorize a delete."""
    out = {}
    with open(path, "r", encoding="utf-8") as f:
        for ln in f:
            if not ln.strip():
                continue
            r = json.loads(ln)
            # Older records also wrote the intent row before a probe could be refused.
            if r.get("prepared_only") or (r.get("expect_exit") == 2 and
                                          (r.get("status") == "started" or r.get("exit") == 2)):
                continue
            site, rd = r.get("site"), r.get("wasmer_run_dir")
            if r.get("kind") != ADD or r.get("status") not in ("started", "pass", "fail") or not isinstance(site, str):
                continue
            if not SITE_RE.fullmatch(site) or not isinstance(rd, str) or not os.path.isabs(rd):
                continue
            if os.path.basename(rd) != site or os.path.realpath(rd) != rd or (site in out and out[site] != rd):
                raise FileRefused("conflicting or invalid Wasmer run directory in record (#3616)")
            out[site] = rd
    return out


def record_databases(path):
    """Site and database pairs from ADD rows. Only a database named for its own site can authorize a delete."""
    out = set()
    with open(path, "r", encoding="utf-8") as f:
        for ln in f:
            if ln.strip():
                r = json.loads(ln)
                site = r.get("site")
                if r.get("kind") == ADD and not r.get("prepared_only") and not r.get("bunny_pending") \
                        and r.get("status") in ("started", "pass", "fail") and isinstance(site, str) \
                        and SITE_RE.fullmatch(site) and r.get("database") == site:
                    out.add((site, site))
    return out


def apply_private_env(env, private_env):
    # Do not allow an inherited spelling of npm's cache setting to override it.
    keys = {n.lower() for n in PRIVATE_ENV_KEYS}
    return {**{k: v for k, v in env.items() if k.lower() not in keys}, **private_env}


def private_env_dirs(root):
    """Make private directories for tools that use HOME, temporary files or caches."""
    paths = {}
    for key, dirname in zip(PRIVATE_ENV_KEYS, ("home", "tmp", "cache", "npm-cache")):
        path = os.path.join(root, dirname)
        os.mkdir(path, 0o700)
        paths[key] = path
    return paths


def pack_sha(version, words, root, archive):
    """N6: sha256 of the tarball that `npm pack pagefeather@<version>` fetches into a new temp directory. Returns None
    when the pack failed (the caller compares it with the header and so refuses)."""
    d = tempfile.mkdtemp(prefix="cli-matrix-pack-", dir=root)
    try:
        env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG") if k in os.environ}
        env.update(private_env_dirs(d))
        rc, _, _, _, err = run_child(words + ["pagefeather@" + version, "--ignore-scripts", "--pack-destination", d], env, d, 600)
        files = [f for f in os.listdir(d) if f.endswith(".tgz")]
        if err or rc != 0 or len(files) != 1:
            return None
        with open(os.path.join(d, files[0]), "rb") as f:
            data = f.read()
        digest = hashlib.sha256(data).hexdigest()
        if digest == PINNED_TARBALL_SHA256:
            # Stage the checked bytes outside the pack directory for this run only.
            with open(archive, "xb") as dst:
                dst.write(data)
        return digest
    finally:
        shutil.rmtree(d, ignore_errors=True)


def cr_issue_check(cz, ghwords, root):
    """N4 (ernst M3): the CR issue of cr_zone is a real OPEN issue labelled or titled CR. Returns (owner/name#n, problem)."""
    repo = cz.get("repo", CR_REPO_DEFAULT)
    env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG") if k in os.environ}
    rc, so, _, _, err = run_child(ghwords + ["issue", "view", str(cz["issue"]), "--repo", repo, "--json", "state,title,labels"],
                                  env, root, 60)
    if err or rc != 0:
        return None, "the CR issue could not be read with gh"
    try:
        o = json.loads(so)
    except ValueError:
        return None, "the CR issue reply is not JSON"
    if not isinstance(o, dict) or o.get("state") != "OPEN":
        return None, "the CR issue is not open"
    labels = [str(x.get("name", "")).lower() for x in (o.get("labels") or []) if isinstance(x, dict)]
    title = o.get("title")
    if "cr" not in labels and not (isinstance(title, str) and re.search(r"\bCR\b", title)):
        return None, "the issue is not labelled or titled CR"
    return "%s#%d" % (repo, cz["issue"]), None


def is_mgmt_name(k):
    """Any name that holds `upstash` (any case, so TF_VAR_upstash_* too), except the two Redis REST names members may hold."""
    return isinstance(k, str) and "upstash" in k.lower() and k not in UPSTASH_MEMBER_OK


def management_problem(cases, vantage):
    """N10 (#3507, #3508). A name that is a management credential needs the label upstash-management on its env file and
    --vantage lead; in env_pass it needs --vantage lead. A bare token under a free env_name cannot be found by a name rule:
    custody of the file is the control, and this is a second net."""
    for c in cases:
        for k in c.get("env_pass") or []:
            if is_mgmt_name(k) and vantage != "lead":
                return "case %s passes %s; a management credential runs only with --vantage lead (N10)" % (c["id"], k)
        for spec in c.get("env_files") or []:
            path, name, label = (spec, None, None) if isinstance(spec, str) else (spec.get("path"), spec.get("env_name"), spec.get("label"))
            try:
                names = [k for k, _ in parse_env_file(os.path.expanduser(path), name)]
            except (OSError, TypeError, FileRefused):
                continue
            if any(is_mgmt_name(k) for k in names) and label != LABEL_UPSTASH:
                return "case %s has an env file with an upstash name and no label %s (N10)" % (c["id"], LABEL_UPSTASH)
    return None


def check_build(row, candidate):
    if not isinstance(row, dict):
        raise FileRefused("expected a CLI row")
    if candidate:
        if row.get("candidate_sha") != CANDIDATE_SOURCE or row.get("tarball") != CANDIDATE_SHA256:
            raise FileRefused("row does not match the reviewed candidate")
    elif "candidate_sha" in row or row.get("tarball") == CANDIDATE_SHA256:
        raise FileRefused("cannot mix published and candidate rows")


def stage_candidate(path, private):
    """Extract only the reviewed npm package, from the same buffer we hashed."""
    if not stat.S_ISREG(os.lstat(path).st_mode):
        raise FileRefused("candidate must be a regular archive")
    with open(path, "rb") as f:
        data = f.read(16 * 1024 * 1024 + 1)
    if hashlib.sha256(data).hexdigest() != CANDIDATE_SHA256:
        raise FileRefused("candidate tarball does not match the reviewed digest (N6)")
    with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as package:
        for member in package:
            parts = member.name.split("/")
            if parts[0] != "package" or not member.isfile() or any(p in ("", ".", "..") for p in parts):
                raise FileRefused("unexpected candidate archive member")
            target = os.path.join(private, *parts)
            os.makedirs(os.path.dirname(target), mode=0o700, exist_ok=True)
            with package.extractfile(member) as src, open(target, "xb") as dst:
                shutil.copyfileobj(src, dst)
            if member.mode & 0o111:
                os.chmod(target, 0o700)
    with open(os.path.join(private, "package", "package.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    if manifest.get("name") != "pagefeather" or manifest.get("version") != CANDIDATE_VERSION:
        raise FileRefused("candidate does not match the CLI grammar")
    entry = os.path.join(private, "package", "bin", "pagefeather.mjs")
    node = shutil.which("node")
    if not node or not os.path.isfile(entry):
        raise FileRefused("candidate needs node and the CLI entry point")
    return shlex.join([os.path.abspath(node), entry])


def cmd_run(a):
    if in_git_tree(os.path.dirname(os.path.realpath(a.out))):
        eprint("the out file is inside a git work tree (N8)")
        return 2
    if not VANTAGE_RE.fullmatch(a.vantage):
        eprint("vantage has bad characters")
        return 2
    expected = CANDIDATE_VERSION if a.candidate_tarball is not None else GRAMMAR_VERSION
    if a.version is None:
        a.version = expected
    if not VERSION_RE.fullmatch(a.version):
        eprint("version is not a release number")
        return 2
    if a.version != expected:
        eprint("the tables of this driver read CLI %s only; --version %s is refused (#3496)" % (expected, a.version))
        return 2
    if not cf_api_ok(a.cf_api):
        eprint("--cf-api may only be the default or a loopback http address")
        return 2
    try:
        accounts, cases, header = load_cases(a.cases)
        check_accounts(accounts)
        if a.candidate_tarball is not None and (a.npx_cmd is not None or a.pack_cmd is not None or
                                                  a.gh_cmd is not None or a.cf_api != CF_API_DEFAULT):
            raise FileRefused("candidate mode does not accept test overrides")
        header = validate_header(header, a.candidate_tarball is not None)
        validate_cases(accounts, cases, header)
    except (FileRefused, OSError, ValueError) as e:
        eprint("cases file refused: %s" % (e if isinstance(e, FileRefused) else type(e).__name__))
        return 2
    root = header.get("scratch_root")
    if root:
        with tempfile.TemporaryDirectory(prefix="cli-matrix-env-", dir=root) as private:
            candidate = None
            if a.candidate_tarball is not None:
                try:
                    candidate = stage_candidate(a.candidate_tarball, private)
                except (FileRefused, OSError, ValueError, tarfile.TarError) as e:
                    eprint("candidate refused: " + (str(e) if isinstance(e, FileRefused) else type(e).__name__))
                    return 2
            return execute_cases(a, accounts, cases, header, private_env_dirs(private), candidate)
    return execute_cases(a, accounts, cases, header, {})


def execute_cases(a, accounts, cases, header, private_env, candidate=None):
    bunny_names = {}
    azion_specs = {}
    record_sites = set()
    record_dbs = set()
    wasmer_dirs = {}
    if a.record:
        try:
            # All three ownership readers must see exactly the bytes checked here.
            with tempfile.TemporaryDirectory(dir=header.get("scratch_root")) as d:
                snapshot = os.path.join(d, "record")
                with open(a.record, encoding="utf-8") as f, open(snapshot, "x", encoding="utf-8") as dst:
                    for line in f:
                        if not line.strip():
                            continue
                        row = json.loads(line)
                        check_build(row, bool(candidate))
                        if row.get("version") != a.version or row.get("tarball") != (
                                CANDIDATE_SHA256 if candidate else PINNED_TARBALL_SHA256):
                            raise FileRefused("record does not match the selected CLI version and tarball")
                        dst.write(line)
                record_sites = load_record(snapshot, bunny_names, azion_specs)
                record_dbs = record_databases(snapshot)
                wasmer_dirs = record_wasmer_dirs(snapshot)
        except FileRefused as error:
            eprint("record file refused: %s" % error)
            return 2
        except (OSError, ValueError):
            eprint("record file could not be read")
            return 2
    only = set(a.only.split(",")) if a.only else None
    if only is not None:
        unknown = only - {c["id"] for c in cases}
        if unknown:
            eprint("--only names an id that is not in the file")
            return 2
    chosen = [c for c in cases if not c.get("not_run") and (only is None or c["id"] in only)]
    if a.vantage != "lead" and any(LABEL_UPSTASH in [s.get("label") for s in (c.get("env_files") or [])
                                                      if isinstance(s, dict)] for c in chosen):
        eprint("a case holds an Upstash management credential (label %s); it runs only with --vantage lead (N10)" % LABEL_UPSTASH)
        return 2
    why = management_problem(chosen, a.vantage)
    if why is not None:
        eprint(why)
        return 2
    cr_issue = None
    cz = header.get("cr_zone")
    if cz and any(is_prod(accounts, c.get("account")) and c["_p"].kind != READ
                  and (c["_p"].edge == "cloudflare-wfp" or c["_p"].first("--domain") is not None) for c in chosen):
        cr_issue, why = cr_issue_check(cz, shlex.split(a.gh_cmd or "gh"), header.get("scratch_root"))
        if why:
            eprint("cr_zone: %s; nothing ran (N4)" % why)
            return 2
    tarball = CANDIDATE_SHA256 if candidate else None
    if chosen and not candidate:
        want = header.get("tarball_shasum")
        if want is None:
            eprint("the cases header needs tarball_shasum (the sha256 of the pagefeather tarball) (N6)")
            return 2
        archive = os.path.join(private_env["HOME"], "pagefeather.tgz")
        tarball = pack_sha(a.version, shlex.split(a.pack_cmd) if a.pack_cmd else ["npm", "pack"],
                           header["scratch_root"], archive)
        if tarball != want:
            eprint("the tarball of pagefeather@%s does not match tarball_shasum; nothing ran (N6)" % a.version)
            return 2
    npx = candidate or a.npx_cmd or "npx"
    if chosen and not candidate and not a.npx_cmd:
        npx = shlex.join(["npx", "--offline", "--yes", "--package=file:" + archive, "--", "pagefeather"])
    scrub = Scrubber()
    preload_needles(cases, scrub)
    run = Run(npx, scrub, record_sites, a.version, accounts, header)
    run.private_env = private_env
    run.bunny_names = bunny_names
    run.azion_specs = azion_specs
    run.tarball = tarball
    run.cr_issue = cr_issue
    run.databases = record_dbs
    run.rundirs = wasmer_dirs
    run.overrides = [n for n, v in (("npx-cmd", a.npx_cmd), ("pack-cmd", a.pack_cmd), ("gh-cmd", a.gh_cmd),
                                    ("cf-api", a.cf_api if a.cf_api != CF_API_DEFAULT else None)) if v] or None
    logdir = a.out + ".logs"
    try:
        os.mkdir(logdir, 0o700)
    except OSError:
        eprint("the logs directory could not be created; use a new file for each run")
        return 2
    try:
        fd = os.open(a.out, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except OSError:
        os.rmdir(logdir)  # This invocation created the empty directory.
        eprint("the out file could not be created; use a new file for each run")
        return 2
    failed = 0
    with os.fdopen(fd, "w", encoding="utf-8") as out:
        def emit(row):
            out.write(json.dumps(row, sort_keys=True) + "\n")
            out.flush()
            os.fsync(out.fileno())
        for c in cases:
            if only is not None and c["id"] not in only:
                continue
            try:
                row = run_case(c, run, a.cf_api, a.vantage, logdir, emit)
            except OSError:
                eprint("could not safely write the case log")
                return 2
            emit(row)
            print("%-6s %s" % (row["status"], row["id"]))
            if row["status"] == "fail":
                failed += 1
            if row.get("envelope_reason") == "timeout_cleanup_failed":
                eprint("could not confirm child process cleanup after timeout; stopping")
                return 1
            if row.get("stop_run"):
                eprint("refusal probe did not establish the expected result; stopping")
                return 1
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
    last = {}
    order = []
    candidate = None
    versions = set()
    for p in a.inputs:
        try:
            with open(p, "r", encoding="utf-8") as f:
                for ln in f:
                    if ln.strip():
                        r = json.loads(ln)
                        if candidate is None:
                            candidate = isinstance(r, dict) and "candidate_sha" in r
                        check_build(r, candidate)
                        version = r.get("version")
                        if version is not None and (not isinstance(version, str) or not VERSION_RE.fullmatch(version)):
                            raise FileRefused("invalid CLI version")
                        versions.add(version)
                        key = (p, r.get("id"))
                        if key not in last:
                            order.append(key)
                        last[key] = r  # a later row of the same id replaces its started row
        except (OSError, ValueError, FileRefused):
            eprint("could not read %s or mixed CLI builds" % os.path.basename(p))
            return 2
    rows = [last[k] for k in order]
    if len(versions) > 1:
        eprint("render refused: the rows come from more than one CLI version (#3496)")
        return 2
    for r in rows:
        overrides = r.get("overrides")
        if overrides is not None and (not isinstance(overrides, list) or
                                      any(n not in OVERRIDE_NAMES for n in overrides)):
            eprint("render refused: a row has invalid override names (#3482)")
            return 2

    def provenance(r):
        if "overrides" not in r:
            return "unknown"
        return ", ".join(r["overrides"]) if r.get("overrides") else "none"

    ran = [r for r in rows if r.get("status") != "not_run"]
    skipped = [r for r in rows if r.get("status") == "not_run"]
    title = "# CLI matrix" + (" (candidate %s, tarball %s)" % (CANDIDATE_SOURCE[:12], CANDIDATE_SHA256[:12]) if candidate else "")
    if versions and None not in versions:
        title += " (pagefeather@%s)" % next(iter(versions))
    lines = [title, "", "| Id | Edge | Plan | Command | Expected exit | Exit | Envelope ok | Read-back | Overrides | Vantage | Status |",
             "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
    for r in ran:
        ee = r.get("expect_exit")
        ee = ",".join(str(x) for x in ee) if isinstance(ee, list) else ee
        env = r.get("envelope_ok")
        lines.append("| " + " | ".join([
            cell(r.get("id")), cell(r.get("edge")), cell(r.get("plan")), "`%s`" % cell(r.get("command")),
            cell(ee), cell(r.get("exit")), "n/a" if env is None else cell(env),
            cell(r.get("readback") if r.get("readback") in ("pass", "fail", "none", "not_run") else None),
            cell(provenance(r)), cell(r.get("vantage")), cell(r.get("status") if r.get("status") in ROW_STATUS_WORDS else None)]) + " |")
    lines += ["", "## Not run", "", "| Id | Edge | Plan | Verb | Reason |", "| --- | --- | --- | --- | --- |"]
    for r in skipped:
        lines.append("| " + " | ".join([cell(r.get("id")), cell(r.get("edge")), cell(r.get("plan")), cell(r.get("verb")),
                                        cell(r.get("not_run_reason"))]) + " |")
    text = "\n".join(lines) + "\n"
    if HEX_RUN.search(text):
        eprint("render refused: a cell holds a run of 32 or more hex characters; nothing was written")
        return 2
    if os.path.islink(a.out) or (in_git_tree(os.path.dirname(os.path.realpath(a.out))) and not a.out.endswith(".md")):
        eprint("render refused: use a regular Markdown report in a work tree")
        return 2
    tmp = None
    try:
        if os.path.exists(a.out) and not stat.S_ISREG(os.lstat(a.out).st_mode):
            raise OSError("not a regular file")
        fd, tmp = tempfile.mkstemp(prefix=".cli-matrix-render-", dir=os.path.dirname(os.path.abspath(a.out)))
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(text)
        os.replace(tmp, a.out)
        tmp = None
    except OSError:
        eprint("render refused: could not write the report")
        return 2
    finally:
        if tmp is not None:
            os.unlink(tmp)
    return 0


# ---- scan (N7) ----------------------------------------------------------------------------------------------

def cmd_scan(a):
    sources = list(a.needles_from or [])
    if a.cases:
        try:
            _, cases, _ = load_cases(a.cases)
            for case in cases:
                for spec in case.get("env_files", []) or []:
                    path = spec if isinstance(spec, str) else spec.get("path") if isinstance(spec, dict) else None
                    if not isinstance(path, str):
                        raise ValueError()
                    sources.append(os.path.expanduser(path))
        except (OSError, ValueError, FileRefused, AttributeError, TypeError):
            eprint("could not read the cases file or its env_files")
            return 2
    needles = []
    for p in dict.fromkeys(sources):
        try:
            found = set(bare_needles(os.path.expanduser(p)))
        except (OSError, UnicodeError):
            eprint("could not read a needles file")
            return 2
        print("needles file %s: %d needle(s)" % (p, len(found)))
        if not found:
            eprint("a needles file yielded no needles")
            return 2
        needles.extend(found)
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
        if HEX32.search(data.decode("utf-8", "replace")):
            print("FOUND a 32-hex string (an account id has this shape) in %s" % p)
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
    r.add_argument("--version", help="assert the selected release or candidate version")
    r.add_argument("--candidate-tarball", help="run only the reviewed local candidate archive")
    r.add_argument("--npx-cmd", dest="npx_cmd")
    r.add_argument("--record")
    r.add_argument("--pack-cmd", dest="pack_cmd")
    r.add_argument("--gh-cmd", dest="gh_cmd")
    r.add_argument("--cf-api", dest="cf_api", default=CF_API_DEFAULT)
    d = sub.add_parser("render")
    d.add_argument("--in", dest="inputs", nargs="+", required=True)
    d.add_argument("--out", required=True)
    s = sub.add_parser("scan")
    s.add_argument("--in", dest="inputs", nargs="+", required=True)
    s.add_argument("--needles-from", dest="needles_from", nargs="+")
    s.add_argument("--cases", help="read env_files from a cases file")
    a = ap.parse_args(argv)
    return {"run": cmd_run, "render": cmd_render, "scan": cmd_scan}[a.cmd](a)


if __name__ == "__main__":
    sys.exit(main())
