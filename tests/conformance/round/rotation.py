#!/usr/bin/env python3
"""The lead-signed rotation input of COLLECT (pagefeather#3604). Stdlib only; `python3 -I`.

A round's baseline pins the id of every resident token of the job account. When the lead rotates a resident conformance token while a round is open, the live list no longer matches
the baseline (the old id is gone, the new one is `left`) and COLLECT holds the round at CF_NOT_CLEAN for good. This module reads the ONE input that releases it: two files in this
directory, committed to main through a reviewed PR,

    rotations/<run_id>.json       {"kind":"tokens","new_id":<32 hex>,"new_policies_sha256":<64 hex>,"old_id":<32 hex>,"run_id":<run_id>,"v":1}
    rotations/<run_id>.json.sig   an SSH signature (ssh-keygen -Y sign -n pf-conformance-rotation) of the exact bytes of the .json by a key in `rotation_signers`

and hands the broker the verified bytes as the plan input `rotation.json`. The accept rules about the live account (old id absent live, new id live under a resident name, the
kind) are applied by broker.apply_token_rotation, against the live list, each pass. Here: the file must be signed, whole, strict and for THIS run.
  ROTATION_UNSIGNED  no signature, a signature that does not verify, or a signer outside `rotation_signers`
  ROTATION_BAD       not strict JSON (a repeated key is refused) of exactly the six keys, a version that is not the integer 1, a wrong kind, a bad id, old equal to new, or over 1 KiB
  ROTATION_RUN       the run_id in the file is not the run being collected (or not a run id)
A refusal is never fatal to COLLECT: the caller logs the fixed code and runs as if no input existed (the round holds, as before). No refusal echoes a value.
"""
import json
import os
import re
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from kinds import Refused  # noqa: E402

NAMESPACE = "pf-conformance-rotation"
IDENTITY = "mackaye@skyphusion.org"
SIGNERS = os.path.join(HERE, "rotation_signers")
DIR = os.path.join(HERE, "rotations")
MAX_BYTES = 1024
RUN_ID_RE = re.compile(r"run[0-9a-f]{12}")
ID_RE = re.compile(r"[0-9a-f]{32}")
KEYS = frozenset(("v", "run_id", "kind", "old_id", "new_id", "new_policies_sha256"))
HASH_RE = re.compile(r"[0-9a-f]{64}")


def _verify(payload, sig, signers):
    """True only when ssh-keygen verifies `sig` over `payload` for IDENTITY in `signers` with NAMESPACE. Any other outcome (no ssh-keygen, no file, a bad signature) is False."""
    if not sig or not os.path.isfile(signers):
        return False
    with tempfile.TemporaryDirectory(prefix="pf-rot-") as d:
        sp = os.path.join(d, "sig")
        with open(sp, "wb") as f:
            f.write(sig)
        try:
            r = subprocess.run(["ssh-keygen", "-Y", "verify", "-f", signers, "-I", IDENTITY, "-n", NAMESPACE, "-s", sp], input=payload, capture_output=True,
                               env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "LC_ALL": "C"}, timeout=30)
        except (OSError, subprocess.SubprocessError):
            return False
    return r.returncode == 0


def _no_duplicates(pairs):
    d = {}
    for k, v in pairs:
        if k in d:
            raise ValueError("duplicate key")   # a repeated key is one the reader and a later reader could take differently
        d[k] = v
    return d


def open_rotation(run_id, payload, sig, signers=None):
    """The verified rotation as canonical JSON bytes (what the broker reads as rotation.json), or a Refused with a fixed code."""
    signers = signers or SIGNERS
    if not isinstance(payload, bytes) or len(payload) > MAX_BYTES:
        raise Refused("ROTATION_BAD", "the rotation input is not a small file")
    if not _verify(payload, sig, signers):   # BEFORE any field is read: an unsigned file is never parsed
        raise Refused("ROTATION_UNSIGNED", "the rotation input is not signed by the lead")
    try:
        r = json.loads(payload.decode("ascii"), parse_constant=lambda c: (_ for _ in ()).throw(ValueError(c)), object_pairs_hook=_no_duplicates)
    except (ValueError, UnicodeError):
        raise Refused("ROTATION_BAD", "the rotation input is not JSON") from None
    if (not isinstance(r, dict) or set(r) != KEYS or type(r["v"]) is not int or r["v"] != 1 or r["kind"] != "tokens" or not isinstance(r["new_policies_sha256"], str) or HASH_RE.fullmatch(r["new_policies_sha256"]) is None
            or any(not isinstance(r[k], str) or ID_RE.fullmatch(r[k]) is None for k in ("old_id", "new_id")) or r["old_id"] == r["new_id"]):
        raise Refused("ROTATION_BAD", "the rotation input is not exactly a tokens rotation of one old and one new id")
    if not isinstance(r["run_id"], str) or RUN_ID_RE.fullmatch(r["run_id"]) is None or r["run_id"] != run_id:
        raise Refused("ROTATION_RUN", "the rotation input is for another run")
    return json.dumps(r, sort_keys=True, separators=(",", ":")).encode("ascii")


def read_for_run(run_id, directory=None, signers=None):
    """(verified bytes or None, fixed code or None). No file for this run is (None, None). Never raises."""
    directory, signers = directory or DIR, signers or SIGNERS   # read at call time
    if not isinstance(run_id, str) or RUN_ID_RE.fullmatch(run_id) is None:
        return None, None
    p = os.path.join(directory, run_id + ".json")
    if not os.path.isfile(p):
        return None, None
    try:
        with open(p, "rb") as f:
            payload = f.read(MAX_BYTES + 1)
        try:
            with open(p + ".sig", "rb") as f:
                sig = f.read(4096)
        except OSError:
            sig = b""
        return open_rotation(run_id, payload, sig, signers), None
    except Refused as e:
        return None, e.code
    except OSError:
        return None, "ROTATION_BAD"


def policy_hash_of(listing, token_id):
    """The policies hash (the one the broker compares each pass) of token `token_id` in a Cloudflare list answer `listing`, or None."""
    sys.path.insert(0, os.path.join(os.path.dirname(HERE), "broker"))
    import broker
    try:
        for t in listing["result"]:
            if t.get("id") == token_id and isinstance(t.get("policies"), list):
                return broker.pol_hash(t["policies"])
    except (KeyError, TypeError, AttributeError):
        pass
    return None


if __name__ == "__main__":
    # python3 -I round/rotation.py hash <new token id> < the account token list answer: prints the new_policies_sha256 for the pair; exit 1 when the token is not in the list
    if len(sys.argv) == 3 and sys.argv[1] == "hash" and ID_RE.fullmatch(sys.argv[2]):
        try:
            h = policy_hash_of(json.load(sys.stdin), sys.argv[2])
        except ValueError:
            h = None
        if h:
            print(h)
            sys.exit(0)
        print("ROTATION_HASH_NOT_FOUND")
        sys.exit(1)
    print("usage: rotation.py hash <new token id> < token list answer")
    sys.exit(2)
