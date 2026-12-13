#!/bin/bash
# tests/plugins/fetch.sh offline (#457): zips made here and put in the cache, so no download.
#   bash tests/plugins/fetch-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d); chmod 700 "$T"; trap 'rm -rf "$T"' EXIT
fails=0
check() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: got '$2', want '$3'"; fails=$((fails + 1)); fi; }
export FETCH_CACHE="$T/cache"
mkdir -p "$FETCH_CACHE/plugins" "$FETCH_CACHE/themes"
# mkzip <kind> <slug> <ver> [style.css text] [link] [extra entry] [Unicode path]: a zip with <slug>/ in the cache; prints its SHA-256.
mkzip() {
  python3 -I - "$FETCH_CACHE/$1s/$2-$3.zip" "$2" "${4:-}" "${5:-}" "${6:-}" "${7:-}" <<'PY'
import hashlib, struct, sys, zipfile, zlib
out, slug, style, link, extra, unicode_path = sys.argv[1:7]
with zipfile.ZipFile(out, "w") as z:
    main = zipfile.ZipInfo(slug + "/main.php")
    if unicode_path:
        header = main.filename.encode("ascii")
        path = struct.pack("<BI", 1, zlib.crc32(header)) + unicode_path.encode("utf-8")
        main.extra = struct.pack("<HH", 0x7075, len(path)) + path
    z.writestr(main, "<?php // " + slug + "\n")
    if extra:
        z.writestr(extra, "extra file")
    if style:
        z.writestr(slug + "/style.css", style)
    if link:
        i = zipfile.ZipInfo(slug + "/escape")
        i.create_system = 3
        i.external_attr = (0o120777 << 16)
        z.writestr(i, "/etc/hosts")
print(hashlib.sha256(open(out, "rb").read()).hexdigest())
PY
}
P1=$(mkzip plugin good-plugin 1.0)
P2=$(mkzip plugin other-plugin 2.0)
L1=$(mkzip plugin linked-plugin 1.0 "" link)
T1=$(mkzip theme base-theme 1.0 "/* Theme Name: Base */")
T2=$(mkzip theme child-theme 1.0 "/*
Theme Name: Child
Template: base-theme
*/")
T3=$(mkzip theme orphan-child 1.0 "/* Template: not-here */")
# twentytwenty 3.3's shape (#937): a header with no Template, and "/* TEMPLATE: COVER */" in the CSS past 8 KiB.
T4=$(mkzip theme deep-css-theme 1.0 "/*
Theme Name: Deep
*/
$(python3 -c 'print("a{}\n" * 3000)')
	/* TEMPLATE: COVER */")
{
  echo "# plugins"; echo "good-plugin 1.0 $P1 10"; echo "other-plugin 2.0 $P2 10"
  echo "bad-sha 1.0 0000000000000000000000000000000000000000000000000000000000000000 10"
  echo "linked-plugin 1.0 $L1 10"
} > "$T/plugins.txt"
cp "$FETCH_CACHE/plugins/good-plugin-1.0.zip" "$FETCH_CACHE/plugins/bad-sha-1.0.zip"
{ echo "base-theme 1.0 $T1"; echo "child-theme 1.0 $T2"; echo "orphan-child 1.0 $T3"; echo "deep-css-theme 1.0 $T4"; } > "$T/themes.txt"
export SUITE="$T/plugins.txt" THEME_SUITE="$T/themes.txt"
run() { local d=$1; shift; mkdir -p "$d"; bash "$HERE/fetch.sh" "$@" > "$T/out" 2>&1; echo $?; }

mkdir "$T/bin"
export FETCH_FIXTURE="$T"
cat > "$T/bin/curl" <<'SH'
#!/bin/bash
url=$3
out=$5
case "$url" in
  */retry-plugin.1.0.zip)
    echo call >> "$FETCH_FIXTURE/retry"
    if [ "$(wc -l < "$FETCH_FIXTURE/retry")" -gt 1 ]; then
      cp "$FETCH_FIXTURE/good.zip" "$out"
    else
      printf 'short body' > "$out"
    fi
    ;;
  */bad-sha.1.0.zip|*/one-digit-plugin.1.0.zip)
    echo call >> "$FETCH_FIXTURE/bad"
    cp "$FETCH_FIXTURE/good.zip" "$out"
    ;;
  *) exit 22 ;;
