#!/bin/bash
# BEHAVIOUR tests of the pc1202 s2 job scripts (ernst RV2-CREDS-LATE B4, and the kind a rulings). It RUNS the real function text of the
# scripts (the lines between "# BEGIN x" and "# END x" markers are extracted and evaluated), on real tarballs and on shim tools that die
# on a closed pipe like GNU tar and unzip do. A grep for message text is not a test; the stage lines of the scripts are the subject.
# Every guard then gets a MUTANT (one real edit in a copy of the scripts) that must turn the suite RED, and the unmutated copy must stay
# GREEN. Limit, stated: this proves the shell logic on this machine, not GNU tar or unzip on Ubuntu, a real MySQL, or the live sites.
#   bash tests/plugins/pc1202-s2/s2-behaviour-test.sh [--mutants] [dir]
# The mutants run only with --mutants (#5050): a mutation suite runs in GitHub CI, where box-test.py passes it.
# shellcheck disable=SC2034,SC1007
# (SC2034: the variables a subshell sets are read by the function text eval'd from the script under test; SC1007: `VAR= cmd` sets an EMPTY value on purpose, as a case)
set -u
MUTANTS=0; if [ "${1:-}" = --mutants ]; then MUTANTS=1; shift; fi
D=${1:-$(cd "$(dirname "$0")" && pwd)}
SPK=$(cd "$(dirname "$0")/../../../runtime" && pwd)   # the real http-allow.mjs, also for the mutant copies
fails=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fails=$((fails + 1)); }
T=$(mktemp -d "${TMPDIR:-/tmp}/s2beh.XXXXXX"); trap 'rm -rf "$T"' EXIT
# #1834: a SIGTERM, SIGINT or SIGHUP (a timeout, a reboot's shutdown, a closed terminal) also removes the dir, which holds several GiB. SIGKILL cannot be trapped.
trap 'rm -rf "$T"; exit 143' TERM; trap 'rm -rf "$T"; exit 130' INT HUP
extract() { sed -n "/# BEGIN $2/,/# END $2/p" "$1"; }


cat > "$T/mk.py" <<'PYEOF'
import io, sys, tarfile
out, kind = sys.argv[1:3]
t = tarfile.open(out, "w:gz")
def f(name, data=b"x"):
    i = tarfile.TarInfo(name); i.size = len(data); t.addfile(i, io.BytesIO(data))
def link(name, target, hard=False):
    i = tarfile.TarInfo(name); i.type = tarfile.LNKTYPE if hard else tarfile.SYMTYPE; i.linkname = target; t.addfile(i)
def d(name):
    i = tarfile.TarInfo(name); i.type = tarfile.DIRTYPE; i.mode = 0o755; t.addfile(i)
{"clean": lambda: d("build"), "symlink-first": lambda: link("build/evil", "/etc/passwd"), "hardlink-first": lambda: link("build/h", "build/x", True),
 "many-links": lambda: [link("build/l%d" % i, "x%d" % i) for i in range(25)],
 "outside-first": lambda: f("evil/index.js"), "dotdot-first": lambda: f("build/../x"), "abs-first": lambda: f("/etc/x")}[kind]()
for i in range(30000): f("build/f%d" % i)
t.close()
PYEOF
cat > "$T/mut.py" <<'PYEOF'
import sys
# mut.py <file> <old> <new>   |   mut.py --block <file> <name> <replacement file>: ONE edit, proved to occur once
if sys.argv[1] == "--block":
    p, name, rf = sys.argv[2:5]; s = open(p).read()
    a = s.index("# BEGIN " + name); b = s.index("# END " + name) + len("# END " + name)
    open(p, "w").write(s[:a] + open(rf).read().rstrip("\n") + s[b:]); sys.exit(0)
p, old, new = sys.argv[1:4]; s = open(p).read()
if s.count(old) != 1: print("NOT LOADED: edit text occurs %d times" % s.count(old)); sys.exit(1)
open(p, "w").write(s.replace(old, new))
PYEOF
mkdir -p "$T/tgz" "$T/sh"
for k in clean symlink-first hardlink-first many-links outside-first dotdot-first abs-first; do python3 -I "$T/mk.py" "$T/tgz/$k.tgz" "$k"; done

# shims that DIE on a closed pipe (GNU tar and unzip do; the tar on a Mac does not), print 100000 lines, and may fail at the end
cat > "$T/sh/tar" <<'SHEOF'
#!/usr/bin/env python3
import os, signal, sys
signal.signal(signal.SIGPIPE, signal.SIG_DFL)
mode = os.environ.get("SHIM_MODE", "clean"); v = "v" in sys.argv[1]
line = lambda n: ("-rw-r--r-- 0/0 1 2026-01-01 00:00 " + n) if v else n
if mode == "ctl-link" and v: print("lrwxrwxrwx 0/0 0 2026-01-01 00:00 build/e\x1b[31m\x01x -> t\x07")
print(line("evil/index.js" if mode == "evil-first" else "build/x"))
for i in range(100000): print(line("build/f%d" % i))
sys.stdout.flush(); sys.exit(2 if mode == "fail" or (mode == "fail-list" and not v) or (mode == "fail-verbose" and v) else 0)
SHEOF
cat > "$T/sh/unzip" <<'SHEOF'
#!/usr/bin/env python3
import os, signal, sys
signal.signal(signal.SIGPIPE, signal.SIG_DFL)
mode = os.environ.get("SHIM_MODE", "all")
head = [] if mode == "no-known" else ["plugins/pc-known-bad/x.php"]
for n in head + ["plugins/a/x.php", "plugins/b/x.php"]: print("      10  2026-01-01 00:00   " + n)
for i in range(100000): print("      10  2026-01-01 00:00   wordpress/f%d" % i)
sys.stdout.flush(); sys.exit(9 if mode == "fail" else 0)
SHEOF
cat > "$T/sh/mysql" <<'SHEOF'
#!/bin/bash
echo "ARGV $*" >> "$SH_LOG"
case "$*" in
  *information_schema*) printf '%s\n' "${APRE_PREFIX-wp_}";;
  *COUNT*) printf '%s\n' "${APRE_ORDERS-900}";;
  *) cat > "$SH_DIR/stdin.sql"; printf '%s\n' "${IDENT_ROWS-1}";;
esac
SHEOF
cat > "$T/sh/curl" <<'SHEOF'
#!/bin/bash
echo "CURL $*" >> "$SH_LOG"
case "$*" in
  *wc/store/v1/products*) printf 'HTTP/2 200\r\nx-wp-total: %s\r\n\r\n' "${APRE_PRODUCTS-2609}";;
  */_cron-build*) [ -n "${BUILD_FAIL:-}" ] && exit 22; echo '{"worker":"abc-123"}';;
  */_build*) echo '{"build":"abc-123"}';;
  *op=install*) [ "${OCV_INSTALL:-ok}" = fail ] && exit 22; echo "${OCV_INSTALL:-ok}" > "$SH_DIR/ocv"; echo '{"ok":true}';;
  *op=status*) case "$(cat "$SH_DIR/ocv" 2>/dev/null || echo none)" in
      ok) echo '{"ok":true,"table":true,"triggers":["a","b","c"],"complete":true}';;
      partial) echo '{"ok":true,"table":true,"triggers":["a","b"],"complete":false}';;
      two) echo '{"ok":true,"table":true,"triggers":["a","b"],"complete":true}';;
      trigonly) echo '{"ok":true,"table":false,"triggers":["a"],"complete":false}';;
      notok) echo '{"ok":false,"table":false,"triggers":[],"complete":false}';;
      *) echo '{"ok":true,"table":false,"triggers":[],"complete":false}';; esac;;
  *) exit 22;;
esac
SHEOF
chmod +x "$T/sh/"*

run_tgz() {  # run_tgz <dir> <tgz> [shim]: the return code of the REAL tgz_check, under the job's own set -euo pipefail
  ( set -euo pipefail; [ -z "${3:-}" ] || PATH="$T/sh:$PATH"
    eval "$(extract "$1/pc1202-s2-job.sh" tgzcheck)"; w=$(mktemp -d "$T/w.XXXXXX"); rc=0; tgz_check "$2" "$w" > /dev/null || rc=$?; echo "$rc" )
}
run_tgz_out() {  # run_tgz_out <dir> <tgz> [shim]: what the REAL tgz_check prints (pc1202s2c: it must name the entries it refuses)
  ( set -euo pipefail; [ -z "${3:-}" ] || PATH="$T/sh:$PATH"
    eval "$(extract "$1/pc1202-s2-job.sh" tgzcheck)"; w=$(mktemp -d "$T/w.XXXXXX"); tgz_check "$2" "$w" || true )
}
run_deref() {  # run_deref <dir> <case>: "<rc> <links left> <content check>" of the REAL deref_links on a build/ tree made for that case
  ( set -u; A=$(mktemp -d "$T/dr.XXXXXX"); mkdir -p "$A/build/cache/up/src" "$A/build/cache/up/pkg/wp"; echo real > "$A/build/cache/up/src/f.php"; echo top > "$A/build/top"
    case "$2" in
      dirlink)  ln -s ../../src/ "$A/build/cache/up/pkg/wp/database"; ln -s f.php "$A/build/cache/up/src/inner";;  # a link inside the target too
      filelink) ln -s ../src/f.php "$A/build/cache/up/pkg/g.php";;
      chain)    ln -s ../src "$A/build/cache/up/pkg/l1"; ln -s l1 "$A/build/cache/up/pkg/l2";;
      nolink)   ;;
      outside)  mkdir -p "$A/out"; echo secret > "$A/out/s"; ln -s ../out/s "$A/build/leak";;
      abs)      mkdir -p "$A/out"; echo secret > "$A/out/s"; ln -s "$A/out" "$A/build/abs";;
      dangling) ln -s nowhere "$A/build/d";;
      loop)     ln -s b "$A/build/a"; ln -s a "$A/build/b";;
      parent)   ln -s .. "$A/build/cache/up/self";;
    esac
    eval "$(extract "$1/pc1202-s2-untrusted.sh" derefcheck)"; rc=0; deref_links "$A/build" > /dev/null || rc=$?
    echo "$rc $(find "$A/build" -type l | wc -l | tr -d ' ') $(cat "$A/build/cache/up/pkg/wp/database/f.php" "$A/build/cache/up/pkg/g.php" "$A/build/cache/up/pkg/l2/f.php" 2> /dev/null | tr '\n' ',')" )
}
run_zip() {  # run_zip <dir> <slugs>
  ( set -euo pipefail; PATH="$T/sh:$PATH"; W=$(mktemp -d "$T/z.XXXXXX")
    eval "$(extract "$1/pc1202-s2-untrusted.sh" zipcheck)"; rc=0; zip_check x.zip "$2" > /dev/null || rc=$?; echo "$rc" )
}
run_packs() {  # run_packs <dir> <case>: the return code of the REAL packs_check on an app tree built for that case
  ( set -euo pipefail; A=$(mktemp -d "$T/pk.XXXXXX"); id=pcid; mkdir -p "$A/build/public/_pf/$id"
    python3 -I -c 'import sys, zipfile; [zipfile.ZipFile(f, "w").close() for f in sys.argv[1:]]' "$A/build/site.zip" "$A/build/opcache.zip" "$A/build/public/_pf/$id/oc-1.zip" "$A/build/public/_pf/$id/st-1.zip"
    case "$2" in
      good) ;;
      edge-1mib) head -c 1048576 /dev/zero > "$A/build/site.zip";;
      big-site) head -c 1048577 /dev/zero > "$A/build/site.zip";;
      big-opcache) head -c 5000000 /dev/zero > "$A/build/opcache.zip";;
      no-site) rm "$A/build/site.zip";;
      no-opcache) rm "$A/build/opcache.zip";;
      no-dir) rm -rf "$A/build/public/_pf/$id";;
      no-oc) rm "$A/build/public/_pf/$id/oc-1.zip";;
      no-st) rm "$A/build/public/_pf/$id/st-1.zip";;
    esac
    eval "$(extract "$1/pc1202-s2-untrusted.sh" packcheck)"; rc=0; packs_check "$A" "$id" > /dev/null || rc=$?; echo "$rc" )
}
run_bid() {  # run_bid <dir> <code> [tier]: the REAL read_id line and buildid block of the job (id_form_ok, staged_id) over a made build-ids.txt (both tiers hold the slug p1); prints rc then the output
  ( set -uo pipefail; HOMEJ=$T/hj; mkdir -p "$HOMEJ"; TIER=${3:-a}
    printf 'a p1 %s\nb p1 %s\nb p2 %s\n' "${BID_A-0123456789ab-a-e0123abcd}" "${BID_B-fedcba987654-wpcli-c01234567-wooprimed}" "${BID_B2-aaaaaaaaaaaa-wooprimed}" > "$HOMEJ/build-ids.txt"
    eval "$(grep '^read_id()' "$1/pc1202-s2-job.sh")"
    eval "$(extract "$1/pc1202-s2-job.sh" buildid)"; o=$(eval "$2"); echo "$? $o" )
}
run_dfo() {  # run_dfo <dir> <log text>: the REAL deployfail block on a made deploy log; prints the status
  ( set -uo pipefail; printf '%s\n' "$2" > "$T/dfo.log"; eval "$(extract "$1/pc1202-s2-job.sh" deployfail)"; deploy_failed_ok "$T/dfo.log"; echo $? )
}
run_stage() {  # run_stage <dir> <tgz> [rm|chown]: the REAL stage block, called as the job calls it (a function on the left of ||, so set -e is OFF inside); prints REACHED when stage returned, then rc=<exit>
  ( set -euo pipefail; trap 'echo "rc=$?"' EXIT; HOMEJ=$T/stg-hj; APP=$T/stg-app; RT=$T/stg-rt; TIER=b; chmod -R u+w "$T/stg-app" 2> /dev/null || true; rm -rf "$HOMEJ" "$APP" "$RT"; mkdir -p "$HOMEJ" "$APP" "$RT"
    cp "$2" "$RT/build-b-p1.tgz"; printf 'b p1 0123456789ab-wooprimed\n' > "$HOMEJ/build-ids.txt"
    if [ "${3:-}" = rm ]; then rm() { if [ "${*: -1}" = "$APP/build" ]; then return 1; fi; command rm "$@"; }; fi   # an rm -rf of the build tree that fails
    chown() { [ "${3:-}" != "" ] && [ "${STG_CHOWN_FAIL:-}" != 1 ]; }
    [ "${3:-}" != chown ] || STG_CHOWN_FAIL=1
    log() { echo "$*" >> "$T/stg.log"; }
    eval "$(grep '^read_id()' "$1/pc1202-s2-job.sh")"; eval "$(extract "$1/pc1202-s2-job.sh" buildid)"; eval "$(extract "$1/pc1202-s2-job.sh" stage)"
    one() { stage p1; }
    drc=0; one || drc=$?; echo REACHED; chmod -R u+w "$APP" 2> /dev/null || true )
}
run_hosts() {  # run_hosts <dir> <tier, unused: one rule on both tiers> <value> [app dir]: the REAL httpallow block; prints the status of http_allow_ok with the default read from http-allow.mjs
  ( set -uo pipefail; APP=${4:-$SPK}; eval "$(extract "$1/pc1202-s2-job.sh" httpallow)"; def=$(default_http_allow) || def=""; http_allow_ok "$3" "$def"; echo $? )
}
run_bind() {  # run_bind <dir> <function> <file text or NOFILE>: the REAL bindread block over a made reply; prints the status, or for http_allow_read what it prints
  ( set -uo pipefail; rm -f "$T/br.json"; [ "$3" = NOFILE ] || printf '%s' "$3" > "$T/br.json"; eval "$(extract "$1/pc1202-s2-job.sh" bindread)"
    if [ "$2" = http_allow_read ]; then "$2" "$T/br.json" 2> /dev/null; else "$2" "$T/br.json"; echo $?; fi )
}
run_fetch() {  # run_fetch <dir> <log text or NOFILE>: the status of the REAL fetch_absent_ok on a made deploy log
  ( set -uo pipefail; rm -f "$T/fl.log"; [ "$2" = NOFILE ] || printf '%b' "$2" > "$T/fl.log"; eval "$(extract "$1/pc1202-s2-job.sh" fetchcheck)"; fetch_absent_ok "$T/fl.log"; echo $? )
}
run_cb() {  # run_cb <dir> <cfapi reply text, or FAIL> <bindings.py output text>: the exit status of the REAL check_bindings under the job's own set -euo pipefail, with its three outside calls stubbed (cfapi, bindings.py, the clock of the log)
  ( set -euo pipefail; R=$T/cb; rm -rf "$R"; mkdir -p "$R/deploy/wfp" "$R/o" "$R/rt"; cd "$R"; O=$R/o; RT=$R/rt; SITE=pc1202b; TIER=${4:-b}; KV_ID=k; APP=$SPK
    if [ "$TIER" = a ]; then SITE=pc1202a; fi
    printf '%s\n' "$SITE${5:+=$5}" > want-arg
    cat > deploy/wfp/bindings.py <<'PYEOF'
import sys
from pathlib import Path
if sys.argv[1:] != [Path("want-arg").read_text().strip()]:
    sys.exit(1)
print(Path("bpy.out").read_text())
PYEOF
    printf '%s' "$3" > bpy.out; printf '%s' "$2" > reply.json
    local fixture_hd=${5-}
    tf_out() {
      [ "$1:$2" = pc1202a:hyperdrive_id ] || return 1
      [ "${HD_READ_FAIL:-0}" != 1 ] || return 1
      printf '%s\n' "$fixture_hd"
    }
    log() { :; }; cfapi() { [ "$(cat reply.json)" != FAIL ] || return 22; cat reply.json; }
    eval "$(extract "$1/pc1202-s2-job.sh" httpallow)"; eval "$(extract "$1/pc1202-s2-job.sh" bindread)"; eval "$(extract "$1/pc1202-s2-job.sh" checkbind)"
    rc=0; ( check_bindings ) > /dev/null 2>&1 || rc=$?; echo "$rc" )
}
run_plain() { ( eval "$(extract "$1/pc1202-s2-job.sh" plainguard)"; plain_guard "$2" "$3"; echo $? ); }
run_rb() {  # run_rb <dir> <live id> <front code> <want id>: the REAL rbread block over a shimmed live site
  ( set -uo pipefail; RB_SLEEP=0; LIVE=$2; FRONT=$3; live_id() { printf '%s' "$LIVE"; }; front_code() { printf '%s' "$FRONT"; }; eval "$(extract "$1/pc1202-s2-job.sh" rbread)"; rolled_back_ok "$4"; echo $? )
}
run_brick() {  # run_brick <dir> <remove exit code> <remove log line>: the REAL brick block (brick_replace_b, cooldown 1 s as an ARGUMENT) over a fake removal and clock. Report the state reset, sleeps after removal, and RB_WAITED.
  ( set -uo pipefail; w=$(mktemp -d "$T/brick.XXXXXX"); mkdir -p "$w/deploy/wfp" "$w/o"
    printf '0\n' > "$w/clock"
    printf '#!/bin/bash\nprintf "1\\n" > "%s/clock"\n: > "%s/rm_end"\necho "%s"\nexit %s\n' "$w" "$w" "$3" "$2" > "$w/deploy/wfp/site"
    chmod +x "$w/deploy/wfp/site"
    cd "$w" || exit 99; O=$w/o; SITE=pc1202b; ADDED=" pc1202b"; B_ADDED=1; STORE_DONE=1; log() { :; }
    # The removal advances the clock by one second. Only a sleep can advance it again.
    date() { [ "$*" = "+%s" ] && cat "$w/clock"; }
    sleep() {
      [ ! -e "$w/rm_end" ] || : >> "$w/slept_after_rm"
      printf '%s\n' "$(( $(cat "$w/clock") + $1 ))" > "$w/clock"
    }
    pg_guard_wfp() { return 0; }   # #2067: the shared guard has its own tests (tests/prod-guard-test.sh); here the removal and its read-back are the subject
    eval "$(extract "$1/pc1202-s2-job.sh" brick)"; rc=0; brick_replace_b p1 1 || rc=$?
    echo "rc=$rc ADDED='$ADDED' B=$B_ADDED S=$STORE_DONE w=$([ -e "$w/slept_after_rm" ] && echo waited || echo nowait) rbw=$([ "${RB_WAITED:-x}" -ge 1 ] 2> /dev/null && echo y || echo n)" )
}
run_tf() {  # run_tf <dir> <mode ok|empty:<output>|fail:<output>> <tf_secrets|tf_final> <site>: the REAL tfsecrets block over a shim tf_out (empty = prints nothing, rc 0; fail = prints a value, rc 1) and addval; prints rc and the class=value lines added
  ( set -uo pipefail; w=$(mktemp -d "$T/tf.XXXXXX"); SITE=pc1202b; MODE=$2
    tf_out() { case "$MODE" in "empty:$2") return 0 ;; "fail:$2") printf 'val-%s-%s' "$1" "$2"; return 1 ;; esac; printf 'val-%s-%s' "$1" "$2"; }
    addval() { printf '%s=%s;' "$1" "$2" >> "$w/added"; }
    eval "$(extract "$1/pc1202-s2-job.sh" tfsecrets)"; rc=0; "$3" "$4" || rc=$?; echo "rc=$rc n=$(tr ';' '\n' < "$w/added" 2> /dev/null | grep -c .) added=$(cat "$w/added" 2> /dev/null)" )
}
run_ck() {  # run_ck <dir> <tier> <file text, printf %b>: the REAL credskeys block over a made creds file; prints rc and the reason
  ( set -uo pipefail; cd "$T" || exit 99; rm -f "$T/ck.pwn"; printf '%b' "$3" > "$T/ck.env"; [ "$3" != UNREADABLE ] || { rm -f "$T/ck.env"; }
    eval "$(extract "$1/pc1202-s2-job.sh" credskeys)"; rc=0; msg=$(creds_keys_ok "$T/ck.env" "$2") || rc=$?; echo "rc=$rc $msg$([ -e "$T/ck.pwn" ] && echo ' PWNED')" )
}
run_mask() {  # run_mask <dir> <mode>: the REAL brick_mask over a shim tf_out that answers a value ONCE per output (a second read of the same output is empty, a fault between two reads); prints rc, the addval lines and the read counts
  ( set -uo pipefail; w=$(mktemp -d "$T/mask.XXXXXX"); mkdir -p "$w/n"; SITE=pc1202b; MODE=$2
    tf_out() { local n=$w/n/$2; [ ! -e "$n" ] || return 1; : > "$n"; case "$MODE:$2" in empty:wp_salt) return 0;; fail:snapshot_token) printf "val-%s" "$2"; return 1;; esac; printf 'val-%s' "$2"; }
    addval() { printf '%s=%s;' "$1" "$2" >> "$w/added"; }; log() { :; }
    eval "$(extract "$1/pc1202-s2-job.sh" brick)"; rc=0; brick_mask || rc=$?; echo "rc=$rc added=$(cat "$w/added" 2>/dev/null) reads=$(ls "$w/n" | wc -l | tr -d ' ')" )
}
run_ids() {  # run_ids <dir> <tier> <file text>: the REAL ids_ok on a made build-ids.txt
  ( set -uo pipefail; printf '%s' "$3" > "$T/ids.txt"; eval "$(extract "$1/pc1202-s2-job.sh" idsok)"; ids_ok "$T/ids.txt" "$2"; echo $? )
}
run_rows() {  # run_rows <dir> <rows text or NOFILE> <slugs...>: the REAL rows_ok
  ( set -uo pipefail; d=$1; t=$2; shift 2; rm -f "$T/rows.jsonl"; [ "$t" = NOFILE ] || printf '%b' "$t" > "$T/rows.jsonl"; eval "$(extract "$d/pc1202-s2-job.sh" rowcount)"; rows_ok "$T/rows.jsonl" "$@" > /dev/null 2>&1; echo $? )
}
run_tarx() {  # run_tarx <dir>: the REAL tar line of build_one (from the script text) on a tree with build/cache; prints the member names
  ( set -uo pipefail; A=$T/tx-app; W=$T/tx-w; rm -rf "$A" "$W"; mkdir -p "$A/build/cache/clone" "$A/build/public" "$W"; echo x > "$A/build/cache/clone/f"; echo y > "$A/build/public/a.js"; echo z > "$A/build/build-id.js"
    APP=$A; tier=b; slug=p1; line=$(grep -F 'tar -C "$APP" --exclude=build/cache -czf' "$1/pc1202-s2-untrusted.sh" | sed -n 1p | sed 's/^ *//'); eval "$line"
    tar -tzf "$W/build-b-p1.tgz" | sort | tr '\n' ' ' )
}
run_apre() {  # run_apre <dir> <code>: the REAL box functions (apre block of the job) on shims, in a scratch checkout with a STUB pc_lib; prints rc
  ( set -uo pipefail
    cd "$T/pf"; RT=$T/rt; O=$T/o; mkdir -p "$RT" "$O"; SITE_A=pc1202a; SUB=sub; A_OCV=${AOCV-1}; A_HOST_LABEL=${AHOST-"PlanetScale us-east PS-10"}; A_PREP_AT=2026-12-03T10:00:00Z; A_LOAD_PATH="SQL client load in s1 from the laptop (#1478); laptop prep record $A_PREP_AT"
    PC_ADMIN_PASSWORD_A=${PWA-$PW0}
    log() { echo "$*" >> "$T/joblog"; }; addval() { :; }; tf_out() { echo tok-zq; }
    PATH="$T/sh:$PATH"; export SH_LOG SH_DIR
    eval "$(extract "$1/pc1202-s2-job.sh" apre)"; eval "$2"; echo "$?" )
}
run_prep() {  # run_prep <dir> <code>: the REAL laptop functions (aprep block of pc1202-s2-a-prep.sh), sourced, on shims; prints rc
  ( set -uo pipefail
    cd "$T/pf"; RT=$T/rt; mkdir -p "$RT"; chmod 700 "$RT"; A_PREP_SOURCE_ONLY=1
    A_MYSQL_ENV=$T/my.env; A_URL=https://wp-pc1202a.sub.workers.dev; A_SPIKE_TOKEN_FILE=$T/tok; A_PREP_OUT=${PREP_OUT:-$T/out/rec.json}
    PATH="$T/sh:$PATH"; export SH_LOG SH_DIR
    mkdir -p deploy/wfp
    cat > deploy/wfp/lib.sh <<'SH'
tfr() {
  [ "${WFP_STATE:-}" = r2 ] || return 1
  case "$*" in
    "site workspace select pc1202a") return 0 ;;
    "site output -raw spike_token")
      [ "${PREP_STATE_MISSING:-0}" = 0 ] && printf 'fixture-operator-token\n' ;;
    *) return 1 ;;
  esac
}
tfr_init() { [ "${WFP_STATE:-}" = r2 ] && [ "$*" = "site -input=false" ]; }
SH
    . "$1/pc1202-s2-a-prep.sh" 2>/dev/null; rc=0; eval "$2" || rc=$?; echo "$rc" )
}
fresh() { rm -rf "$T/rt" "$T/o" "$T/shd" "$T/out" "$T/repo"; mkdir -p "$T/shd" "$T/out"; SH_LOG=$T/shd/log; SH_DIR=$T/shd; : > "$SH_LOG"; [ -z "${1:-}" ] || echo "$1" > "$SH_DIR/ocv"
  printf 'MYSQL_HOST=h\nMYSQL_USER=u\nMYSQL_PASSWORD=pw-zq7-secret\nMYSQL_DATABASE=d\n' > "$T/my.env"; chmod 600 "$T/my.env"; echo tok-zq7 > "$T/tok"; chmod 600 "$T/tok"; }
