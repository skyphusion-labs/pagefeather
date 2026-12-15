#!/bin/bash
# Test of deploy/import/media-move.sh and media-pull.py (#1750, the media leg of the move): a b-dosql
# site's media bucket into a new approach A site's media bucket. It runs the REAL scripts, with the
# real r2_temp.py and media.sh, against deploy/wfp/tests/fake-r2-temp.py, which answers the mint API
# and S3 for two buckets, refuses a credential for another bucket, and answers 403 to a PUT or DELETE
# from an object-read-only credential, as R2 does. It counts the writes it ALLOWED per bucket. No account.
#   deploy/import/tests/media-move-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../../.." && pwd)
MOVE=${MOVE:-$REPO/deploy/import/media-move.sh}
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
T=$(mktemp -d "${TMPDIR:-/tmp}/media-move-test.XXXXXX")
python3 -I "$REPO/deploy/wfp/tests/fake-r2-temp.py" "$T/port" & SRV=$!
trap 'kill $SRV 2>/dev/null; wait $SRV 2>/dev/null; rm -rf "$T"' EXIT
for _ in $(seq 1 50); do [ -s "$T/port" ] && break; sleep 0.1; done
EP="http://127.0.0.1:$(cat "$T/port")"
export WFP_API="$EP/api" CLOUDFLARE_API_TOKEN=deploy-token-not-a-secret CLOUDFLARE_ACCOUNT_ID=test
export SRC_R2_ENDPOINT=$EP DST_R2_ENDPOINT=$EP LIST_PAGE=2 R2_RETRY_S=3 R2_RETRY_STEP=0.3 JOBS=4
SRCB=old-site-media DSTB=pf-sa-new-media
st() { python3 -I -c 'import json, sys, urllib.request; d = json.load(urllib.request.urlopen(sys.argv[1] + "/_state")); print(eval(sys.argv[2]))' "$EP" "$1"; }
ctl() { python3 -I -c 'import sys, urllib.request; urllib.request.urlopen(urllib.request.Request(sys.argv[1], data=sys.argv[2].encode(), method=sys.argv[3]))' "$EP$1" "${2:-}" "${3:-POST}"; }
seed() { local ct=${4:-application/octet-stream}; ctl "/_seed/$1/$2?ct=${ct//+/%2B}" "$3" PUT; }
nobj() { st "len([o for o in d['objects'] if o.startswith('/$1/')])"; }
writes() { st "d['writes'].get('$1', 0)"; }

# The source: a nested year folder, a name with a space, an HTML and an SVG upload (copied as they are),
# and the keys that are NOT pushed: .php, a dot file, a key over 1,024 bytes, a folder marker.
# The source stores WordPress's own type: image/jpeg for a jpg, application/octet-stream for a name WordPress does not allow (svg, html).
seed $SRCB uploads/2026/01/a.jpg "aaaaaaaa" image/jpeg
seed $SRCB "uploads/2026/01/a%20b.png" "bbbb" image/png
seed $SRCB uploads/2026/02/page.html "<html>x</html>" application/octet-stream
seed $SRCB uploads/2026/02/pic.svg "<svg onload=1></svg>" application/octet-stream
seed $SRCB uploads/plain.pdf "pdfpdf" application/pdf
seed $SRCB _snapshots/auto/2026-12-12.sql "password hashes"
seed $SRCB uploads/shell.php "<?php ?>"
seed $SRCB uploads/.htaccess "deny"
seed $SRCB "uploads/$(python3 -I -c 'print("l" * 1030)').jpg" "long"
seed $SRCB uploads/2026/ ""
seed other-site-media uploads/x.jpg "not ours" image/jpeg
WANT_OBJ=5 WANT_BYTES=$((8 + 4 + 14 + 20 + 6))