esac
SH
printf '#!/bin/bash\nexit 0\n' > "$T/bin/sleep"
chmod +x "$T/bin/curl" "$T/bin/sleep"
export PATH="$T/bin:$PATH"
retry_sha=$(mkzip plugin retry-plugin 1.0)
mv "$FETCH_CACHE/plugins/retry-plugin-1.0.zip" "$T/good.zip"
echo "retry-plugin 1.0 $retry_sha" > "$T/retry.txt"
D=$T/retry-output
check "a corrupt response is retried and the pinned response installs" "$(SUITE=$T/retry.txt run "$D" "$D" retry-plugin)" 0
check "the second fetch supplies the good zip" "$(wc -l < "$T/retry" | tr -d ' ')" 2
check "only the verified zip reaches the cache" "$(cmp -s "$FETCH_CACHE/plugins/retry-plugin-1.0.zip" "$T/good.zip"; echo $?)" 0
printf 'old bad cache' > "$FETCH_CACHE/plugins/retry-plugin-1.0.zip"
check "a bad cache entry is fetched again" "$(SUITE=$T/retry.txt run "$D" "$D" retry-plugin)" 0

D=$T/p1; check "control: a pinned plugin installs" "$(run "$D" "$D" good-plugin)" 0
check "  its files are there" "$(ls "$D")" "good-plugin"
D=$T/p2; check "THE #457 CASE: a slug that is not pinned is refused (was exit 0, nothing written)" "$(run "$D" "$D" good-plugin no-such-plugin)" 1
check "  the refusal names the slug" "$(grep -c 'not pinned in .*no-such-plugin' "$T/out")" 1
D=$T/p3; check "a SHA-256 mismatch is refused" "$(run "$D" "$D" bad-sha)" 1
check "a persistent mismatch costs three attempts" "$(grep -c '^call$' "$T/bad" 2>/dev/null || true)" 3
check "a persistent mismatch leaves no cache entry or partial" "$(find "$FETCH_CACHE/plugins" -name 'bad-sha-*' | wc -l | tr -d ' ')" 0
D=$T/p4; check "a symbolic link in the zip is refused" "$(run "$D" "$D" linked-plugin)" 1
check "  and the linked tree is removed" "$(ls -A "$D" | wc -l | tr -d ' ')" 0
for extra in foreign/main.php foreign.php; do
  hash=$(mkzip plugin extra-plugin 1.0 "" "" "$extra")
  echo "extra-plugin 1.0 $hash" > "$T/extra.txt"
  D="$T/extra-$extra"
  mkdir -p "$D/extra-plugin"
  touch "$D/extra-plugin/keep.php"
  check "zip with $extra is refused" "$(SUITE=$T/extra.txt run "$D" "$D" extra-plugin)" 1
  check "zip with $extra leaves only the installed plugin" "$(find "$D" -type f | sed "s|^$D/||")" extra-plugin/keep.php
done
# Info-ZIP with Unicode support honors the Unicode Path field during extraction.
# Other implementations can ignore it. Neither may install files outside the slug.
hash=$(mkzip plugin unicode-plugin 1.0 "" "" "" fixture-sibling/readme.txt)
echo "unicode-plugin 1.0 $hash" > "$T/unicode.txt"
D=$T/unicode-output
mkdir -p "$D/unicode-plugin"
touch "$D/unicode-plugin/keep.php"
rc=$(SUITE=$T/unicode.txt run "$D" "$D" unicode-plugin)
if unzip -v | grep -q UNICODE_SUPPORT; then
  check "a Unicode path outside the slug is refused" "$rc" 1
  check "a refused Unicode path preserves the installed plugin" "$([ -f "$D/unicode-plugin/keep.php" ] && echo yes || echo no)" yes