mode600() { [ "$(ls -l "$1" 2>/dev/null | cut -c1-10)" = "-rw-------" ]; }
PW0=$(python3 -I -c 'import secrets
p = secrets.token_urlsafe(24)
while p.startswith("-"): p = secrets.token_urlsafe(24)
print(p)'); export PW0   # random per run, never a literal
mkdir -p "$T/pf/tests/plugins"
cat > "$T/pf/tests/plugins/pc_lib.py" <<'PYEOF'
import json, os, sys
IDENTITY_SOURCE = "stub-source (a stub encodes an assumption; the real pc_lib is on the harness branch)"
def admin_identity(site): return "unused", "pc1202-%s@pc1202.invalid" % site
if len(sys.argv) == 6 and sys.argv[1] == "identity":
    site, vf, ef, rf = sys.argv[2:6]
    pw = os.environ["PW0"]; open(vf, "a").write(pw + "\n"); open(ef, "w").write("PC_ADMIN_PASSWORD=%s\n" % pw)
    open(rf, "w").write(json.dumps({"site": site, "source": IDENTITY_SOURCE, "email": "e", "login_used": False}))
PYEOF
cat > "$T/sh/php" <<'SHEOF'
#!/bin/bash
cat > /dev/null; printf '%s' "${PHP_OUT:-\$wp\$2y\$10\$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234}"
SHEOF
chmod +x "$T/sh/php"

suite_bid() {  # B6: the staged build id form, and which tier gets which id (the harness gets it as PC_BUILD_ID)
  local got id
  got=$(run_bid "$D" 'staged_id p1' a);    [ "$got" = "0 0123456789ab-a-e0123abcd" ] || echo "FAIL staged_id p1 on a box of tier a: want the tier a id, got '$got'"
  got=$(run_bid "$D" 'staged_id p1' b);    [ "$got" = "0 fedcba987654-wpcli-c01234567-wooprimed" ] || echo "FAIL staged_id p1 on a box of tier b: want the tier b id, got '$got'"
  got=$(run_bid "$D" 'staged_id p2' b);    [ "$got" = "0 aaaaaaaaaaaa-wooprimed" ] || echo "FAIL staged_id p2: want its own id (one per plugin), got '$got'"
  got=$(run_bid "$D" 'staged_id p2' a);    [ "$got" = "72 " ] || echo "FAIL staged_id p2 on tier a (no such bundle): want 72, got '$got'"
  got=$(run_bid "$D" 'staged_id nope' b);  [ "$got" = "72 " ] || echo "FAIL staged_id of a slug with no bundle: want 72, got '$got'"
  suite_s2e
  got=$(run_tarx "$D"); [ "$got" = "build/ build/build-id.js build/public/ build/public/a.js " ] || echo "FAIL tarball: build/cache must stay out and the rest in: got '$got'"
  for id in 0123456789ab 0123456789ab-dirty 0123456789ab-a 0123456789ab-a-e0123abcd-wpcli-c01234567-wooprimed 17d18ae34fd5-a-e43d4cb15-hot-c543fd985-wooprimed; do
    got=$(BID_A=$id run_bid "$D" 'staged_id p1' a); [ "$got" = "0 $id" ] || echo "FAIL staged_id: the good id $id was refused ('$got')"; done
  for id in "" pc1202a.example.org ../x 0123456789a 0123456789abc 0123456789AB ABCDEF012345 0123456789ab-a-extra 0123456789ab-e0123456 0123456789ab-hot-e0123abcd 0123456789ab-hotx 0123456789ab/x; do
    got=$(BID_A=$id run_bid "$D" 'staged_id p1' a); case "$got" in "72 ") ;; *) echo "FAIL staged_id: the bad id '$id' gave '$got', want 72 and no output";; esac
    got=$(BID_B=$id run_bid "$D" 'staged_id p1' b); case "$got" in "72 ") ;; *) echo "FAIL staged_id b: the bad id '$id' gave '$got', want 72";; esac
  done
  got=$(run_bid "$D" 'id_form_ok "$(printf "0123456789ab\nx")"; echo $?' ); [ "$got" = "0 1" ] || echo "FAIL id_form_ok: an id with a newline was accepted ('$got')"
}

suite_a() {  # the kind a checks: the BOX reads only; the LAPTOP prep does the database steps
  local got n
  # ---- box a_pre: read-only. It has no database credential and never installs.
  fresh ok;      got=$(run_apre "$D" a_pre); [ "$got" = 0 ] || echo "FAIL a_pre control (all good): want 0 got $got"
  grep -q '^ARGV\|op=install\|-X POST' "$T/shd/log" && echo "FAIL a_pre: touched a database client or installed something"
  fresh none;    got=$(run_apre "$D" a_pre); [ "$got" = 60 ] || echo "FAIL a_pre: versions table missing: want 60 (no install here) got $got"
  grep -q 'op=install' "$T/shd/log" && echo "FAIL a_pre: it installed the versions table (that is the laptop prep)"
  fresh partial; got=$(run_apre "$D" a_pre); [ "$got" = 60 ] || echo "FAIL a_pre: 2 triggers: want 60 got $got"
  fresh two;     got=$(run_apre "$D" a_pre); [ "$got" = 60 ] || echo "FAIL a_pre: complete with 2 triggers: want 60 got $got"
  fresh ok;      got=$(APRE_PRODUCTS=2608 run_apre "$D" a_pre); [ "$got" = 51 ] || echo "FAIL a_pre: 2608 products: want 51 got $got"
  fresh ok;      got=$(APRE_PRODUCTS= run_apre "$D" a_pre);     [ "$got" = 51 ] || echo "FAIL a_pre: no products header: want 51 got $got"
  fresh ok;      got=$(APRE_PRODUCTS=2608 run_apre "$D" a_pre); grep -q _ocversions "$T/shd/log" && echo "FAIL a_pre: the versions table was read after the counts failed"
  # ---- box identity files from the password the laptop installed
  fresh ok; rm -rf "$T/id"; mkdir -p "$T/id"
  got=$(run_apre "$D" 'a_identity_files pc1202a "$T/id"'); [ "$got" = 0 ] || echo "FAIL a_identity_files control: want 0 got $got"
  mode600 "$T/id/env" && mode600 "$T/id/rec" || echo "FAIL a_identity_files: env or rec is not mode 600"
  [ "$(cat "$T/id/env" 2>/dev/null)" = "PC_ADMIN_PASSWORD=$PW0" ] || echo "FAIL a_identity_files: the env file is wrong"
  python3 -I -c 'import json,sys; r=json.load(open(sys.argv[1])); sys.exit(0 if r["source"].startswith("stub-source") and r["login_used"] is False and r["site"]=="pc1202a" and sys.argv[2] not in json.dumps(r) else 1)' "$T/id/rec" "$PW0" || echo "FAIL a_identity_files: the record is not the pc_lib shape, login_used is not false, or it holds the password"
  for bad in "-Abc" "ab'cd" "ab cd" ""; do rm -rf "$T/id"; mkdir -p "$T/id"; got=$(PWA=$bad run_apre "$D" 'a_identity_files pc1202a "$T/id"'); [ "$got" != 0 ] || echo "FAIL a_identity_files: the password '$bad' was accepted"; done
  # ---- every tier A row states the load path
  printf '{"a":1}\n{"b":2}\n{"c":3}\n' > "$T/rows.jsonl"
  got=$(run_apre "$D" 'tag_rows "$T/rows.jsonl" "load path: laptop prep record 2026-12-03T10:00:00Z"'); n=$(grep -c '"load_path": "load path: laptop prep record 2026-12-03T10:00:00Z"' "$T/rows.jsonl")
  [ "$got" = 0 ] && [ "$n" = 3 ] || echo "FAIL tag_rows: rc $got, $n of 3 rows tagged"
  : > "$T/empty.jsonl"; got=$(run_apre "$D" 'tag_rows "$T/empty.jsonl" x'); [ "$got" != 0 ] || echo "FAIL tag_rows: an empty rows file was accepted"
  printf '[1]\n' > "$T/arr.jsonl"; got=$(run_apre "$D" 'tag_rows "$T/arr.jsonl" x'); [ "$got" != 0 ] || echo "FAIL tag_rows: a row that is not an object was accepted"
  # ---- LAPTOP prep: the database steps. Control first.
  fresh ok;      got=$(run_prep "$D" a_prep); [ "$got" = 0 ] || echo "FAIL a_prep control (all good): want 0 got $got"
  python3 -I -c 'import json,re,sys; r=json.load(open(sys.argv[1])); sys.exit(0 if (r["orders"],r["products"],r["versions_table"],r["build"],r["prefix"])==(900,2609,"present","abc-123","wp_") and re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", r["at"]) and sys.argv[2] not in open(sys.argv[1]).read() else 1)' "$T/out/rec.json" "$PW0" || echo "FAIL a_prep: the record is wrong or holds the password"
  grep -q "^PC_ADMIN_PASSWORD_A=$PW0\$" "$T/out/rec.json.creds" && grep -q '^A_PREP_AT=20[0-9-]*T[0-9:]*Z$' "$T/out/rec.json.creds" || echo "FAIL a_prep: the creds lines are wrong"
  mode600 "$T/out/rec.json" && mode600 "$T/out/rec.json.creds" || echo "FAIL a_prep: the record or the creds lines are not mode 600"
  mode600 "$T/rt/my.cnf" || echo "FAIL a_prep: my.cnf is not mode 600"
  grep -q 'password\|pw-zq7' "$T/shd/log" && echo "FAIL a_prep: the database password is in an argv"
  grep -q "$PW0" "$T/shd/log" "$T/shd/stdin.sql" && echo "FAIL a_prep: the admin password is in an argv or in the SQL"
  grep -q 'UPDATE `wp_users`' "$T/shd/stdin.sql" || echo "FAIL a_prep: the identity UPDATE was not sent on stdin"
  grep -q 'op=install' "$T/shd/log" && echo "FAIL a_prep: a complete versions table was reinstalled"
  grep -q '/_build' "$T/shd/log" && echo "FAIL a_prep: the token was sent to /_build, which kind a passes to PHP (B5)"
  fresh ok; got=$(PREP_STATE_MISSING=1 run_prep "$D" a_prep)
  [ "$got" = 71 ] && [ ! -e "$T/out/rec.json" ] && ! grep -q . "$T/shd/log" ||
    echo "FAIL a_prep: unreadable R2 state must stop before database or site actions (rc $got)"
  fresh none;    got=$(run_prep "$D" a_prep); [ "$got" = 0 ] && grep -q 'op=install' "$T/shd/log" && grep -q '"versions_table": "installed"' "$T/out/rec.json" || echo "FAIL a_prep: a missing versions table is not installed and recorded (rc $got)"
  fresh two;     got=$(run_prep "$D" a_prep); [ "$got" = 0 ] && grep -q 'op=install' "$T/shd/log" || echo "FAIL a_prep: complete with 2 triggers was accepted without an install (rc $got)"
  fresh none;    got=$(OCV_INSTALL=partial run_prep "$D" a_prep); [ "$got" = 52 ] || echo "FAIL a_prep: install leaves 2 triggers: want 52 got $got"
  fresh none;    got=$(OCV_INSTALL=fail run_prep "$D" a_prep);    [ "$got" = 52 ] || echo "FAIL a_prep: install fails: want 52 got $got"
  fresh partial; got=$(OCV_INSTALL=partial run_prep "$D" a_prep); [ "$got" = 52 ] || echo "FAIL a_prep: 2 triggers stay 2: want 52 got $got"
  fresh ok;      got=$(APRE_ORDERS=899 run_prep "$D" a_prep);    [ "$got" = 51 ] || echo "FAIL a_prep: 899 orders: want 51 got $got"
  [ ! -e "$T/shd/stdin.sql" ] && [ ! -e "$T/out/rec.json.creds" ] || echo "FAIL a_prep: the identity was installed or the creds lines written after the orders failed"
  fresh ok;      got=$(APRE_PRODUCTS=2608 run_prep "$D" a_prep); [ "$got" = 51 ] || echo "FAIL a_prep: 2608 products: want 51 got $got"
  fresh ok;      got=$(APRE_PRODUCTS= run_prep "$D" a_prep);     [ "$got" = 51 ] || echo "FAIL a_prep: no products header: want 51 got $got"
  fresh ok;      got=$(APRE_PREFIX= run_prep "$D" a_prep);       [ "$got" = 60 ] || echo "FAIL a_prep: no table prefix: want 60 got $got"
  fresh ok;      got=$(IDENT_ROWS=0 run_prep "$D" a_prep);       [ "$got" = 61 ] && [ ! -e "$T/out/rec.json.creds" ] || echo "FAIL a_prep: 0 rows changed was accepted or creds lines written (rc $got)"
  for bad in abc "ab'cdefghijklmnopqrstuvwxyz0123456789"; do fresh ok; got=$(PHP_OUT=$bad run_prep "$D" a_prep); [ "$got" = 61 ] && [ ! -e "$T/out/rec.json.creds" ] || echo "FAIL a_prep: the php hash '$bad' was accepted (rc $got)"; done
  fresh ok;      got=$(BUILD_FAIL=1 run_prep "$D" a_prep);       [ "$got" = 0 ] && grep -q '"build": "unread"' "$T/out/rec.json" || echo "FAIL a_prep: an unreadable build id is not recorded as unread (rc $got)"
  fresh ok; mkdir -p "$T/repo"; ( cd "$T/repo" && git init -q . ); got=$(PREP_OUT=$T/repo/rec.json run_prep "$D" a_prep); [ "$got" = 70 ] && [ ! -e "$T/repo/rec.json" ] || echo "FAIL a_prep: an output path inside a git work tree was accepted (rc $got)"
  fresh ok;      got=$(PREP_OUT=$T/nodir/rec.json run_prep "$D" a_prep); [ "$got" = 70 ] || echo "FAIL a_prep: an output path with no parent was accepted (rc $got)"
  printf 'MYSQL_HOST=h\nMYSQL_USER=u\nMYSQL_PASSWORD=pw"x\nMYSQL_DATABASE=d\n' > "$T/my.env"; got=$(run_prep "$D" a_prep); [ "$got" != 0 ] || echo "FAIL a_prep: a database value with a quote was accepted"
}