mkdir -p "$T/tmp"; export TMPDIR=$T/tmp
"$MOVE" $SRCB $DSTB > "$T/run1.out" 2> "$T/run1.err"; rc=$?
check "the move: exit 0" "$rc" 0
check "  the target holds the 5 pushed objects" "$(nobj $DSTB)" "$WANT_OBJ"
check "  the read-back line: source and target equal, 5 objects and $WANT_BYTES bytes" "$(grep -c "media read-back: equal ($WANT_OBJ objects, $WANT_BYTES bytes)" "$T/run1.out")" 1
check "  skipped keys are counted apart (php=1 dot=1 long=1 dir=1)" "$(grep -c 'skipped php=1 dot=1 long=1 dir=1' "$T/run1.out")" 1
check "  the paging worked: the list was cut into pages of 2 and the pull still saw all 9 keys" "$(grep -c 'lists 9 keys under uploads/: 5 to pull' "$T/run1.out")" 1
check "  the second media.sh run sent 0" "$(grep -c '^media: 0 sent, 5 already there, 0 failed$' "$T/run1.out")" 1
check "  M14: the stored content type is preserved: svg and html stay octet-stream, jpg stays image/jpeg, pdf application/pdf" "$(st "[d['types'].get('/$DSTB/uploads/2026/02/pic.svg'), d['types'].get('/$DSTB/uploads/2026/02/page.html'), d['types'].get('/$DSTB/uploads/2026/01/a.jpg'), d['types'].get('/$DSTB/uploads/plain.pdf')]")" "['application/octet-stream', 'application/octet-stream', 'image/jpeg', 'application/pdf']"
check "  M12: the source credential was minted object-read-only AND for the uploads/ prefix; the target one has no prefix" "$(st '[(m["bucket"], m.get("prefixes")) for m in d["mints"]]')" "[('$SRCB', ['uploads/']), ('$DSTB', None)]"
check "  the HTML and SVG uploads are copied, not filtered" "$(st "len([o for o in d['objects'] if o.endswith(('page.html', 'pic.svg')) and o.startswith('/$DSTB/')])")" 2
check "  the SOURCE bucket was never written (allowed writes: 0, refused: 0)" "$(writes $SRCB):$(st 'd["denied"]')" "0:0"
check "  the other site's bucket is untouched" "$(nobj other-site-media):$(writes other-site-media)" "1:0"
check "  the mints: source object-read-only, target object-read-write" "$(st 'sorted((m["bucket"], m["permission"]) for m in d["mints"])')" "[('$SRCB', 'object-read-only'), ('$DSTB', 'object-read-write')]"
check "  no credential value in the output" "$(cat "$T/run1.out" "$T/run1.err" | grep -cE 'tmpkey|tmpsecret|sessiontoken')" 0
check "  the work folder is gone (mode-700 mktemp -d under TMPDIR)" "$(ls -A "$T/tmp" | wc -l | tr -d ' ')" 0

# Export wraps the same read-only pull in a database-and-media bundle.
mkdir "$T/export-bin"
cat > "$T/export-bin/mysql" <<'MYSQL'
#!/bin/bash
printf 'wp_posts\tBASE TABLE\n'
MYSQL
cat > "$T/export-bin/mysqldump" <<'MYSQLDUMP'
#!/bin/bash
printf 'CREATE TABLE `wp_posts` (`ID` INT);\n'
MYSQLDUMP
chmod +x "$T/export-bin/mysql" "$T/export-bin/mysqldump"
PATH="$T/export-bin:$PATH" VARIANT=a MYSQL_HOST=example.test MYSQL_USER=reader MYSQL_PASSWORD=fixture \
  MYSQL_DATABASE=source MYSQL_SSL_MODE=REQUIRED R2_ENDPOINT="$EP" MEDIA_BUCKET="$SRCB" \
  OUT="$T/export.tar.gz" "$REPO/deploy/export.sh" > "$T/export.out" 2>&1
check "export writes the archive" "$?" 0
python3 -I "$HERE/../transfer-bundle.py" unpack "$T/export.tar.gz" "$T/exported"
check "export bundle passes the integrity check" "$?" 0
check "export bundle contains the upload bytes" "$(tar xOf "$T/exported/wp-content.tar.gz" wp-content/uploads/2026/01/a.jpg)" aaaaaaaa
check "export uses an uploads-only credential" "$(st '(d["mints"][-1]["permission"], d["mints"][-1].get("prefixes"))')" "('object-read-only', ['uploads/'])"
check "export does not write the source bucket" "$(writes $SRCB)" 0

