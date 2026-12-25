#!/bin/bash
# Test of #2071: every CI and box path that reaches HashiCorp survives a flaky network and still verifies what it gets.
#   bash tests/ci/hashicorp-retry-test.sh
# 1. Static: each Terraform zip curl carries the retry flags and is followed by its sha256sum -c; the registry knobs are
#    in the env of the two parts that run terraform init; the cache key and tf-warm-cache.sh name the same locks.
# 2. Behavior, on the SHIPPED step: the run script of the "Install Terraform" step is read out of ci.yml and run against a
#    local server (only the host and, for the positive case, the pinned sha256 are swapped). The server fails the first
#    two requests with 503:
#      A. then serves a zip: the step succeeds after 3 attempts and unzips it.
#      B. then serves a zip whose sha256 is NOT the pinned one: the step still retries (3 attempts), then refuses, and unzips nothing.
#      C. never serves: curl stops after 6 attempts (1 + --retry 5) and the step fails, so the retry is bounded.
#    And the zip cache of #2635 (ernst TM-CT1216-13), the same script with the zip already in RUNNER_TEMP, as a cache hit leaves it:
#      D. a hit with the right sha256: no request is made, the step succeeds and unzips it.
#      E. a hit with the WRONG sha256: no request is made, the step fails with the mismatch and unzips nothing (the check runs on a hit).
# Runs on ubuntu (CI) and macOS (a shim stands in for sha256sum). About 20 s: the cases run in parallel.
set -u
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd); CI_YML="$ROOT/.github/workflows/ci.yml"
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/hcretry.XXXXXX"); trap 'kill $(jobs -p) 2>/dev/null; rm -rf "$T"' EXIT
FLAGS="--retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 20 --max-time 120"

# 1. static
for f in .github/workflows/ci.yml tests/plugins/pc1202-s2/pc1202-s2-prep.sh tests/conformance/box-job.sh; do
  total=$(grep -c 'releases.hashicorp.com/terraform' "$ROOT/$f")
  good=$(grep 'releases.hashicorp.com/terraform' "$ROOT/$f" | grep -c -e "$FLAGS")
  check "$f: every Terraform zip curl ($total) has the retry flags" "$good" "$total"
  check "$f: every Terraform zip curl is followed by a sha256sum -c" "$(grep -A2 'releases.hashicorp.com/terraform' "$ROOT/$f" | grep -c 'sha256sum -c')" "$total"
done
check "ci.yml has 15 Terraform zip curls (one per part)" "$(grep -c 'releases.hashicorp.com/terraform' "$CI_YML")" 15
check "the HashiCorp apt key curl has the retry flags" "$(grep 'apt.releases.hashicorp.com/gpg' "$ROOT/tools/box/jobs/fr1208-proof/prep.sh" | grep -c -e "$FLAGS")" 1
check "no curl to releases.hashicorp.com anywhere else in the repo (sh, yml, py, md excluded)" \
  "$(git -C "$ROOT" grep -lI 'releases.hashicorp.com/terraform' -- ':!*.md' ':!tests/ci/hashicorp-retry-test.sh' ':!tests/ci/ci_split.py' | sort | tr '\n' ' ')" \
  ".github/workflows/ci.yml tests/conformance/box-job.sh tests/plugins/pc1202-s2/pc1202-s2-prep.sh "
python3 -I - "$CI_YML" "$ROOT/deploy/tests/tf-warm-cache.sh" > "$T/static.out" <<'PY'
import re, sys
ci = open(sys.argv[1]).read(); warm = open(sys.argv[2]).read()
def job(name):
    m = re.search(r"^  %s:\n(.*?)(?=^  [A-Za-z0-9_-]+:\n)" % name, ci, re.S | re.M)
    return m.group(1)
for j in ("ci-rest-a", "ci-rest-a2", "ci-rest-a3", "ci-rest-a4", "ci-rest-a5", "ci-rest-a6", "ci-rest-b", "ci-rest-b2"):
    b = job(j)
    for k, v in (("TF_REGISTRY_CLIENT_TIMEOUT", '"60"'), ("TF_REGISTRY_DISCOVERY_RETRY", '"6"'), ("TF_PROVIDER_DOWNLOAD_RETRY", '"6"')):
        print("%s sets %s=%s: %s" % (j, k, v, "yes" if re.search(r"^      %s: %s$" % (k, v), b, re.M) else "no"))