suite_s2e() {  # ernst RV7-ONE: B1 to B4, S1, S2 and the ALLOW_PLAIN_BUILD guard, on the REAL text of the job's functions
  local up="site s: upload build X (was Y); reason: build changed" vf="site s: the site did not answer 200 after the update" nl=$'\n' g
  local rba="site s: ROLLING BACK the code to Y. The database was not changed." rbb="site s: ROLLING BACK to Y. NOTE: a rollback drops any write made between the snapshot and now." rd="site s: re-deployed Y"
  dfo() { g=$(run_dfo "$D" "$3"); [ "$g" = "$1" ] || echo "FAIL deploy_failed_ok: $2: want $1 got $g"; }
  dfo 0 "kind a, the s2d log shape" "$up$nl$vf$nl$rba$nl$rd"
  dfo 0 "B4: kind b with its REAL rollback text (ROLLING BACK to <id>. NOTE:)" "$up$nl$vf$nl$rbb$nl$rd"
  dfo 0 "b-dosql wait_build text (did not go live)" "$up${nl}the new build X did not go live in 60 s (last: none)$nl$rbb$nl$rd"
  dfo 0 "kind a wait text (did not go live)" "$up${nl}the new worker build X did not go live in 60 s (last: none)$nl$rba$nl$rd"
  dfo 1 "no upload line is not a deploy of the bundle" "$vf$nl$rba$nl$rd"
  dfo 1 "no rollback line" "$up$nl$vf$nl$rd"
  dfo 1 "a rollback that never re-deployed" "$up$nl$vf$nl$rba"
  dfo 1 "a refused update is not a plugin result" "site s: update refused; nothing was changed"
  dfo 1 "B1: no verify failure line at all (an infrastructure fault is not data)" "$up$nl$rba$nl$rd"
  dfo 1 "B1: the redaction read-back failed (real text), the verify step passed" "$up${nl}site s: UPLOADED, but the query-string redaction did NOT read back, so its logs are now OFF (or could not be turned off: read the line above); the update fails${nl}site s: verify the new build is live$nl$rba$nl$rd"
  dfo 1 "B1: the site map entry was not written (real text), the verify step passed" "$up${nl}site s: the site map entry did not record build X${nl}site s: verify the new build is live$nl$rba$nl$rd"
  dfo 1 "a text that only ends like the verify line is not the verify line" "$up${nl}site s: x the site did not answer 200 after the update$nl$rba$nl$rd"
  dfo 1 "B1: redaction read-back failed AND verify failed" "$up$nl$vf${nl}site s: UPLOADED, but the query-string redaction did NOT read back, so its logs are now OFF$nl$rba$nl$rd"
  dfo 1 "B1: the site map entry did not record, with verify" "$up$nl$vf${nl}site s: the site map entry did not record build X$nl$rba$nl$rd"
  dfo 1 "B1: the old build did not return after the rollback (real text), with verify" "$up$nl$vf$nl$rba$nl$rd${nl}site s: /_build did not return to Y after the rollback re-deploy"
  dfo 1 "B1: the rollback was REFUSED, with verify" "$up$nl$vf$nl$rba$nl$rd${nl}site s: the rollback was REFUSED: its build and this config do not fit"
  dfo 1 "B1: the data restore FAILED (kind b), with verify" "$up$nl$vf$nl$rbb$nl$rd${nl}site s: the data restore FAILED; the snapshot is b/_snapshots/k"
  # The line below is what deploy/wfp/site prints; deploy/wfp/tests/rollback-build-test.sh pins it (this suite runs without deploy/wfp/site).
  dfo 1 "#4861: a data restore that sent nothing (real text), with verify" "$up$nl$vf$nl$rbb$nl$rd${nl}site s: the data restore FAILED; nothing was sent, so the data was NOT restored and NOT changed. The snapshot is b/_snapshots/k"
  dfo 1 "NOT re-deployed, with verify" "$up$nl$vf$nl$rba$nl$rd${nl}site s: no saved build artifact of this site's recorded build; the old code is NOT re-deployed."
  dfo 1 "a stop on the recovery hold after the re-deploy, with verify" "$up$nl$vf$nl$rba$nl$rd${nl}site s: update STOPPED before the rollback record apply: the recovery hold could not be read again"
  dfo 1 "ROLLBACK LEFT, with verify" "$up$nl$vf$nl$rba$nl$rd${nl}site s: ROLLBACK LEFT key k"
  # s2e-b STOP: HTTP_ALLOW_HOSTS, absent or (tier b) exactly the default read from the deploy code
  local hd; hd=$(grep -o "DEFAULT_HTTP_ALLOW_HOSTS = '[^']*'" "$SPK/http-allow.mjs" | sed "s/.*= '//; s/'$//")
  [ -n "$hd" ] || echo "FAIL http-allow: the default list could not be read from runtime/http-allow.mjs"
  g=$(run_hosts "$D" b "absent (engine default)"); [ "$g" = 0 ] || echo "FAIL http_allow_ok: tier b absent: want 0 got $g"
  g=$(run_hosts "$D" a "absent (engine default)"); [ "$g" = 0 ] || echo "FAIL http_allow_ok: tier a absent: want 0 got $g"
  g=$(run_hosts "$D" b "$hd");                     [ "$g" = 0 ] || echo "FAIL http_allow_ok: tier b with exactly the default list (the s2e-b case): want 0 got $g"
  g=$(run_hosts "$D" a "$hd");                     [ "$g" = 0 ] || echo "FAIL http_allow_ok: tier a with exactly the default list (the s2e-a case): want 0 got $g"
  g=$(run_hosts "$D" b "$hd,.example.org");        [ "$g" != 0 ] || echo "FAIL http_allow_ok: tier b with the default plus a host was accepted"
  g=$(run_hosts "$D" b ".wordpress.org");          [ "$g" != 0 ] || echo "FAIL http_allow_ok: tier b with part of the default was accepted"
  g=$(run_hosts "$D" b "*");                       [ "$g" != 0 ] || echo "FAIL http_allow_ok: tier b with * was accepted"
  g=$(run_hosts "$D" b "");                        [ "$g" != 0 ] || echo "FAIL http_allow_ok: tier b with an EMPTY list (denies every host) was accepted"
  g=$(run_hosts "$D" b "$hd" /nonexistent-app);    [ "$g" != 0 ] || echo "FAIL http_allow_ok: tier b with an unreadable default was accepted"
  g=$(run_hosts "$D" b "" /nonexistent-app);      [ "$g" != 0 ] || echo "FAIL http_allow_ok: an EMPTY value with an UNREADABLE (empty) default was accepted (\"\" = \"\")"
  mkdir -p "$T/ha-app"; sed "s/\.wordpress\.org,\.woocommerce\.com,\.gravatar\.com/.changed.example,.other.example/" "$SPK/http-allow.mjs" > "$T/ha-app/http-allow.mjs"
  g=$(run_hosts "$D" b ".changed.example,.other.example" "$T/ha-app"); [ "$g" = 0 ] || echo "FAIL http_allow_ok: the default is not read from http-allow.mjs (a changed file must change what is accepted): want 0 got $g"
  g=$(run_hosts "$D" b "$hd" "$T/ha-app");                              [ "$g" != 0 ] || echo "FAIL http_allow_ok: the old default was accepted after the code changed it"
  # B3: stage stops the job by itself under `|| drc=$?`
  python3 -I -c 'import os, sys, tarfile, io
good, cut = sys.argv[1:3]
t = tarfile.open(good, "w:gz")
def f(n, d):
    i = tarfile.TarInfo(n); i.size = len(d); t.addfile(i, io.BytesIO(d))
f("build/build-id.js", b"export default \"0123456789ab-wooprimed\";\n"); f("build/big", os.urandom(400000)); t.close()
b = open(good, "rb").read(); open(cut, "wb").write(b[: len(b) * 6 // 10])' "$T/stg-good.tgz" "$T/stg-cut.tgz"
  g=$(run_stage "$D" "$T/stg-good.tgz");        [ "$g" = "REACHED${nl}rc=0" ] || echo "FAIL stage: a good tarball must stage and return: got '$g'"
  g=$(run_stage "$D" "$T/stg-cut.tgz");         [ "$g" = "rc=39" ] || echo "FAIL B3 stage: a cut tarball (tar fails, build-id.js already out) must stop the job with 39 under || : got '$g'"
  g=$(run_stage "$D" "$T/stg-good.tgz" chown);  [ "$g" = "rc=39" ] || echo "FAIL B3 stage: a chown that fails must stop with 39: got '$g'"
  g=$(run_stage "$D" "$T/stg-good.tgz" rm);     [ "$g" = "rc=39" ] || echo "FAIL B3 stage: an rm -rf that fails must stop with 39: got '$g'"
  # B1: the site read back after a rollback
  g=$(run_rb "$D" 0123456789ab-a 200 0123456789ab-a); [ "$g" = 0 ] || echo "FAIL rolled_back_ok: the old id and a 200 front page: want 0 got $g"
  g=$(run_rb "$D" fedcba987654-a 200 0123456789ab-a); [ "$g" = 1 ] || echo "FAIL B1 rolled_back_ok: another build id is live after the rollback: want 1 got $g"
  g=$(run_rb "$D" 0123456789ab-a 503 0123456789ab-a); [ "$g" = 1 ] || echo "FAIL B1 rolled_back_ok: the front page answers 503 after the rollback: want 1 got $g"
  g=$(run_rb "$D" "" 200 0123456789ab-a);             [ "$g" = 1 ] || echo "FAIL B1 rolled_back_ok: the live id is not readable: want 1 got $g"
  g=$(run_rb "$D" "" 200 "");                         [ "$g" = 1 ] || echo "FAIL B1 rolled_back_ok: an empty live id equals an empty old id and was accepted: want 1 got $g"
  g=$(run_rb "$D" 0123456789ab-a 200 "");             [ "$g" = 1 ] || echo "FAIL B1 rolled_back_ok: no old id to compare with: want 1 got $g"
  # the ALLOW_PLAIN_BUILD guard
  for k in "pc1202a 0 0" "pc1202b 0 0" "pc1202c 0 43" "prod 0 43" "pc1202a 1 43" "pc1202b 1 43" "pc1202a 01 43"; do set -- $k
    g=$(run_plain "$D" "$1" "${2:-}"); [ "$g" = "$3" ] || echo "FAIL plain_guard site '$1' BUILD '${2:-}': want $3 got $g"; done
  g=$(run_plain "$D" "" 0); [ "$g" = 43 ] || echo "FAIL plain_guard: an empty site must be refused: got $g"
  g=$(run_plain "$D" pc1202a ""); [ "$g" = 43 ] || echo "FAIL plain_guard: an empty BUILD must be refused: got $g"
  # S1: a repeated build id; S2: one row per slug
  g=$(run_ids "$D" b $'b p1 aaaaaaaaaaaa\nb p2 bbbbbbbbbbbb\n'); [ "$g" = 0 ] || echo "FAIL ids_ok: two bundles with two ids: want 0 got $g"
  g=$(run_ids "$D" b $'b p1 aaaaaaaaaaaa\nb p2 aaaaaaaaaaaa\n'); [ "$g" != 0 ] || echo "FAIL S1 ids_ok: two slugs with the SAME build id were accepted"
  g=$(run_ids "$D" b $'b p1 aaaaaaaaaaaa\nb p1 bbbbbbbbbbbb\n'); [ "$g" != 0 ] || echo "FAIL ids_ok: a repeated slug was accepted"
  g=$(run_ids "$D" b $'b p1 aaaaaaaaaaaa\na p2 bbbbbbbbbbbb\n'); [ "$g" != 0 ] || echo "FAIL ids_ok: a line of another tier was accepted"
  # RULING BRICK: a bricked b site is replaced only after its removal reads back gone, and the next bundle is then a fresh add with the store reloaded
  g=$(run_brick "$D" 0 "site remove pc1202b: done, every part is gone"); [ "$g" = "rc=0 ADDED='' B=0 S=0 w=waited rbw=y" ] || echo "FAIL brick_replace_b: a clean removal must reset the site list, B_ADDED and STORE_DONE: got '$g'"
  g=$(run_brick "$D" 0 "site remove pc1202b: done");                      [ "$g" = "rc=48 ADDED=' pc1202b' B=1 S=1 w=nowait rbw=n" ] || echo "FAIL brick_replace_b: a removal that does not read every part gone must stop (48) and reset nothing: got '$g'"
  g=$(run_brick "$D" 3 "every part is gone");                              [ "$g" = "rc=47 ADDED=' pc1202b' B=1 S=1 w=nowait rbw=n" ] || echo "FAIL brick_replace_b: a removal that fails (even printing the phrase) must stop (47) and reset nothing: got '$g'"
  # #1696 M8: brick_mask reads each of the five outputs ONCE into a variable and adds that variable; an empty or failed read stops (rc 1)
  g=$(run_mask "$D" ok); [ "$g" = "rc=0 added=admin-password=val-admin_password;operator-token=val-spike_token;snapshot-token=val-snapshot_token;invoice-token=val-invoice_token;wp-salt=val-wp_salt; reads=5" ] || echo "FAIL brick_mask: one read per output, the same value added with its class: got '$g'"
  g=$(run_mask "$D" empty); case $g in rc=1\ *) ;; *) echo "FAIL brick_mask: an empty read must stop with rc 1: got '$g'";; esac
  g=$(run_mask "$D" fail);  case $g in rc=1\ *) ;; *) echo "FAIL brick_mask: a failed read must stop with rc 1: got '$g'";; esac
  local r1='{"slug":"p1"}\n' r2='{"slug":"p2"}\n' rc='{"slug":"pc-known-bad"}\n'
  g=$(run_rows "$D" "$r1$rc$r2$rc" p1 p2);  [ "$g" = 0 ] || echo "FAIL rows_ok: one row per slug and the control rows: want 0 got $g"
  g=$(run_rows "$D" "$r1$rc" p1 p2);        [ "$g" != 0 ] || echo "FAIL S2 rows_ok: a plugin with no row was accepted"
  g=$(run_rows "$D" "$r1$r2$r2$rc" p1 p2);  [ "$g" != 0 ] || echo "FAIL S2 rows_ok: a plugin with two rows was accepted"
  g=$(run_rows "$D" "$r1$r2$rc" p1);        [ "$g" != 0 ] || echo "FAIL S2 rows_ok: a row of a plugin that is not this box's was accepted"
  g=$(run_rows "$D" NOFILE p1);             [ "$g" != 0 ] || echo "FAIL S2 rows_ok: no rows file was accepted"
  g=$(run_rows "$D" "$rc" p1);              [ "$g" != 0 ] || echo "FAIL S2 rows_ok: a file of control rows only was accepted"
}