# Configurable S3 prefixes and signing regions. An equal-size font with different bytes must be replaced.
seed regional-source legacy/media/fonts/f.woff2 "font-good" font/woff2
seed regional-source elsewhere/private.txt "private" text/plain
seed regional-target sites/blog/fonts/f.woff2 "font-old!" font/woff2
SRC_S3_REGION=eu-west-1 DST_S3_REGION=us-east-2 SRC_S3_PREFIX=legacy/media/ DST_S3_PREFIX=sites/blog/ \
  "$MOVE" regional-source regional-target > "$T/regional.out" 2>&1
check "regional move accepts independent SigV4 regions and remaps prefixes" "$?" 0
check "same-size changed font is rewritten, and the second pass skips it" \
  "$(writes regional-target):$(grep -c '^media: 0 sent, 1 already there, 0 failed$' "$T/regional.out")" "1:1"
check "the copy excludes keys outside the selected prefix" "$(nobj regional-target)" 1

# Spelling aliases and nested prefixes still identify the same destination.
SRC_R2_ENDPOINT=https://STORAGE.example.test:443 DST_R2_ENDPOINT=https://storage.example.test \
  SRC_S3_PREFIX= DST_S3_PREFIX=uploads/ "$MOVE" one-bucket one-bucket > "$T/alias.out" 2>&1
check "alias endpoints with overlapping prefixes stop before copying" "$?:$(grep -c 'overlapping prefixes' "$T/alias.out")" "2:1"

# A second whole run copies 0: nothing is written to the target.
w0=$(writes $DSTB)
"$MOVE" $SRCB $DSTB > "$T/run2.out" 2>&1; rc=$?
check "a second run: exit 0 and 0 objects copied (no write reached the target)" "$rc:$(( $(writes $DSTB) - w0 )):$(grep -c '^media: 0 sent, 5 already there, 0 failed$' "$T/run2.out")" "0:0:2"

# The control for the source guard: the instrument CAN go red. A write with the read-only source
# credential is refused (403) and counted, so "allowed writes 0" above is not a vacuous zero.
mkdir -p "$T/ctl"; python3 -I "$REPO/deploy/wfp/r2_temp.py" mint $SRCB 900 "$T/ctl/ro" object-read-only > /dev/null
( . "$T/ctl/ro"; printf 'user = "%s:%s"\nheader = "x-amz-security-token: %s"\n' "$R2_KEY_ID" "$R2_SECRET" "$R2_SESSION_TOKEN" | curl -q -sS -K - --aws-sigv4 aws:amz:auto:s3 -o /dev/null -w '%{http_code}' -X PUT -d x "$EP/$SRCB/uploads/ctl.jpg" > "$T/ctl/code" )
check "control: a PUT with the object-read-only source credential is refused (403) and nothing is stored" "$(cat "$T/ctl/code"):$(nobj $SRCB):$(writes $SRCB)" "403:10:0"

# M12: the prefixed read-only source credential cannot read the snapshots, list outside uploads/, or write.
python3 -I "$REPO/deploy/wfp/r2_temp.py" mint $SRCB 900 "$T/ctl/ro3" object-read-only uploads/ > /dev/null
rq() { ( . "$T/ctl/ro3"; printf 'user = "%s:%s"\nheader = "x-amz-security-token: %s"\n' "$R2_KEY_ID" "$R2_SECRET" "$R2_SESSION_TOKEN" | curl -q -sS -K - --aws-sigv4 aws:amz:auto:s3 -o /dev/null -w '%{http_code}' "$@" ); }
check "M12: with the pull credential a GET of _snapshots/auto/ is 403, a list with no uploads/ prefix is 403, a GET under uploads/ is 200" "$(rq "$EP/$SRCB/_snapshots/auto/2026-12-12.sql"):$(rq "$EP/$SRCB?list-type=2"):$(rq "$EP/$SRCB/uploads/plain.pdf")" "403:403:200"
check "M12: with it a DELETE of an upload is 403 and the object is still there" "$(rq -X DELETE "$EP/$SRCB/uploads/plain.pdf"):$(rq -I "$EP/$SRCB/uploads/plain.pdf")" "403:200"
check "M12: r2_temp.py refuses a prefix with .. or no trailing slash (exit 2)" "$(python3 -I "$REPO/deploy/wfp/r2_temp.py" mint $SRCB 900 "$T/ctl/x" object-read-only ../ >/dev/null 2>&1; echo $?)$(python3 -I "$REPO/deploy/wfp/r2_temp.py" mint $SRCB 900 "$T/ctl/x" object-read-only uploads >/dev/null 2>&1; echo $?)" 22

