#!/bin/bash
# BEHAVIOUR tests of the pc1202 s2 job scripts (ernst RV2-CREDS-LATE B4, and the kind a rulings). It RUNS the real function text of the
# scripts (the lines between "# BEGIN x" and "# END x" markers are extracted and evaluated), on real tarballs and on shim tools that die
# on a closed pipe like GNU tar and unzip do. A grep for message text is not a test; the stage lines of the scripts are the subject.
# Every guard then gets a MUTANT (one real edit in a copy of the scripts) that must turn the suite RED, and the unmutated copy must stay
# GREEN. Limit, stated: this proves the shell logic on this machine, not GNU tar or unzip on Ubuntu, a real MySQL, or the live sites.
#   bash tests/plugins/pc1202-s2/s2-behaviour-test.sh [dir]
set -u
D=${1:-$(cd "$(dirname "$0")" && pwd)}
fails=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1" >&2; fails=$((fails + 1)); }
T=$(mktemp -d "${TMPDIR:-/tmp}/s2beh.XXXXXX"); trap 'rm -rf "$T"' EXIT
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
for k in clean symlink-first hardlink-first outside-first dotdot-first abs-first; do python3 -I "$T/mk.py" "$T/tgz/$k.tgz" "$k"; done

# shims that DIE on a closed pipe (GNU tar and unzip do; the tar on a Mac does not), print 100000 lines, and may fail at the end
cat > "$T/sh/tar" <<'SHEOF'
#!/usr/bin/env python3
import os, signal, sys
signal.signal(signal.SIGPIPE, signal.SIG_DFL)
mode = os.environ.get("SHIM_MODE", "clean"); v = "v" in sys.argv[1]
line = lambda n: ("-rw-r--r-- 0/0 1 2026-01-01 00:00 " + n) if v else n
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
  *op=install*) [ "${OCV_INSTALL:-ok}" = fail ] && exit 22; echo "${OCV_INSTALL:-ok}" > "$SH_DIR/ocv"; echo '{"ok":true}';;
  *op=status*) case "$(cat "$SH_DIR/ocv" 2>/dev/null || echo none)" in
      ok) echo '{"ok":true,"table":true,"triggers":["a","b","c"],"complete":true}';;
      partial) echo '{"ok":true,"table":true,"triggers":["a","b"],"complete":false}';;
      two) echo '{"ok":true,"table":true,"triggers":["a","b"],"complete":true}';;
      *) echo '{"ok":true,"table":false,"triggers":[],"complete":false}';; esac;;
  *) exit 22;;
esac
SHEOF
chmod +x "$T/sh/"*

run_tgz() {  # run_tgz <dir> <tgz> [shim]: the return code of the REAL tgz_check, under the job's own set -euo pipefail
  ( set -euo pipefail; [ -z "${3:-}" ] || PATH="$T/sh:$PATH"
    eval "$(extract "$1/pc1202-s2-job.sh" tgzcheck)"; w=$(mktemp -d "$T/w.XXXXXX"); rc=0; tgz_check "$2" "$w" > /dev/null || rc=$?; echo "$rc" )
}
run_zip() {  # run_zip <dir> <slugs>
  ( set -euo pipefail; PATH="$T/sh:$PATH"; W=$(mktemp -d "$T/z.XXXXXX")
    eval "$(extract "$1/pc1202-s2-untrusted.sh" zipcheck)"; rc=0; zip_check x.zip "$2" > /dev/null || rc=$?; echo "$rc" )
}
run_apre() {  # run_apre <dir> <fn and args>: the REAL a_pre / a_identity / tag_rows, on shims; prints rc
  ( set -uo pipefail
    RT=$T/rt; O=$T/o; mkdir -p "$RT" "$O"; SITE_A=pc1202a; SUB=sub; A_LOAD_PATH="mysql client load in s1, #1478"
    MYSQL_HOST=h MYSQL_USER=u MYSQL_PASSWORD=pw-zq7-secret MYSQL_DATABASE=d
    log() { echo "$*" >> "$T/joblog"; }; addval() { :; }; tf_out() { echo tok-zq; }
    PATH="$T/sh:$PATH"; export SH_LOG SH_DIR
    eval "$(extract "$1/pc1202-s2-job.sh" apre)"; eval "$2"; echo "$?" )
}
fresh() { rm -rf "$T/rt" "$T/o" "$T/shd"; mkdir -p "$T/shd"; SH_LOG=$T/shd/log; SH_DIR=$T/shd; : > "$SH_LOG"; [ -z "${1:-}" ] || echo "$1" > "$SH_DIR/ocv"; }