suite_tf() {  # #1696 M1: a failed or empty read of one of the five secrets of a site is a failure; the others are still masked; finalize stops only for the site this job owns (SITE)
  local g o cls n="admin_password:admin-password spike_token:operator-token snapshot_token:snapshot-token invoice_token:invoice-token wp_salt:wp-salt"
  g=$(run_tf "$D" ok tf_secrets pc1202b); case $g in "rc=0 n=5 added=admin-password=val-pc1202b-admin_password;operator-token=val-pc1202b-spike_token;snapshot-token=val-pc1202b-snapshot_token;invoice-token=val-pc1202b-invoice_token;wp-salt=val-pc1202b-wp_salt;") ;; *) echo "FAIL tf_secrets: five reads, each value added with its class: got '$g'" ;; esac
  for o in $n; do
    g=$(run_tf "$D" "empty:${o%%:*}" tf_secrets pc1202b); case $g in "rc=1 n=4 "*) ;; *) echo "FAIL tf_secrets: an EMPTY read of ${o%%:*} must return 1 and still add the other four: got '$g'" ;; esac
    g=$(run_tf "$D" "fail:${o%%:*}" tf_secrets pc1202b);  case $g in "rc=1 n=4 "*) ;; *) echo "FAIL tf_secrets: a FAILED read of ${o%%:*} (it printed a value and returned 1) must return 1 and add only the other four: got '$g'" ;; esac
    g=$(run_tf "$D" "empty:${o%%:*}" tf_final pc1202b); case $g in "rc=1 "*) ;; *) echo "FAIL tf_final: an empty read of ${o%%:*} on the OWNED site must stop (1): got '$g'" ;; esac
    g=$(run_tf "$D" "fail:${o%%:*}" tf_final pc1202b);  case $g in "rc=1 "*) ;; *) echo "FAIL tf_final: a failed read of ${o%%:*} on the OWNED site must stop (1): got '$g'" ;; esac
    g=$(run_tf "$D" "empty:${o%%:*}" tf_final pc1202a); case $g in "rc=0 "*) ;; *) echo "FAIL tf_final: an empty read on a site this job does not own must not stop: got '$g'" ;; esac
  done
  g=$(run_tf "$D" ok tf_final pc1202b); case $g in "rc=0 n=5 "*) ;; *) echo "FAIL tf_final: a full read of the owned site: want 0 and 5 values: got '$g'" ;; esac
}
run_ai() {  # run_ai <dir> <tier> <placement> <host label> <ocv>: the REAL ainputs block, INCLUDING its call line, run in ONE shell under set -euo pipefail (F1) over made input files; prints rc (1 for any stop; the exit code 21 is checked apart), the reason and the three values
  ( w=$(mktemp -d "$T/ai.XXXXXX"); printf %s "$3" > "$w/a-placement"; printf %s "$4" > "$w/a-host-label"; printf %s "$5" > "$w/a-ocv"
    [ "$3" != UNSET ] || rm -f "$w/a-placement"
    rc=0; out=$( set -euo pipefail; TIER=$2; RT=$w; log() { echo "$*"; }; eval "$(extract "$1/pc1202-s2-job.sh" ainputs)"; echo "$A_PLACEMENT|$A_HOST_LABEL|$A_OCV" 2>&1 ) || rc=$?
    case $rc in 0) echo "rc=0 $out" ;; 21) echo "rc=1 exit21 $out" ;; *) echo "rc=1 exit$rc $out" ;; esac )
}
run_te() {  # run_te <dir> <tier> <placement>: the KIND and PLACEMENT the REAL tier_env exports for a `site` call, after the real ainputs block ran in the same shell
  ( w=$(mktemp -d "$T/te.XXXXXX"); if [ "$2" = a ]; then printf %s "$3" > "$w/a-placement"; printf %s "PlanetScale us-east PS-10" > "$w/a-host-label"; printf %s 0 > "$w/a-ocv"
    else printf none > "$w/a-placement"; printf none > "$w/a-host-label"; printf none > "$w/a-ocv"; fi
    set -euo pipefail; TIER=$2; RT=$w; log() { echo "$*"; }; unset KIND PLACEMENT; eval "$(extract "$1/pc1202-s2-job.sh" ainputs)"; tier_env; echo "KIND=${KIND:-} PLACEMENT=${PLACEMENT:-}" )
}
run_st() {  # run_st <dir> <scenario code>: the REAL stoptrap block under set -euo pipefail, then the scenario; prints rc and STOP.txt (or none)
  ( w=$(mktemp -d "$T/st.XXXXXX"); mkdir -p "$w/out"; rc=0
    { echo 'set -euo pipefail'; echo "RT=$w; OUT=$w/out"; extract "$1/pc1202-s2-job.sh" stoptrap; echo "$2"; } > "$w/s.sh"
    bash "$w/s.sh" > /dev/null 2>&1 || rc=$?
    echo "rc=$rc $(cat "$w/out/STOP.txt" 2> /dev/null || echo none)" )
}
run_fin() {  # run_fin <dir> <ok|norav> <job exit code>: the REAL finalize function (text of the job) with the real stoptrap block, over stub scan and redact scripts; prints rc, whether out.tgz is there, and STOP.txt
  ( w=$(mktemp -d "$T/fin.XXXXXX"); mkdir -p "$w/out" "$w/stage" "$w/s"; rc=0
    printf 'import sys\nsys.exit(0)\n' > "$w/s/scan.py"; cp "$w/s/scan.py" "$w/s/redact.py"
    printf 'x\n' > "$w/vals.extra"; printf 'CLOUDFLARE_API_TOKEN=tok-zq9\n' > "$w/creds.env"; printf 'a job log line\n' > "$w/job.raw"; [ "$2" != norav ] || rm -f "$w/job.raw"
    { echo 'set -euo pipefail'; echo "RT=$w; OUT=$w/out; O=$w/stage; RAW=$w/job.raw; S=$w/s; SITE_A=pc1202a; ADDED=''"; echo 'log() { :; }; tf_final() { return 0; }'
      extract "$1/pc1202-s2-job.sh" stoptrap
      sed -n '/^finalize() {/,/^}/p' "$1/pc1202-s2-job.sh" |
        if [ "$2" = handled ]; then
          awk '/^  FSTEP=copy_log/ { print "  local probe; probe=$(false; printf ok)" } { print }'
        else cat; fi
      echo 'trap finalize EXIT'; echo "exit $3"; } > "$w/s.sh"
    ( cd "$w" && bash "$w/s.sh" > /dev/null 2>&1 ) || rc=$?
    echo "rc=$rc tgz=$([ -s "$w/out/out.tgz" ] && echo yes || echo no) $(cat "$w/out/STOP.txt" 2> /dev/null || echo none)" )
}
run_dgo() {  # run_dgo <dir> <log text>: the REAL edgeunmeasured block on a made deploy log; prints the status
  ( set -uo pipefail; printf '%s\n' "$2" > "$T/dgo.log"; eval "$(extract "$1/pc1202-s2-job.sh" edgeunmeasured)"; deploy_edge_unmeasured_ok "$T/dgo.log"; echo $? )
}
suite_dg() {  # pagefeather#1857: the REAL text of the a1t deploy log (2026-12-07); only the guest page-cache reads failing, the build live, is an edge-unmeasured condition
  local nl=$'\n' g up="site pc1202a: upload build B (was A); reason: build changed, config changed" live="  worker build B live after 1 s" upd="site pc1202a: updated A -> B"
  local op="PASS  operator GET /: x-d1-failures 0${nl}PASS  operator GET /?post_type=product: x-d1-failures 0" oc="PASS  /_ocversions: no versions table, OBJECT_CACHE_VERSIONS is off (options stay per request)"
  local g1="FAIL  guest GET /: second answer is not a HIT (cf-cache-status [MISS], cache-control [no-cache]); the page is not edge-cached. Read x-d1-failures as the operator (check 1) for the cause"
  local g2="FAIL  guest GET /?post_type=product: second answer is not a HIT (cf-cache-status [EXPIRED], cache-control [no-cache]); the page is not edge-cached."
  local base="$up$nl$live$nl$upd" tail3="${nl}site check: FAILED (3)${nl}site pc1202a: UPDATED, but the post-install check FAILED (read it above); the new build stays live."
  dg() { g=$(run_dgo "$D" "$3"); [ "$g" = "$1" ] || echo "FAIL deploy_edge_unmeasured_ok: $2: want $1 got $g"; }
  dg 0 "the real a1t shape, 3 guest checks" "$base$nl$op$nl$g1$nl$g2$nl$g1$nl$oc$tail3"
  dg 0 "one guest check, count 1" "$base$nl$op$nl$g1$nl$oc${nl}site check: FAILED (1)"
  dg 1 "a count that is not the number of guest failures" "$base$nl$op$nl$g1$nl$g2$nl$oc${nl}site check: FAILED (3)"
  dg 1 "an operator read failed too" "$base$nl$op${nl}FAIL  operator GET /?product=x: x-d1-failures 2$nl$g1${nl}site check: FAILED (2)"
  dg 1 "a /_ocversions failure with the guest ones" "$base$nl$op$nl$g1${nl}FAIL  /_ocversions: table incomplete${nl}site check: FAILED (2)"
  dg 1 "a count that agrees with the guest failures while another check failed" "$base$nl$op$nl$g1${nl}FAIL  /_ocversions: table incomplete${nl}site check: FAILED (1)"
  dg 1 "FAILED (0): no failed guest check at all" "$base$nl$op${nl}site check: FAILED (0)"
  dg 1 "no operator pass line" "$base$nl$g1${nl}site check: FAILED (1)"
  dg 1 "a stop on the recovery hold" "$base$nl$op$nl$g1$nl$oc${nl}site pc1202a: update STOPPED before the record apply: the recovery hold could not be read again${nl}site check: FAILED (1)"
  dg 1 "the check passed" "$base$nl$op${nl}site check: passed"
  dg 1 "no upload line" "$live$nl$upd$nl$op$nl$g1${nl}site check: FAILED (1)"
  dg 1 "the build was not shown live" "$up$nl$upd$nl$op$nl$g1${nl}site check: FAILED (1)"
  dg 1 "no updated line" "$up$nl$live$nl$op$nl$g1${nl}site check: FAILED (1)"
  dg 1 "a rolled back update" "$base$nl$op$nl$g1${nl}site check: FAILED (1)${nl}site pc1202a: ROLLING BACK the code to A."
  dg 1 "a refused text with guest failures" "$base$nl$op$nl$g1${nl}site check: FAILED (1)${nl}site pc1202a: the rollback was REFUSED"
  dg 1 "the redaction read-back failed" "$base$nl$op$nl$g1${nl}site check: FAILED (1)${nl}site pc1202a: UPLOADED, but the query-string redaction did NOT read back"
}
suite_st() {  # #1852: an exit before finalize, a set -e death in the main flow and one inside finalize all ship STOP.txt with source text and an exit code; no value, no log line
  local g
  g=$(run_st "$D" 'exit 18');                               [ "$g" = "rc=18 STOPPED: exit 18 before finalize" ] || echo "FAIL stoptrap: an early explicit exit 18: got '$g'"
  g=$(run_st "$D" 'v=$(false; echo hi) || true; w=$(cat /nonexistent-zq9 2> /dev/null) || true; exit 0'); [ "$g" = "rc=0 none" ] || echo "FAIL stoptrap: a failure inside a handled command substitution put a STOP.txt in a good run: got '$g'"
  g=$(run_st "$D" 'exit 0');                                [ "$g" = "rc=0 none" ] || echo "FAIL stoptrap: a clean exit must leave no STOP.txt: got '$g'"
  g=$(run_st "$D" 'false || true; if false; then :; fi; ls /nonexistent-zq9 > /dev/null 2>&1 || true; exit 0'); [ "$g" = "rc=0 none" ] || echo "FAIL stoptrap: a failure a caller handled put a STOP.txt in a good run: got '$g'"
  g=$(run_st "$D" 'TOKV=secret-zq9; ls "/nonexistent/$TOKV" > /dev/null 2>&1')
  case $g in "rc="[0-9]*" STOPPED: rc "[0-9]*" at line "[0-9]*': ls "/nonexistent/$TOKV"'*) ;; *) echo "FAIL stoptrap: a set -e death in the main flow must name the rc, the line and the command text: got '$g'" ;; esac
  case $g in *secret-zq9*) echo "FAIL stoptrap: a VALUE reached STOP.txt: got '$g'" ;; esac
  g=$(run_st "$D" 'eval "ls /nonexistent/$(printf "a%.0s" $(seq 400))" > /dev/null 2>&1'); [ "${#g}" -le 330 ] || echo "FAIL stoptrap: the note is not cut to 300 characters (${#g})"
  g=$(run_st "$D" 'eval "$(printf "ls /nonexistent/\001x")" > /dev/null 2>&1'); [ -z "$(printf %s "${g#rc=* }" | LC_ALL=C tr -d '[:print:]')" ] || echo "FAIL stoptrap: a non-printable character reached STOP.txt"
  g=$(run_fin "$D" ok 0);    [ "$g" = "rc=0 tgz=yes none" ] || echo "FAIL finalize: a good job: got '$g'"
  g=$(run_fin "$D" handled 0); [ "$g" = "rc=0 tgz=yes none" ] || echo "FAIL finalize: a handled substitution left STOP.txt after a good ship: got '$g'"
  g=$(run_fin "$D" ok 5);    [ "$g" = "rc=5 tgz=yes none" ] || echo "FAIL finalize: a non-zero job rc after a good ship is not a stop (no STOP.txt): got '$g'"
  g=$(run_fin "$D" norav 0)
  [ "$g" = "rc=1 tgz=no STOPPED: exit 1 in finalize step copy_log" ] || echo "FAIL finalize: a set -e death INSIDE finalize must ship STOP.txt with the step label: got '$g'"
}
suite_ps() {  # #1820: tier a on PlanetScale. The placement and the host come from inputs, and a site with OBJECT_CACHE_VERSIONS=0 (no triggers) passes; every guard has a mutant
  local g c
  # the inputs
  g=$(run_ai "$D" a aws:us-east-1 "PlanetScale us-east PS-10" 0);  [ "$g" = "rc=0 aws:us-east-1|PlanetScale us-east PS-10|0" ] || echo "FAIL read_a_inputs control: tier a on PlanetScale: got '$g'"
  g=$(run_ai "$D" a aws:us-east-1 "Some Host 1" 1);                [ "$g" = "rc=0 aws:us-east-1|Some Host 1|1" ] || echo "FAIL read_a_inputs: ocv 1: got '$g'"
  g=$(run_ai "$D" b none none none);                               [ "$g" = "rc=0 none|none|none" ] || echo "FAIL read_a_inputs: tier b with none: got '$g'"
  g=$(run_ai "$D" b aws:us-east-1 "PlanetScale us-east PS-10" 0);  case $g in "rc=1 "*) ;; *) echo "FAIL read_a_inputs: tier b must take none: got '$g'" ;; esac
  for c in "" "us-east-1" "AWS:us-east-1" "aws:" "aws:us east" "aws:us-east-1;x" 'aws:$(x)aaa'; do
    g=$(run_ai "$D" a "$c" "PlanetScale us-east PS-10" 0); case $g in "rc=1 "*) ;; *) echo "FAIL read_a_inputs: the placement '$c' was accepted: '$g'" ;; esac; done
  g=$(run_ai "$D" a aws:us-east-1 "PlanetScale us-east PS-10" 2); case $g in "rc=1 exit21 CHECK: a-ocv is not 0 or 1: STOP") ;; *) echo "FAIL ainputs: bad input must exit 21 with the reason in the log: got '$g'" ;; esac
  g=$(run_ai "$D" a UNSET "PlanetScale us-east PS-10" 0);          case $g in "rc=1 "*) ;; *) echo "FAIL read_a_inputs: a missing placement file was accepted: '$g'" ;; esac
  for c in "" "ab" 'PlanetScale; rm' 'Plan"et' 'x`y`zz' "$(printf 'a\nb cde')"; do
    g=$(run_ai "$D" a aws:us-east-1 "$c" 0); case $g in "rc=1 "*) ;; *) echo "FAIL read_a_inputs: the host label '$c' was accepted: '$g'" ;; esac; done
  for c in "" 2 00 x "0 "; do g=$(run_ai "$D" a aws:us-east-1 "PlanetScale us-east PS-10" "$c"); case $g in "rc=1 "*) ;; *) echo "FAIL read_a_inputs: the ocv '$c' was accepted: '$g'" ;; esac; done
  # the placement a `site` call gets is the input
  g=$(run_te "$D" a aws:us-east-1);   [ "$g" = "KIND=a PLACEMENT=aws:us-east-1" ] || echo "FAIL tier_env: tier a with aws:us-east-1: got '$g'"
  g=$(run_te "$D" a gcp:us-central1); [ "$g" = "KIND=a PLACEMENT=gcp:us-central1" ] || echo "FAIL tier_env: the placement must follow the input: got '$g'"
  g=$(run_te "$D" b none);            [ "$g" = "KIND= PLACEMENT=" ] || echo "FAIL tier_env: tier b must export nothing: got '$g'"
  # the box a_pre on a site with OBJECT_CACHE_VERSIONS=0 (no triggers)
  fresh none;    got=$(AOCV=0 run_apre "$D" a_pre); [ "$got" = 0 ] || echo "FAIL a_pre ocv 0: no table, no trigger is the passing state: want 0 got $got"
  grep -q 'op=install' "$T/shd/log" && echo "FAIL a_pre ocv 0: it installed something"
  grep -q 'OBJECT_CACHE_VERSIONS=0 read back' "$T/o/conditions.txt" && grep -q 'PlanetScale us-east PS-10 has none' "$T/o/conditions.txt" || echo "FAIL a_pre ocv 0: conditions.txt does not name the recorded flag and the real host"
  grep -qiE 'azure|wpref' "$T/o/conditions.txt" && echo "FAIL a_pre ocv 0: conditions.txt names Azure or wpref"
  fresh ok;      got=$(AOCV=0 run_apre "$D" a_pre); [ "$got" = 60 ] || echo "FAIL a_pre ocv 0: a complete table with triggers on a site that records none: want 60 got $got"
  fresh partial; got=$(AOCV=0 run_apre "$D" a_pre); [ "$got" = 60 ] || echo "FAIL a_pre ocv 0: a table with 2 triggers: want 60 got $got"
  fresh two;     got=$(AOCV=0 run_apre "$D" a_pre); [ "$got" = 60 ] || echo "FAIL a_pre ocv 0: a table, 2 triggers, complete: want 60 got $got"
  fresh trigonly; got=$(AOCV=0 run_apre "$D" a_pre); [ "$got" = 60 ] || echo "FAIL a_pre ocv 0: a trigger with no table: want 60 got $got"
  fresh notok;   got=$(AOCV=0 run_apre "$D" a_pre); [ "$got" = 60 ] || echo "FAIL a_pre ocv 0: an answer with ok false: want 60 got $got"
  fresh none;    got=$(AOCV=1 run_apre "$D" a_pre); [ "$got" = 60 ] || echo "FAIL a_pre ocv 1: no table on a site that records the versions: want 60 got $got"
  fresh ok;      got=$(AOCV=1 run_apre "$D" a_pre); [ "$got" = 0 ] && grep -q 'versions table complete with 3 triggers' "$T/o/conditions.txt" || echo "FAIL a_pre ocv 1: the complete table must still pass and be stated (rc $got)"
  fresh none;    got=$(AOCV=0 APRE_PRODUCTS=2608 run_apre "$D" a_pre); [ "$got" = 51 ] || echo "FAIL a_pre ocv 0: 2608 products must still stop: want 51 got $got"
  # the laptop prep on a site with OBJECT_CACHE_VERSIONS=0
  fresh none;    got=$(A_OCV=0 run_prep "$D" a_prep); [ "$got" = 0 ] || echo "FAIL a_prep ocv 0: no table, no trigger passes: want 0 got $got"
  grep -q 'op=install' "$T/shd/log" && echo "FAIL a_prep ocv 0: it installed the versions table (no triggers exist on this provider)"
  grep -q '"versions_table": "none"' "$T/out/rec.json" || echo "FAIL a_prep ocv 0: the record does not say none"
  fresh ok;      got=$(A_OCV=0 run_prep "$D" a_prep); [ "$got" = 52 ] || echo "FAIL a_prep ocv 0: a complete table on a site that records none: want 52 got $got"
  fresh partial; got=$(A_OCV=0 run_prep "$D" a_prep); [ "$got" = 52 ] || echo "FAIL a_prep ocv 0: a table with 2 triggers: want 52 got $got"
  grep -q 'op=install' "$T/shd/log" && echo "FAIL a_prep ocv 0: it installed over an unexpected table"
  fresh trigonly; got=$(A_OCV=0 run_prep "$D" a_prep); [ "$got" = 52 ] || echo "FAIL a_prep ocv 0: a trigger with no table: want 52 got $got"
  fresh notok;   got=$(A_OCV=0 run_prep "$D" a_prep); [ "$got" = 52 ] || echo "FAIL a_prep ocv 0: an answer with ok false: want 52 got $got"
  fresh none;    got=$(A_OCV=1 run_prep "$D" a_prep); [ "$got" = 0 ] && grep -q 'op=install' "$T/shd/log" || echo "FAIL a_prep ocv 1: a missing table is still installed (rc $got)"
  # the database password file: private, and no other key may carry it to the box
  fresh ok; chmod 644 "$T/my.env"; got=$(A_OCV=0 run_prep "$D" a_prep); [ "$got" = 1 ] && ! grep -q . "$T/shd/log" || echo "FAIL a_prep: a group or world readable A_MYSQL_ENV was accepted (rc $got)"
  fresh ok; chmod 640 "$T/my.env"; got=$(A_OCV=0 run_prep "$D" a_prep); [ "$got" = 1 ] || echo "FAIL a_prep: a group readable A_MYSQL_ENV was accepted (rc $got)"
  fresh none; chmod 600 "$T/my.env"; got=$(A_OCV=0 run_prep "$D" a_prep); [ "$got" = 0 ] || echo "FAIL a_prep: a 0600 A_MYSQL_ENV was refused (rc $got)"
  g=$(run_ck "$D" a "CLOUDFLARE_API_TOKEN=tokzq9\nCLOUDFLARE_ACCOUNT_ID=acc01\nPC_LOG_TOKEN=logzq9\nPC_ADMIN_PASSWORD_A=pwzq9secretvalue\nA_PREP_AT=2026-12-03T10:00:00Z\nMYSQL_PASSWORD=pwzq9dbvalue\n")
  case $g in "rc=1 "*"not in the fixed set of tier a") ;; *) echo "FAIL creds_keys_ok: a MYSQL_PASSWORD line in the box creds.env must stop (R10): got '$g'" ;; esac
}
suite_ck() {  # #1696 M2: the key names of creds.env are the fixed set of the tier before the file is sourced; the reason never holds a value
  local g b='CLOUDFLARE_API_TOKEN=tokzq9\nCLOUDFLARE_ACCOUNT_ID=acc01\nPC_LOG_TOKEN=logzq9\n' a k
  a="${b}PC_ADMIN_PASSWORD_A=pwzq9secretvalue\nA_PREP_AT=2026-12-03T10:00:00Z\n"
  g=$(run_ck "$D" b "$b");                                    [ "$g" = "rc=0 " ] || echo "FAIL creds_keys_ok: tier b with its 3 keys: want 0 got '$g'"
  g=$(run_ck "$D" a "$a");                                    [ "$g" = "rc=0 " ] || echo "FAIL creds_keys_ok: tier a with its 5 keys: want 0 got '$g'"
  g=$(run_ck "$D" b "\n${b}\n");                              [ "$g" = "rc=0 " ] || echo "FAIL creds_keys_ok: blank lines are allowed: want 0 got '$g'"
  g=$(run_ck "$D" b "CLOUDFLARE_API_TOKEN=tokzq9\nCLOUDFLARE_ACCOUNT_ID=acc01\nPC_LOG_TOKEN=logzq9");  [ "$g" = "rc=0 " ] || echo "FAIL creds_keys_ok: no newline at the end of the last line: want 0 got '$g'"
  g=$(run_ck "$D" b "${b}EXTRA_SECRET=pwzq9secretvalue\n");   case $g in "rc=1 creds.env line 4 has a key that is not in the fixed set of tier b") ;; *) echo "FAIL creds_keys_ok: an extra key on tier b must stop and name the line, not the key: got '$g'" ;; esac
  g=$(run_ck "$D" b "$a");                                    case $g in "rc=1 creds.env line 4 has a key that is not in the fixed set of tier b") ;; *) echo "FAIL creds_keys_ok: the tier a keys on a tier b box must stop, naming the line: got '$g'" ;; esac
  g=$(run_ck "$D" a "${b}PC_ADMIN_PASSWORD_A=pwzq9secretvalue\n");  case $g in "rc=1 "*A_PREP_AT*) ;; *) echo "FAIL creds_keys_ok: tier a without A_PREP_AT must stop: got '$g'" ;; esac
  g=$(run_ck "$D" b "CLOUDFLARE_API_TOKEN=tokzq9\nCLOUDFLARE_ACCOUNT_ID=acc01\n"); case $g in "rc=1 "*PC_LOG_TOKEN*) ;; *) echo "FAIL creds_keys_ok: a missing key must stop and name it: got '$g'" ;; esac
  g=$(run_ck "$D" b "${b}PC_LOG_TOKEN=logzq9\n");             case $g in "rc=1 "*PC_LOG_TOKEN*) ;; *) echo "FAIL creds_keys_ok: a repeated key must stop: got '$g'" ;; esac
  g=$(run_ck "$D" b "");                                      case $g in "rc=1 "*) ;; *) echo "FAIL creds_keys_ok: an empty file must stop: got '$g'" ;; esac
  g=$(run_ck "$D" b "cloudflare_api_token=tokzq9\n${b}");     case $g in "rc=1 creds.env line 1 has a key that is not in the fixed set of tier b") ;; *) echo "FAIL creds_keys_ok: a key of another case must stop, naming the line: got '$g'" ;; esac
  for k in "${b}garbage pwzq9secretvalue\n" "${b}export X=pwzq9secretvalue\n" "${b}# comment pwzq9secretvalue\n" "${b}=pwzq9secretvalue\n" "${b}1BAD=pwzq9secretvalue\n"; do
    g=$(run_ck "$D" b "$k"); case $g in "rc=1 creds.env line 4 is not KEY=value") ;; *) echo "FAIL creds_keys_ok: a line that is not KEY=value must stop, naming the line and no value: '$k' gave '$g'" ;; esac
  done
  for k in 'PC_LOG_TOKEN=logzq9$(touch ck.pwn)' 'PC_LOG_TOKEN=logzq9;touch ck.pwn' 'PC_LOG_TOKEN="logzq9"' 'PC_LOG_TOKEN=log zq9' 'PC_LOG_TOKEN=`touch ck.pwn`'; do
    g=$(run_ck "$D" b "CLOUDFLARE_API_TOKEN=tokzq9\nCLOUDFLARE_ACCOUNT_ID=acc01\n$k\n"); case $g in "rc=1 creds.env: the value of PC_LOG_TOKEN has a character outside"*) ;; *) echo "FAIL creds_keys_ok: a value with a shell character must stop and never run: '$k' gave '$g'" ;; esac
  done
  # #1817: a bare value of letters, digits and underscores that ends in base64 padding matches the line regex WHOLE as a key. The job writes the reason to STOP.txt
  # ("STOPPED: <reason>", which ships to the results bucket unmasked), so no 8-character run of such a value may be in it.
  for k in "Zq9xK3mP7vLw2NbY5tRu8Hd=" "Zq9xK3mP7vLw2NbY5tRu8Hd==" "A1b2C3d4_E5f6G7h8_i9J0k1L2=" "secret=x"; do
    for g in "${b}$k\n" "$k\n${b}"; do
      r=$(run_ck "$D" b "$g"); stop="STOPPED: ${r#rc=1 }"
      case $r in "rc=1 creds.env line "[1-4]" has a key that is not in the fixed set of tier b") ;; *) echo "FAIL creds_keys_ok #1817: a value-shaped line '$k' must stop with a line number only: got '$r'" ;; esac
      for ((i = 0; i + 8 <= ${#k}; i++)); do case $stop in *"${k:i:8}"*) echo "FAIL creds_keys_ok #1817: STOP.txt holds the 8-character run '${k:i:8}' of a value-shaped line"; break ;; esac; done
    done
  done
  for k in "${b}EXTRA_SECRET=pwzq9secretvalue\n" "${b}garbage pwzq9secretvalue\n" "$a${b}"; do
    g=$(run_ck "$D" b "$k"); case $g in *secretvalue*|*tokzq9*|*logzq9*) echo "FAIL creds_keys_ok: the reason holds a value: '$g'" ;; esac
  done
}
suite_sweep() {  # the "absent only" sweep: every absence is read from a reply that is first shown to be a real one (a fixture of the real reply shape, deploy/wfp/bindings.py listed())
  local g sp='{"name":"SPIKE_TOKEN","type":"secret_text"}' sn='{"name":"SITE_NAME","type":"plain_text","text":"s"}' hh='{"name":"HTTP_ALLOW_HOSTS","type":"plain_text","text":"x.org"}' mf='{"name":"MAIL_FROM","type":"plain_text","text":"a@b.c"}' nl=$'\n'
  local good="{\"result\":[$sp,$sn],\"success\":true}"
  # bindings_read_ok: a real reply holds a result ARRAY with SPIKE_TOKEN once
  g=$(run_bind "$D" bindings_read_ok "$good");                                  [ "$g" = 0 ] || echo "FAIL bindings_read_ok: a real reply: want 0 got $g"
  for k in '{"result":[],"success":true}' '{"result":null,"success":false,"errors":[{"code":10000}]}' '{}' '' 'garbage[1,2' "{\"result\":[$sn]}" "{\"result\":{\"x\":$sp}}" "{\"result\":[$sp,$sp]}"; do
    g=$(run_bind "$D" bindings_read_ok "$k"); [ "$g" != 0 ] || echo "FAIL bindings_read_ok: an empty, error, odd or doubled reply was accepted as real: '$k'"; done
  g=$(run_bind "$D" bindings_read_ok NOFILE); [ "$g" != 0 ] || echo "FAIL bindings_read_ok: no reply file was accepted"
  for k in '' '{"result":[' '{"result":[]}' "$good$nl$good" "$good$nl{"; do
    for predicate in bindings_read_ok mail_from_absent; do
      g=$(run_bind "$D" "$predicate" "$k")
      [ "$g" != 0 ] || echo "FAIL $predicate: accepted incomplete or repeated JSON: '$k'"
    done
  done
  # http_allow_read: absent only when the binding is not there; a binding without a text value is NOT absent
  g=$(run_bind "$D" http_allow_read "$good");                                   [ "$g" = "absent (engine default)" ] || echo "FAIL http_allow_read: no binding: want absent got '$g'"
  g=$(run_bind "$D" http_allow_read "{\"result\":[$sp,$hh]}");                  [ "$g" = "x.org" ] || echo "FAIL http_allow_read: the text value: got '$g'"
  g=$(run_bind "$D" http_allow_read "{\"result\":[$sp,{\"name\":\"HTTP_ALLOW_HOSTS\",\"type\":\"secret_text\"}]}"); [ "$g" = "set, no text value" ] || echo "FAIL http_allow_read: a binding with no text value read as '$g', not as set"
  g=$(run_bind "$D" http_allow_read "{\"result\":[$sp,$hh,$hh]}");              [ "$g" = "set more than once" ] || echo "FAIL http_allow_read: a doubled binding read as '$g'"
  # mail_from_absent
  g=$(run_bind "$D" mail_from_absent "$good");                                  [ "$g" = 0 ] || echo "FAIL mail_from_absent: no MAIL_FROM: want 0 got $g"
  g=$(run_bind "$D" mail_from_absent "{\"result\":[$sp,$mf]}");                 [ "$g" != 0 ] || echo "FAIL mail_from_absent: MAIL_FROM set (plain_text) was accepted"
  g=$(run_bind "$D" mail_from_absent "{\"result\":[$sp,{\"name\":\"MAIL_FROM\",\"type\":\"secret_text\"}]}"); [ "$g" != 0 ] || echo "FAIL mail_from_absent: MAIL_FROM set (secret_text) was accepted"
  # forbidden_ok: the real shape of the bindings.py output of a tier (s2e, 2026-12-03: assets, PHP_RUNTIME, images, kv OC_KV, send_email EMAIL, plain and secret text)
  fbfile() { printf '{"sites":{"s":{"user":[\n   "assets ASSETS",\n   "durable_object_namespace PHP_RUNTIME",\n   "kv_namespace OC_KV",\n%s   "send_email EMAIL"\n  ]}}}' "${1-}"; }
  g=$(run_bind "$D" forbidden_ok "$(fbfile)"); [ "$g" = 0 ] || echo "FAIL forbidden_ok: the real tier shape (send_email and kv_namespace are allowed): want 0 got $g"
  for t in "browser BROWSER" "ai AI" "queue Q" "analytics_engine AE" "vectorize V"; do
    g=$(run_bind "$D" forbidden_ok "$(fbfile "   \"$t\",$nl")"); [ "$g" != 0 ] || echo "FAIL forbidden_ok: the type '$t' was accepted"; done
  g=$(run_bind "$D" forbidden_ok '{"sites":{"s":{"user":["assets ASSETS"]}}}'); [ "$g" != 0 ] || echo "FAIL forbidden_ok: a file without the PHP_RUNTIME control was accepted (an empty read has no forbidden type either)"
  g=$(run_bind "$D" forbidden_ok ''); [ "$g" != 0 ] || echo "FAIL forbidden_ok: an empty file was accepted"
  g=$(run_bind "$D" forbidden_ok NOFILE); [ "$g" != 0 ] || echo "FAIL forbidden_ok: no file was accepted"
  # fetch_absent_ok: absence of a fetch.sh line counts only in a real deploy log
  g=$(run_fetch "$D" 'site pc1202b: remote packs OPCACHE_REMOTE=1\nsite pc1202b: up\n'); [ "$g" = 0 ] || echo "FAIL fetch_absent_ok: a real log with no fetch.sh: want 0 got $g"
  g=$(run_fetch "$D" 'site pc1202b: up\n  ./fetch.sh run\n');                      [ "$g" = 1 ] || echo "FAIL fetch_absent_ok: a fetch.sh line: want 1 got $g"
  for k in NOFILE '' 'error: no such command\n' '  ./fetch.sh run\n'; do g=$(run_fetch "$D" "$k"); [ "$g" = 2 ] || echo "FAIL fetch_absent_ok: a missing, empty or non-deploy log '$k': want 2 got $g"; done
}

suite_cb() {  # check_bindings itself (s2f-b STOP: a `local B=...$s` on the line that sets s died with "s: unbound variable" and no check covered the function, only its parts)
  local g sp='{"name":"SPIKE_TOKEN","type":"secret_text"}' hd='.wordpress.org,.woocommerce.com,.gravatar.com' nl=$'\n'
  local bp='{"sites":{"s":{"user":[\n "durable_object_namespace PHP_RUNTIME",\n "send_email EMAIL"\n]}}}'
  bp=$(printf "$bp")
  g=$(run_cb "$D" "{\"result\":[$sp]}" "$bp");                                                                                 [ "$g" = 0 ]  || echo "FAIL check_bindings: a good site (no HTTP_ALLOW_HOSTS, no MAIL_FROM): want 0 got $g"
  g=$(run_cb "$D" "{\"result\":[$sp,{\"name\":\"HTTP_ALLOW_HOSTS\",\"type\":\"plain_text\",\"text\":\"$hd\"}]}" "$bp");   [ "$g" = 0 ]  || echo "FAIL check_bindings: the default list set explicitly (both tiers): want 0 got $g"
  g=$(run_cb "$D" "{\"result\":[$sp,{\"name\":\"HTTP_ALLOW_HOSTS\",\"type\":\"plain_text\",\"text\":\"x.org\"}]}" "$bp");  [ "$g" = 36 ] || echo "FAIL check_bindings: another HTTP_ALLOW_HOSTS list: want 36 got $g"
  g=$(run_cb "$D" "{\"result\":[$sp,{\"name\":\"MAIL_FROM\",\"type\":\"plain_text\",\"text\":\"a@b.c\"}]}" "$bp");       [ "$g" = 37 ] || echo "FAIL check_bindings: MAIL_FROM set: want 37 got $g"
  g=$(run_cb "$D" "{\"result\":[$sp]}" "${bp%]*}, \"browser B\"${nl}]}}}");                                                     [ "$g" = 35 ] || echo "FAIL check_bindings: a browser binding: want 35 got $g"
  g=$(run_cb "$D" '{}' "$bp");                                                                                                  [ "$g" = 46 ] || echo "FAIL check_bindings: an empty reply: want 46 got $g"
  local recorded=0123456789abcdef0123456789abcdef
  g=$(run_cb "$D" "{\"result\":[$sp]}" "$bp" a "$recorded"); [ "$g" = 0 ] || echo "FAIL check_bindings: kind a must pass the recorded Hyperdrive ID (got $g)"
  g=$(HD_READ_FAIL=1 run_cb "$D" "{\"result\":[$sp]}" "$bp" a); [ "$g" = 34 ] || echo "FAIL check_bindings: unreadable kind a state must stop (got $g)"
  g=$(run_cb "$D" FAIL "$bp");                                                                                                  [ "$g" = 46 ] || echo "FAIL check_bindings: the API read fails: want 46 got $g"
}

PCLIB=$(cd "$(dirname "$0")/.." && pwd)   # tests/plugins: the real pc_lib.py, also for the mutant copies
run_vc() {  # run_vc <dir> <tier> <fill|undeclared|fill-without:<class>>: the REAL valclasses block of the job, then the REAL pc_lib check on the files it wrote
  local D=$1 t=$2 mode=$3 w; w=$(mktemp -d "$T/vc.XXXXXX")
  ( RT=$w; TIER=$t; : > "$RT/vals.extra"; : > "$RT/vals.classes"
    # shellcheck disable=SC1090
    eval "$(extract "$D/pc1202-s2-job.sh" valclasses)"
    echo "classes=$CLASSES"
    case $mode in
      undeclared) ( addval mysql-password "xxxxxxxxxxxxxxxx0123" ) > /dev/null 2>&1; echo "rc=$?" ;;
      *) for c in $CLASSES; do [ "$c" = "${mode#fill-without:}" ] || addval "$c" "val-$c-$t-0123456789abcdef"; done
         addval wp-salt "val-salt-$t-0123456789abcdef"; addval cf-log-token "" ;;
    esac
    echo "extra_lines=$(grep -c . "$RT/vals.extra")" "class_lines=$(grep -c . "$RT/vals.classes")"
    PC_VALUE_CLASSES="${CLASSES// /,}" PC_VALUE_CLASS_FILE="$RT/vals.classes" python3 -I -c 'import os, sys
sys.path.insert(0, sys.argv[1]); import pc_lib as P
try:
    classes, lab = P.classes_from_env(os.environ)
    P.check_values(P.R.load_values(sys.argv[2]), [], classes, lab); print("check=ok")
except (OSError, ValueError) as e:
    print("check=refused: %s" % e)' "$PCLIB" "$RT/vals.extra" 2>&1 | head -2
  ) 2>&1 | tr '\n' ' '
}
suite_vc() {  # RULING VALS-CLASSES (#1649): one case per tier, the 5 classes the box holds, the harness check on the real files, each class dropped, an undeclared class
  local t g want="admin-password operator-token cf-deploy-token cf-log-token r2-key" c
  for t in a b; do
    g=$(run_vc "$D" "$t" fill)
    case "$g" in "classes=$want extra_lines=6 class_lines=5 check=ok "*) ;; *) echo "FAIL valclasses tier $t: want the 5 declared classes, 6 masked values, 5 labelled, check ok; got: $g" ;; esac
    for c in $want; do
      g=$(run_vc "$D" "$t" "fill-without:$c")
      case "$g" in *"check=refused"*) ;; *) echo "FAIL valclasses tier $t: the class $c has no value and the harness check did not refuse: $g" ;; esac
    done
    g=$(run_vc "$D" "$t" undeclared)
    case "$g" in *"rc=63"*"extra_lines=0 class_lines=0"*) ;; *) echo "FAIL valclasses tier $t: a class that no tier declares must stop addval (63) and write nothing: $g" ;; esac
  done
}

