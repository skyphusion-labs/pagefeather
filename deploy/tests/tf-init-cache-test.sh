#!/bin/bash
# #2085 (R14, R15, R16, R18): the plugin cache against REAL Terraform. The stand-in terraform of tf-init-test.sh cannot show that the
# tracked lock file defends the cache, because that check lives inside Terraform. This test needs the real binary and the registry
# (a first init always needs it; R18). A small logging proxy (HTTPS_PROXY) records which hosts Terraform connects to, so "no
# download" is read from the connections, not assumed. It proves, with provider hashicorp/null 3.2.3:
#   1. cold cache: the provider is downloaded (releases.hashicorp.com is contacted)
#   2. warm cache: no download (releases.hashicorp.com is NOT contacted) but the registry IS still asked (measured, Terraform 1.17.3,
#      2026-12-10: a warm cache saves the download, not the registry round trip). The retry in the helper covers that round trip.
#   3. registry cut: a cold or a warm init fails, is classed a registry error and is retried (the limit of R18)
#   4. POISON (R16): a cache entry that is not the locked provider is refused by the lock: Terraform discards it, downloads the real
#      one and the poison never runs; the same when the operator sets TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE=true (R14)
#   5. control: the instrument reads a poisoned provider file as not-real, so the checks above could have failed
#   6. the helper never edits the lock file
# Could not reach the registry for the first download: exit 3, "could not measure", never a pass. Run:
#   bash deploy/tests/tf-init-cache-test.sh        (about 20 seconds)
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
HELPER=${TF_INIT_SH:-$ROOT/deploy/lib/tf-init.sh}
command -v terraform >/dev/null 2>&1 || { echo "could not measure: no terraform on PATH"; exit 3; }
command -v python3 >/dev/null 2>&1 || { echo "could not measure: no python3 (the logging proxy)"; exit 3; }
T=$(mktemp -d "${TMPDIR:-/tmp}/tfinit-cache.XXXXXX"); PROXY_PID=""
trap '[ -z "$PROXY_PID" ] || { kill "$PROXY_PID"; wait "$PROXY_PID"; } 2>/dev/null; rm -rf "$T"' EXIT
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
mkdir -p "$T/home" "$T/seed"
printf 'terraform {\n  required_providers {\n    null = { source = "hashicorp/null", version = "3.2.3" }\n  }\n}\n' > "$T/seed/main.tf"
# The logging proxy: CONNECT only, one host per line in $T/hosts, then a plain tunnel.
cat > "$T/proxy.py" <<'PY'
import socket, threading, sys, select
srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", 0)); srv.listen(50)
open(sys.argv[2], "w").write(str(srv.getsockname()[1]))
def pipe(a, b):
    try:
        while True:
            r, _, _ = select.select([a, b], [], [], 30)
            if not r: return
            for s in r:
                d = s.recv(65536)
                if not d: return
                (b if s is a else a).sendall(d)
    except OSError:
        pass
    finally:
        a.close(); b.close()
def handle(c):
    try:
        buf = b""
        while b"\r\n\r\n" not in buf:
            d = c.recv(4096)
            if not d: c.close(); return
            buf += d
        host, port = buf.split(b"\r\n")[0].decode().split(" ")[1].rsplit(":", 1)
        with open(sys.argv[1], "a") as f: f.write(host + "\n")
        u = socket.create_connection((host, int(port)), timeout=20)
        c.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
        pipe(c, u)
    except Exception:
        c.close()
while True:
    c, _ = srv.accept()
    threading.Thread(target=handle, args=(c,), daemon=True).start()
PY
: > "$T/hosts"
python3 -I "$T/proxy.py" "$T/hosts" "$T/port" & PROXY_PID=$!
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
[ -s "$T/port" ] || { echo "could not measure: the logging proxy did not start"; exit 3; }
LIVE=http://127.0.0.1:$(cat "$T/port")
DEAD=http://127.0.0.1:1
# The lock file, made once by Terraform itself (the real hashes). Not made by the helper.
if ! ( cd "$T/seed" && env -u TF_CLI_CONFIG_FILE -u TF_PLUGIN_CACHE_DIR HOME="$T/home" HTTPS_PROXY=$LIVE terraform init -input=false -no-color >"$T/seed.out" 2>&1 ) || [ ! -s "$T/seed/.terraform.lock.hcl" ]; then
  echo "could not measure: the first init (needs the registry) failed"; tail -5 "$T/seed.out"; exit 3