suite() {  # suite <dir>: prints a FAIL line per check that does not hold
  local D=$1 k want got
  for k in "clean 0" "symlink-first 31" "hardlink-first 31" "outside-first 33" "dotdot-first 32"; do set -- $k
    got=$(run_tgz "$D" "$T/tgz/$1.tgz"); [ "$got" = "$2" ] || echo "FAIL tgz $1 (30001 entries): want $2 got $got"; done
  got=$(run_tgz "$D" "$T/tgz/abs-first.tgz"); [ "$got" != 0 ] || echo "FAIL tgz abs-first accepted"
  got=$(SHIM_MODE=clean run_tgz "$D" x shim);     [ "$got" = 0 ]  || echo "FAIL tgz shim clean (100001 entries) want 0 got $got"
  got=$(SHIM_MODE=evil-first run_tgz "$D" x shim); [ "$got" = 33 ] || echo "FAIL tgz writer that dies on a closed pipe, evil entry first: want 33 got $got"
  for k in fail fail-list fail-verbose; do got=$(SHIM_MODE=$k run_tgz "$D" x shim); [ "$got" = 30 ] || echo "FAIL tgz lister ($k) exits 2 after a clean list: want 30 got $got"; done
  got=$(SHIM_MODE=all run_zip "$D" "a b");        [ "$got" = 0 ]  || echo "FAIL zip: every plugin is listed, the lister dies on a closed pipe: want 0 got $got"
  got=$(SHIM_MODE=all run_zip "$D" "a c");        [ "$got" = 21 ] || echo "FAIL zip: slug c absent: want 21 got $got"
  got=$(SHIM_MODE=no-known run_zip "$D" "a b");   [ "$got" = 20 ] || echo "FAIL zip: pc-known-bad absent: want 20 got $got"
  got=$(SHIM_MODE=fail run_zip "$D" "a b");       [ "$got" = 23 ] || echo "FAIL zip: unzip fails: want 23 got $got"
  # kind a precondition: store read back, never imported; the versions table and its 3 triggers
  fresh ok;      got=$(run_apre "$D" a_pre); [ "$got" = 0 ] || echo "FAIL a_pre control (all good): want 0 got $got"
  grep -q 'password\|pw-zq7' "$T/shd/log" 2>/dev/null && echo "FAIL a_pre: the MySQL password is in an argv"
  [ "$(ls -l "$T/rt/my.cnf" | cut -c1-10)" = "-rw-------" ] || echo "FAIL a_pre: my.cnf is not mode 600"
  grep -q 'op=install' "$T/shd/log" && echo "FAIL a_pre: a complete versions table was reinstalled"
  fresh none;    got=$(run_apre "$D" a_pre); [ "$got" = 0 ] && grep -q 'op=install' "$T/shd/log" || echo "FAIL a_pre: a missing versions table is not reinstalled (rc $got)"
  fresh none;    got=$(OCV_INSTALL=partial run_apre "$D" a_pre); [ "$got" = 52 ] || echo "FAIL a_pre: install leaves 2 triggers: want 52 got $got"
  fresh none;    got=$(OCV_INSTALL=fail run_apre "$D" a_pre);    [ "$got" = 52 ] || echo "FAIL a_pre: install fails: want 52 got $got"
  fresh two;     got=$(run_apre "$D" a_pre); [ "$got" = 0 ] && grep -q 'op=install' "$T/shd/log" || echo "FAIL a_pre: a table that says complete with 2 triggers was accepted without an install (rc $got)"
  fresh partial; got=$(OCV_INSTALL=partial run_apre "$D" a_pre); [ "$got" = 52 ] || echo "FAIL a_pre: 2 triggers stay 2 after the install: want 52 got $got"
  fresh ok;      got=$(APRE_ORDERS=899 run_apre "$D" a_pre);    [ "$got" = 51 ] || echo "FAIL a_pre: 899 orders: want 51 got $got"
  fresh ok;      got=$(APRE_PRODUCTS=2608 run_apre "$D" a_pre); [ "$got" = 51 ] || echo "FAIL a_pre: 2608 products: want 51 got $got"
  fresh ok;      got=$(APRE_PRODUCTS= run_apre "$D" a_pre);     [ "$got" = 51 ] || echo "FAIL a_pre: no products header: want 51 got $got"
  fresh ok;      got=$(APRE_PREFIX= run_apre "$D" a_pre);       [ "$got" = 60 ] || echo "FAIL a_pre: no table prefix: want 60 got $got"
  fresh ok;      got=$(APRE_ORDERS=899 run_apre "$D" a_pre); grep -q _ocversions "$T/shd/log" && echo "FAIL a_pre: the versions table was touched after the counts failed"
  # identity on kind a by the mysql client, the SQL on stdin
  printf '%s' '$wp$2y$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234' > "$T/hash"; printf '%s' "ab'cdefghijklmnopqrstuvwxyz0123456789" > "$T/hashq"
  fresh ok;      got=$(run_apre "$D" 'PRE_A=wp_; mkdir -p "$T/d"; mysql_cnf; a_identity "$T/hash" "$T/d"'); [ "$got" = 0 ] || echo "FAIL a_identity control: want 0 got $got"
  fresh ok;      got=$(run_apre "$D" 'PRE_A=wp_; mkdir -p "$T/d"; mysql_cnf; a_identity "$T/hashq" "$T/d"'); [ "$got" != 0 ] || echo "FAIL a_identity: a hash with a quote was accepted"
  printf '%s' 'abc' > "$T/hashs"
  fresh ok;      got=$(run_apre "$D" 'PRE_A=wp_; mkdir -p "$T/d"; mysql_cnf; a_identity "$T/hashs" "$T/d"'); [ "$got" != 0 ] || echo "FAIL a_identity: a 3 character hash was accepted"
  fresh ok;      got=$(IDENT_ROWS=0 run_apre "$D" 'PRE_A=wp_; mkdir -p "$T/d"; mysql_cnf; a_identity "$T/hash" "$T/d"'); [ "$got" != 0 ] || echo "FAIL a_identity: 0 rows changed was accepted"
  # every tier A row states the load path
  printf '{"a":1}\n{"b":2}\n{"c":3}\n' > "$T/rows.jsonl"
  got=$(run_apre "$D" 'tag_rows "$T/rows.jsonl" "mysql client load in s1, #1478"'); n=$(grep -c '"load_path": "mysql client load in s1, #1478"' "$T/rows.jsonl")
  [ "$got" = 0 ] && [ "$n" = 3 ] || echo "FAIL tag_rows: rc $got, $n of 3 rows tagged"
  : > "$T/empty.jsonl"; got=$(run_apre "$D" 'tag_rows "$T/empty.jsonl" x'); [ "$got" != 0 ] || echo "FAIL tag_rows: an empty rows file was accepted"
  printf '[1]\n' > "$T/arr.jsonl"; got=$(run_apre "$D" 'tag_rows "$T/arr.jsonl" x'); [ "$got" != 0 ] || echo "FAIL tag_rows: a row that is not an object was accepted"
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
mutant() {  # mutant <name> <script> <old> <new>   (old = "--block:<name>" replaces a whole marked block with <new>, a file)
  local n=$1 f=$2 o=$3 w=$4 m="$T/m-$1"
  rm -rf "$m"; cp -R "$D" "$m"
  if [ "${o#--block:}" != "$o" ]; then python3 -I "$T/mut.py" --block "$m/$f" "${o#--block:}" "$w" || { bad "mutant $n did not load"; return; }
  else python3 -I "$T/mut.py" "$m/$f" "$o" "$w" > "$T/mut.out" || { bad "mutant $n: $(cat "$T/mut.out")"; return; }; fi
  cmp -s "$D/$f" "$m/$f" && { bad "mutant $n: the file did not change"; return; }
  local res; res=$(suite "$m")
  if [ -n "$res" ]; then ok "mutant $n goes RED ($(printf '%s\n' "$res" | head -1 | cut -c1-110))"; else bad "mutant $n STAYED GREEN"; fi
}
J=pc1202-s2-job.sh; U=pc1202-s2-untrusted.sh
mutant B4-old-pipe-lines   $J --block:tgzcheck "$T/old-tgz.sh"
mutant B4-zip-old-pipe     $U --block:zipcheck "$T/old-zip.sh"
mutant B4-no-lister-exit   $J '  tar -tzf "$tgz" > "$L" 2> "$w/tar.err" || { echo "CHECK: build tarball cannot be listed"; return 30; }' '  tar -tzf "$tgz" > "$L" 2> "$w/tar.err" || true'
mutant B4-no-verbose-exit  $J '  tar -tvzf "$tgz" > "$V" 2>> "$w/tar.err" || { echo "CHECK: build tarball cannot be listed (verbose)"; return 30; }' '  tar -tvzf "$tgz" > "$V" 2>> "$w/tar.err" || true'
mutant B4-links-ok         $J "substr(\$0,1,1) !~ /^[-d]\$/" "substr(\$0,1,1) !~ /^.\$/"
mutant B4-dotdot-ok        $J '\.\.(\/|$)/ { bad = 1 }' 'NEVER/ { bad = 1 }'
mutant B4-outside-ok       $J "\$0 !~ /^build\\//" "\$0 !~ /./"
mutant B4-zip-no-lister-exit $U 'unzip -l "$1" > "$W/zip.lst" || { echo "CHECK: site.zip cannot be listed"; return 23; }' 'unzip -l "$1" > "$W/zip.lst" || true'
mutant A-orders-unchecked  $J '[ "$orders" = 900 ]' 'true'
mutant A-products-unchecked $J '[ "$products" = 2609 ]' 'true'
mutant A-prefix-unchecked  $J '[[ $PRE_A =~ ^[A-Za-z0-9_]{1,40}$ ]]' 'true'
mutant A-no-reinstall      $J 'if ! ocv_complete "$st"; then' 'if false; then'
mutant A-no-readback       $J 'ocv_complete "$st" || { log "CHECK: the versions table and its 3' 'true || { log "CHECK: the versions table and its 3'
mutant A-triggers-any      $J 'len(d.get("triggers") or []) == 3' 'len(d.get("triggers") or []) >= 0'
mutant A-password-in-argv  $J 'mysql --defaults-extra-file="$RT/my.cnf" -N -B -e "$1"' 'mysql --defaults-extra-file="$RT/my.cnf" --password="$MYSQL_PASSWORD" -N -B -e "$1"'
mutant A-cnf-world-readable $J ': > "$RT/my.cnf"; chmod 600 "$RT/my.cnf"' ': > "$RT/my.cnf"; chmod 644 "$RT/my.cnf"'
mutant A-ident-charset     $J '{20,100}' '{0,100}'
mutant A-ident-rows        $J '[ "$r" = 1 ]' 'true'
mutant A-rows-untagged     $J 'for r in rows: r["load_path"]=sys.argv[2]' 'for r in rows: pass'
mutant A-rows-empty-ok     $J 'assert rows and all(' 'assert all('

echo "$fails failing check(s)"
exit $((fails > 0))
