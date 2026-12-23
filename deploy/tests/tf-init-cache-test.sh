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
#   7. #4123 a provider zip download that breaks once is retried and the init passes; one that always breaks fails, and
#      the printed diagnostic names the cause and shows no environment value
# Exit 0: every check passed. Exit 1: a check failed. An init that must pass and fails prints a bounded diagnostic.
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
# diag <file>: the last 30 lines of an init output, 300 characters each. It is SAFE ONLY for the output of a child that ran
# under `env -i`: that child never holds a value of the job. A check below holds that for every run in this file (#4126).
# As a second layer it replaces each value of this shell's environment, and each test path, by its name. That layer does
# not cover: (1) a value shorter than 6 characters; (2) a value of more than one line; (3) an encoded form of a value
# (URL encoding, base64, user info in a URL); (4) a value that Terraform wraps over two lines at the box edge.
# An explicit assignment after env -i can still pass a job value to the child.
diag() {
  echo "--- diagnostic (${1##*/}, last 30 lines) ---"
  PF_DIAG_T="$T" python3 -I -c '
import os, sys
values = sorted(((v, k) for k, v in os.environ.items() if len(v) >= 6), key=lambda p: -len(p[0]))
for line in open(sys.argv[1], errors="replace").read().splitlines()[-30:]:
    for v, k in values:
        line = line.replace(v, "<" + k + ">")
    print("  " + line[:300])
' "$1"
  echo "--- end of diagnostic ---"
}
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
# env_i <file> (#4126): the lines that run terraform or the helper, and the numbers of those that are not under `env -i`.
# Text only. A single &, quoted env -i in an assignment, or a command built from variables can fool it.
env_i() {
  python3 -I - "$1" <<'PY'
import re, sys
runs, bare, text, first = 0, [], "", 0
for number, line in enumerate(open(sys.argv[1]).read().split("\n"), 1):
    if line.lstrip().startswith("#"):
        continue
    first = first or number
    if line.endswith("\\"):
        text += line[:-1] + " "
        continue
    for command in re.split(r"&&|\|\||;|\|", text + line):
        run = re.search(r"\bterraform[ \t]+(?:-[^ \t]+[ \t]+)*init\b|\btf-init\.sh\b|\$\{?HELPER\b", command)
        # Ignore the plain helper definition only. An assignment can prefix a run (#4268).
        if run and not re.fullmatch(r"HELPER=[\w./${}:-]*", command.strip()):
            runs += 1
            if not re.search(r"\benv -i\b", command[:run.start()]):
                bare.append(str(first))
    text, first = "", 0
print("%s bare=%s" % ("runs" if runs >= 2 else "too-few-runs", ",".join(bare)))
PY
}
check "every terraform and helper run in this file is under env -i (#4126)" "$(env_i "$HERE/tf-init-cache-test.sh")" "runs bare="
tfw=terraform hw='$'HELPER  # split, so the check does not count this line
printf 'env -i A=1 %s init\n( cd x && %s init )\nenv -i A=1 true; bash "%s" d\nenv HOME=/x \\\n  bash "%s" d\n' "$tfw" "$tfw" "$hw" "$hw" > "$T/planted.sh"
printf '%s -chdir=x init\nbash "$HERE/../lib/%s" d\n' "$tfw" tf-init'.sh' >> "$T/planted.sh"
printf 'HELPER=/x bash "%s" d\n' "$hw" >> "$T/planted.sh"
check "...and that check reports planted runs that are not" "$(env_i "$T/planted.sh")" "runs bare=2,3,4,6,7,8"
mkdir -p "$T/home" "$T/seed"
printf 'terraform {\n  required_providers {\n    null = { source = "hashicorp/null", version = "3.2.3" }\n  }\n}\n' > "$T/seed/main.tf"
# The logging proxy: CONNECT only, one host per line in $T/hosts, then a plain tunnel.
cat > "$T/proxy.py" <<'PY'
import os, socket, threading, sys, select
srv = socket.socket(); srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(("127.0.0.1", 0)); srv.listen(50)
open(sys.argv[2], "w").write(str(srv.getsockname()[1]))
def pipe(a, b, broken):
    try:
        while True:
            r, _, _ = select.select([a, b], [], [], 30)
            if not r: return
            for s in r:
                d = s.recv(65536)
                if not d: return
                if broken and s is b: return  # closed at the first server byte: the client gets no answer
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
        # sys.argv[3] holds the releases.hashicorp.com connection to break: a number (counted since the log restarted) or "all".
        which = open(sys.argv[3]).read().strip() if os.path.exists(sys.argv[3]) else ""
        nth = str(open(sys.argv[1]).read().split().count("releases.hashicorp.com"))
        broken = host == "releases.hashicorp.com" and which in (nth, "all")
        u = socket.create_connection((host, int(port)), timeout=20)
        c.sendall(b"HTTP/1.1 200 Connection established\r\n\r\n")
        pipe(c, u, broken)
    except Exception:
        c.close()