# ---- RULING PC-CLOCK: the job logs the box clock offset (chronyc tracking) at start; a missing or failing chronyc is a line, never a stop
run_clock() {  # run_clock <dir> <ok|fail|none>: the REAL clocklog block over a shim chronyc (it answers only `tracking`), run by its OWN `bash -e -o pipefail` (errexit is off inside a subshell tested with ||); prints rc, the clock: lines and the offset line count
  local w; w=$(mktemp -d "$T/clk.XXXXXX"); mkdir -p "$w/bin"; : > "$w/log"
  case $2 in
    ok) printf '#!/bin/bash\n[ "$1" = tracking ] || exit 2\necho "Reference ID    : 0A000001 (ntp.example)"\necho "System time     : 0.000612345 seconds fast of NTP time"\n' > "$w/bin/chronyc";;
    fail) printf '#!/bin/bash\n[ "$1" = tracking ] || exit 2\necho "506 Cannot talk to daemon"\nexit 1\n' > "$w/bin/chronyc";;
  esac
  [ "$2" = none ] || chmod +x "$w/bin/chronyc"
  printf '#!/bin/bash\necho "State  Recv-Q Send-Q Local Address:Port"\necho "UNCONN 0      0      127.0.0.1:323"\n' > "$w/bin/ss"; chmod +x "$w/bin/ss"
  local x; for x in date tr grep cat; do ln -s "$(command -v $x)" "$w/bin/$x"; done  # the PATH is ONLY this dir: a chronyc or ss on the machine (the ubuntu-latest runner has both) must not leak into the none case
  { echo 'set -euo pipefail'; echo "log() { echo \"\$*\" >> \"$w/log\"; }"; extract "$1/pc1202-s2-job.sh" clocklog; echo 'clocklog'
    echo "echo \"rc=0 lines=\$(grep -c '^clock:' \"$w/log\") offset=\$(grep -c 'seconds fast' \"$w/log\") nochrony=\$(grep -c 'chronyc not found' \"$w/log\") ss=\$(grep -c 'clock: ss -lun' \"$w/log\")\""; } > "$w/run.sh"
  PATH="$w/bin" /bin/bash "$w/run.sh" 2>/dev/null || echo "STOPPED"
}
suite_clock() {  # RULING PC-CLOCK: chronyc tracking at job start; a missing or failing chronyc is a line, never a stop
  local got
  got=$(run_clock "$D" ok);   [ "$got" = "rc=0 lines=4 offset=1 nochrony=0 ss=1" ] || echo "FAIL PC-CLOCK: chronyc tracking and ss -lun are not logged at job start: $got"
  got=$(run_clock "$D" fail); [ "$got" = "rc=0 lines=3 offset=0 nochrony=0 ss=1" ] || echo "FAIL PC-CLOCK: a failing chronyc must be a line, the job goes on: $got"
  got=$(run_clock "$D" none); [ "$got" = "rc=0 lines=3 offset=0 nochrony=1 ss=1" ] || echo "FAIL PC-CLOCK: no chronyc must be a line, the job goes on: $got"
  grep -qx 'clocklog' "$D/pc1202-s2-job.sh" || echo "FAIL PC-CLOCK: the job never calls clocklog at its start"
  grep -q 'apt-get install -yq git chrony ' "$D/pc1202-s2-prep.sh" || echo "FAIL PC-CLOCK: chrony is not in the prep package list"
}
suite_base() {  # the tarball, dereference, zip and packs checks (the head of the old suite)
  local D=$1 k got
  for k in "clean 0" "symlink-first 31" "hardlink-first 31" "outside-first 33" "dotdot-first 32"; do set -- $k
    got=$(run_tgz "$D" "$T/tgz/$1.tgz"); [ "$got" = "$2" ] || echo "FAIL tgz $1 (30001 entries): want $2 got $got"; done
  got=$(run_tgz "$D" "$T/tgz/abs-first.tgz"); [ "$got" != 0 ] || echo "FAIL tgz abs-first accepted"
  got=$(SHIM_MODE=clean run_tgz "$D" x shim);     [ "$got" = 0 ]  || echo "FAIL tgz shim clean (100001 entries) want 0 got $got"
  got=$(SHIM_MODE=evil-first run_tgz "$D" x shim); [ "$got" = 33 ] || echo "FAIL tgz writer that dies on a closed pipe, evil entry first: want 33 got $got"
  for k in fail fail-list fail-verbose; do got=$(SHIM_MODE=$k run_tgz "$D" x shim); [ "$got" = 30 ] || echo "FAIL tgz lister ($k) exits 2 after a clean list: want 30 got $got"; done
  got=$(run_tgz_out "$D" "$T/tgz/symlink-first.tgz"); case "$got" in *"entry: "*"build/evil"*"/etc/passwd"*) ;; *) echo "FAIL tgz log: the refused link and its target are not named: $(printf %s "$got" | head -3 | cut -c1-120)";; esac
  got=$(run_tgz_out "$D" "$T/tgz/many-links.tgz"); [ "$(printf '%s\n' "$got" | grep -c '^  entry: ')" = 20 ] || echo "FAIL tgz log: 25 links must log 20 entries"
  case "$got" in *"... and 5 more"*) ;; *) echo "FAIL tgz log: no '... and 5 more' for 25 links";; esac
  got=$(SHIM_MODE=ctl-link run_tgz_out "$D" x shim); [ -n "$got" ] && [ "$(printf %s "$got" | LC_ALL=C tr -d '[:print:]\n' | wc -c | tr -d ' ')" = 0 ] || echo "FAIL tgz log: a control byte reaches the log"
  got=$(run_tgz_out "$D" "$T/tgz/clean.tgz"); [ -z "$got" ] || echo "FAIL tgz log: a clean tarball logs something"
  for k in "dirlink 0 0 real," "filelink 0 0 real," "chain 0 0 real," "nolink 0 0 " "outside 28 1 " "abs 28 1 " "dangling 28 1 " "loop 28 2 "; do set -- $k
    got=$(run_deref "$D" "$1"); [ "$got" = "$2 $3 ${4:-}" ] || echo "FAIL deref $1: want '$2 $3 ${4:-}' got '$got'"; done
  got=$(run_deref "$D" parent); case "$got" in "28 "*|"0 0 ") ;; *) echo "FAIL deref parent (a link to its own ancestor): want refusal 28 or no link left, got '$got'";; esac  # GNU cp refuses (28, link already removed); the cp on a Mac copies
  got=$(SHIM_MODE=all run_zip "$D" "a b");        [ "$got" = 0 ]  || echo "FAIL zip: every plugin is listed, the lister dies on a closed pipe: want 0 got $got"
  got=$(SHIM_MODE=all run_zip "$D" "a c");        [ "$got" = 21 ] || echo "FAIL zip: slug c absent: want 21 got $got"
  got=$(SHIM_MODE=no-known run_zip "$D" "a b");   [ "$got" = 20 ] || echo "FAIL zip: pc-known-bad absent: want 20 got $got"
  got=$(SHIM_MODE=fail run_zip "$D" "a b");       [ "$got" = 23 ] || echo "FAIL zip: unzip fails: want 23 got $got"
  for k in "good 0" "edge-1mib 0" "big-site 24" "big-opcache 24" "no-site 24" "no-opcache 24" "no-dir 25" "no-oc 25" "no-st 25"; do set -- $k
    got=$(run_packs "$D" "$1"); [ "$got" = "$2" ] || echo "FAIL packs_check $1: want $2 got $got"; done
}
suite_vantage() {
  local vantage out
  # Mutant workers copy the control fixtures. Start with an empty output directory.
  out=$(mktemp -d "$T/vantage.XXXXXX") || { echo "FAIL cannot create a vantage fixture directory"; return; }
  vantage=$(
    BOX_REGION=ewr BOX_PLAN=vhf-8c-32gb TIER=b kat="fixture" O=$out bash -c '
      set -u
      eval "$(sed -n "/^echo \"vantage:/p" "$1")"
      cat "$O/conditions.txt"
    ' s2 "$D/pc1202-s2-job.sh"
  )
  case "$vantage" in
    "vantage: Vultr ewr box (plan vhf-8c-32gb), tier b only;"*) : ;;
    *) echo "FAIL vantage records the box region and plan" ;;
  esac
}
suite() {  # suite <dir>: prints a FAIL line per check that does not hold; S2_GROUPS names the groups to run (default: all, in this order)
  local D=$1 g
  for g in ${S2_GROUPS:-base bid a sweep cb vc tf ck ps st dg clock vantage}; do
    if [ "$g" = base ]; then suite_base "$D"; else "suite_$g"; fi
  done
}

