#!/usr/bin/env python3
"""Read the onboard contract file for `site add` KIND=a (#1721, R1). PARSED, never sourced.

    adopt_env.py <file>      print "HYPERDRIVE_ID <id>", then "SQL_MODE <v>", "PROVIDER <v>" and "PLACEMENT <v>" when the file has them
    adopt_env.py             no file: the id is HYPERDRIVE_ID in the environment

deploy/onboard writes the file (`--out`): HYPERDRIVE_ID=<32 hex>, SQL_MODE=<names>, PROVIDER=<name>, and for planetscale
PLACEMENT=<cloud:region> (psi1205, #1745: derived from the PlanetScale region), and for a database onboard MADE
(#1749) PS_ORG, PS_DATABASE and MADE_BY=onboard. It holds no
secret (the database login goes to Hyperdrive inside onboard and is on no disk). Rules, each a refusal (exit 2):
  - the file is a regular file (a symlink is refused), owned by the caller, with no group or other permission bits
    (mode 600 or stricter), and at most 4 KiB;
  - known keys only, one value per key, `KEY=value` with no quote, no space and no `export`: a line that is a shell
    command or a second assignment is an unknown key, so it is refused, and nothing is ever evaluated;
  - each value is checked at this line: the id is 32 hex, SQL_MODE is a list of allowed mode names, PROVIDER is in
    the fixed set (provider-caps.mjs, asked through site_settings.valid_setting), PLACEMENT is <aws|gcp|azure>:<region>
    (the shape render-conf.sh placement_check accepts), host or smart;
  - with both a file and HYPERDRIVE_ID in the environment, they must agree.
The values are printed one "KEY value" per line for the caller to read; they have all been checked, so none holds a
space or a newline."""
import os
import re
import stat
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from site_settings import valid_setting  # noqa: E402

KEYS = ("HYPERDRIVE_ID", "SQL_MODE", "PROVIDER", "PLACEMENT", "PS_ORG", "PS_DATABASE", "MADE_BY", "AZ_DATABASE", "AZ_USER")
ID_RE = re.compile(r"[0-9a-f]{32}")
PS_NAME_RE = re.compile(r"[a-z0-9][a-z0-9_-]{0,62}")
AZ_NAME_RE = re.compile(r"[a-z][a-z0-9]{2,31}")
PLACEMENT_RE = re.compile(r"(?:(?:aws|gcp|azure):[a-z0-9-]{2,40}|host|smart)")


def fail(msg):
    print("adopt: %s" % msg, file=sys.stderr)
    sys.exit(2)


def parse(path):
    # Open FIRST (no symlink followed, no block on a FIFO), then judge the DESCRIPTOR: the file judged is the file read,
    # whatever the path is changed to between two calls.
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        fail("the onboard file %s cannot be read (a symlink is refused)" % path)
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            fail("%s is not a regular file (a symlink or another kind of file is refused)" % path)
        if st.st_uid != os.geteuid():
            fail("%s is not owned by the caller; refused" % path)
        if st.st_mode & 0o077:
            fail("%s has group or other permission bits (mode %o); it must be 600 or stricter" % (path, stat.S_IMODE(st.st_mode)))
        if st.st_size > 4096:
            fail("%s is larger than 4 KiB; refused" % path)
        raw = os.read(fd, 4097)
    except OSError:
        fail("the onboard file %s cannot be read" % path)
    finally:
        os.close(fd)
    try:
        text = raw.decode("ascii")
    except UnicodeDecodeError:
        fail("%s is not plain ASCII" % path)
    out = {}
    for line in text.split("\n"):
        if line == "":
            continue
        m = re.fullmatch(r"([A-Z_]+)=([A-Za-z0-9_,:-]*)", line)
        if not m or m.group(1) not in KEYS:
            fail("%s has a line that is not KEY=value for a known key (%s); refused" % (path, " ".join(KEYS)))
        if ":" in m.group(2) and m.group(1) != "PLACEMENT":
            fail("%s has a line that is not KEY=value for a known key (%s); refused" % (path, " ".join(KEYS)))
        if m.group(1) in out:
            fail("%s names %s more than once; refused" % (path, m.group(1)))
        out[m.group(1)] = m.group(2)
    return out


def main(argv):
    path = argv[1] if len(argv) > 1 else ""
    rec = parse(path) if path else {}
    env_id = os.environ.get("HYPERDRIVE_ID", "")
    if "HYPERDRIVE_ID" in rec and env_id and rec["HYPERDRIVE_ID"] != env_id:
        fail("HYPERDRIVE_ID in the environment and in %s are not the same config; refused" % path)
    hid = rec.get("HYPERDRIVE_ID") or env_id
    if not ID_RE.fullmatch(hid or ""):
        fail("HYPERDRIVE_ID must be a 32-hex Hyperdrive config id (from deploy/onboard)")
    if "SQL_MODE" in rec and rec["SQL_MODE"] != "" and not valid_setting("HYPERDRIVE_SQL_MODE", rec["SQL_MODE"]):
        fail("SQL_MODE is not a list of allowed sql_mode names; refused")
    if "PROVIDER" in rec and not valid_setting("HYPERDRIVE_PROVIDER", rec["PROVIDER"]):
        fail("PROVIDER is not in the fixed set; refused")
    if "PLACEMENT" in rec and not PLACEMENT_RE.fullmatch(rec["PLACEMENT"]):
        fail("PLACEMENT is not <aws|gcp|azure>:<region>, host or smart; refused")
    # #1749: the PlanetScale record (the organization and database onboard made): all three or none, each checked here.
    # #2305: the Azure record (the database and user onboard made): AZ_DATABASE, AZ_USER and MADE_BY, or none; never both families.
    az = [k for k in ("AZ_DATABASE", "AZ_USER") if k in rec]
    if az and any(k in rec for k in ("PS_ORG", "PS_DATABASE")):
        fail("the PlanetScale keys and the Azure keys cannot both be set; refused")
    if az and (len(az) != 2 or "MADE_BY" not in rec):
        fail("AZ_DATABASE, AZ_USER and MADE_BY go together; refused")
    if az and (not AZ_NAME_RE.fullmatch(rec["AZ_DATABASE"]) or not AZ_NAME_RE.fullmatch(rec["AZ_USER"]) or rec["MADE_BY"] != "onboard"):
        fail("AZ_DATABASE and AZ_USER must be ^[a-z][a-z0-9]{2,31}$ and MADE_BY must be onboard; refused")
    ps = [k for k in ("PS_ORG", "PS_DATABASE", "MADE_BY") if k in rec] if not az else []
    if ps and len(ps) != 3:
        fail("PS_ORG, PS_DATABASE and MADE_BY go together; refused")
    if ps and (not PS_NAME_RE.fullmatch(rec["PS_ORG"]) or not PS_NAME_RE.fullmatch(rec["PS_DATABASE"]) or rec["MADE_BY"] != "onboard"):
        fail("PS_ORG and PS_DATABASE must be plain names and MADE_BY must be onboard; refused")
    print("HYPERDRIVE_ID %s" % hid)
    for k in ("SQL_MODE", "PROVIDER", "PLACEMENT", "PS_ORG", "PS_DATABASE", "AZ_DATABASE", "AZ_USER", "MADE_BY"):
        if k in rec:
            print("%s %s" % (k, rec[k]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