# The read-back goes red on each break: a missing object, another size, an extra object.
python3 -I "$REPO/deploy/wfp/r2_temp.py" mint $DSTB 900 "$T/ctl/rw" > /dev/null
python3 -I "$REPO/deploy/wfp/r2_temp.py" mint $SRCB 900 "$T/ctl/ro2" object-read-only > /dev/null
python3 -I "$HERE/../media-pull.py" pull "$EP" $SRCB "$T/ctl/ro2" "$T/ctl/wpc" "$T/ctl/manifest.json" > /dev/null 2>&1
vfy() { python3 -I "$HERE/../media-pull.py" verify "$EP" $DSTB "$T/ctl/rw" "$T/ctl/manifest.json" > "$T/v.out" 2> "$T/v.err"; echo $?; }
check "read-back: equal target, exit 0" "$(vfy)" 0
ctl "/_unseed/$DSTB/uploads/plain.pdf"
check "read-back: one object missing, exit 1 and it is named" "$(vfy):$(grep -c 'missing in the target: .uploads/plain.pdf.' "$T/v.err"):$(grep -c 'NOT EQUAL: count 5 vs 4' "$T/v.err")" "1:1:1"
seed $DSTB uploads/plain.pdf "pdf"
check "read-back: one object of another size, exit 1 and it is named" "$(vfy):$(grep -c 'another size in the target: .uploads/plain.pdf.' "$T/v.err")" "1:1"
seed $DSTB uploads/plain.pdf "pdfpdf"; seed $DSTB uploads/stray.jpg "zz"
check "read-back: an extra object in the target, exit 1 and it is named" "$(vfy):$(grep -c 'not in the source: .uploads/stray.jpg.' "$T/v.err")" "1:1"
ctl "/_unseed/$DSTB/uploads/stray.jpg"

# A partial copy fails closed: a source object that answers 500 stops the move BEFORE the push.
ctl "/_unseed/$DSTB/uploads/2026/01/a.jpg"; for k in 2026/02/page.html 2026/02/pic.svg plain.pdf; do ctl "/_unseed/$DSTB/uploads/$k"; done; ctl "/_unseed/$DSTB/uploads/2026/01/a%20b.png"
ctl "/_get_500?path=/$SRCB/uploads/plain.pdf"
w0=$(writes $DSTB)
"$MOVE" $SRCB $DSTB > "$T/p.out" 2> "$T/p.err"; rc=$?
check "a source object that fails: exit 1, the counts are named, nothing pushed" "$rc:$(grep -c 'PARTIAL, 4 of 5 objects pulled, 1 failed' "$T/p.err"):$(( $(writes $DSTB) - w0 ))" "1:1:0"
check "  it names the key and the HTTP code" "$(grep -c 'fail get 500 uploads/plain.pdf' "$T/p.err")" 1
check "  the work folder is gone after a failure" "$(ls -A "$T/tmp" | wc -l | tr -d ' ')" 0

# A key that could leave the folder, or collide in case, is refused before any download.
seed $SRCB uploads/2026/../../evil.txt "x"
w0=$(writes $DSTB)
"$MOVE" $SRCB $DSTB > "$T/u.out" 2> "$T/u.err"; rc=$?
check "an unsafe key (..): exit 1, refused before any download, nothing pushed" "$rc:$(grep -c 'cannot be a safe local path; nothing was downloaded' "$T/u.err"):$(( $(writes $DSTB) - w0 ))" "1:1:0"
ctl "/_unseed/$SRCB/uploads/2026/../../evil.txt"
seed $SRCB uploads/Plain.PDF "x"
"$MOVE" $SRCB $DSTB > "$T/u2.out" 2> "$T/u2.err"; rc=$?
check "two keys that differ only in case: exit 1, refused" "$rc:$(grep -c 'refused key' "$T/u2.err")" "1:2"
ctl "/_unseed/$SRCB/uploads/Plain.PDF"