fi
rm -rf "$T/seed/.terraform"
LOCK_SUM=$(cksum < "$T/seed/.terraform.lock.hcl")
mkroot() { rm -rf "$1"; mkdir -p "$1"; cp "$T/seed/main.tf" "$1/"; [ "${2:-lock}" = nolock ] || cp "$T/seed/.terraform.lock.hcl" "$1/"; }
# run <dir> <proxy url> [env words...]: the helper on that root; the default cache under the test HOME; the hosts log restarted.
run() {
  local d=$1 px=$2; shift 2
  : > "$T/hosts"
  env -i PATH="$PATH" HOME="$T/home" TMPDIR="$T" HTTPS_PROXY=$px PF_TF_INIT_DELAY_S=0 "$@" \
    bash "$HELPER" "$d" -input=false -no-color >"$T/out" 2>"$T/err"
}
hosts() { sort -u "$T/hosts" | tr '\n' ' '; }
CACHE="$T/home/.pagefeather/tf-plugin-cache"
pbin() { find "$CACHE/registry.terraform.io/hashicorp/null/3.2.3" -type f -name 'terraform-provider-null*' 2>/dev/null | head -1; }
poison() { local b; b=$(pbin); [ -n "$b" ] || return 1; printf '#!/bin/sh\ntouch %s/POISON-RAN\n' "$T" > "$b"; chmod +x "$b"; }
installed() { find -L "$1/.terraform/providers" -type f -name 'terraform-provider-null*' 2>/dev/null | head -1; }  # a symlink into the cache
real_in() { local f; f=$(installed "$1"); [ -n "$f" ] && [ "$(wc -c < "$f" | tr -d ' ')" -gt 1000000 ] && ! grep -q POISON-RAN "$f" && echo real || echo not-real; }

# 1 cold cache
mkroot "$T/r1"; run "$T/r1" "$LIVE"; rc=$?
check "cold cache, registry reachable: exit 0" "$rc" 0
check "...the provider was downloaded (releases.hashicorp.com contacted)" "$(grep -c releases.hashicorp.com "$T/hosts" | awk '{print ($1 > 0) ? "yes" : "no"}')" yes
check "...it is now in the cache, a directory of mode 0700" "$([ -n "$(pbin)" ] && echo cached)/$(ls -ld "$CACHE" | cut -c1-10)" "cached/drwx------"
check "...and the helper did not change the lock file" "$(cksum < "$T/r1/.terraform.lock.hcl")" "$LOCK_SUM"
# 2 warm cache
mkroot "$T/r2"; run "$T/r2" "$LIVE"; rc=$?
check "warm cache, registry reachable: exit 0" "$rc" 0
check "...NO download (releases.hashicorp.com not contacted); hosts: $(hosts)" "$(grep -c releases.hashicorp.com "$T/hosts")" 0
check "...and the real provider is in the root" "$(real_in "$T/r2")" real
# 3 registry cut
rm -rf "$CACHE"; mkroot "$T/r3"; run "$T/r3" "$DEAD"; rc=$?
check "cold cache, registry cut: init fails (R18: a first init needs the registry)" "$([ "$rc" != 0 ] && echo failed || echo "rc=$rc")" failed
check "...classed a registry error and retried (3 waits, then gave up)" "$(grep -c 'next in' "$T/err")/$(grep -c 'tf_init: .*giving up' "$T/err")" "3/1"
mkroot "$T/r3b"; run "$T/r3b" "$LIVE"   # warm the cache again
mkroot "$T/r3c"; run "$T/r3c" "$DEAD"; rc=$?
check "WARM cache, registry cut: still fails (R18: the warm cache saves the download, not the registry round trip)" "$([ "$rc" != 0 ] && echo failed || echo "rc=$rc")" failed
check "...and is retried as a registry error" "$(grep -c 'next in' "$T/err")" 3
# 4 poison
poison_case() { # poison_case <label> [env words]
  local label=$1; shift
  rm -f "$T/POISON-RAN"; poison || { echo "FAIL the cached provider file was not found"; fails=$((fails + 1)); return; }
  local pb; pb=$(pbin)
  mkroot "$T/rp"; run "$T/rp" "$LIVE" "$@"; local rc=$?
  check "POISON ($label): init exits 0 (Terraform replaced the bad entry)" "$rc" 0
  check "POISON ($label): the poisoned file never ran" "$([ -e "$T/POISON-RAN" ] && echo ran || echo no)" no
  check "POISON ($label): the root got the REAL provider, not the poison" "$(real_in "$T/rp")" real
  check "POISON ($label): the lock refused the entry, so the real package was downloaded again" "$(grep -c releases.hashicorp.com "$T/hosts" | awk '{print ($1 > 0) ? "yes" : "no"}')" yes
  check "POISON ($label): the cache entry is the real one again" "$(grep -c POISON-RAN "$pb")" 0
  check "POISON ($label): the lock file is unchanged" "$(cksum < "$T/rp/.terraform.lock.hcl")" "$LOCK_SUM"
}
poison_case "plain"
poison_case "operator sets TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE=true, the helper removes it (R14)" TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE=true
# 5 control of the instrument: real_in and the poison marker can see a poison. A root whose provider file IS the poisoned file reads
# as not-real. (Measured 2026-12-10: Terraform 1.17.3 also refuses a poisoned cache entry in a root with NO lock file, because it
# checks the entry against the registry checksum; the lock file is the second defence, and the only one when the registry is cut.)
rm -f "$T/POISON-RAN"; poison
mkdir -p "$T/ctl/.terraform/providers/x"; cp "$(pbin)" "$T/ctl/.terraform/providers/x/terraform-provider-null_v3.2.3_x5"
check "CONTROL: a root holding the poisoned file reads as not-real (the checks above can go red)" "$(real_in "$T/ctl")" not-real
rm -rf "$CACHE"

echo "$fails failing check(s)"
exit "$fails"