out=$(suite "$D"); [ -z "$out" ] && ok "every behaviour check holds on the real scripts (the control run is GREEN)" || bad "$out"

# MUTANTS: one real edit in a copy; each must turn the suite RED
cat > "$T/old-tgz.sh" <<'OLDEOF'
# BEGIN tgzcheck
tgz_check() { local tgz=$1
  if tar -tvzf "$tgz" | cut -c1 | grep -qv '^[-d]'; then echo L; return 31; fi
  if tar -tzf "$tgz" | grep -qE '(^/|(^|/)\.\.(/|$))'; then echo P; return 32; fi
  tar -tzf "$tgz" | grep -qv '^build/' && { echo O; return 33; }
  return 0
}
# END tgzcheck
OLDEOF
cat > "$T/old-zip.sh" <<'OLDEOF'
# BEGIN zipcheck
zip_check() {
  unzip -l "$1" | grep -q 'plugins/pc-known-bad/' || return 20
  local s; for s in $2; do unzip -l "$1" | grep -q "plugins/$s/" || return 21; done
  return 0
}
# END zipcheck
OLDEOF
# The mutants run in PARALLEL (#1842): each one is a background worker with its OWN temp dir (a copy of the fixtures made above, then its
# own mutant copy of the scripts), so no two workers share a path. At most S2_JOBS run at once (default: the CPU count). A worker writes
# its verdict to a file; mutant_flush prints them in the order the mutants are listed here, so the output is stable, and a worker that
# died without a verdict is a FAIL. mutant() only queues; nothing else in this file reads a mutant result.
NJ=${S2_JOBS:-$( (nproc || getconf _NPROCESSORS_ONLN || sysctl -n hw.ncpu) 2>/dev/null | head -1)}
case $NJ in ''|*[!0-9]*|0) NJ=2 ;; esac
RES="$T/res"; mkdir -p "$RES"; midx=0; mdone=0; mpid=()
mutant_groups() {  # mutant_groups <name>: the first group of checks that sees the mutant (measured with S2_CALIB=1 on every mutant and every group, 2026-12-07)
  case $1 in
    V-hardcoded-vantage) echo vantage ;;
    B4-old-pipe-lines) echo base ;;
    B4-zip-old-pipe) echo base ;;
    B4-no-lister-exit) echo base ;;
    B4-no-verbose-exit) echo base ;;
    B4-log-no-entry) echo base ;;
    B4-log-uncapped) echo base ;;
    B4-log-raw-bytes) echo base ;;
    B4-log-no-more) echo base ;;
    D-deref-keeps-link) echo base ;;
    D-deref-outside-ok) echo base ;;
    D-deref-nothing) echo base ;;
    B4-links-ok) echo base ;;
    B4-dotdot-ok) echo base ;;
    B4-outside-ok) echo base ;;
    B4-zip-no-lister-exit) echo base ;;
    K-stop-names-the-key) echo ck ;;
    A-products-unchecked) echo a ;;
    A-ocv-unchecked) echo a ;;
    A-triggers-any) echo a ;;
    A-box-installs) echo a ;;
    A-id-charset) echo a ;;
    A-id-mode) echo a ;;
    A-id-login-used) echo a ;;
    A-rows-untagged) echo a ;;
    A-rows-empty-ok) echo a ;;
    AP-local-state) echo a ;;
    P-orders-unchecked) echo a ;;
    P-products-unchecked) echo a ;;
    P-prefix-unchecked) echo a ;;
    P-no-reinstall) echo a ;;
    L-placement-const) echo ps ;;
    L-placement-azure) echo ps ;;
    L-ocv0-needs-table) echo ps ;;
    L-ocv0-anything) echo ps ;;
    L-ocv0-table-ok) echo ps ;;
    L-ocv0-triggers-ok) echo ps ;;
    L-ocv0-not-ok-true) echo ps ;;
    L-conditions-host) echo ps ;;
    F1-subshell-call) echo ps ;;
    ST-no-err-record) echo st ;;
    ST-no-early-trap) echo st ;;
    ST-stray-stop) echo st ;;
    ST-finalize-no-step) echo st ;;
    ST-finalize-phase-unset) echo st ;;
    ST-stop-on-zero) echo st ;;
    ST-err-always-writes) echo st ;;
    ST-no-cut) echo st ;;
    ST-nonprint-ok) echo st ;;
    L-input-placement) echo ps ;;
    L-input-label) echo ps ;;
    L-input-ocv) echo ps ;;
    L-input-tier-b) echo ps ;;
    L-prep-ocv0-installs) echo ps ;;
    L-prep-ocv0-no-check) echo ps ;;
    L-prep-ocv-none-any) echo ps ;;
    L-prep-env-mode) echo ps ;;
    P-no-readback) echo a ;;
    P-triggers-any) echo a ;;
    P-password-in-argv) echo a ;;
    P-cnf-world-readable) echo a ;;
    P-hash-charset) echo a ;;
    P-ident-rows) echo a ;;
    P-git-guard) echo a ;;
    P-out-mode) echo a ;;
    P-identity-first) echo a ;;
    P-B5-build-route) echo a ;;
    P-B5-build-field) echo a ;;
    P-B5-as-253de381) echo a ;;
    P-pw-in-record) echo a ;;
    B6-id-form-any) echo bid ;;
    B6-id-form-unanchored) echo bid ;;
    B6-staged-id-unchecked) echo bid ;;
    B6-read-id-any-tier) echo bid ;;
    B6-read-id-any-slug) echo bid ;;
    DG-no-upload) echo dg ;;
    DG-no-live) echo dg ;;
    DG-no-count-match) echo dg ;;
    DG-no-other-fail) echo dg ;;
    DG-no-operator-pass) echo dg ;;
    DG-no-rollback-ban) echo dg ;;
    DG-no-count-read) echo dg ;;
    B1-dfo-no-upload) echo bid ;;
    B1-dfo-no-rollback) echo bid ;;
    B4-dfo-kind-a-only) echo bid ;;
    B1-dfo-no-redeploy) echo bid ;;
    B1-dfo-no-verify-line) echo bid ;;
    B1-dfo-readback) echo bid ;;
    B1-dfo-did-not-record) echo bid ;;
    B1-dfo-did-not-return) echo bid ;;
    B1-dfo-refused) echo bid ;;
    B1-dfo-failed) echo bid ;;
    S1-dfo-not-redeployed) echo bid ;;
    S1-dfo-rollback-left) echo bid ;;
    B1-rb-id-unchecked) echo bid ;;
    B1-rb-front-unchecked) echo bid ;;
    B1-rb-no-old-id) echo bid ;;
    B3-stage-tar-unchecked) echo bid ;;
    B3-stage-chown-unchecked) echo bid ;;
    B3-stage-rm-unchecked) echo bid ;;
    S1-ids-repeat-ok) echo bid ;;
    S2-rows-any) echo bid ;;
    S2-rows-control-counted) echo bid ;;
    H-any-list-ok) echo bid ;;
    H-empty-default-ok) echo bid ;;
    H-default-typed) echo bid ;;
    H-default-never) echo bid ;;
    H-absent-unchecked) echo bid ;;
    BR-control-dropped) echo sweep ;;
    BR-array-unchecked) echo sweep ;;
    BR-spike-once-only) echo sweep ;;
    BR-read-unchecked) echo sweep ;;
    HR-secret-reads-absent) echo sweep ;;
    HR-doubled-ignored) echo sweep ;;
    HR-always-absent) echo sweep ;;
    HR-name-typo) echo sweep ;;
    M-mail-ignored) echo sweep ;;
    M-mail-name-typo) echo sweep ;;
    F-no-browser) echo sweep ;;
    F-no-ai) echo sweep ;;
    F-no-queue) echo sweep ;;
    F-no-analytics) echo sweep ;;
    F-no-vectorize) echo sweep ;;
    F-control-dropped) echo sweep ;;
    FA-fetch-unchecked) echo sweep ;;
    FA-real-log-unchecked) echo sweep ;;
    CB-no-recorded-hyperdrive) echo cb ;;
    CB-local-unbound) echo cb ;;
    CB-http-unchecked) echo cb ;;
    CB-mail-unchecked) echo cb ;;
    CB-forbidden-unchecked) echo cb ;;
    CB-reply-unchecked) echo cb ;;
    PB-guard-site-any) echo bid ;;
    PB-guard-build-any) echo bid ;;
    S1-cache-shipped) echo bid ;;
    B6-staged-id-newline-ok) echo bid ;;
    N-packs-size-unchecked) echo base ;;
    N-packs-no-oc-check) echo base ;;
    N-packs-no-st-check) echo base ;;
    N-packs-ls-ignored) echo base ;;
    N-packs-opcache-skipped) echo base ;;
    N-packs-site-skipped) echo base ;;
    VC-undeclared-accepted) echo vc ;;
    VC-label-not-written) echo vc ;;
    VC-maskonly-labelled) echo vc ;;
    VC-empty-value-written) echo vc ;;
    VC-class-dropped-b) echo vc ;;
    VC-class-dropped-a) echo vc ;;
    VC-class-unknown) echo vc ;;
    VC-list-empty) echo vc ;;
    VC-count-of-8) echo vc ;;
    TF-empty-ok) echo tf ;;
    TF-failed-ok) echo tf ;;
    TF-fail-skipped) echo tf ;;
    TF-first-failure-stops) echo tf ;;
    TF-rc-lost) echo tf ;;
    TF-output-dropped) echo tf ;;
    TF-class-swapped) echo tf ;;
    TF-final-never-stops) echo tf ;;
    TF-final-always-stops) echo tf ;;
    CK-extra-key-ok) echo ck ;;
    CK-missing-key-ok) echo ck ;;
    CK-repeat-ok) echo ck ;;
    CK-malformed-ok) echo ck ;;
    CK-value-unchecked) echo ck ;;
    CK-tier-b-gets-a-keys) echo ck ;;
    CK-tier-a-gets-b-keys) echo ck ;;
    CK-prints-value) echo ck ;;
    CK-last-line-dropped) echo ck ;;
    CK-line-number-gone) echo ck ;;
    BR-clock-early) echo bid ;;
    BR-waited-unset) echo bid ;;
    BK-site-reused) echo bid ;;
    BK-store-not-reloaded) echo bid ;;
    BK-added-kept) echo bid ;;
    BK-gone-unread) echo bid ;;
    BK-remove-rc-ignored) echo bid ;;
    BR-no-wait) echo bid ;;
    BM-second-read) echo bid ;;
    BM-empty-passes) echo bid ;;
    BM-fail-passes) echo bid ;;
    BM-class-swapped) echo bid ;;
    BM-output-dropped) echo bid ;;
    BM-early-return) echo bid ;;
    CK-failing-chronyc-stops) echo clock ;;
    CK-wrong-subcommand) echo clock ;;
    CK-not-logged) echo clock ;;
    CK-ss-not-logged) echo clock ;;
    CK-chrony-not-installed) echo clock ;;
  esac
}
mutant_work() {  # mutant_work <name> <script> <old> <new> <idx>   (old = "--block:<name>" replaces a whole marked block with <new>, a file)
  local n=$1 f=$2 o=$3 w=$4 id=$5 x kind msg
  local T2="$T/mw-$id"; mkdir -p "$T2"
  for x in "$T"/*; do case ${x##*/} in res|mw-*) ;; *) cp -R "$x" "$T2/" ;; esac; done
  T=$T2   # this worker's own temp dir: the suite below reads $T
  local m="$T/m-$n"
  rm -rf "$m"; cp -R "$D" "$m"
  if [ "${o#--block:}" != "$o" ]; then python3 -I "$T/mut.py" --block "$m/$f" "${o#--block:}" "$w" || { kind=bad; msg="mutant $n did not load"; }
  else python3 -I "$T/mut.py" "$m/$f" "$o" "$w" > "$T/mut.out" || { kind=bad; msg="mutant $n: $(cat "$T/mut.out")"; }; fi
  if [ -z "${kind:-}" ] && cmp -s "$D/$f" "$m/$f"; then kind=bad; msg="mutant $n: the file did not change"; fi
  if [ -z "${kind:-}" ]; then
    local res g hits="" hint=""
    if [ -n "${S2_CALIB:-}" ]; then   # calibration: which groups see this mutant (the table in mutant_groups, above, comes from this)
      for g in base bid a sweep cb vc tf ck ps st dg clock vantage; do [ -z "$(S2_GROUPS=$g suite "$m")" ] || hits="$hits $g"; done
      printf '%s\n%s\n' ok "CALIB $n:${hits:- NONE}" > "$RES/$id.tmp" && mv "$RES/$id.tmp" "$RES/$id"; rm -rf "$T2"; return
    fi
    # Only the group of checks that covers the guard this mutant removes is run (#1847); if that group does not see it (a stale table), the
    # whole suite runs, so a wrong table costs time and never a false verdict. A mutant that stays green in the whole suite still FAILS.
    hint=$(mutant_groups "$n"); res=""
    [ -z "$hint" ] || res=$(S2_GROUPS=$hint suite "$m")
    [ -n "$res" ] || res=$(suite "$m")
    if [ -n "$res" ]; then kind=ok; msg="mutant $n goes RED ($(printf '%s\n' "$res" | head -1 | cut -c1-110))"; else kind=bad; msg="mutant $n STAYED GREEN"; fi
  fi
  printf '%s\n%s\n' "$kind" "$msg" > "$RES/$id.tmp" && mv "$RES/$id.tmp" "$RES/$id"
  rm -rf "$T2"
}
mutant() {  # queue one mutant; at most NJ workers run at once (oldest first, so this works in bash 3.2 too)
  midx=$((midx + 1))
  [ "$MUTANTS" = 1 ] || return 0
  mutant_work "$@" "$midx" > /dev/null 2>&1 &
  mpid[$midx]=$!
  if [ $((midx - mdone)) -ge "$NJ" ]; then mdone=$((mdone + 1)); wait "${mpid[$mdone]}" 2> /dev/null; fi
}
mutant_flush() {  # wait for every worker, then report each mutant in listed order
  local i kind msg
  [ "$MUTANTS" = 1 ] || { echo "  mutants: left out $midx (--mutants runs them)"; return 0; }
  for i in $(seq 1 "$midx"); do wait "${mpid[$i]}" 2> /dev/null; done
  for i in $(seq 1 "$midx"); do
    if [ -s "$RES/$i" ]; then kind=$(sed -n 1p "$RES/$i"); msg=$(sed 1d "$RES/$i"); else kind=bad; msg="mutant #$i produced no verdict (its worker died)"; fi
    if [ "$kind" = ok ]; then ok "$msg"; else bad "$msg"; fi
  done
  echo "  (ran $midx mutants, at most $NJ at a time)"
}
J=pc1202-s2-job.sh; U=pc1202-s2-untrusted.sh
mutant V-hardcoded-vantage $J 'Vultr ${BOX_REGION:-unrecorded} box (plan ${BOX_PLAN:-unrecorded})' 'Vultr lax box'
mutant B4-old-pipe-lines   $J --block:tgzcheck "$T/old-tgz.sh"
mutant B4-zip-old-pipe     $U --block:zipcheck "$T/old-zip.sh"
mutant B4-no-lister-exit   $J '  tar -tzf "$tgz" > "$L" 2> "$w/tar.err" || { echo "CHECK: build tarball cannot be listed"; return 30; }' '  tar -tzf "$tgz" > "$L" 2> "$w/tar.err" || true'
mutant B4-no-verbose-exit  $J '  tar -tvzf "$tgz" > "$V" 2>> "$w/tar.err" || { echo "CHECK: build tarball cannot be listed (verbose)"; return 30; }' '  tar -tvzf "$tgz" > "$V" 2>> "$w/tar.err" || true'
mutant B4-log-no-entry     $J 'print "  entry: " substr($0,1,300)' 'print ""'
mutant B4-log-uncapped     $J 'if (n <= 20) print' 'if (n <= 2000) print'
mutant B4-log-raw-bytes    $J "| LC_ALL=C tr -c '[:print:]\\n' '?'" ''
mutant B4-log-no-more      $J 'END { if (n > 20) print "  ... and " n - 20 " more" }' 'END { }'
mutant D-deref-keeps-link  $U 'rm "$l" && cp -RL "$t" "$l"' 'rm "$l" && cp -R "$t" "$l"'
mutant D-deref-outside-ok  $U 'case "$t" in "$d"/*) ;; *) echo' 'case "$t" in *) ;; *) echo'
mutant D-deref-nothing     $U 'rm "$l" && cp -RL "$t" "$l" ||' 'true ||'
mutant B4-links-ok         $J "if ! awk 'substr(\$0,1,1) !~ /^[-d]\$/" "if ! awk 'substr(\$0,1,1) !~ /^.\$/"
mutant B4-dotdot-ok        $J '\.\.(\/|$)/ { bad = 1 }' 'NEVER/ { bad = 1 }'
mutant B4-outside-ok       $J "\$0 !~ /^build\\//" "\$0 !~ /./"
mutant B4-zip-no-lister-exit $U 'unzip -l "$1" > "$W/zip.lst" || { echo "CHECK: site.zip cannot be listed"; return 23; }' 'unzip -l "$1" > "$W/zip.lst" || true'
mutant K-stop-names-the-key $J 'echo "creds.env line $n has a key that is not in the fixed set of tier $t"' 'echo "creds.env has the key $k, which is not in the fixed set of tier $t"'
P=pc1202-s2-a-prep.sh
mutant A-products-unchecked $J '[ "$products" = 2609 ]' 'true'
mutant A-ocv-unchecked      $J 'ocv_expected "$st" "$A_OCV" || { log "CHECK: the versions state on' 'true || { log "CHECK: the versions state on'
mutant A-triggers-any       $J 'len(d.get("triggers") or []) == 3' 'len(d.get("triggers") or []) >= 0'
mutant A-box-installs       $J 'return 60; }' 'curl -s -f -m 120 -X POST -K <(printf "header = \"x-spike-token: %s\"\n" "$tok") "$url/_ocversions?op=install" > /dev/null; return 60; }'
mutant A-id-charset         $J 'all(c.isalnum() or c in "_-" for c in pw)' 'True'
mutant A-id-mode            $J 'os.O_TRUNC, 0o600)' 'os.O_TRUNC, 0o644)'
mutant A-id-login-used      $J '"login_used": False' '"login_used": True'
mutant A-rows-untagged      $J 'for r in rows: r["load_path"]=sys.argv[2]' 'for r in rows: pass'
mutant A-rows-empty-ok      $J 'assert rows and all(' 'assert all('
mutant AP-local-state pc1202-s2-a-prep.sh 'a_state_ready 2>/dev/null || {' 'true || {'
mutant P-orders-unchecked   $P '[ "$ORDERS" = "$WANT_ORDERS" ]' 'true'
mutant P-products-unchecked $P '[ "$PRODUCTS" = "$WANT_PRODUCTS" ]' 'true'
mutant P-prefix-unchecked   $P '[[ $PRE_A =~ ^[A-Za-z0-9_]{1,40}$ ]]' 'true'
mutant P-no-reinstall       $P 'if ! ocv_complete "$st"; then' 'if false; then'
mutant L-placement-const    $J 'export KIND=a PLACEMENT="$A_PLACEMENT"' 'export KIND=a PLACEMENT=aws:us-east-1'
mutant L-placement-azure    $J 'export KIND=a PLACEMENT="$A_PLACEMENT"' 'export KIND=a PLACEMENT=azure:westus2'
mutant L-ocv0-needs-table   $J 'if [ "$2" = 0 ]; then ocv_none "$1"; else ocv_complete "$1"; fi' 'ocv_complete "$1"'
mutant L-ocv0-anything      $J 'if [ "$2" = 0 ]; then ocv_none "$1"; else ocv_complete "$1"; fi' 'if [ "$2" = 0 ]; then true; else ocv_complete "$1"; fi'
mutant L-ocv0-table-ok      $J 'd.get("table") is False and d.get("triggers") == [] and' ''
mutant L-ocv0-triggers-ok   $J 'd.get("table") is False and d.get("triggers") == [] and d.get("complete") is False' 'd.get("table") is False and d.get("complete") is False'
mutant L-ocv0-not-ok-true   $J 'sys.exit(0 if d.get("ok") is True and d.get("table") is False' 'sys.exit(0 if d.get("table") is False'
mutant L-conditions-host    $J 'no triggers: $A_HOST_LABEL has none)' 'no triggers: wpref has none)'
mutant F1-subshell-call     $J 'read_a_inputs "$TIER" "$RT" > "$RT/ainputs.msg" || { log "CHECK: $(cat "$RT/ainputs.msg"): STOP"; exit 21; }' 'aimsg=$(read_a_inputs "$TIER" "$RT") || { log "CHECK: $aimsg: STOP"; exit 21; }'
mutant ST-no-err-record     $J "printf '%s\\t%s\\t%s\\n' \"\$1\" \"\$2\" \"\$3\" > \"\$ERRREC\"" "printf '%s\\t%s\\t%s\\n' \"\$1\" \"\$2\" \"\$3\" > /dev/null"
mutant ST-no-early-trap     $J $'}\ntrap stop_on_exit EXIT\n# END stoptrap' $'}\n# END stoptrap'
mutant ST-stray-stop $J '  rm -f "$OUT/STOP.txt"' '  :'
mutant ST-finalize-no-step   $J 'FSTEP=copy_log; cp' 'cp'
mutant ST-finalize-phase-unset $J 'trap - EXIT; STOP_PHASE=finalize;' 'trap - EXIT; STOP_PHASE=main;'
mutant ST-stop-on-zero      $J 'if [ "$rc" != 0 ]; then stop_write' 'if true; then stop_write'
mutant ST-err-always-writes $J 'if [ "$STOP_PHASE" = finalize ]; then : >' 'if true; then : >'
mutant ST-no-cut            $J "tr -c '[:print:]' '?' | cut -c1-300)" "tr -c '[:print:]' '?')"
mutant ST-nonprint-ok       $J "LC_ALL=C tr -c '[:print:]' '?' |" ''
mutant L-input-placement    $J '[[ $p =~ ^[a-z]{3,5}:[a-z0-9-]{3,30}$ ]]' 'true'
mutant L-input-label        $J '[[ $h =~ $re_h ]]' 'true'
mutant L-input-ocv          $J '[[ $o =~ ^[01]$ ]]' 'true'
mutant L-input-tier-b       $J '[ "$p/$h/$o" = "none/none/none" ]' 'true'
mutant L-prep-ocv0-installs $P 'ocv_none "$st" || { log "CHECK: A_OCV=0 but the versions state is not' 'true || { log "CHECK: A_OCV=0 but the versions state is not'
mutant L-prep-ocv0-no-check $P 'if [ "${A_OCV:-}" = 0 ]; then' 'if false; then'
mutant L-prep-ocv-none-any  $P 'd.get("table") is False and d.get("triggers") == [] and' ''
mutant L-prep-env-mode      $P '[ "$(ls -ld "$A_MYSQL_ENV" | cut -c5-10)" = "------" ]' 'true'
mutant P-no-readback        $P 'ocv_complete "$st" || { log "CHECK: the versions table and its 3' 'true || { log "CHECK: the versions table and its 3'
mutant P-triggers-any       $P 'len(d.get("triggers") or []) == 3' 'len(d.get("triggers") or []) >= 0'
mutant P-password-in-argv   $P 'mysql --defaults-extra-file="$RT/my.cnf" -N -B -e "$1"' 'mysql --defaults-extra-file="$RT/my.cnf" --password="$MYSQL_PASSWORD" -N -B -e "$1"'
mutant P-cnf-world-readable $P ': > "$RT/my.cnf"; chmod 600 "$RT/my.cnf"' ': > "$RT/my.cnf"; chmod 644 "$RT/my.cnf"'
mutant P-hash-charset       $P '{20,100}' '{0,100}'
mutant P-ident-rows         $P '[ "$hash" = 1 ]' 'true'
mutant P-git-guard          $P '= true ]; then log "CHECK: $1 is inside' '= nevertrue ]; then log "CHECK: $1 is inside'
mutant P-out-mode           $P 'chmod 600 "$A_PREP_OUT" "$A_PREP_OUT.creds"' 'chmod 644 "$A_PREP_OUT" "$A_PREP_OUT.creds"'
mutant P-identity-first     $P 'a_reads && a_ocv && a_build && a_identity && a_write' 'a_identity && a_reads && a_ocv && a_build && a_write'
mutant P-B5-build-route     $P '"$A_URL/_cron-build"' '"$A_URL/_build"'
mutant P-B5-build-field     $P 'get("worker")' 'get("build")'
mutant P-B5-as-253de381     $P '"$A_URL/_cron-build" | python3 -I -c '"'"'import json,re,sys; b=str(json.load(sys.stdin).get("worker")' '"$A_URL/_build" | python3 -I -c '"'"'import json,re,sys; b=str(json.load(sys.stdin).get("build")'
mutant P-pw-in-record       $P '"$OCV" "$BUILD" "$PRE_A" "$A_PREP_OUT"' '"$OCV" "$PW" "$PRE_A" "$A_PREP_OUT"'