# M13: 1,001 keys are listed in full across pages (a page of 1,000), and the rest of the unsafe shapes are refused.
python3 -I - "$EP" <<'PY2'
import sys, urllib.request
for i in range(1001):
    urllib.request.urlopen(urllib.request.Request("%s/_seed/big-media/uploads/b/%04d.jpg?ct=image/jpeg" % (sys.argv[1], i), data=b"x", method="PUT"))
PY2
python3 -I "$REPO/deploy/wfp/r2_temp.py" mint big-media 900 "$T/ctl/big" object-read-only uploads/ > /dev/null
LIST_PAGE=1000 JOBS=16 python3 -I "$HERE/../media-pull.py" pull "$EP" big-media "$T/ctl/big" "$T/ctl/bigwp" "$T/ctl/big.json" > "$T/big.out" 2>&1; rc=$?
check "M13: 1,001 keys over 2 pages are all pulled (1,001 of 1,001, 1,001 files on disk)" "$rc:$(grep -c '1001 of 1001 pulled, 0 failed' "$T/big.out"):$(find "$T/ctl/bigwp" -type f | wc -l | tr -d ' ')" "0:1:1001"
for bad in "uploads//a.jpg" "uploads/x\\y.jpg" "uploads/a%0Ab.jpg" "uploads/./x.jpg"; do
  seed $SRCB "$bad" "x"
  "$MOVE" $SRCB $DSTB > /dev/null 2> "$T/u3.err"; rc=$?
  check "M13: the key $bad is refused: exit 1, nothing downloaded" "$rc:$(grep -c 'cannot be a safe local path; nothing was downloaded' "$T/u3.err")" "1:1"
  ctl "/_unseed/$SRCB/$bad"
done
check "M13: nothing was written outside the folder (no evil.txt or x under TMPDIR or its parent)" "$(find "$T" -name 'evil.txt' | wc -l | tr -d ' ')" 0
# M14 on media.sh itself (the existing import path, no types file): an upload is never retyped by name into an active type.
mkdir -p "$T/ms/uploads/2026"; for f in x.svg x.html x.htm x.xhtml x.xml x.js; do echo "<a>" > "$T/ms/uploads/2026/$f"; done; echo i > "$T/ms/uploads/2026/p.jpg"; echo p > "$T/ms/uploads/2026/d.pdf"
python3 -I "$REPO/deploy/wfp/r2_temp.py" mint ms-media 900 "$T/ctl/ms" > /dev/null
R2_CRED_FILE=$T/ctl/ms bash "$REPO/deploy/import/media.sh" "$EP" ms-media "$T/ms" > "$T/ms.out" 2>&1
check "M14: media.sh with no stored type sends .svg .html .htm .xhtml .xml .js as application/octet-stream" "$(st "sorted(set(d['types']['/ms-media/uploads/2026/x.'+e] for e in ('svg','html','htm','xhtml','xml','js')))")" "['application/octet-stream']"
check "M14: media.sh still types passive names: jpg image/jpeg, pdf application/pdf" "$(st "[d['types']['/ms-media/uploads/2026/p.jpg'], d['types']['/ms-media/uploads/2026/d.pdf']]")" "['image/jpeg', 'application/pdf']"
printf 'uploads/2026/x.svg\timage/svg+xml\n' > "$T/ms.types"
python3 -I "$REPO/deploy/wfp/r2_temp.py" mint ms2-media 900 "$T/ctl/ms2" > /dev/null
R2_TYPES_FILE=$T/ms.types R2_CRED_FILE=$T/ctl/ms2 bash "$REPO/deploy/import/media.sh" "$EP" ms2-media "$T/ms" > /dev/null 2>&1
check "M14: with a types file the key gets exactly the stored type (and the others stay octet-stream)" "$(st "[d['types']['/ms2-media/uploads/2026/x.svg'], d['types']['/ms2-media/uploads/2026/x.html']]")" "['image/svg+xml', 'application/octet-stream']"

