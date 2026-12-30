#!/bin/bash
# Test of snapshot.py dbsnapshot and dbrestore (issue #35 slice 5) against
# fake-dbsnap.py (the site export/import and its R2 bucket in one server).
#   deploy/wfp/tests/dbsnap-test.sh [another snapshot.py]
# Cases (mode: dbsnapshot result):
#   ok                 exit 0, ok true, rows 3; then dbrestore exit 0
#   big                exit 0, ok true, rows 40000: a store-sized body (about 4 MB) stores
#   export-empty       exit 1, stage export (an empty export is never stored)
#   export-500         exit 1, stage export
#   readback-truncate  exit 1, stage readback (stored bytes != sent: not trusted)
#   put-500            exit 1, stage put (the PUT failure is named, not read as a bad readback)
#   export-error       exit 1, stage check, nothing stored (#4861: the export failed part way)
#   export-noend       exit 1, stage check, nothing stored (#4861: the export has no end line)
#   a broken object    dbrestore exit 1, stage check, no /_dbimport call; the refusal is a fixed
#                      text with a line NUMBER, never a line (dump lines hold hashes and addresses)
#   import-error       dbrestore exit 1, stage import
#   big restore        dbrestore exit 0 in parts under the 2 MiB cap: replace=1 first,
#                      append=1 after, every line sent once (#287: one request was 413)
#   one huge line      dbrestore exit 1, stage split, and nothing is sent
#   #515, on the big export in parts of 400 KB, a 502 at part 6 of a pass:
#     once             exit 0 in ONE pass: part 6 sent again, 40000 rows in the database
#     applied          exit 0 in ONE pass: /_dbcounts says part 6 is in, so it is NOT sent again
#                      (40000 rows, none twice)
#     once, no counts  exit 0 in TWO passes: it cannot tell, so it starts over from part 0
#     always           exit 1 after 3 passes, naming part 6 and 502
# Exits 0 only when every case gives what it must. Needs bash, curl, python3.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
SNAP=${1:-$HERE/../snapshot.py}
# shellcheck disable=SC1090
. "$HERE/../lib.sh"
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
start() { rm -f "$T/port"; python3 -I "$HERE/fake-dbsnap.py" "$T/port" "$1" >/dev/null 2>&1 & echo $!; for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done; }
snap() { WFP_S3_ENDPOINT="$1" WFP_S3_KEY_ID=k WFP_S3_SECRET=s SPIKE_TOKEN=tok python3 -I "$SNAP" dbsnapshot "$1" b "$2"; }
restore() { WFP_S3_ENDPOINT="$1" WFP_S3_KEY_ID=k WFP_S3_SECRET=s SPIKE_TOKEN=tok python3 -I "$SNAP" dbrestore "$1" b "$2"; }

