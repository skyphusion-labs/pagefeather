import json
import pathlib
import secrets
import ssl
import sys
import time
import urllib.error
import urllib.request

url = sys.argv[1].rstrip("/")
logs = pathlib.Path(sys.argv[2])
def fetch(path):
    start = time.monotonic()
    try:
        r = urllib.request.urlopen(url + path, timeout=15, context=ssl.create_default_context())
    except urllib.error.HTTPError as err:
        r = err
    with r:
        data = r.read(8192).decode("utf-8", errors="replace")
        return r.status, r.headers.get("Cache-Control", ""), data, round(time.monotonic() - start, 3)

expected = {"build": "29856dd9", "php": "8.3.36", "sapi": "cli-server",
            "sqlite": 323, "lazy_opcache": True, "mysql": 323}
deadline = time.monotonic() + 180
valid = 0
last = None
with logs.open("a") as log:
    while time.monotonic() < deadline:
        key = secrets.token_hex(12)
        try:
            status, cache, body, elapsed = fetch("/?probe=" + key)
            rec = (status, cache, body)
            if rec != last or status == 200:
                print(json.dumps({"status":status, "cache_control":cache, "body":body[:450], "seconds":elapsed}), file=log, flush=True)
                last = rec
            if status == 200:
                value = json.loads(body)
                if value == dict(expected, probe=key) and "no-store" in cache:
                    valid += 1
                    if valid == 3:
                        if fetch("/?probe=invalid")[0] != 400:
                            raise SystemExit("Negative control failed")
                        print("Validated three unique uncached responses and the HTTP 400 control.")
                        break
        except (OSError, ValueError) as error:
            print(json.dumps({"error": str(error)}), file=log, flush=True)
        time.sleep(3)
    else:
        print("Expected engine and database response did not arrive.", file=sys.stderr)
        raise SystemExit(1)