# M14 (review 1 and 2): a source whose stored types DIFFER from what the names say. A jpg stored as
# octet-stream stays octet-stream; an svg stored as image/svg+xml stays image/svg+xml (already active
# stays active, as it was); a css keeps text/css. Removing R2_TYPES_FILE from the pushes turns this red.
TS=ty-src; TD=ty-dst
seed $TS uploads/odd.jpg "jjjj" application/octet-stream
seed $TS uploads/live.svg "<svg/>" image/svg+xml
seed $TS uploads/z.svg "<svg/>" application/octet-stream
seed $TS uploads/site.css "a{}" text/css
seed $TD uploads/z.svg "<svg/>" image/svg+xml   # already on the target with the same size and an ACTIVE type
"$MOVE" $TS $TD > "$T/ty.out" 2> "$T/ty.err"; rc=$?
ty() { st "d['types'].get('/$TD/uploads/$1')"; }
check "M14: the move of a source with differing stored types: exit 0" "$rc" 0
check "M14: a .jpg stored as octet-stream arrives as octet-stream (not guessed image/jpeg)" "$(ty odd.jpg)" "application/octet-stream"
check "M14: an .svg stored as image/svg+xml keeps it; a .css keeps text/css" "$(ty live.svg):$(ty site.css)" "image/svg+xml:text/css"
check "M14: a key already on the target with the same size but an ACTIVE type is sent again and ends octet-stream" "$(ty z.svg)" "application/octet-stream"
# The read-back compares the type of EVERY key: the target differs on a key that is not the first of its type.
python3 -I "$REPO/deploy/wfp/r2_temp.py" mint $TS 900 "$T/ctl/tsro" object-read-only uploads/ > /dev/null
python3 -I "$REPO/deploy/wfp/r2_temp.py" mint $TD 900 "$T/ctl/tdrw" > /dev/null
python3 -I "$HERE/../media-pull.py" pull "$EP" $TS "$T/ctl/tsro" "$T/ctl/tswp" "$T/ctl/ts.json" > /dev/null 2>&1
tv() { python3 -I "$HERE/../media-pull.py" verify "$EP" $TD "$T/ctl/tdrw" "$T/ctl/ts.json" > "$T/tv.out" 2> "$T/tv.err"; echo $?; }
check "M14 read-back: types equal on every key: exit 0" "$(tv)" 0
seed $TD uploads/z.svg "<svg/>" image/svg+xml
check "M14 read-back: one key (z.svg, same size) of another type: exit 1 and it is named" "$(tv):$(grep -c "content type differs: .uploads/z.svg." "$T/tv.err")" "1:1"
seed $TD uploads/z.svg "<svg/>" application/octet-stream

# M13 (review 3): a case clash in a FOLDER name, and a name that is a file and a folder, are refused before any download.
CS=cl-src; CD=cl-dst
seed $CS uploads/Dir/x.jpg "x" image/jpeg; seed $CS uploads/dir/y.jpg "y" image/jpeg
w0=$(writes $CD)
"$MOVE" $CS $CD > "$T/cl.out" 2> "$T/cl.err"; rc=$?
check "M13: uploads/Dir/x.jpg and uploads/dir/y.jpg: exit 1, both named, nothing downloaded, nothing pushed" "$rc:$(grep -c "refused key" "$T/cl.err"):$(grep -c 'nothing was downloaded' "$T/cl.err"):$(( $(writes $CD) - w0 ))" "1:2:1:0"
ctl "/_unseed/$CS/uploads/dir/y.jpg"; seed $CS uploads/a "f" image/jpeg; seed $CS uploads/a/b.jpg "b" image/jpeg; ctl "/_unseed/$CS/uploads/Dir/x.jpg"
"$MOVE" $CS $CD > "$T/cl2.out" 2> "$T/cl2.err"; rc=$?
check "M13: uploads/a (a file) and uploads/a/b.jpg (a folder): exit 1, refused, no traceback" "$rc:$(grep -c 'nothing was downloaded' "$T/cl2.err"):$(grep -c Traceback "$T/cl2.err")" "1:1:0"

