#!/bin/bash
# The release scripts write no macOS ._* entries (#4489). Offline, fast.
set -u
HERE=$(cd "$(dirname "$0")/.." && pwd)
fails=0
check() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: got '$2', want '$3'"; fails=$((fails + 1)); fi; }
T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
unset COPYFILE_DISABLE
mkdir -p "$T/build/public/wp-includes" "$T/bin"
echo 'body{}' > "$T/build/public/wp-includes/a.css"
# On macOS an extended attribute is what makes tar add a ._* entry. Elsewhere this step does nothing.
if command -v xattr >/dev/null 2>&1; then
  xattr -w com.example.test v "$T/build/public" "$T/build/public/wp-includes/a.css" 2>/dev/null || true
fi
bash "$HERE/pack-static.sh" "$T/build" "$T/s.tar.gz"
check "the script packs the folder" "$?" 0
# The names as the archive stores them. tar -t is no use here: macOS tar folds the ._* entries into their files.
names=$(python3 -I -c 'import sys, tarfile; print("\n".join(tarfile.open(sys.argv[1]).getnames()))' "$T/s.tar.gz")
check "the archive has no ._* entry" "$(echo "$names" | grep -cE '(^|/)\._')" 0
check "and it holds the file" "$(echo "$names" | grep -c '^public/wp-includes/a\.css$')" 1
# The same rule on a system whose tar ignores the variable: the script must hand it to tar.
printf '#!/bin/sh\nprintf %%s "${COPYFILE_DISABLE:-unset}" > "%s"\n' "$T/seen" > "$T/bin/tar"
chmod +x "$T/bin/tar"
PATH="$T/bin:$PATH" bash "$HERE/pack-static.sh" "$T/build" "$T/s2.tar.gz"
check "pack-static.sh runs tar with COPYFILE_DISABLE=1" "$(cat "$T/seen" 2>/dev/null)" 1
check "build-bundle.sh packs the static archive with it" "$(grep -c '^"$REL/pack-static.sh" "$APP/build" .*wordpress-static.tar.gz"$' "$HERE/build-bundle.sh")" 1
for f in "$HERE"/*.sh; do
  grep -qE '^[^#]*tar -c' "$f" || continue
  check "$(basename "$f") makes a tar with COPYFILE_DISABLE=1 set" "$(grep -c '^export COPYFILE_DISABLE=1' "$f")" 1
done
echo "$fails failing case(s)"
[ "$fails" = 0 ]
