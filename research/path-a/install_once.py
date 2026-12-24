"""Send one install POST to a freshly staged base. Never retry a lost reply."""
import argparse
import http.client
import json
import os
from pathlib import Path
import re
import stat
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from compare import ORIGIN, load_key

REASONS = {"no_reply", "invalid_envelope", "invalid_output", "upstream_status",
           "upstream_reported_installed", "already_installed", "install_refused",
           "unexpected_result", "password_not_set"}


def submit(host, token):
    conn = http.client.HTTPSConnection(host, timeout=180)
    try:
        conn.request("POST", "/_install", headers={"Authorization": "Bearer " + token})
        response = conn.getresponse()
        body = response.read(513)
        if len(body) > 512:
            return "unexpected_reply"
        report = json.loads(body)
        if (response.status == 200 and isinstance(report, dict) and set(report) == {"installed"}
                and report["installed"] is True):
            return "installed"
        if response.status == 502 and isinstance(report, dict) and report.get("installed") is False:
            reason = report.get("reason")
            if isinstance(reason, str) and reason in REASONS:
                return reason
    except (OSError, http.client.HTTPException):
        return "no_reply"
    except (ValueError, RecursionError):
        pass
    finally:
        conn.close()
    return "unexpected_reply"


def attempt(stage, origin, key):
    meta = stage.lstat()
    if not stat.S_ISDIR(meta.st_mode) or meta.st_mode & 0o077 or meta.st_uid != os.getuid():
        raise ValueError("expected owner-only stage")
    match = ORIGIN.fullmatch(origin)
    if not match or not re.fullmatch(r"pf-s4-[a-z0-9][a-z0-9-]{2,35}[a-z0-9]-base", match[1]):
        raise ValueError("expected base")
    if (stage / "setup-origin").read_text() != origin + "\n":
        raise ValueError("stage does not match")
    token = load_key(key)
    # Exclusive creation is the claim. Persist it before opening a connection.
    # Leave it in place on every outcome, including process death.
    with (stage / "setup.jsonl").open("x") as evidence:
        def record(code):
            evidence.write(json.dumps({"setup": code}) + "\n")
            evidence.flush()
            os.fsync(evidence.fileno())

        record("started")
        code = submit(origin.removeprefix("https://"), token)
        record(code)
    return code


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stage", type=Path)
    parser.add_argument("origin")
    parser.add_argument("--operator-key-file", type=Path, required=True)
    parser.add_argument("--run", action="store_true", required=True,
                        help="attempt the install once, after checking the empty database")
    args = parser.parse_args()
    try:
        result = attempt(args.stage, args.origin, args.operator_key_file)
    except FileExistsError:
        sys.exit("Setup already attempted. Verify the database independently.")
    except (ValueError, OSError):
        sys.exit("Setup unavailable or uncertain. Check the stage and database before proceeding.")
    print(json.dumps({"setup": result}))
    return int(result != "installed")


if __name__ == "__main__":
    sys.exit(main())