for c in ok:0:true big:0:'"rows": 40000' export-empty:1:export export-500:1:export readback-truncate:1:readback put-500:1:put; do
  mode=${c%%:*}; rest=${c#*:}; rc=${rest%%:*}; want=${rest#*:}
  pid=$(start "$mode"); U="http://127.0.0.1:$(cat "$T/port")"
  out=$(snap "$U" "k1.ndjson"); got=$?
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  if [ "$got" = "$rc" ] && printf '%s' "$out" | grep -q "$want"; then echo "PASS dbsnapshot $mode"; else echo "FAIL dbsnapshot $mode: exit $got, $out (want exit $rc, \"$want\")"; fails=$((fails + 1)); fi
done
# #4861: a broken export is never stored. The answer is compared with a constant: no dump text in it.
for c in 'export-error:line 4 is an error line' 'export-noend:no end line: the last line is line 3'; do
  mode=${c%%:*}; why=${c#*:}
  pid=$(start "$mode"); U="http://127.0.0.1:$(cat "$T/port")"
  out=$(snap "$U" "k1.ndjson"); got=$?
  stored=$(curl -q -s -o /dev/null -w '%{http_code}' --aws-sigv4 aws:amz:auto:s3 -u k:s "$U/b/_snapshots/k1.ndjson")
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  exp="{\"ok\": false, \"stage\": \"check\", \"error\": \"$why\"}"
  ok "#4861 dbsnapshot $mode: exit 1, stage check, nothing stored (exit $got, object $stored, $out)" "$([ "$got" = 1 ] && [ "$stored" = 404 ] && [ "$out" = "$exp" ] && echo 1 || echo 0)"
done
# #4861: a broken object that is already stored is refused before part 0, so nothing is dropped.
NEXT='nothing was sent, so the site database was not changed. First run the same key again: a download can be cut. If it is refused again, restore an older _snapshots/auto/ key, or use Cloudflare point-in-time recovery. A site update rollback can still deploy the old code, on the data as it is now.'
pid=$(start ok); U="http://127.0.0.1:$(cat "$T/port")"
put() { printf '%b' "$2" | curl -q -s -o /dev/null --aws-sigv4 aws:amz:auto:s3 -u k:s -X PUT --data-binary @- "$U/b/_snapshots/$1"; }
C='{"sql":"CREATE TABLE wp_users (h)"}\n'
I='{"sql":"INSERT INTO wp_users VALUES (?)","params":["PLANTED-HASH"]}\n'
refused() { # refused <key> <dump> <reason>
  put "$1" "$2"; local r rr p
  r=$(DBIMPORT_PART_BYTES=130 restore "$U" "$1"); rr=$?; p=$(curl -q -s "$U/_parts")
  local exp="{\"ok\": false, \"stage\": \"check\", \"error\": \"$3\", \"next\": \"$NEXT\"}"
  ok "#4861 dbrestore $1: exit 4 (nothing sent), stage check, no /_dbimport call ($r; parts $p)" "$([ "$rr" = 4 ] && [ "$p" = "[]" ] && [ "$r" = "$exp" ] && echo 1 || echo 0)"
}
refused error-line "$C$I"'{"error":"PLANTED-HASH out of memory"}\n' 'line 3 is an error line'
refused no-end "$C$I" 'no end line: the last line is line 2'
refused cut-line "$C$I"'{"sql":"INSERT INTO wp_users PLANTED-HASH' 'line 3 is not a JSON object'
refused not-object "$C"'["PLANTED-HASH"]\n{"end":true,"rows":0}\n' 'line 2 is not a JSON object'
refused no-sql "$C"'{"params":["PLANTED-HASH"]}\n{"end":true,"rows":0}\n' 'line 2 has no SQL'
refused end-early "$C"'{"end":true,"rows":0}\n'"$I"'{"end":true,"rows":1}\n' 'line 2 is an end line before the last line'
refused rows-short "$C$I"'{"end":true,"rows":2}\n' 'the end line (line 3) says 2 rows, the dump has 1 INSERT lines'
refused rows-text "$C$I"'{"end":true,"rows":"PLANTED-HASH"}\n' 'the end line (line 3) has no row count'
refused end-false "$C"'{"end":false,"rows":0}\n' 'line 2 is an end line that does not say true'
# Text that only looks like a marker is data: the parsed line decides, not a text search.
put words "$C"'{"sql":"INSERT INTO wp_users VALUES (?)","params":["{\\"error\\":1} {\\"end\\":true}"]}\n\n{"end":true,"rows":1}\n\n'
r=$(restore "$U" words); rr=$?; kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "#4861 a row whose value holds error and end text restores ($r)" "$([ "$rr" = 0 ] && echo 1 || echo 0)"
# #4861: after the last part /_dbcounts is compared with the dump. A difference is a warning: a live site writes again.
for c in 'ok:same' 'extra-row:differ'; do
  mode=${c%%:*}; want=${c#*:}
  pid=$(start "$mode"); U="http://127.0.0.1:$(cat "$T/port")"; snap "$U" "k1.ndjson" >/dev/null
  r=$(restore "$U" "k1.ndjson" 2> "$T/counts.err"); rr=$?
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  warn=$(cat "$T/counts.err")
  exp=""; [ "$want" = differ ] && exp='dbrestore: warning: 1 of 1 table(s) with rows differ from the dump after the restore (a live site writes again after the last part)'
  ok "#4861 counts $want: exit 0, a warning only when they differ ($r $warn)" "$([ "$rr" = 0 ] && [ "$warn" = "$exp" ] && printf '%s' "$r" | grep -q "\"counts\": \"$want\"" && echo 1 || echo 0)"
done
# dbrestore: ok, then import-error.
pid=$(start ok); U="http://127.0.0.1:$(cat "$T/port")"; snap "$U" "k1.ndjson" >/dev/null; r=$(restore "$U" "k1.ndjson"); rr=$?
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "dbrestore ok: exit 0 ($r)" "$([ "$rr" = 0 ] && echo 1 || echo 0)"
pid=$(start import-error); U="http://127.0.0.1:$(cat "$T/port")"; snap "$U" "k1.ndjson" >/dev/null; r=$(restore "$U" "k1.ndjson"); rr=$?
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "dbrestore import-error: exit 1, stage import ($r)" "$([ "$rr" = 1 ] && printf '%s' "$r" | grep -q import && echo 1 || echo 0)"
# #287: a store-sized snapshot restores in parts, each under the site's 2 MiB cap.
pid=$(start big); U="http://127.0.0.1:$(cat "$T/port")"; snap "$U" "big.ndjson" >/dev/null; r=$(restore "$U" "big.ndjson"); rr=$?
p=$(curl -q -s "$U/_parts"); kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
v=$(printf '%s' "$p" | python3 -I -c 'import json,sys; p=json.load(sys.stdin); print(len(p), p[0][0] if p else "", all(q=="append=1" for q,_,_ in p[1:]), sum(l for _,l,_ in p), max(b for _,_,b in p) if p else 0)')
set -- $v
ok "dbrestore big: exit 0 in $1 parts, first $2, the rest append ($3), 40001 lines, largest part $5 bytes ($r)" "$([ "$rr" = 0 ] && [ "$1" -ge 2 ] && [ "$2" = replace=1 ] && [ "$3" = True ] && [ "$4" = 40001 ] && [ "$5" -le 2097152 ] && echo 1 || echo 0)"
# CONTROL: the same body in ONE request is refused by the fake, as by the site.
pid=$(start big); U="http://127.0.0.1:$(cat "$T/port")"; c=$(curl -q -s -o /dev/null -w '%{http_code}' -X POST --data-binary @<(curl -q -s "$U/_dbexport") "$U/_dbimport?replace=1"); kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "CONTROL: one request of the big snapshot is 413 (got $c)" "$([ "$c" = 413 ] && echo 1 || echo 0)"
# A statement over the part limit is refused before anything is sent.
pid=$(start ok); U="http://127.0.0.1:$(cat "$T/port")"; snap "$U" "k1.ndjson" >/dev/null; r=$(DBIMPORT_PART_BYTES=10 restore "$U" "k1.ndjson"); rr=$?
p=$(curl -q -s "$U/_parts"); kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "dbrestore one huge line: exit 4, stage split, nothing sent ($r; parts $p)" "$([ "$rr" = 4 ] && printf '%s' "$r" | grep -q split && [ "$p" = "[]" ] && echo 1 || echo 0)"
# #515: a transient 502 at part 6 (fake-dbsnap.py big-502* modes). Parts of 400 KB: about 10.
r515() { # r515 <mode>: restore the big snapshot; sets R (output), RR (exit), NP (POSTs), ROWS (in the db)
  local pid; pid=$(start "$1"); U="http://127.0.0.1:$(cat "$T/port")"; snap "$U" "big.ndjson" >/dev/null
  R=$(DBIMPORT_PART_BYTES=400000 DBIMPORT_RETRY_DELAYS=0,0,0 DBRESTORE_RESTART_S=0 restore "$U" "big.ndjson" 2> "$T/r515.err"); RR=$?
  NP=$(curl -q -s "$U/_parts" | python3 -I -c 'import json,sys; print(len(json.load(sys.stdin)))')
  ROWS=$(curl -q -s "$U/_dbcounts" | python3 -I -c 'import json,sys
try: print(sum(json.load(sys.stdin)["rows"].values()))
except Exception: print("n/a")')
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  NPARTS=$(printf '%s' "$R" | python3 -I -c 'import json,sys; print(json.loads(sys.stdin.read()).get("parts", 0))')
}
r515 big-502once
ok "#515 502 once at part 6: exit 0 in one pass, part 6 sent again ($NP posts for $NPARTS parts), 40000 rows ($R)" "$([ "$RR" = 0 ] && [ "$NPARTS" -ge 8 ] && [ "$NP" = $((NPARTS + 1)) ] && [ "$ROWS" = 40000 ] && printf '%s' "$R" | grep -q '"attempts": 1' && echo 1 || echo 0)"
r515 big-502applied
ok "#515 applied then 502 at part 6: exit 0 in one pass, part 6 NOT sent again ($NP posts for $NPARTS parts), 40000 rows, none twice ($ROWS)" "$([ "$RR" = 0 ] && [ "$NP" = "$NPARTS" ] && [ "$ROWS" = 40000 ] && grep -q 'part 6 was applied' "$T/r515.err" && echo 1 || echo 0)"
r515 big-502once-nocounts
ok "#515 502 once and no /_dbcounts: exit 0 in TWO passes, the second from part 0 ($NP posts = 7 + $NPARTS) ($R)" "$([ "$RR" = 0 ] && [ "$NP" = $((NPARTS + 7)) ] && printf '%s' "$R" | grep -q '"attempts": 2' && echo 1 || echo 0)"
r515 big-502always
ok "#515 502 always at part 6: exit 1 after 3 passes, naming part 6 and 502 ($R)" "$([ "$RR" = 1 ] && printf '%s' "$R" | grep -q '"attempts": 3' && printf '%s' "$R" | grep -q '"part": 6' && printf '%s' "$R" | grep -q '"status": 502' && echo 1 || echo 0)"
# pagefeather#5196: an ended run answers 503 on part 1. The part goes again, and a pass with no good try starts again.
r515 big-503ended-once
ok "#5196 503 once at part 1: exit 0 in one pass, the part sent again ($NP posts for $NPARTS parts), 40000 rows ($R)" "$([ "$RR" = 0 ] && [ "$NP" = $((NPARTS + 1)) ] && [ "$ROWS" = 40000 ] && printf '%s' "$R" | grep -q '"attempts": 1' && echo 1 || echo 0)"
r515 big-503ended-pass
ok "#5196 503 on every try of part 1: the second pass starts from part 0 and exit 0 ($NP posts = 5 + $NPARTS), 40000 rows ($R)" "$([ "$RR" = 0 ] && [ "$NP" = $((NPARTS + 5)) ] && [ "$ROWS" = 40000 ] && printf '%s' "$R" | grep -q '"attempts": 2' && grep -q 'starting again from part 0' "$T/r515.err" && echo 1 || echo 0)"
# #517 follow-up (pf512 live run, 2026-11-14): the failed part holds the FIRST rows of a table, so
# that table has no rows before it. The site counts it 0; the check must read that as "before".
t517() { # t517 <mode>: restore the site-shaped two-table dump in 4 KB parts; sets R, RR, NP, ROWS, NPARTS
  local pid; pid=$(start "$1"); U="http://127.0.0.1:$(cat "$T/port")"; snap "$U" "t.ndjson" >/dev/null
  R=$(DBIMPORT_PART_BYTES=4096 DBIMPORT_RETRY_DELAYS=0,0,0 DBRESTORE_RESTART_S=0 restore "$U" "t.ndjson" 2> "$T/t517.err"); RR=$?
  NP=$(curl -q -s "$U/_parts" | python3 -I -c 'import json,sys; print(len(json.load(sys.stdin)))')
  ROWS=$(curl -q -s "$U/_dbcounts")
  kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
  NPARTS=$(printf '%s' "$R" | python3 -I -c 'import json,sys; print(json.loads(sys.stdin.read()).get("parts", 0))')
}
t517 tables-502once
ok "#517: 502 at the part that STARTS a table (not applied): exit 0 in ONE pass, the part sent again ($NP posts for $NPARTS parts) ($R)" "$([ "$RR" = 0 ] && printf '%s' "$R" | grep -q '"attempts": 1' && [ "$NP" = $((NPARTS + 1)) ] && grep -q '^dbrestore: part 6 was not applied (/_dbcounts): sending it again$' "$T/t517.err" && echo 1 || echo 0)"
ok "  every row is in, none twice ($ROWS)" "$(printf '%s' "$ROWS" | python3 -I -c 'import json,sys; r=json.load(sys.stdin)["rows"]; print(int(r.get("wp_b")==102 and r.get("wp_a",0) > 0))')"
t517 tables-502applied
ok "#517: the same part applied, then 502: not sent again ($NP posts for $NPARTS parts)" "$([ "$RR" = 0 ] && [ "$NP" = "$NPARTS" ] && grep -q '^dbrestore: part 6 was applied before the 502 answer' "$T/t517.err" && echo 1 || echo 0)"
t517 tables-502once-livewrite
ok "#517: a live write to the part's table after the 502: neither count, so a full restart, and it says why ($R)" "$([ "$RR" = 0 ] && printf '%s' "$R" | grep -q '"attempts": 2' && echo 1 || echo 0)"
ok "  the log names the table with its live, before and after counts" "$(grep -c '^dbrestore: part 6: /_dbcounts holds neither the counts before nor after it: wp_b live 1, before 0, after 34$' "$T/t517.err")"
ok "  the restart line carries the reason" "$(grep -c 'failed at part 6 (502; the part.s tables hold neither the counts before it nor after it): starting again' "$T/t517.err")"
# #533: a scheduled snapshot is gzipped (_snapshots/auto/*.ndjson.gz); dbrestore gunzips it. A body
# that starts like gzip and is not: stage gunzip, nothing sent.
pid=$(start ok); U="http://127.0.0.1:$(cat "$T/port")"
curl -q -s "$U/_dbexport" | gzip -c > "$T/auto.gz"
curl -q -s -o /dev/null --aws-sigv4 aws:amz:auto:s3 -u k:s -X PUT --data-binary @"$T/auto.gz" "$U/b/_snapshots/auto/20261114T071700Z.ndjson.gz"
r=$(restore "$U" "auto/20261114T071700Z.ndjson.gz"); rr=$?
p=$(curl -q -s "$U/_parts")
printf '\037\213not gzip at all' > "$T/bad.gz"
curl -q -s -o /dev/null --aws-sigv4 aws:amz:auto:s3 -u k:s -X PUT --data-binary @"$T/bad.gz" "$U/b/_snapshots/auto/bad.ndjson.gz"
r2=$(restore "$U" "auto/bad.ndjson.gz"); rr2=$?
p2=$(curl -q -s "$U/_parts")
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "dbrestore of a gzipped scheduled snapshot: exit 0, the 3 rows and the end line sent ($r; parts $p)" "$([ "$rr" = 0 ] && printf '%s' "$p" | python3 -I -c 'import json,sys; p=json.load(sys.stdin); print(int(len(p)==1 and p[0][1]==4))' | grep -qx 1 && echo 1 || echo 0)"
ok "dbrestore of a body that only starts like gzip: exit 4, stage gunzip, nothing more sent ($r2)" "$([ "$rr2" = 4 ] && printf '%s' "$r2" | grep -q '"stage": "gunzip"' && [ "$p2" = "$p" ] && echo 1 || echo 0)"
# A cut answer or a cut download never makes a good restore look failed, or a good snapshot look bad.
pid=$(start counts-cut); U="http://127.0.0.1:$(cat "$T/port")"; snap "$U" "k1.ndjson" >/dev/null
r=$(restore "$U" "k1.ndjson" 2> "$T/cut.err"); rr=$?; kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "#4861 the /_dbcounts answer is cut after the last part: exit 0, not-checked ($rr $r)" "$([ "$rr" = 0 ] && printf '%s' "$r" | grep -q '"counts": "not-checked"' && ! grep -q Traceback "$T/cut.err" && echo 1 || echo 0)"
pid=$(start import-cut-once); U="http://127.0.0.1:$(cat "$T/port")"; snap "$U" "k1.ndjson" >/dev/null
r=$(DBIMPORT_RETRY_DELAYS=0 restore "$U" "k1.ndjson" 2> "$T/cut.err"); rr=$?; kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "#4861 the answer to a part is cut: it is sent again, exit 0 ($rr $r)" "$([ "$rr" = 0 ] && ! grep -q Traceback "$T/cut.err" && echo 1 || echo 0)"
pid=$(start export-cut); U="http://127.0.0.1:$(cat "$T/port")"
r=$(snap "$U" "k1.ndjson" 2> "$T/cut.err"); rr=$?; kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "#4861 the export answer is cut: exit 1, stage export, no traceback ($rr $r)" "$([ "$rr" = 1 ] && printf '%s' "$r" | grep -q '"stage": "export", "status": 0' && ! grep -q Traceback "$T/cut.err" && echo 1 || echo 0)"
pid=$(start get-cut); U="http://127.0.0.1:$(cat "$T/port")"
r=$(snap "$U" "k1.ndjson"); rr=$?
ok "#4861 the read-back is cut: stage readback, status 0, and it says run it again ($rr $r)" "$([ "$rr" = 1 ] && printf '%s' "$r" | grep -q '"stage": "readback", "status": 0' && printf '%s' "$r" | grep -q 'run it again' && echo 1 || echo 0)"
r=$(restore "$U" "k1.ndjson"); rr=$?; p=$(curl -q -s "$U/_parts"); kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
exp='{"ok": false, "stage": "get", "status": 0, "next": "nothing was sent, so the site database was not changed. Run the same key again: the read from R2 failed, which says nothing about the snapshot."}'
ok "#4861 the download of a restore is cut: exit 4, stage get, nothing sent ($rr $r; parts $p)" "$([ "$rr" = 4 ] && [ "$r" = "$exp" ] && [ "$p" = "[]" ] && echo 1 || echo 0)"
pid=$(start ok); U="http://127.0.0.1:$(cat "$T/port")"
printf '\037\213\010\000\000\000\000\000\000\003\377\377\377\377' > "$T/dmg.gz"
curl -q -s -o /dev/null --aws-sigv4 aws:amz:auto:s3 -u k:s -X PUT --data-binary @"$T/dmg.gz" "$U/b/_snapshots/auto/dmg.ndjson.gz"
r=$(restore "$U" "auto/dmg.ndjson.gz" 2> "$T/cut.err"); rr=$?; p=$(curl -q -s "$U/_parts"); kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "#4861 damaged bytes in a gzip snapshot: exit 4, stage gunzip, no traceback, nothing sent ($rr $r)" "$([ "$rr" = 4 ] && printf '%s' "$r" | grep -q '"stage": "gunzip"' && ! grep -q Traceback "$T/cut.err" && [ "$p" = "[]" ] && echo 1 || echo 0)"
# A key that is not there, or an empty object, cannot be restored by running it again: exit 5, not 4.
pid=$(start ok); U="http://127.0.0.1:$(cat "$T/port")"
r=$(restore "$U" "auto/none.ndjson.gz"); rr=$?
exp='{"ok": false, "stage": "get", "status": 404, "next": "nothing was sent, so the site database was not changed. There is no such key: check the name against the _snapshots/ listing."}'
ok "#4861 a key that is not there: exit 5, no such key ($rr $r)" "$([ "$rr" = 5 ] && [ "$r" = "$exp" ] && echo 1 || echo 0)"
curl -q -s -o /dev/null --aws-sigv4 aws:amz:auto:s3 -u k:s -X PUT --data-binary '' "$U/b/_snapshots/auto/empty.ndjson"
r=$(restore "$U" "auto/empty.ndjson"); rr=$?; p=$(curl -q -s "$U/_parts"); kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "#4861 an empty object: exit 5 with the refused text, nothing sent ($rr $r)" "$([ "$rr" = 5 ] && printf '%s' "$r" | grep -qF "\"next\": \"$NEXT\"" && [ "$p" = "[]" ] && echo 1 || echo 0)"
pid=$(start get-503); U="http://127.0.0.1:$(cat "$T/port")"
r=$(restore "$U" "k1.ndjson"); rr=$?; kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "#4861 the read of a restore answers 503: exit 4, run the same key again ($rr $r)" "$([ "$rr" = 4 ] && printf '%s' "$r" | grep -q 'Run the same key again' && echo 1 || echo 0)"
# row_count (lib.sh) reads /_dbexport and counts the rows (the fake ok mode has 3 rows and the end line).
pid=$(start ok); U="http://127.0.0.1:$(cat "$T/port")"; rc_rows=$(row_count "$U" t)
kill "$pid" 2>/dev/null; wait "$pid" 2>/dev/null
ok "row_count reads /_dbexport (got $rc_rows, want 4 lines)" "$([ "$rc_rows" = 4 ] && echo 1 || echo 0)"
# #5135: a snapshot made before the dump put UNIQUE indexes first has them after the rows. dbrestore imports
# them before the rows; the stored object is not changed. SQLite with foreign keys on, one transaction a part.
python3 -I - "$SNAP" > "$T/order.out" 2>&1 <<'PY'
import importlib.util, json, sqlite3, sys
spec = importlib.util.spec_from_file_location("snapshot", sys.argv[1])
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
tables = ["CREATE TABLE wp_par (id INTEGER PRIMARY KEY, code TEXT NOT NULL)",
          "CREATE TABLE wp_chi (id INTEGER PRIMARY KEY, code TEXT NOT NULL REFERENCES wp_par (code))"]
rows = [{"sql": 'INSERT INTO "wp_par" ("id","code") VALUES (?,?)', "params": [i, "c%d" % i]} for i in range(20)]
rows += [{"sql": 'INSERT INTO "wp_chi" ("id","code") VALUES (?,?)', "params": [i, "c%d" % (i % 20)]} for i in range(40)]
# Many UNIQUE indexes: the parts still obey the limit.
late = ["CREATE UNIQUE INDEX wp_par__code%d ON wp_par (code)" % i for i in range(200)]
others = ["CREATE INDEX wp_chi__code ON wp_chi (code)",
          "CREATE TRIGGER wp_chi__t AFTER INSERT ON wp_chi BEGIN SELECT 1; END"]
records = [{"sql": s} for s in tables] + rows + [{"sql": s} for s in others + late] + [{"end": True, "rows": len(rows)}]
old = "".join(json.dumps(r) + "\n" for r in records).encode()
for limit in (1 << 20, 1500):
    m.s3 = lambda *a, **k: (200, old)
    real = m.parts_of
    m.parts_of = lambda body, size=limit: real(body, size)
    ready = m._restore_load("b", "k")
    m.parts_of = real
    body, parts = ready
    assert body == old, "the stored bytes are what the restore read"
    assert all(len(p) <= limit for p in parts)
    made = [json.loads(l).get("sql", "") for p in parts for l in p.splitlines()]
    last = max(i for i, s in enumerate(made) if s.startswith("INSERT"))
    assert all(made.index(s) > last for s in others), "the plain index and the trigger stay after the rows"
    db = sqlite3.connect(":memory:", isolation_level=None)
    db.execute("PRAGMA foreign_keys=ON")
    for part in parts:
        db.execute("BEGIN")
        for line in part.splitlines():
            r = json.loads(line)
            if "sql" in r:
                db.execute(r["sql"], r.get("params", []))
        db.execute("COMMIT")
    n = [db.execute(q).fetchone()[0] for q in ("SELECT COUNT(*) FROM wp_par", "SELECT COUNT(*) FROM wp_chi",
         "SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND sql IS NOT NULL")]
    assert n == [20, 40, 201] and not db.execute("PRAGMA foreign_key_check").fetchall(), n
    print("loaded", len(parts))
new = "".join(json.dumps(r) + "\n" for r in [records[0], records[1], {"sql": late[0]}] + rows + [records[-1]]).encode()
assert m.unique_first(new) == new, "a dump in the new order is sent as it is"
bare = "".join(json.dumps(r) + "\n" for r in rows + [{"sql": late[0]}, records[-1]]).encode()
assert m.unique_first(bare) == bare, "with no CREATE TABLE line the dump is sent as it is"
# #5084: the warning for a backup that may hold rounded integers. Only without the mark, and only with such a number.
import contextlib, io
def warned(value, mark, table="wp_par"):
    insert = {"sql": 'INSERT INTO "%s" ("id","code") VALUES (?,?)' % table, "params": [value, "a"]}
    end = dict({"end": True, "rows": 1}, **({"ints": "exact"} if mark else {}))
    dump = "".join(json.dumps(r) + "\n" for r in [records[0], insert, end]).encode()
    m.s3 = lambda *a, **k: (200, dump)
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        assert not isinstance(m._restore_load("b", "k"), dict)
    return err.getvalue()
assert 'table "wp_par"' in warned(9223372036854776000, False), "an old dump with a large integer warns"
assert 'table "wp_par"' in warned(-9007199254740992, False)
assert warned(9007199254740991, False) == "" and warned(1e21, False) == "", "an old dump without one says nothing"
assert warned(9223372036854775807, True) == "", "a new dump says nothing"
assert warned(9223372036854775807, False, "_wp_frame") == "", "a table that is not loaded is not named"
after = old + (json.dumps({"sql": late[0]}) + "\n").encode()
m.s3 = lambda *a, **k: (200, after)
refused = m._restore_load("b", "k")
assert refused["stage"] == "check" and "end line" in refused["error"], refused
print("ok")
PY
ok "#5135 dbrestore of an old-order snapshot with a foreign key on a UNIQUE index loads, in one part and in more ($(tail -3 "$T/order.out" | tr '\n' ' '))" "$([ "$(tail -1 "$T/order.out")" = ok ] && echo 1 || echo 0)"
echo "$fails failing case(s)"
exit $fails