mutant B6-id-form-no-hot  $J "local re='^[0-9a-f]{12}(-dirty)?(-a)?(-e[0-9a-f]{8})?(-hot)?(-wpcli)?(-c[0-9a-f]{8})?(-wooprimed)?\$'" "local re='^[0-9a-f]{12}(-dirty)?(-a)?(-e[0-9a-f]{8})?(-wpcli)?(-c[0-9a-f]{8})?(-wooprimed)?\$'"
mutant B6-id-form-any       $J "local re='^[0-9a-f]{12}(-dirty)?(-a)?(-e[0-9a-f]{8})?(-hot)?(-wpcli)?(-c[0-9a-f]{8})?(-wooprimed)?\$'" "local re='.*'"
mutant B6-id-form-unanchored $J "local re='^[0-9a-f]{12}(-dirty)?(-a)?(-e[0-9a-f]{8})?(-hot)?(-wpcli)?(-c[0-9a-f]{8})?(-wooprimed)?\$'" "local re='[0-9a-f]{12}'"
mutant B6-staged-id-unchecked $J 'id_form_ok "$id" || return 72; printf' 'printf'
mutant B6-read-id-any-tier    $J '$1 == t && $2 == s { print $3 }' '$2 == s { print $3 }'
mutant B6-read-id-any-slug    $J '$1 == t && $2 == s { print $3 }' '$1 == t { print $3 }'
mutant DG-no-upload         $J 'grep -Eq "${p}upload build " "$l" || return 1
  grep -Eq "${p}updated' 'grep -Eq "${p}updated'
