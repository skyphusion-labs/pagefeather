#!/usr/bin/env python3
"""#1522: which state objects in the Terraform state bucket hold secrets. NAMES ONLY: it prints object keys, resource
names and output names, never a value. Needs CLOUDFLARE_ACCOUNT_ID and the bucket's own key in $TFSTATE_ENV
(AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY; tests/a/terraform/bootstrap.sh makes it). Read-only."""
import hashlib, json, os, subprocess, sys, re, urllib.parse
env = {}
for l in open(os.path.expanduser(os.environ.get('TFSTATE_ENV', '~/.wp-on-cf-tfstate.env'))):
    l = l.strip()
    if '=' in l and not l.startswith('#'):
        k, v = l.split('=', 1); env[k] = v.strip().strip('"').strip("'")
acct = os.environ['CLOUDFLARE_ACCOUNT_ID']
host = f"https://{acct}.r2.cloudflarestorage.com"
def die(msg):
    print("could not read:", msg, file=sys.stderr)
    sys.exit(2)
def s3(path, extra=()):
    # Judged on the HTTP status of every call: an AccessDenied, a wrong key or no network is "could not read", never an empty bucket.
    cfg = f'user = "{env["AWS_ACCESS_KEY_ID"]}:{env["AWS_SECRET_ACCESS_KEY"]}"\n'
    r = subprocess.run(["curl", "-q", "-sS", "--max-time", "60", "--proto", "=https", "-w", "\n%{http_code}", "--aws-sigv4", "aws:amz:auto:s3", "-K", "-", *extra, host + path],
                       input=cfg, capture_output=True, text=True)
    body, _, code = r.stdout.rpartition("\n")
    if r.returncode != 0 or code != "200":
        die(f"HTTP {code or '000'} (curl exit {r.returncode}) for {path.split('?')[0]}")
    return body
keys = []
tok = ""
while True:
    q = "/wp-on-cf-tfstate?list-type=2&max-keys=1000" + (("&continuation-token=" + urllib.parse.quote(tok, safe="")) if tok else "")
    x = s3(q)
    keys += re.findall(r"<Key>([^<]+)</Key>", x)
    m = re.search(r"<NextContinuationToken>([^<]+)</NextContinuationToken>", x)
    if not m: break
    tok = m.group(1)
print("objects:", len(keys))
sens = {"random_password", "cloudflare_api_token", "cloudflare_account_token", "tls_private_key"}
rows = []
for k in keys:
    if not k.endswith(".tfstate"): continue
    body = s3("/wp-on-cf-tfstate/" + urllib.parse.quote(k, safe="/"))
    try: d = json.loads(body)
    except Exception: rows.append((k, "unreadable")); continue
    found = {}
    for r in d.get("resources", []):
        if r.get("type") in sens:
            found.setdefault(r["type"] + "." + r["name"], 0); found[r["type"] + "." + r["name"]] += len(r.get("instances", []))
    outs = [n for n, o in (d.get("outputs") or {}).items() if o.get("sensitive")]
    rows.append((k, found, outs))
n_sens = 0
for r in rows:
    if r[1] == "unreadable": print(r[0], "UNREADABLE"); continue
    if r[1] or r[2]: n_sens += 1
print("state files:", len(rows), "holding secret-bearing resources or sensitive outputs:", n_sens)
shown = 0
for r in rows:
    if r[1] != "unreadable" and (r[1] or r[2]) and shown < 4:
        print(" ", r[0], dict(r[1]), "sensitive outputs:", r[2]); shown += 1
print("key prefixes:", sorted({k.split("/")[0] + "/" + (k.split("/")[1] if "/" in k else "") for k in keys})[:12])
if any(r[1] == "unreadable" for r in rows): sys.exit(3)
