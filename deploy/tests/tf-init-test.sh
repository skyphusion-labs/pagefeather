#!/bin/bash
# Test of deploy/lib/tf-init.sh, the one place that runs `terraform init` for deploy/ (#2085). Offline: a stand-in terraform
# on PATH, driven by a plan of outcomes (one word per init call). No account, no registry, no secrets.
#   bash deploy/tests/tf-init-test.sh
# TF_INIT_SH=<copy of the helper> runs the same test against a mutant (deploy/tests/tf-init-mutations.sh does).
# What it pins, by requirement of ernst's threat model TM-IG1210-ERNST (#2122):
#   R2/R3  retry only a registry or network failure; a deny signature wins; anything else fails at once with its own status
#   R4     every attempt has the same argv; the helper adds no backend or upgrade flag (deploy/ -reconfigure, deploy/wfp none)
#   R11    bounded attempts and waits; a bad override is refused, never obeyed
#   R12-14 the plugin cache: under HOME, 0700, a symlink or a writable path refused (also the operator's), no HOME no cache,
#          set for the child only, the lock-break variable removed
#   R19    the capture file is 0600 and gone on every path; Terraform's stderr appears once; no env, no set -x in the helper
#   R20    init only
# Needs bash, python3 (none for the helper itself). Exits 0 only when every check holds.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
HELPER=${TF_INIT_SH:-$ROOT/deploy/lib/tf-init.sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/tfinit.XXXXXX"); trap 'rm -rf "$T"' EXIT
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
mkdir -p "$T/bin" "$T/e" "$T/root" "$T/home" "$T/tmp"
ESC=$(printf '\033')

# The stand-in terraform. FAKE_PLAN is one word per init call (the last word repeats): "ok" succeeds, any other word prints
# $T/e/<word> on stderr and exits FAKE_RC (default 1). Every init is logged: argv, the cache variable, the lock-break variable,
# TF_CLI_CONFIG_FILE, the directory. A command that is not init is logged and fails with 9.
cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
if [ "$1" != init ]; then echo "NOT-INIT $*" >> "$FAKE_LOG"; exit 9; fi
n=$(grep -c '^init' "$FAKE_LOG" 2>/dev/null); n=$((n + 1))
printf '%s|cache=%s|break=%s|cli=%s|cwd=%s\n' "$*" "${TF_PLUGIN_CACHE_DIR-UNSET}" "${TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE-UNSET}" "${TF_CLI_CONFIG_FILE-UNSET}" "$(pwd)" >> "$FAKE_LOG"
[ -z "${FAKE_TOUCH-}" ] || echo "# attempt $n" >> "$FAKE_TOUCH"
[ -z "${FAKE_SLEEP-}" ] || /bin/sleep "$FAKE_SLEEP"
w=$(printf '%s\n' "$FAKE_PLAN" | awk -v n="$n" '{ print (n <= NF) ? $n : $NF }')
[ "$w" = ok ] && exit 0
cat "$FAKE_ERRDIR/$w" >&2
exit "${FAKE_RC:-1}"
SH
chmod +x "$T/bin/terraform"
# A stand-in timeout (#3140): logs its limit, fails with 124 (the real status of a try that hit the limit) for the first
# FAKE_TIMEOUT_FAILS calls without running the command, else runs the command like the real one.
cat > "$T/bin/timeout" <<'SH'
#!/bin/sh
[ -z "${FAKE_TLOG-}" ] || echo "$1" >> "$FAKE_TLOG"
if [ "${FAKE_TIMEOUT_FAILS:-0}" -gt 0 ]; then
  n=$(grep -c . "$FAKE_TLOG")
  [ "$n" -gt "$FAKE_TIMEOUT_FAILS" ] || exit 124
fi
shift
exec "$@"
SH
chmod +x "$T/bin/timeout"
# A stand-in sleep that only logs, so the waits are measured and not slept.
cat > "$T/bin/sleep" <<'SH'
#!/bin/sh
echo "$1" >> "$FAKE_SLEEPS"
SH
chmod +x "$T/bin/sleep"

# The error texts. reg is the one of #2085 (box job cf1209-k1-r4, 2026-12-10).
cat > "$T/e/reg" <<'TXT'
Error: Failed to query available provider packages

Could not retrieve the list of available versions for provider cloudflare/cloudflare: could not query provider registry for registry.terraform.io/cloudflare/cloudflare: the request failed after 2 attempts, please try again later: Get "https://registry.terraform.io/v1/providers/cloudflare/cloudflare/versions": context deadline exceeded (Client.Timeout exceeded while awaiting headers)
TXT
# The same kind of failure as real Terraform 1.17 prints it with a proxy that refuses: colour codes, a box bar on every line, the
# message wrapped at the box edge so that a phrase sits on two lines (measured 2026-12-10 with HTTPS_PROXY=http://127.0.0.1:1).
{
  printf '%s[31m╷%s[0m%s[0m\n' "$ESC" "$ESC" "$ESC"
  printf '%s[31m│%s[0m %s[0m%s[1m%s[31mError: %s[0m%s[0m%s[1mFailed to query available provider packages%s[0m\n' "$ESC" "$ESC" "$ESC" "$ESC" "$ESC" "$ESC" "$ESC" "$ESC" "$ESC"
  printf '%s[31m│%s[0m %s[0m\n' "$ESC" "$ESC" "$ESC"
  printf '%s[31m│%s[0m %s[0m%s[0mCould not retrieve the list of available versions for provider\n' "$ESC" "$ESC" "$ESC" "$ESC"
  printf '%s[31m│%s[0m %s[0mcloudflare/cloudflare: could not connect to registry.terraform.io: failed\n' "$ESC" "$ESC" "$ESC"
  printf '%s[31m│%s[0m %s[0mto request discovery document: GET\n' "$ESC" "$ESC" "$ESC"
  printf '%s[31m│%s[0m %s[0mhttps://registry.terraform.io/.well-known/terraform.json giving up after 4\n' "$ESC" "$ESC" "$ESC"
  printf '%s[31m│%s[0m %s[0mattempt(s): Get "https://registry.terraform.io/.well-known/terraform.json":\n' "$ESC" "$ESC" "$ESC"
  printf '%s[31m│%s[0m %s[0mproxyconnect tcp: dial tcp 127.0.0.1:1: connect: connection refused\n' "$ESC" "$ESC" "$ESC"
  printf '%s[31m╵%s[0m%s[0m\n' "$ESC" "$ESC" "$ESC"
} > "$T/e/wrapped"
printf 'Error: Unsupported argument\n\n  on main.tf line 3, in resource "x" "y":\n   3:   bogus = 1\n\nAn argument named "bogus" is not expected here.\n' > "$T/e/cfg"
printf 'Error: Invalid value for variable\n\nThe timeout of the request must be a number: a timeout of 5xx is not accepted.\n' > "$T/e/cfg-timeout"
{ cat "$T/e/reg"; printf '\nError: Backend configuration changed\n\nA change in the backend configuration has been detected.\n'; } > "$T/e/both-backend"
{ cat "$T/e/reg"; printf '\nError: Error acquiring the state lock\n\nLock Info: ID: x\n'; } > "$T/e/both-lock"
{ cat "$T/e/reg"; printf '\nError: Failed to install provider\n\nthe current package for registry.terraform.io/cloudflare/cloudflare 5.28.1 doesn'"'"'t match any of the checksums previously recorded in the dependency lock file\n'; } > "$T/e/both-checksum"
{ cat "$T/e/reg"; printf '\nError: Inconsistent dependency lock file\n'; } > "$T/e/both-lockfile"
{ cat "$T/e/reg"; printf '\nError: Failed to get existing workspaces: operation error S3: ListObjectsV2, https response error StatusCode: 403, api error AccessDenied: Access Denied\n'; } > "$T/e/both-403"
{ cat "$T/e/reg"; printf '\nError: Failed to get existing workspaces: InvalidAccessKeyId: The access key ID you provided does not exist\n'; } > "$T/e/both-key"
{ cat "$T/e/reg"; printf '\nError: SignatureDoesNotMatch\n'; } > "$T/e/both-sig"
{ cat "$T/e/reg"; printf '\nError: Unsupported Terraform Core version\n\nThis configuration does not support Terraform version 1.4.0.\n'; } > "$T/e/both-core"
{ cat "$T/e/reg"; printf '\nError: Error refreshing state: connection reset\n'; } > "$T/e/both-refresh"
{ cat "$T/e/reg"; printf '\nError: Error loading state\n'; } > "$T/e/both-load"
printf 'Error: Failed to query available provider packages\n\nCould not retrieve the list of available versions for provider hashicorp/nope: no available releases match the given constraints >= 99.0.0\n' > "$T/e/noreleases"
printf 'Error: Failed to install provider from shared cache\n\nthe provider cache at /x has a copy of cloudflare/cloudflare 5.28.1 that doesn'"'"'t match any of the checksums recorded in the dependency lock file\n' > "$T/e/cache-mismatch"
printf 'Error: Failed to install provider\n\nError while installing cloudflare/cloudflare v5.28.1: unsuccessful request to https://releases.hashicorp.com/x.zip: 503 Service Unavailable\n' > "$T/e/install503"
printf 'Error: Failed to install provider\n\nError while installing cloudflare/cloudflare v5.28.1: unsuccessful request to https://releases.hashicorp.com/x.zip: 404 Not Found\n' > "$T/e/install404"
# #4123: the text of Terraform 1.17.3 when the connection closes before any answer to the zip request (wrapped as printed).
printf 'Error: Failed to install provider\n\nError while installing hashicorp/null v3.2.3: releases.hashicorp.com: Get\n"https://releases.hashicorp.com/terraform-provider-null/3.2.3/terraform-provider-null_3.2.3_linux_amd64.zip":\nEOF\n' > "$T/e/zip-eof"
{ cat "$T/e/zip-eof"; printf '\nError: Inconsistent dependency lock file\n'; } > "$T/e/both-eof-lockfile"
printf 'Error: Failed to install provider\n\nError while installing hashicorp/null v3.2.3: "local.zip": EOF\n' > "$T/e/file-eof"
printf 'Error: CANARY-TF-STDERR-9f3a registry failed: could not query provider registry for registry.terraform.io/x/y: the request failed after 2 attempts, please try again later\n' > "$T/e/canary"

# run_tf <plan> [helper args...]: runs the helper against $T/root with the stand-in. Sets RC; stdout in $T/out, stderr in $T/err.
# PF_TF_INIT_DELAY_S is 0 unless the caller sets it (UNSET: the helper's own default); PF_TF_INIT_TRIES, FAKE_RC, FAKE_SLEEP and
# FAKE_TOUCH are passed only when set. EXTRA1 and EXTRA2 are one NAME=value each.
PF_TF_INIT_DELAY_S=0
run_tf() {
  local plan=$1; shift
  local e=(PATH="$T/bin:/usr/bin:/bin" HOME="$T/home" TMPDIR="$T/tmp" FAKE_LOG="$T/log" FAKE_PLAN="$plan" FAKE_ERRDIR="$T/e" FAKE_SLEEPS="$T/sleeps" FAKE_TLOG="$T/tlog")
  [ "$PF_TF_INIT_DELAY_S" = UNSET ] || e+=(PF_TF_INIT_DELAY_S="$PF_TF_INIT_DELAY_S")
  [ -z "${PF_TF_INIT_TRIES+x}" ] || e+=(PF_TF_INIT_TRIES="$PF_TF_INIT_TRIES")
  [ -z "${FAKE_RC+x}" ] || e+=(FAKE_RC="$FAKE_RC")
  [ -z "${FAKE_SLEEP+x}" ] || e+=(FAKE_SLEEP="$FAKE_SLEEP")
  [ -z "${EXTRA1-}" ] || e+=("$EXTRA1")
  [ -z "${EXTRA2-}" ] || e+=("$EXTRA2")
  : > "$T/log"; : > "$T/sleeps"; : > "$T/tlog"
  env -i "${e[@]}" bash "$HELPER" "$@" > "$T/out" 2> "$T/err"
  RC=$?
}
attempts() { grep -c '^init' "$T/log"; }
IN="$T/root"

# R2 R3: the two cases of the issue, then the deny list.
run_tf "reg reg ok" "$IN" -input=false
check "two registry failures then success: exit 0" "$RC" 0
check "...in 3 attempts" "$(attempts)" 3
check "...with the SAME argv on every attempt (R4)" "$(sed 's/|.*//' "$T/log" | sort -u | wc -l | tr -d ' ')" 1
check "...and that argv is the caller's flags, then -lockfile=readonly (R15)" "$(sed 's/|.*//' "$T/log" | sort -u)" "init -input=false -lockfile=readonly"
run_tf "wrapped wrapped ok" "$IN" -input=false
check "a coloured, boxed, wrapped registry failure is retried (the phrase sits on two lines): exit 0 in 3 attempts" "$RC/$(attempts)" "0/3"
run_tf "cfg ok" "$IN" -input=false
check "a config error fails at once: one attempt" "$(attempts)" 1
check "...with Terraform's own status" "$RC" 1
check "...and says it was not retried" "$(grep -c 'not a registry or network error; not retried' "$T/err")" 1
run_tf "cfg-timeout ok" "$IN" -input=false
check "a config error that has the words timeout and 5xx but no registry door: one attempt" "$(attempts)" 1
run_tf "noreleases ok" "$IN" -input=false
check "no available releases match (a constraint, not the network): one attempt" "$(attempts)" 1
run_tf "install404 ok" "$IN" -input=false
check "a provider download 404 is not retried: one attempt" "$(attempts)" 1
run_tf "install503 ok" "$IN" -input=false
check "a provider download 503 is retried: success in 2 attempts" "$RC/$(attempts)" "0/2"
run_tf "zip-eof ok" "$IN" -input=false
check "#4123 a provider zip that gets a bare EOF is retried: success in 2 attempts" "$RC/$(attempts)" "0/2"
run_tf "file-eof ok" "$IN" -input=false
check "#4123 an EOF that is not the answer to a GET is not retried: one attempt" "$(attempts)" 1
for d in both-eof-lockfile both-backend both-lock both-checksum both-lockfile both-403 both-key both-sig both-core both-refresh both-load cache-mismatch; do
  run_tf "$d ok" "$IN" -input=false
  check "the registry error AND a deny signature ($d): one attempt, nonzero (R3)" "$(attempts)/$([ "$RC" != 0 ] && echo nonzero)" "1/nonzero"
done
run_tf "reg reg reg reg reg" "$IN" -input=false
check "registry failures forever: 4 attempts (the default bound), then exit 1" "$(attempts)/$RC" "4/1"
check "...and says it gave up" "$(grep -c 'failed after 4 attempts' "$T/err")" 1
FAKE_RC=7 run_tf "reg" "$IN" -input=false
check "the helper returns the LAST attempt's own status (7)" "$RC" 7
FAKE_RC=7 run_tf "cfg" "$IN" -input=false
check "a config error returns its own status (7) at once" "$RC/$(attempts)" "7/1"

# R11: bounds. A bad override is refused (exit 2, no terraform call), never obeyed.
for bad in 0 7 99 -1 abc 04 1.5 ' 3' 1000 ''; do
  if [ -n "$bad" ]; then
    PF_TF_INIT_TRIES=$bad run_tf "reg ok" "$IN" -input=false
    check "PF_TF_INIT_TRIES=[$bad] is refused: exit 2, no init" "$RC/$(attempts)" "2/0"
  fi
done
PF_TF_INIT_TRIES='' run_tf "reg ok" "$IN" -input=false
check "PF_TF_INIT_TRIES empty means the default (4): success in 2 attempts" "$RC/$(attempts)" "0/2"
PF_TF_INIT_TRIES=1 run_tf "reg ok" "$IN" -input=false
check "PF_TF_INIT_TRIES=1: one attempt, no retry" "$(attempts)/$RC" "1/1"
PF_TF_INIT_TRIES=6 run_tf "reg reg reg reg reg ok" "$IN" -input=false
check "PF_TF_INIT_TRIES=6 (the cap) is obeyed: success on the 6th" "$RC/$(attempts)" "0/6"
for bad in 21 -1 x 5.5 100; do
  PF_TF_INIT_DELAY_S=$bad run_tf "reg ok" "$IN" -input=false
  check "PF_TF_INIT_DELAY_S=[$bad] is refused: exit 2, no init" "$RC/$(attempts)" "2/0"
done
PF_TF_INIT_DELAY_S=UNSET run_tf "reg reg reg ok" "$IN" -input=false
check "the default waits are 5 + 10 + 15 s" "$(tr '\n' ' ' < "$T/sleeps")" "5 10 15 "
PF_TF_INIT_DELAY_S=20 PF_TF_INIT_TRIES=6 run_tf "reg" "$IN" -input=false
check "the longest settings: 6 attempts, and all waits together never pass 60 s (R11)" "$(attempts)/$(awk '{s += $1} END {print (s <= 60 ? "within" : "over " s)}' "$T/sleeps")" "6/within"
PF_TF_INIT_DELAY_S=20 PF_TF_INIT_TRIES=6 run_tf "reg" "$IN" -input=false
check "...and the waits of that run were 20 and 40 (the rest is cut to 0)" "$(tr '\n' ' ' < "$T/sleeps")" "20 40 "
PF_TF_INIT_DELAY_S=0 run_tf "reg reg ok" "$IN" -input=false
check "with a base wait of 0 nothing is slept" "$(wc -c < "$T/sleeps" | tr -d ' ')" 0
PF_TF_INIT_DELAY_S=5 run_tf "cfg" "$IN" -input=false
check "a config error waits for nothing" "$(wc -c < "$T/sleeps" | tr -d ' ')" 0

# R20: init only.
run_tf "ok" "$IN" apply -var x=secret-canary
check "a subcommand (apply) is refused: exit 2, no terraform call" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
check "...and its argument is not echoed" "$(cat "$T/err" "$T/out" | grep -c 'secret-canary')" 0
run_tf "ok" "$IN" init
check "the word init is refused too" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
run_tf "ok" "$IN" -input=false -upgrade
check "-upgrade is refused (a flag that is not one of the four)" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
run_tf "ok" "$IN" -input=false -migrate-state
check "-migrate-state is refused" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
run_tf "ok" "$IN" -input=false -lockfile=readwrite
check "-lockfile=readwrite is refused" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
run_tf "ok" "$T/nodir" -input=false
check "a root that does not exist is refused (exit 2)" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
run_tf "ok"
check "no root is refused (exit 2)" "$RC" 2

# R12 R13 R14: the plugin cache.
rm -rf "$T/home/.pagefeather"
run_tf "ok" "$IN" -input=false
check "the default cache is \$HOME/.pagefeather/tf-plugin-cache, handed to the child" "$(sed -n 's/.*|cache=\([^|]*\)|.*/\1/p' "$T/log")" "$T/home/.pagefeather/tf-plugin-cache"
check "...mode 0700" "$(ls -ld "$T/home/.pagefeather/tf-plugin-cache" | cut -c1-10)" "drwx------"
check "...and its parent is 0700 too" "$(ls -ld "$T/home/.pagefeather" | cut -c1-10)" "drwx------"
check "the child's TF_CLI_CONFIG_FILE is not set by the helper" "$(sed -n 's/.*|cli=\([^|]*\)|.*/\1/p' "$T/log")" "UNSET"
check "no ~/.terraformrc is written" "$(find "$T/home" -maxdepth 1 -name "*terraformrc*" | wc -l | tr -d " ")" 0
EXTRA1="TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE=1" run_tf "ok" "$IN" -input=false
check "TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE is removed from the child (R14)" "$(sed -n 's/.*|break=\([^|]*\)|.*/\1/p' "$T/log")" "UNSET"
# the cache variable is for the child only: a sourced call leaves the caller's environment alone
# shellcheck disable=SC1090
( unset TF_PLUGIN_CACHE_DIR; export HOME="$T/home" PATH="$T/bin:$PATH" FAKE_LOG="$T/log" FAKE_PLAN=ok FAKE_ERRDIR="$T/e"; . "$HELPER"; tf_init "$IN" -input=false; echo "${TF_PLUGIN_CACHE_DIR-UNSET}" ) > "$T/src.out" 2>/dev/null
check "sourced: tf_init leaves TF_PLUGIN_CACHE_DIR unset in the caller (child only, R13)" "$(tail -1 "$T/src.out")" "UNSET"
# a symlinked default cache is refused
rm -rf "$T/home/.pagefeather"; mkdir -p "$T/home/.pagefeather" "$T/elsewhere"; chmod 700 "$T/home/.pagefeather"; ln -s "$T/elsewhere" "$T/home/.pagefeather/tf-plugin-cache"
run_tf "ok" "$IN" -input=false
check "a symlinked cache is refused: exit 2, no init (R12)" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
check "...and the message names the path" "$(grep -c "$T/home/.pagefeather/tf-plugin-cache" "$T/err")" 1
# a symlinked parent
rm -rf "$T/home/.pagefeather"; ln -s "$T/elsewhere" "$T/home/.pagefeather"
run_tf "ok" "$IN" -input=false
check "a symlinked parent directory is refused too" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
rm -f "$T/home/.pagefeather"
# the same parent as a symlink, HOME and the path written with trailing slashes (N1)
ln -s "$T/elsewhere" "$T/home/.pagefeather"
EXTRA1="HOME=$T/home/" run_tf "ok" "$IN" -input=false
check "a symlinked parent is refused when HOME is written with a trailing slash" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
EXTRA1="TF_PLUGIN_CACHE_DIR=$T/home/.pagefeather/" run_tf "ok" "$IN" -input=false
check "a symlinked operator path (the parent link) with a trailing slash is refused" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
rm -f "$T/home/.pagefeather"
# mode 0777 and 0770 and 0707
for m in 777 770 707 722; do
  rm -rf "$T/home/.pagefeather"; mkdir -p "$T/home/.pagefeather/tf-plugin-cache"; chmod 700 "$T/home/.pagefeather"; chmod $m "$T/home/.pagefeather/tf-plugin-cache"
  run_tf "ok" "$IN" -input=false
  check "a cache with mode $m is refused: exit 2, no init (R12)" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
done
# a mode 0755 cache (nobody else can write) is fine
rm -rf "$T/home/.pagefeather"; mkdir -p "$T/home/.pagefeather/tf-plugin-cache"; chmod 700 "$T/home/.pagefeather"; chmod 755 "$T/home/.pagefeather/tf-plugin-cache"
run_tf "ok" "$IN" -input=false
check "a mode 0755 cache is used (control: the refusals above can go green)" "$RC/$(attempts)" "0/1"
# the operator's own path: used as given, checked the same
mkdir -p "$T/opcache"; chmod 700 "$T/opcache"
EXTRA1="TF_PLUGIN_CACHE_DIR=$T/opcache" run_tf "ok" "$IN" -input=false
check "TF_PLUGIN_CACHE_DIR set by the operator is used as given" "$(sed -n 's/.*|cache=\([^|]*\)|.*/\1/p' "$T/log")" "$T/opcache"
chmod 777 "$T/opcache"
EXTRA1="TF_PLUGIN_CACHE_DIR=$T/opcache" run_tf "ok" "$IN" -input=false
check "...a world-writable operator path is refused (exit 2, no init)" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
chmod 700 "$T/opcache"; ln -s "$T/opcache" "$T/oplink"
EXTRA1="TF_PLUGIN_CACHE_DIR=$T/oplink" run_tf "ok" "$IN" -input=false
check "...a symlinked operator path is refused" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
EXTRA1="TF_PLUGIN_CACHE_DIR=$T/oplink/" run_tf "ok" "$IN" -input=false
check "...a symlinked operator path WITH a trailing slash is refused too (N1: test -L follows link/)" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
EXTRA1="TF_PLUGIN_CACHE_DIR=$T/oplink//" run_tf "ok" "$IN" -input=false
check "...and with two trailing slashes" "$RC/$(wc -l < "$T/log" | tr -d ' ')" "2/0"
for ending in '/.' '/./' '//.' '/..' '/../'; do
  EXTRA1="TF_PLUGIN_CACHE_DIR=$T/oplink$ending" run_tf "ok" "$IN" -input=false
  check "...an operator path ending in $ending is refused before init (#2146)" "$RC/$(attempts)" "2/0"
done
EXTRA1="TF_PLUGIN_CACHE_DIR=$T/opcache/" run_tf "ok" "$IN" -input=false
check "...a real operator directory with a trailing slash is used, slash cut (control)" "$RC/$(sed -n 's/.*|cache=\([^|]*\)|.*/\1/p' "$T/log")" "0/$T/opcache"
EXTRA1="TF_PLUGIN_CACHE_DIR=$T/opcache-new" run_tf "ok" "$IN" -input=false
check "...an operator path that does not exist yet is made, mode 0700" "$(ls -ld "$T/opcache-new" | cut -c1-10)/$RC" "drwx------/0"
EXTRA1="PF_TF_PLUGIN_CACHE=off" run_tf "ok" "$IN" -input=false
check "PF_TF_PLUGIN_CACHE=off: the child gets no cache" "$(sed -n 's/.*|cache=\([^|]*\)|.*/\1/p' "$T/log")" "UNSET"
# no HOME: no cache, never /tmp
env -u HOME PATH="$T/bin:/usr/bin:/bin" TMPDIR="$T/tmp" FAKE_LOG="$T/log" FAKE_PLAN=ok FAKE_ERRDIR="$T/e" bash "$HELPER" "$IN" -input=false > "$T/out" 2> "$T/err"; RC=$?
check "HOME unset: runs with no cache, and says so" "$RC/$(grep -c 'no plugin cache' "$T/err")" "0/1"
check "...the child sees no cache variable (never a /tmp fallback)" "$(tail -1 "$T/log" | sed -n 's/.*|cache=\([^|]*\)|.*/\1/p')" "UNSET"
for h in "" "/" "relative/home"; do
  : > "$T/log"
  env HOME="$h" PATH="$T/bin:/usr/bin:/bin" TMPDIR="$T/tmp" FAKE_LOG="$T/log" FAKE_PLAN=ok FAKE_ERRDIR="$T/e" bash "$HELPER" "$IN" -input=false > "$T/out" 2> "$T/err"
  check "HOME=[$h]: no cache, and the child sees no cache variable" "$(tail -1 "$T/log" | sed -n 's/.*|cache=\([^|]*\)|.*/\1/p')" "UNSET"
done
check "nothing was written under /tmp or the temp dir as a cache" "$(find "$T/tmp" -mindepth 1 | wc -l | tr -d ' ')" 0

# R19: the capture file.
run_tf "canary" "$IN" -input=false
check "Terraform's stderr reaches the caller's stderr once per attempt (the canary fails 4 times)" "$(grep -c 'CANARY-TF-STDERR-9f3a' "$T/err")" 4
check "...and never reaches stdout" "$(grep -c 'CANARY-TF-STDERR-9f3a' "$T/out")" 0
check "the helper's own lines carry no Terraform text" "$(grep '^tf_init' "$T/err" | grep -c 'CANARY')" 0
check "the capture file is gone after a failure" "$(find "$T/tmp" -mindepth 1 | wc -l | tr -d ' ')" 0
run_tf "reg ok" "$IN" -input=false
check "the capture file is gone after a success" "$(find "$T/tmp" -mindepth 1 | wc -l | tr -d ' ')" 0
run_tf "cfg" "$IN" -input=false
check "the capture file is gone after a config error" "$(find "$T/tmp" -mindepth 1 | wc -l | tr -d ' ')" 0
run_tf "ok" "$IN" apply
check "the capture file is gone after a refusal" "$(find "$T/tmp" -mindepth 1 | wc -l | tr -d ' ')" 0
# killed mid-attempt: the file is created 0600 and the trap removes it
: > "$T/log"
env -i PATH="$T/bin:/usr/bin:/bin" HOME="$T/home" TMPDIR="$T/tmp" FAKE_LOG="$T/log" FAKE_PLAN=ok FAKE_ERRDIR="$T/e" FAKE_SLEEP=2 bash "$HELPER" "$IN" -input=false > /dev/null 2>&1 &
bgp=$!
for _ in $(seq 1 40); do [ -n "$(find "$T/tmp" -mindepth 1 2>/dev/null)" ] && break; sleep 0.1; done
check "while the attempt runs the capture file exists with mode 0600" "$(find "$T/tmp" -mindepth 1 -type f -perm 600 | wc -l | tr -d ' ')" 1
pkill -TERM -P "$bgp" 2>/dev/null
wait "$bgp" 2>/dev/null
check "after a TERM to the init subshell the capture file is removed" "$(find "$T/tmp" -mindepth 1 | wc -l | tr -d ' ')" 0
# no temp file: one attempt, no retry, Terraform's stderr straight through
: > "$T/log"
env -i PATH="$T/bin:/usr/bin:/bin" HOME="$T/home" TMPDIR="$T/no-such-dir" FAKE_LOG="$T/log" FAKE_PLAN="reg ok" FAKE_ERRDIR="$T/e" PF_TF_INIT_DELAY_S=0 bash "$HELPER" "$IN" -input=false > "$T/out" 2> "$T/err"; RC=$?
check "no temp file (the classifier cannot run): one attempt, no retry, exit 1 (R2)" "$RC/$(grep -c '^init' "$T/log")" "1/1"
check "...and the registry text still reaches stderr" "$(grep -c 'could not query provider registry' "$T/err")" 1
check "the helper has no set -x and no env command (R19)" "$(grep -vE '^[[:space:]]*#' "$HELPER" | grep -cE '(^|[;&|(])[[:space:]]*(env([[:space:]]|$)|set[[:space:]]+-[a-z]*x)')" 0

# #3140: every attempt runs under a per-try limit, `timeout <s>`: 180 by default, PF_TF_INIT_TIMEOUT_S overrides it (30 to 900, else refused).
run_tf "ok" "$IN" -input=false
check "the default per-try limit is 180 s, and the one attempt ran under it" "$(cat "$T/tlog")/$(attempts)" "180/1"
EXTRA1=PF_TF_INIT_TIMEOUT_S=45 run_tf "ok" "$IN" -input=false
check "PF_TF_INIT_TIMEOUT_S=45 sets the limit of each attempt" "$(cat "$T/tlog")/$RC" "45/0"
run_tf "reg reg ok" "$IN" -input=false
check "every one of three attempts ran under the limit" "$(grep -c '^180$' "$T/tlog")/$(attempts)" "3/3"
EXTRA1=FAKE_TIMEOUT_FAILS=2 run_tf "ok" "$IN" -input=false
check "a try the limit stopped (status 124) is retried: exit 0 on the third try, two stopped and one run" "$RC/$(grep -c . "$T/tlog")/$(attempts)" "0/3/1"
EXTRA1=FAKE_TIMEOUT_FAILS=9 PF_TF_INIT_TRIES=3 run_tf "ok" "$IN" -input=false
check "a limit that stops every try ends after the bound (3 tries) with status 124" "$RC/$(grep -c . "$T/tlog")/$(attempts)" "124/3/0"
for bad in 29 901 abc 0180 1.5; do
  EXTRA1=PF_TF_INIT_TIMEOUT_S=$bad run_tf "ok" "$IN" -input=false
  check "PF_TF_INIT_TIMEOUT_S=$bad is refused: exit 2 and terraform never runs" "$RC/$(attempts)/$(grep -c . "$T/tlog")" "2/0/0"
done
# No timeout and no gtimeout on PATH: CI (CI set) is refused, off CI it runs with one warning. PATH holds links to the tools the helper uses.
NT="$T/nt"; mkdir -p "$NT"
for tool in mktemp dirname basename grep sed awk tr cat rm chmod stat id sleep mkdir cut head sort uname date wc; do
  src=$(command -v "$tool" 2>/dev/null) && [ -x "$src" ] && ln -sf "$src" "$NT/$tool"
done
ln -sf "$T/bin/terraform" "$NT/terraform"
: > "$T/log"
env -i PATH="$NT" CI=true HOME="$T/home" TMPDIR="$T/tmp" FAKE_LOG="$T/log" FAKE_PLAN=ok FAKE_ERRDIR="$T/e" "$(command -v bash)" "$HELPER" "$IN" -input=false > "$T/out" 2> "$T/err"; RC=$?
check "no timeout command under CI: refused, exit 2, terraform never runs" "$RC/$(attempts)/$(grep -c 'CI never runs a try with no time limit' "$T/err")" "2/0/1"
: > "$T/log"
env -i PATH="$NT" PF_TF_PLUGIN_CACHE=off HOME="$T/home" TMPDIR="$T/tmp" FAKE_LOG="$T/log" FAKE_PLAN=ok FAKE_ERRDIR="$T/e" "$(command -v bash)" "$HELPER" "$IN" -input=false > "$T/out" 2> "$T/err"; RC=$?
check "no timeout command off CI: one warning, init runs once and passes" "$RC/$(attempts)/$(grep -c 'this try has no time limit' "$T/err")" "0/1/1"

# R4 at the real call sites: the argv one deploy/ site and one deploy/wfp site pass, on a COPY of the tree (backend_override.tf lands there).
C="$T/copy"; mkdir -p "$C"; cp -R "$ROOT/deploy" "$C/deploy"
[ "$HELPER" = "$ROOT/deploy/lib/tf-init.sh" ] || cp "$HELPER" "$C/deploy/lib/tf-init.sh"
: > "$T/log"
( cd "$C" && env -i PATH="$T/bin:/usr/bin:/bin" HOME="$T/home" TMPDIR="$T/tmp" FAKE_LOG="$T/log" FAKE_PLAN="ok" FAKE_ERRDIR="$T/e" PF_TF_INIT_DELAY_S=0 NAME=x DEPLOY_STATE=local \
    bash -c '. deploy/tf-backend.sh; mkdir -p "$PWD/r"; site_state "$PWD/r" || echo "site_state rc $?"' ) > "$T/ss.out" 2>&1
check "deploy/ call site (tf-backend.sh site_state): init -input=false -reconfigure -lockfile=readonly" "$(grep '^init' "$T/log" | sed 's/|.*//')" "init -input=false -reconfigure -lockfile=readonly"
: > "$T/log"
( cd "$C" && env -i PATH="$T/bin:/usr/bin:/bin" HOME="$T/home" TMPDIR="$T/tmp" FAKE_LOG="$T/log" FAKE_PLAN="reg reg ok" FAKE_ERRDIR="$T/e" PF_TF_INIT_DELAY_S=0 ACCOUNT_ID=a \
    bash -c '. deploy/wfp/lib.sh; tfr_init shared -input=false; echo "rc $?"' ) > "$T/wfp.out" 2>&1
check "deploy/wfp call site (tfr_init): three attempts, the same argv, no -reconfigure" "$(grep '^init' "$T/log" | sed 's/|.*//' | sort | uniq -c | tr -s ' ')" " 3 init -input=false -lockfile=readonly"
check "...the directory is terraform/shared" "$(grep '^init' "$T/log" | sed -n 's/.*|cwd=//p' | sort -u | sed "s|^.*/deploy/wfp/|deploy/wfp/|")" "deploy/wfp/terraform/shared"
check "tfr <root> init (a spelling that is not tfr_init) goes through the helper too: retried" "$( : > "$T/log"; ( cd "$C" && env -i PATH="$T/bin:/usr/bin:/bin" HOME="$T/home" TMPDIR="$T/tmp" FAKE_LOG="$T/log" FAKE_PLAN="reg ok" FAKE_ERRDIR="$T/e" PF_TF_INIT_DELAY_S=0 ACCOUNT_ID=a bash -c '. deploy/wfp/lib.sh; tfr shared init -input=false' >/dev/null 2>&1 ); grep -c '^init' "$T/log")" 2
# R4: the backend override is written BEFORE the first attempt and not between attempts
rm -f "$C/deploy/wfp/terraform/shared/backend_override.tf"
: > "$T/log"; : > "$T/touch"
( cd "$C" && env -i PATH="$T/bin:/usr/bin:/bin" HOME="$T/home" TMPDIR="$T/tmp" FAKE_LOG="$T/log" FAKE_PLAN="reg reg ok" FAKE_ERRDIR="$T/e" PF_TF_INIT_DELAY_S=0 ACCOUNT_ID=a WFP_STATE=r2 FAKE_TOUCH="$C/deploy/wfp/terraform/shared/backend_override.tf" \
    bash -c '. deploy/wfp/lib.sh; tfr_init shared -input=false' ) > /dev/null 2>&1
check "the backend override is written once, before attempt 1: attempts 1 to 3 each appended a line and none was lost (R4)" "$(grep -c '^# attempt' "$C/deploy/wfp/terraform/shared/backend_override.tf")" 3
check "...and it opens with the backend block" "$(head -1 "$C/deploy/wfp/terraform/shared/backend_override.tf")" "terraform {"

echo "$fails failing check(s)"
exit "$fails"