mutant DG-no-live           $J "grep -Eq '^  worker build [^ ]+ live after ' \"\$l\" || return 1" ':'
mutant DG-no-count-match    $J '[ "$h" = "$n" ] || return 1' ':'
mutant DG-no-other-fail     $J "[ \"\$(grep -c '^FAIL' \"\$l\")\" = \"\$n\" ] || return 1" ':'
mutant DG-no-operator-pass  $J "grep -Eq '^PASS  operator GET /: ' \"\$l\" || return 1" ':'
mutant DG-no-rollback-ban   $J "if grep -Eq 'ROLLING BACK|REFUSED|did NOT read back|did not record|did not return to|NOT re-deployed|ROLLBACK LEFT|update STOPPED' \"\$l\"; then return 1; fi" ':'
mutant DG-no-stopped-ban    $J '|ROLLBACK LEFT|update STOPPED' '|ROLLBACK LEFT'
mutant DG-no-count-read     $J "[ -n \"\$n\" ] && [ \"\$n\" -ge 1 ] || return 1" ':'
mutant B1-dfo-no-upload       $J 'grep -Eq "${p}upload build " "$l" || return 1
  grep -Eq "${p}ROLLING BACK' 'grep -Eq "${p}ROLLING BACK'
mutant B1-dfo-no-rollback     $J 'grep -Eq "${p}ROLLING BACK (the code )?to " "$l" || return 1' 'true'
mutant B4-dfo-kind-a-only     $J 'ROLLING BACK (the code )?to ' 'ROLLING BACK the code to '
mutant B1-dfo-no-redeploy     $J 'grep -Eq "${p}re-deployed " "$l" || return 1' 'true'
mutant B1-dfo-no-verify-line  $J '|^the new (worker )?build [^ ]+ did not go live in " "$l" || return 1' '|^the new (worker )?build [^ ]+ did not go live in |" "$l" || true'
mutant B1-dfo-readback        $J "if grep -q 'did NOT read back' \"\$l\"; then return 1; fi" ':'
mutant B1-dfo-did-not-record  $J "if grep -q 'did not record' \"\$l\"; then return 1; fi" ':'
mutant B1-dfo-stopped         $J "if grep -q 'update STOPPED' \"\$l\"; then return 1; fi" ':'
mutant B1-dfo-did-not-return  $J "if grep -q 'did not return to' \"\$l\"; then return 1; fi" ':'
mutant B1-dfo-refused         $J "if grep -q 'REFUSED' \"\$l\"; then return 1; fi" ':'
mutant B1-dfo-failed          $J "if grep -q 'FAILED' \"\$l\"; then return 1; fi" ':'
mutant S1-dfo-not-redeployed  $J "if grep -q 'NOT re-deployed' \"\$l\"; then return 1; fi" ':'
mutant S1-dfo-rollback-left   $J "if grep -q 'ROLLBACK LEFT' \"\$l\"; then return 1; fi" ':'
mutant B1-rb-id-unchecked     $J 'if [ "$got" = "$want" ] && [ "$code" = 200 ]; then return 0; fi' 'if [ "$code" = 200 ]; then return 0; fi'
mutant B1-rb-front-unchecked  $J 'if [ "$got" = "$want" ] && [ "$code" = 200 ]; then return 0; fi' 'if [ "$got" = "$want" ]; then return 0; fi'
mutant B1-rb-no-old-id        $J '[ -n "$want" ] || return 1' ':'
mutant B3-stage-tar-unchecked   $J '|| { log "CHECK: the build tarball did not extract ($1): STOP"; exit 39; }' ''
mutant B3-stage-chown-unchecked $J '|| { log "CHECK: the staged build cannot be chowned ($1): STOP"; exit 39; }' ''
mutant B3-stage-rm-unchecked    $J '|| { log "CHECK: the old build tree cannot be cleared ($1): STOP"; exit 39; }' ''
mutant S1-ids-repeat-ok         $J ' || ids[$3]++' ''
mutant S2-rows-any              $J 'sys.exit(0 if got == sorted(want) and len(set(want)) == len(want) else 1)' 'sys.exit(0)'
mutant S2-rows-control-counted  $J 'got = [s for s in got if s != "pc-known-bad"]' 'pass'
mutant H-any-list-ok          $J '[ -n "$2" ] && [ "$1" = "$2" ]' '[ -n "$2" ]'
mutant H-empty-default-ok     $J '[ -n "$2" ] && [ "$1" = "$2" ]' '[ "$1" = "$2" ]'
mutant H-default-typed        $J 'default_http_allow() { env -u HTTP_ALLOW_HOSTS node "$APP/http-allow.mjs"; }' "default_http_allow() { printf '%s' '.wordpress.org,.woocommerce.com,.gravatar.com'; }"
mutant H-default-never        $J '[ -n "$2" ] && [ "$1" = "$2" ]' 'false'
mutant H-absent-unchecked     $J '[ "$1" = "absent (engine default)" ] && return 0' ':'
mutant BR-control-dropped     $J ' and ([.result[] | select(.name == "SPIKE_TOKEN")] | length == 1)' ''
mutant BR-array-unchecked     $J '(.result | type == "array") and ' ''
mutant BR-spike-once-only     $J 'select(.name == "SPIKE_TOKEN")] | length == 1' 'select(.name == "SPIKE_TOKEN")] | length >= 1'
mutant BR-read-unchecked      $J 'bindings_read_ok() { jq -e' 'bindings_read_ok() { return 0; jq -e'
mutant HR-secret-reads-absent $J '(.[0].text // "set, no text value")' '(.[0].text // "absent (engine default)")'
mutant HR-doubled-ignored     $J 'elif length == 1 then (.[0].text // "set, no text value") else "set more than once" end' 'else (.[0].text // "set, no text value") end'
mutant HR-always-absent       $J 'if length == 0 then "absent (engine default)"' 'if true then "absent (engine default)"'
mutant HR-name-typo           $J 'select(.name == "HTTP_ALLOW_HOSTS")' 'select(.name == "HTTP_ALLOW_HOST")'
mutant M-mail-ignored         $J 'mail_from_absent() { jq -e' 'mail_from_absent() { return 0; jq -e'
mutant M-mail-name-typo       $J 'select(.name == "MAIL_FROM")' 'select(.name == "MAIL_FROMX")'
mutant F-no-browser           $J '"(browser|ai|queue|analytics_engine|vectorize) ' '"(ai|queue|analytics_engine|vectorize) '
mutant F-no-ai                $J '"(browser|ai|queue|analytics_engine|vectorize) ' '"(browser|queue|analytics_engine|vectorize) '
mutant F-no-queue             $J '"(browser|ai|queue|analytics_engine|vectorize) ' '"(browser|ai|analytics_engine|vectorize) '
mutant F-no-analytics         $J '"(browser|ai|queue|analytics_engine|vectorize) ' '"(browser|ai|queue|vectorize) '
mutant F-no-vectorize         $J '"(browser|ai|queue|analytics_engine|vectorize) ' '"(browser|ai|queue|analytics_engine) '
mutant F-control-dropped      $J "PHP_RUNTIME\"' \"\$1\" || return 1" "PHP_RUNTIME\"' \"\$1\" || true"
mutant FA-fetch-unchecked     $J "if grep -q 'fetch.sh' \"\$1\"; then return 1; fi" ':'
mutant FA-real-log-unchecked  $J "grep -Eq '^site [A-Za-z0-9_-]+: ' \"\$1\" 2> /dev/null || return 2" ':'
mutant CB-no-recorded-hyperdrive $J 'deploy/wfp/bindings.py "$binding_site"' 'deploy/wfp/bindings.py "$s"'
mutant CB-local-unbound       $J '  local s=$SITE hdef B   #' '  local s=$SITE hdef B=$RT/bindings-api-$s.json   #'
mutant CB-http-unchecked      $J 'is neither absent nor exactly the default list: STOP"; exit 36; }' 'is neither absent nor exactly the default list: STOP"; }'
mutant CB-mail-unchecked      $J 'log "CHECK: MAIL_FROM is set on $s"; exit 37; }' 'log "CHECK: MAIL_FROM is set on $s"; }'
mutant CB-forbidden-unchecked $J 'not a real read ($s): STOP"; exit 35; }' 'not a real read ($s): STOP"; }'
mutant CB-reply-unchecked     $J 'absence proves nothing: STOP"; exit 46; }' 'absence proves nothing: STOP"; }'
mutant PB-guard-site-any        $J 'case ${1-} in pc1202a|pc1202b) ;; *) return 43 ;; esac;' 'case ${1-} in *) ;; esac;'
mutant PB-guard-build-any       $J '[ "${2-}" = 0 ] || return 43;' ''
mutant S1-cache-shipped       $U 'tar -C "$APP" --exclude=build/cache -czf' 'tar -C "$APP" -czf'
mutant B6-staged-id-newline-ok $J "[[ \$1 =~ \$re ]]; }" "[[ \"\${1%%\$'\\n'*}\" =~ \$re ]]; }"
mutant N-packs-size-unchecked $U '-le 1048576 ]' '-le 99999999999 ]'
mutant N-packs-no-oc-check    $U 'for p in oc st; do' 'for p in st; do'
mutant N-packs-no-st-check    $U 'for p in oc st; do' 'for p in oc; do'
mutant N-packs-ls-ignored     $U 'ls "$d"/$p-*.zip > /dev/null 2>&1 || {' 'ls "$d"/$p-*.zip > /dev/null 2>&1 || true || {'
mutant N-packs-opcache-skipped $U 'for z in build/site.zip build/opcache.zip; do' 'for z in build/site.zip; do'
mutant N-packs-site-skipped   $U 'for z in build/site.zip build/opcache.zip; do' 'for z in build/opcache.zip; do'

mutant VC-undeclared-accepted $J '  [ -n "$ok" ] || { echo "addval: the class' '  [ -n "$ok" ] || : || { echo "addval: the class'
mutant VC-label-not-written   $J '  case " $CLASSES " in *" $c "*) printf' '  case " $CLASSES " in *" $c XX "*) printf'
mutant VC-maskonly-labelled   $J '  case " $CLASSES " in *" $c "*) printf' '  case " $CLASSES $MASK_ONLY " in *" $c "*) printf'
mutant VC-empty-value-written $J '  [ -n "$v" ] || return 0' '  :'
mutant VC-class-dropped-b     $J 'CLASSES_B="admin-password operator-token cf-deploy-token cf-log-token r2-key"' 'CLASSES_B="admin-password operator-token cf-deploy-token cf-log-token"'
mutant VC-class-dropped-a     $J 'CLASSES_A="admin-password operator-token cf-deploy-token cf-log-token r2-key"' 'CLASSES_A="admin-password operator-token cf-deploy-token r2-key"'
mutant VC-class-unknown       $J 'CLASSES_B="admin-password operator-token cf-deploy-token cf-log-token r2-key"' 'CLASSES_B="admin-password operator-token cf-deploy-token cf-log-token r2-key x-key"'
mutant VC-list-empty          $J 'CLASSES_A="admin-password operator-token cf-deploy-token cf-log-token r2-key"' 'CLASSES_A=""'
mutant VC-count-of-8          $J 'addval() {  # addval <class> <value>' 'addval() { printf "pad-%s\n" 1 2 3 >> "$RT/vals.extra"; : #'

mutant TF-empty-ok            $J 'v=$(tf_out "$1" "$2" 2>/dev/null) && [ -n "$v" ] || return 1; addval' 'v=$(tf_out "$1" "$2" 2>/dev/null); [ -n "$v" ] || return 1; addval'
mutant TF-failed-ok           $J 'v=$(tf_out "$1" "$2" 2>/dev/null) && [ -n "$v" ] || return 1; addval' 'v=$(tf_out "$1" "$2" 2>/dev/null); addval'
mutant TF-fail-skipped        $J 'v=$(tf_out "$1" "$2" 2>/dev/null) && [ -n "$v" ] || return 1; addval' 'v=$(tf_out "$1" "$2" 2>/dev/null) && [ -n "$v" ] || return 0; addval'
mutant TF-first-failure-stops $J 'tfadd "$s" admin_password admin-password || rc=1;' 'tfadd "$s" admin_password admin-password || return 1;'
mutant TF-rc-lost             $J 'tfadd "$s" wp_salt wp-salt || rc=1; return $rc; }' 'tfadd "$s" wp_salt wp-salt || rc=1; return 0; }'
mutant TF-output-dropped      $J 'tfadd "$s" wp_salt wp-salt || rc=1;' ':;'
mutant TF-class-swapped       $J 'tfadd "$s" spike_token operator-token' 'tfadd "$s" spike_token snapshot-token'
mutant TF-final-never-stops   $J 'tf_final() { tf_secrets "$1" || [ "$1" != "$SITE" ]; }' 'tf_final() { tf_secrets "$1" || true; }'
mutant TF-final-always-stops  $J 'tf_final() { tf_secrets "$1" || [ "$1" != "$SITE" ]; }' 'tf_final() { tf_secrets "$1"; }'
mutant CK-extra-key-ok        $J 'not in the fixed set of tier $t"; return 1 ;;' 'not in the fixed set of tier $t"; return 0 ;;'
mutant CK-missing-key-ok      $J 'echo "creds.env lacks the key $k"; return 1' 'echo "creds.env lacks the key $k"; :'
mutant CK-repeat-ok           $J 'names the key $k twice"; return 1' 'names the key $k twice"; :'
mutant CK-malformed-ok        $J 'is not KEY=value"; return 1; }' 'is not KEY=value"; continue; }'
mutant CK-value-unchecked     $J '[[ $v =~ ^[A-Za-z0-9_.:@+/=-]*$ ]] ||' 'true ||'
mutant CK-tier-b-gets-a-keys  $J '[ "$t" != a ] || want="$want PC_ADMIN_PASSWORD_A A_PREP_AT"' 'want="$want PC_ADMIN_PASSWORD_A A_PREP_AT"'
mutant CK-tier-a-gets-b-keys  $J '[ "$t" != a ] || want="$want PC_ADMIN_PASSWORD_A A_PREP_AT"' '[ "$t" != x ] || want="$want PC_ADMIN_PASSWORD_A A_PREP_AT"'
mutant CK-prints-value        $J 'not in the fixed set of tier $t"; return 1' 'not in the fixed set of tier $t ($v)"; return 1'
mutant CK-last-line-dropped   $J 'while IFS= read -r line || [ -n "$line" ]; do' 'while IFS= read -r line; do'
mutant CK-line-number-gone    $J 'creds.env line $n is not KEY=value' 'creds.env line is not KEY=value'
mutant BR-clock-early         $J 'rm_done=$(date +%s); while' 'rm_done=$(( $(date +%s) - 1 )); while'
mutant BR-waited-unset        $J '; RB_WAITED=$(( $(date +%s) - rm_done ))' ''
mutant BK-site-reused         $J '  ADDED=${ADDED% $SITE}; B_ADDED=0; STORE_DONE=0' '  ADDED=${ADDED% $SITE}; STORE_DONE=0'
mutant BK-store-not-reloaded  $J '  ADDED=${ADDED% $SITE}; B_ADDED=0; STORE_DONE=0' '  ADDED=${ADDED% $SITE}; B_ADDED=0'
mutant BK-added-kept          $J '  ADDED=${ADDED% $SITE}; B_ADDED=0; STORE_DONE=0' '  B_ADDED=0; STORE_DONE=0'
mutant BK-gone-unread         $J "  grep -q 'every part is gone' \"\$l\" ||" "  :"
mutant BK-remove-rc-ignored   $J 'timeout 900 deploy/wfp/site remove "$SITE" ) > "$l" 2>&1 || {' 'timeout 900 deploy/wfp/site remove "$SITE" ) > "$l" 2>&1 || true || {'
mutant BR-no-wait            $J 'while [ $(( $(date +%s) - rm_done )) -lt' 'while false && [ $(( $(date +%s) - rm_done )) -lt'
mutant BM-second-read         $J 'addval operator-token "$v"' 'addval operator-token "$(tf_out "$s" spike_token 2>/dev/null)"'
mutant BM-empty-passes        $J 'wp_salt 2>/dev/null) || return 1; [ -n "$v" ] || return 1;' 'wp_salt 2>/dev/null) || return 1;'
mutant BM-fail-passes         $J 'snapshot_token 2>/dev/null) || return 1;' 'snapshot_token 2>/dev/null) || true;'
mutant BM-class-swapped       $J 'addval operator-token "$v"' 'addval snapshot-token "$v"'
mutant BM-output-dropped      $J 'v=$(tf_out "$s" wp_salt 2>/dev/null) || return 1; [ -n "$v" ] || return 1; addval wp-salt "$v"' ':'
mutant BM-early-return        $J 'addval admin-password "$v"' 'addval admin-password "$v"; return 0'

mutant CK-failing-chronyc-stops $J '"clock: $l"; done || true' '"clock: $l"; done'
mutant CK-wrong-subcommand      $J 'chronyc tracking 2>&1' 'chronyc sources 2>&1'
mutant CK-not-logged            $J $'# END clocklog\nclocklog\n' $'# END clocklog\n'
mutant CK-ss-not-logged         $J 'if command -v ss > /dev/null 2>&1; then log "clock: ss -lun:' 'if false; then log "clock: ss -lun:'
mutant CK-chrony-not-installed  pc1202-s2-prep.sh 'apt-get install -yq git chrony ' 'apt-get install -yq git '

mutant_flush
echo "$fails failing check(s)"
exit $((fails > 0))