fi
check "a Unicode path cannot add a sibling directory" "$(ls -A "$D")" unicode-plugin
D=$T/p5; check "no slug: every plugin of the list is tried (the c1 build) and the bad pins stop it" "$(run "$D" "$D")" 1
D=$T/t1; check "control: a pinned theme installs" "$(run "$D" --themes "$D" base-theme)" 0
check "  its files are there" "$(ls "$D")" "base-theme"
D=$T/t2; check "a theme that is not pinned is refused" "$(run "$D" --themes "$D" no-such-theme)" 1
D=$T/t3; check "a child theme without its parent is refused" "$(run "$D" --themes "$D" child-theme)" 1
check "  the refusal names the parent" "$(grep -c 'child of base-theme' "$T/out")" 1
D=$T/t4; check "a child theme with its parent in THEMES installs" "$(run "$D" --themes "$D" child-theme base-theme)" 0
D=$T/t5; mkdir -p "$D/base-theme"; check "a child theme whose parent is already in the build installs" "$(run "$D" --themes "$D" child-theme)" 0
D=$T/t6; check "a parent that is nowhere is refused" "$(run "$D" --themes "$D" orphan-child)" 1
D=$T/t9; check "a Template: line past the first 8 KiB is CSS, not a header (twentytwenty, #937)" "$(run "$D" --themes "$D" deep-css-theme)" 0
D=$T/t7; check "a plugin slug is not a theme pin (the lists are separate)" "$(run "$D" --themes "$D" good-plugin)" 1
D=$T/t8; check "a missing list is refused" "$(THEME_SUITE=$T/none.txt run "$D" --themes "$D" base-theme)" 2

# THE PC1202 PIN (#1649, TM-PC1202 MUST 10): one changed hex digit of a REAL pin is refused. The bad-sha case
# above is all zeros; this one is a good zip with the last digit of its hash changed.
flip() { local h=$1 last=${1: -1}; if [ "$last" = 0 ]; then echo "${h%?}1"; else echo "${h%?}0"; fi; }
PD=$(mkzip plugin one-digit-plugin 1.0)
cp "$FETCH_CACHE/plugins/one-digit-plugin-1.0.zip" "$T/one-digit.zip"
echo "one-digit-plugin 1.0 $(flip "$PD") 10" > "$T/onedigit.txt"
D=$T/d1; check "a pin with ONE changed hash digit is refused" "$(SUITE=$T/onedigit.txt run "$D" "$D" one-digit-plugin)" 1
check "  the refusal says the hash does not match" "$(grep -c 'does not match the pinned SHA-256' "$T/out")" 1
check "  and nothing was unzipped" "$(ls -A "$D" | wc -l | tr -d ' ')" 0
cp "$T/one-digit.zip" "$FETCH_CACHE/plugins/one-digit-plugin-1.0.zip"
echo "one-digit-plugin 1.0 $PD 10" > "$T/restored.txt"
D=$T/d2; check "the same pin with the digit restored installs" "$(SUITE=$T/restored.txt run "$D" "$D" one-digit-plugin)" 0
# The shipped list tests/plugins/pc-top.txt: 60 entries, 50 top and 10 woo, each a 64-hex hash, no repeated slug.
PC=$HERE/pc-top.txt
check "pc-top.txt has 60 entries" "$(grep -cvE '^(#|$)' "$PC")" 60
check "  50 in group top" "$(grep -cE '^[^ ]+ [^ ]+ [0-9a-f]{64} [0-9]+ top \| ' "$PC")" 50
check "  10 in group woo" "$(grep -cE '^[^ ]+ [^ ]+ [0-9a-f]{64} [0-9]+ woo \| ' "$PC")" 10
check "  no slug twice" "$(grep -vE '^(#|$)' "$PC" | cut -d' ' -f1 | sort | uniq -d | wc -l | tr -d ' ')" 0
check "  every entry has a feature check" "$(grep -vE '^(#|$)' "$PC" | grep -vcE ' \| .{10,}')" 0
check "  woocommerce itself is not in it" "$(grep -c '^woocommerce ' "$PC")" 0

echo "$fails failing case(s)"
[ "$fails" = 0 ]