while True:
    c, _ = srv.accept()
    threading.Thread(target=handle, args=(c,), daemon=True).start()
PY
: > "$T/hosts"
python3 -I "$T/proxy.py" "$T/hosts" "$T/port" "$T/break" & PROXY_PID=$!
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
[ -s "$T/port" ] || { echo "could not measure: the logging proxy did not start"; exit 3; }
LIVE=http://127.0.0.1:$(cat "$T/port")
DEAD=http://127.0.0.1:1
# The lock file, made once by Terraform itself (the real hashes). Not made by the helper.
if ! ( cd "$T/seed" && env -i PATH="$PATH" HOME="$T/home" TMPDIR="$T" HTTPS_PROXY=$LIVE terraform init -input=false -no-color >"$T/seed.out" 2>&1 ) || [ ! -s "$T/seed/.terraform.lock.hcl" ]; then
  echo "could not measure: the first init (needs the registry) failed"; diag "$T/seed.out"; exit 3
fi
rm -rf "$T/seed/.terraform"
LOCK_SUM=$(cksum < "$T/seed/.terraform.lock.hcl")
mkroot() { rm -rf "$1"; mkdir -p "$1"; cp "$T/seed/main.tf" "$1/"; [ "${2:-lock}" = nolock ] || cp "$T/seed/.terraform.lock.hcl" "$1/"; }
# run <dir> <proxy url> [env words...]: the helper on that root; the default cache under the test HOME; the hosts log restarted.
# A retry waits 2, 4 and 6 s, so one short network fault does not use all the tries.
run() {
  local d=$1 px=$2; shift 2
  : > "$T/hosts"
  env -i PATH="$PATH" HOME="$T/home" TMPDIR="$T" HTTPS_PROXY=$px PF_TF_INIT_DELAY_S=2 "$@" \
    bash "$HELPER" "$d" -input=false -no-color >"$T/out" 2>"$T/err"
}
# passes <label> <status>: an init that must pass. A failure shows why, before the next run overwrites the output.
passes() { check "$1" "$2" 0; [ "$2" = 0 ] || diag "$T/err"; }
hosts() { sort -u "$T/hosts" | tr '\n' ' '; }
CACHE="$T/home/.pagefeather/tf-plugin-cache"
pbin() { find "$CACHE/registry.terraform.io/hashicorp/null/3.2.3" -type f -name 'terraform-provider-null*' 2>/dev/null | head -1; }
poison() { local b; b=$(pbin); [ -n "$b" ] || return 1; printf '#!/bin/sh\ntouch %s/POISON-RAN\n' "$T" > "$b"; chmod +x "$b"; }
installed() { find -L "$1/.terraform/providers" -type f -name 'terraform-provider-null*' 2>/dev/null | head -1; }  # a symlink into the cache
real_in() { local f; f=$(installed "$1"); [ -n "$f" ] && [ "$(wc -c < "$f" | tr -d ' ')" -gt 1000000 ] && ! grep -q POISON-RAN "$f" && echo real || echo not-real; }