# Guards with no test before (review 5).
m0=$(st 'len(d["mints"])')
python3 -I "$REPO/deploy/wfp/r2_temp.py" mint $TS 900 "$T/ctl/adm" admin-read-write > /dev/null 2>&1; rc=$?
check "r2_temp.py: a permission outside the allowlist (admin-read-write) exits 2 and reaches no mint" "$rc:$(( $(st 'len(d["mints"])') - m0 )):$([ -e "$T/ctl/adm" ] && echo file || echo none)" "2:0:none"
check "the source mint is 900 s, the target mint 7200 s" "$(st '[(m["bucket"], m["ttlSeconds"]) for m in d["mints"] if m["bucket"] in ("ty-src", "ty-dst")][:2]')" "[('$TS', 900), ('$TD', 7200)]"
SRC_TTL=99999 "$MOVE" $TS $TD > /dev/null 2>&1; rc=$?
check "SRC_TTL over 3600 is refused (exit 2)" "$rc" 2
chmod 644 "$T/ctl/tsro"; SRC_CRED_FILE=$T/ctl/tsro DST_CRED_FILE=$T/ctl/tdrw "$MOVE" $TS $TD > /dev/null 2> "$T/mode.err"; rc=$?
check "a SRC_CRED_FILE readable by others is refused (exit 2)" "$rc:$(grep -c 'must be mode 600' "$T/mode.err")" "2:1"; chmod 600 "$T/ctl/tsro"
# O_EXCL: a link already at the destination is not written through, and the pull says so.
seed ex-src uploads/pre.jpg "NEWBYTES" image/jpeg
python3 -I "$REPO/deploy/wfp/r2_temp.py" mint ex-src 900 "$T/ctl/ex" object-read-only uploads/ > /dev/null
mkdir -p "$T/exwp/uploads"; echo "victim" > "$T/victim"; ln -s "$T/victim" "$T/exwp/uploads/pre.jpg"
python3 -I "$HERE/../media-pull.py" pull "$EP" ex-src "$T/ctl/ex" "$T/exwp" "$T/ex.json" > "$T/ex.out" 2> "$T/ex.err"; rc=$?
check "O_EXCL: a link already at the destination: exit 1 'fail create', the link target is unchanged" "$rc:$(grep -c 'fail create uploads/pre.jpg' "$T/ex.err"):$(cat "$T/victim")" "1:1:victim"

seed ex-src uploads/pre2.jpg "NEWBYTES" image/jpeg; printf keepme > "$T/exwp/uploads/pre2.jpg"; rm -f "$T/exwp/uploads/pre.jpg"
python3 -I "$HERE/../media-pull.py" pull "$EP" ex-src "$T/ctl/ex" "$T/exwp" "$T/ex2.json" > "$T/ex2.out" 2> "$T/ex2.err"; rc=$?
check "O_EXCL: a regular file already at the destination is not overwritten: exit 1 'fail create', content unchanged" "$rc:$(grep -c 'fail create uploads/pre2.jpg' "$T/ex2.err"):$(cat "$T/exwp/uploads/pre2.jpg")" "1:1:keepme"

# CSS keeps its type on the existing import path (review 4).
echo "a{}" > "$T/ms/uploads/2026/s.css"; python3 -I "$REPO/deploy/wfp/r2_temp.py" mint ms3-media 900 "$T/ctl/ms3" > /dev/null
R2_CRED_FILE=$T/ctl/ms3 bash "$REPO/deploy/import/media.sh" "$EP" ms3-media "$T/ms" > /dev/null 2>&1
check "media.sh with no stored type: .css keeps text/css (nosniff would break the style sheet otherwise)" "$(st "d['types']['/ms3-media/uploads/2026/s.css']")" "text/css"

# The credentials: a refused source mint stops before anything is read.
ctl /_refuse_mint
"$MOVE" $SRCB $DSTB > "$T/m.out" 2> "$T/m.err"; rc=$?
check "a refused mint: exit 1, nothing read or written" "$rc:$(grep -c 'no source credential' "$T/m.err")" "1:1"
check "the same bucket twice is refused (exit 2)" "$("$MOVE" $SRCB $SRCB > /dev/null 2>&1; echo $?)" 2
check "no script puts a credential in curl's arguments (only in a -K config on a pipe)" "$(grep -c 'x-amz-security-token\|user = ' "$REPO/deploy/import/media-pull.py" | tr -d ' '):$(grep -c '"-K", "-"' "$REPO/deploy/import/media-pull.py")" "2:1"
echo "$fails failing case(s)"
[ "$fails" = 0 ]