for j in ("ci-rest-b", "ci-rest-b2"):
    b = job(j)
    print("%s sets TF_CLI_CONFIG_FILE and warms the cached path: %s" % (j, "yes" if "TF_CLI_CONFIG_FILE: /home/runner/tf-mirror.tfrc" in b and "path: ~/.terraform.d/plugin-cache" in b and "run: deploy/tests/tf-warm-cache.sh ~/.terraform.d/plugin-cache" in b else "no"))
    # the provider cache is the second actions/cache step; the first is the Terraform zip (#2635)
    prov = b.index("actions/cache@", b.index("actions/cache@") + 1)
    print("%s warms after the cache restore and before its first terraform test: %s" % (j, "yes" if prov < b.index("deploy/tests/tf-warm-cache.sh") < b.index("terraform", b.index("deploy/tests/tf-warm-cache.sh") + 60) else "no"))
    key = re.search(r"hashFiles\(([^)]*)\)", b).group(1)
    locks = sorted(re.findall(r"'([^']+)'", key))
    roots = re.search(r'^ROOTS="([^"]+)"', warm, re.M).group(1).split()
    print("%s: the cache key hashes exactly the locks of the warmed roots: %s" % (j, "yes" if locks == sorted(r + "/.terraform.lock.hcl" for r in roots) else "no (%s vs %s)" % (locks, roots)))
PY
while IFS= read -r l; do check "${l%: *}" "${l##*: }" yes; done < "$T/static.out"
[ "$(wc -l < "$T/static.out" | tr -d ' ')" = 30 ] || check "the static probe printed its 30 lines" bad ok

# The first CI run failed because the mirror rc sat in ~/.terraform.d, which terraform loads by itself (every *.tfrc there), so the
# warm step's registry path used the mirror too. The warm script now refuses such a path.
mkdir -p "$T/fakehome/.terraform.d"
mkdir -p "$T/stub"; printf '#!/bin/sh\nexit 1\n' > "$T/stub/terraform"; chmod +x "$T/stub/terraform"
(WARM_TRIES=1 TF_CLI_CONFIG_FILE="$T/fakehome/.terraform.d/m.tfrc" PATH="$T/stub:$PATH" bash "$ROOT/deploy/tests/tf-warm-cache.sh" "$T/mirror" >/dev/null 2>&1); rc=$?
check "tf-warm-cache.sh refuses a mirror rc under .terraform.d (exit 2) even with terraform on PATH" "$rc" 2

# 2. behavior of the shipped step
python3 -I - "$CI_YML" "$T/step.sh" <<'PY'
import re, sys
lines = open(sys.argv[1]).read().split("\n")
out = []
for i, l in enumerate(lines):
    if l.strip() == "- name: Install Terraform 1.17.1 (checksum-verified)":
        j = next(k for k in range(i, i + 20) if lines[k].strip() == "run: |")
        body = []
        for l2 in lines[j + 1:]:
            if l2.strip() and not l2.startswith(" " * 10):
                break
            body.append(l2[10:])
        out.append("\n".join(body).rstrip() + "\n")
