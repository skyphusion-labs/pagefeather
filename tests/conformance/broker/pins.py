"""pins.py: the pinned-secret check (pagefeather #2760, epic #2758, ernst TM-CA1216 MUST 31).

Every conformance secret has a pin in reviewed repo code, `tests/conformance/round/secret_pins.json`: {NAME: [pin_hex, ...]}, at most 2 per name (current and next, for a rotation of that one secret; two different tokens never share a name).
pin = sha256("pf-conformance-pin-v1" NUL NAME NUL value), hex, over the exact bytes with no line end. It is never the bare sha256 of the value: for a Cloudflare token the bare hash IS its R2 secret key.
`load_secret(NAME)` is the ONE entry point that reads a secret from the environment: the process that uses the value calls it before its first network call. A secret that is absent, empty, or whose pin
is not in the file is refused with a fixed code and the NAME. The message never holds the value or a computed hash. Rotation: a PR that holds both pins, set the secret, a green run, then drop the old pin.

Helper: `python3 -I pins.py NAME < value` reads the value on stdin and prints only its pin (the input is the exact bytes; no line end is added or removed).
"""
import hashlib, hmac, json, os, re, sys

sys.path.append(os.path.dirname(os.path.abspath(__file__)))   # python3 -I keeps the script directory out of sys.path
from parallel import Refused  # noqa: E402

PIN_DOMAIN = b"pf-conformance-pin-v1"
MAX_PINS = 2
NAME_RE = re.compile(r"[A-Z][A-Z0-9_]{1,63}")
HEX_RE = re.compile(r"[0-9a-f]{64}")
PINS_FILE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "round", "secret_pins.json")
E_ABSENT, E_MISMATCH, E_NOPIN, E_BADFILE = "PIN_ABSENT", "PIN_MISMATCH", "PIN_NOT_DEFINED", "PIN_FILE_BAD"


def pin_of(name, value):
    """The pin of a value (bytes or str) under its NAME."""
    if not isinstance(name, str) or not NAME_RE.fullmatch(name):
        raise Refused("%s %r" % (E_BADFILE, str(name)[:32]))
    v = value if isinstance(value, bytes) else str(value).encode("utf-8")
    return hashlib.sha256(PIN_DOMAIN + b"\0" + name.encode() + b"\0" + v).hexdigest()


def read_pins(path=None):
    """The pin table, judged strictly: an object of NAME -> a list of 1 or 2 lowercase sha256 hex strings. Anything else is a bad file (fail closed, no cloud call)."""
    p = path or PINS_FILE
    try:
        with open(p, "rb") as fh:
            t = json.loads(fh.read().decode("utf-8"))
    except (OSError, ValueError):
        raise Refused("%s: the pin file cannot be read" % E_BADFILE)
    if not isinstance(t, dict):
        raise Refused("%s: the pin file is not an object" % E_BADFILE)
    for k, v in t.items():
        if not isinstance(k, str) or not NAME_RE.fullmatch(k) or not isinstance(v, list) or not 1 <= len(v) <= MAX_PINS \
                or any(not isinstance(h, str) or not HEX_RE.fullmatch(h) for h in v):
            raise Refused("%s: the entry for %s is not 1 or 2 sha256 hex pins" % (E_BADFILE, str(k)[:40]))
    return t


def check(name, value, table):
    """Raise Refused unless value (non-empty) matches one pin of name. The message is a code and the NAME."""
    if not isinstance(value, (str, bytes)) or not value:
        raise Refused("%s %s" % (E_ABSENT, name))
    pins = table.get(name)
    if not pins:
        raise Refused("%s %s" % (E_NOPIN, name))
    got = pin_of(name, value)
    if not any(hmac.compare_digest(got, p) for p in pins):
        raise Refused("%s %s" % (E_MISMATCH, name))
    return value


def load_secret(name, environ=None, pins_path=None):
    """THE entry point: the value of the secret NAME from the environment, after its pin is checked. Nothing else in the library reads a secret from the environment."""
    environ = os.environ if environ is None else environ
    return check(name, environ.get(name), read_pins(pins_path))


def load_secrets(names, environ=None, pins_path=None):
    """Every named secret, each checked; the first failure refuses the whole call (so no cloud call follows)."""
    table = read_pins(pins_path)
    environ = os.environ if environ is None else environ
    return {n: check(n, environ.get(n), table) for n in names}


if __name__ == "__main__":
    if len(sys.argv) != 2:
        print("usage: pins.py NAME < value", file=sys.stderr); sys.exit(2)
    try:
        print(pin_of(sys.argv[1], sys.stdin.buffer.read()))
    except Refused as ex:
        print("refused:", ex, file=sys.stderr); sys.exit(1)