# 1 cold cache
mkroot "$T/r1"; run "$T/r1" "$LIVE"; rc=$?
passes "cold cache, registry reachable: exit 0" "$rc"
check "...the provider was downloaded (releases.hashicorp.com contacted)" "$(grep -c releases.hashicorp.com "$T/hosts" | awk '{print ($1 > 0) ? "yes" : "no"}')" yes
check "...it is now in the cache, a directory of mode 0700" "$([ -n "$(pbin)" ] && echo cached)/$(ls -ld "$CACHE" | cut -c1-10)" "cached/drwx------"
check "...and the helper did not change the lock file" "$(cksum < "$T/r1/.terraform.lock.hcl")" "$LOCK_SUM"
# 2 warm cache
mkroot "$T/r2"; run "$T/r2" "$LIVE"; rc=$?
passes "warm cache, registry reachable: exit 0" "$rc"
check "...NO download (releases.hashicorp.com not contacted); hosts: $(hosts)" "$(grep -c releases.hashicorp.com "$T/hosts")" 0
check "...and the real provider is in the root" "$(real_in "$T/r2")" real
# 3 registry cut
rm -rf "$CACHE"; mkroot "$T/r3"; run "$T/r3" "$DEAD" PF_TF_INIT_DELAY_S=0; rc=$?
check "cold cache, registry cut: init fails (R18: a first init needs the registry)" "$([ "$rc" != 0 ] && echo failed || echo "rc=$rc")" failed
check "...classed a registry error and retried (3 waits, then gave up)" "$(grep -c 'next in' "$T/err")/$(grep -c 'tf_init: .*giving up' "$T/err")" "3/1"
mkroot "$T/r3b"; run "$T/r3b" "$LIVE"; rc=$?
passes "the cache is warm again: exit 0" "$rc"
mkroot "$T/r3c"; run "$T/r3c" "$DEAD" PF_TF_INIT_DELAY_S=0; rc=$?
check "WARM cache, registry cut: still fails (R18: the warm cache saves the download, not the registry round trip)" "$([ "$rc" != 0 ] && echo failed || echo "rc=$rc")" failed
check "...and is retried as a registry error" "$(grep -c 'next in' "$T/err")" 3
# 4 poison
poison_case() { # poison_case <label> [env words]
  local label=$1; shift
  rm -f "$T/POISON-RAN"; poison || { echo "FAIL the cached provider file was not found"; fails=$((fails + 1)); return; }
  local pb; pb=$(pbin)
  mkroot "$T/rp"; run "$T/rp" "$LIVE" "$@"; local rc=$?
  passes "POISON ($label): init exits 0 (Terraform replaced the bad entry)" "$rc"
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
# 7 a broken provider download (#4123). Connection 1 to releases.hashicorp.com is the checksum list, connection 2 the zip.
rm -rf "$CACHE"; mkroot "$T/r7"; echo 2 > "$T/break"; run "$T/r7" "$LIVE"; rc=$?
passes "the provider zip download breaks once: exit 0" "$rc"
check "...after exactly one retry" "$(grep -c 'next in' "$T/err")" 1
rm -rf "$CACHE"; mkroot "$T/r7b"; echo all > "$T/break"; run "$T/r7b" "$LIVE" PF_TF_INIT_DELAY_S=0; rc=$?
rm -f "$T/break"
check "every download breaks: init fails" "$([ "$rc" != 0 ] && echo failed || echo "rc=$rc")" failed
said=$(diag "$T/err")
check "...the diagnostic names the download that failed" "$(grep -q releases.hashicorp.com <<<"$said" && echo named)" named
check "...and shows no test path or PATH value" "$(grep -cF -e "$T" -e "$PATH" <<<"$said")" 0
rm -rf "$CACHE"

echo "$fails failing check(s)"
[ "$fails" = 0 ] || exit 1