assert len(out) == 15, len(out)
assert len(set(out)) == 1, "the thirteen install steps differ"
open(sys.argv[2], "w").write(out[0])
print("13 install steps read from ci.yml, byte-identical")
PY
check "the thirteen install steps are one script" "$?" 0
grep -q 'sha256sum -c' "$T/step.sh"; check "the shipped step verifies the sha256" "$?" 0
printf 'not a real zip, only bytes\n' > "$T/good.zip"
printf 'bytes the pinned sha256 does not match\n' > "$T/bad.zip"
sum() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
GOODSHA=$(sum "$T/good.zip")
PINNED=$(grep -oE '[0-9a-f]{64}' "$T/step.sh" | head -1)
mkdir -p "$T/shim"
printf '#!/bin/sh\necho "$@" >> "$SHIMLOG"\nexit 0\n' > "$T/shim/sudo"
printf '#!/bin/sh\necho "terraform shim"\n' > "$T/shim/terraform"
command -v sha256sum >/dev/null 2>&1 || printf '#!/bin/sh\nexec shasum -a 256 "$@"\n' > "$T/shim/sha256sum"
chmod +x "$T/shim"/*
cat > "$T/server.py" <<'PY'
import http.server, sys
port_file, count_file, fail_n, zipf = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
n = [0]
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        n[0] += 1
        open(count_file, "w").write(str(n[0]))
        if n[0] <= fail_n:
            self.send_response(503); self.send_header("Content-Length", "0"); self.end_headers(); return
        data = open(zipf, "rb").read()
        self.send_response(200); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
    def log_message(self, *a): pass
s = http.server.HTTPServer(("127.0.0.1", 0), H)
open(port_file, "w").write(str(s.server_address[1]))
s.serve_forever()
PY
run_case() { # name fail_n zip sha
  local d="$T/$1"; mkdir -p "$d/tmp"
  python3 -I "$T/server.py" "$d/port" "$d/count" "$2" "$3" & local sp=$!
  for _ in $(seq 1 50); do [ -s "$d/port" ] && break; sleep 0.1; done
  sed -e "s#https://releases.hashicorp.com#http://127.0.0.1:$(cat "$d/port")#" -e "s#$PINNED#$4#" "$T/step.sh" > "$d/run.sh"
  echo 0 > "$d/count"; : > "$d/shim.log"
  (cd "$d" && PATH="$T/shim:$PATH" RUNNER_TEMP="$d/tmp" SHIMLOG="$d/shim.log" bash "$d/run.sh" > "$d/out" 2>&1; echo $? > "$d/rc")
  kill "$sp" 2>/dev/null
}
run_hit() { # name zip sha: the zip is already in RUNNER_TEMP, as a cache hit leaves it; the server counts any request
  local d="$T/$1"; mkdir -p "$d/tmp"
  python3 -I "$T/server.py" "$d/port" "$d/count" 0 "$T/good.zip" & local sp=$!
  for _ in $(seq 1 50); do [ -s "$d/port" ] && break; sleep 0.1; done
  cp "$2" "$d/tmp/terraform_1.17.1_linux_amd64.zip"
  sed -e "s#https://releases.hashicorp.com#http://127.0.0.1:$(cat "$d/port")#" -e "s#$PINNED#$3#" "$T/step.sh" > "$d/run.sh"
  echo 0 > "$d/count"; : > "$d/shim.log"
  (cd "$d" && PATH="$T/shim:$PATH" RUNNER_TEMP="$d/tmp" SHIMLOG="$d/shim.log" bash "$d/run.sh" > "$d/out" 2>&1; echo $? > "$d/rc")
  kill "$sp" 2>/dev/null
}
run_case A 2 "$T/good.zip" "$GOODSHA" &
run_case B 2 "$T/bad.zip" "$PINNED" &
run_case C 999 "$T/good.zip" "$GOODSHA" &
run_hit D "$T/good.zip" "$GOODSHA" &
run_hit E "$T/bad.zip" "$PINNED" &
wait
check "A: two 503s then a zip: the step succeeds" "$(cat "$T/A/rc")" 0
check "A: the server saw 3 attempts" "$(cat "$T/A/count")" 3
check "A: the zip was unzipped (sudo unzip ran)" "$(grep -c '^unzip' "$T/A/shim.log" 2>/dev/null)" 1
check "B: two 503s then a zip with the wrong sha256: the step fails" "$(cat "$T/B/rc")" 1
check "B: it retried first (3 attempts)" "$(cat "$T/B/count")" 3
check "B: it named the mismatch" "$(grep -c 'sha256 mismatch; refusing to install it' "$T/B/out")" 1
check "B: nothing was unzipped" "$(grep -c '^unzip' "$T/B/shim.log" 2>/dev/null)" 0
check "C: a server that never serves: the step fails" "$([ "$(cat "$T/C/rc")" != 0 ] && echo failed)" failed
check "C: curl stopped after 6 attempts (1 + --retry 5), so the retry is bounded" "$(cat "$T/C/count")" 6
check "C: nothing was unzipped" "$(grep -c '^unzip' "$T/C/shim.log" 2>/dev/null)" 0
check "D: a cache hit with the right sha256: the step succeeds" "$(cat "$T/D/rc")" 0
check "D: no request reached the server (the download was skipped)" "$(cat "$T/D/count")" 0
check "D: it said where the zip came from" "$(grep -c 'zip: from the cache' "$T/D/out")" 1
check "D: the zip was unzipped" "$(grep -c '^unzip' "$T/D/shim.log" 2>/dev/null)" 1
check "E: a cache hit with the WRONG sha256: the step fails" "$(cat "$T/E/rc")" 1
check "E: no request reached the server (so the failure is the check on the hit, not a download)" "$(cat "$T/E/count")" 0
check "E: it named the mismatch and the cache" "$(grep -c 'sha256 mismatch; refusing to install it (zip from the cache' "$T/E/out")" 1
check "E: nothing was unzipped" "$(grep -c '^unzip' "$T/E/shim.log" 2>/dev/null)" 0
echo "$fails failing check(s)"
[ "$fails" = 0 ]
