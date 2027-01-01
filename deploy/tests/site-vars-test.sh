#!/bin/bash
# #5255: site_vars (deploy/tf-backend.sh) makes the variables of a site from the Terraform outputs,
# and stops when a read fails. Offline: a stand-in terraform, no provider, no account.
#   deploy/tests/site-vars-test.sh [another tf-backend.sh]
# The stand-in answers each output as Terraform 1.17.3 does (measured on a local state):
#   present: the value, exit 0. Absent or null: 'Error: Output "x" not found', exit 1.
#   A read that fails: another message, exit 1.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=$(cd "$HERE/.." && pwd)
BACKEND=${1:-$SRC/tf-backend.sh}
T=$(mktemp -d "${TMPDIR:-/tmp}/site-vars.XXXXXX")
trap 'rm -rf "${T:?}"' EXIT
mkdir -p "$T/bin" "$T/tf" "$T/answers" "$T/deploy/lib"
cp "$BACKEND" "$T/deploy/tf-backend.sh"
cp "$SRC/lib/tf-init.sh" "$SRC/lib/retry.sh" "$T/deploy/lib/"
# answers/<output> holds the value. No file: the state does not have it. answers/<output>.fail: the read fails.
cat > "$T/bin/terraform" <<'SH'
#!/bin/bash
case "$1" in
  workspace) [ ! -e "$ANSWERS/select.fail" ] || { echo "Error: Failed to get existing workspaces" >&2; exit 1; }; exit 0 ;;
  output)
    key=${*: -1}
    if [ -e "$ANSWERS/$key.fail" ]; then printf 'part-of-a-value'; echo "Error: Error loading state" >&2; exit 1; fi
    [ -e "$ANSWERS/$key" ] || { printf '\nError: Output "%s" not found\n' "$key" >&2; exit 1; }
    cat "$ANSWERS/$key"; exit 0 ;;
esac
echo "stand-in terraform: $* is not expected" >&2; exit 9
SH
chmod +x "$T/bin/terraform"
export ANSWERS="$T/answers" PATH="$T/bin:$PATH"
fails=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }
reset() { # every output present
  rm -f "$T"/answers/* "$T/out.tfvars"
  printf 'acct1' > "$T/answers/account_id"; printf 'site-a' > "$T/answers/name"; printf 'b-do' > "$T/answers/variant"
  printf 'enam' > "$T/answers/location"; printf 'site-a-media' > "$T/answers/media_bucket"
}
run() { # sets RC, OUT (stdout) and ERR, as destroy.sh calls it: in a command substitution
  set +e
  OUT=$(NAME=site-a bash -c 'set -euo pipefail; . "$1"; site_vars "$2" "$3"' _ "$T/deploy/tf-backend.sh" "$T/tf" "$T/out.tfvars" 2> "$T/err"); RC=$?
  set -e
  ERR=$(cat "$T/err")
}
want() { printf 'account_id = "acct1"\nname = "site-a"\nvariant = "b-do"\nlocation = "enam"\nmedia = %s' "$1"; }
got() { cat "$T/out.tfvars" 2>/dev/null || echo "(no file)"; }
left() { if [ -e "$T/out.tfvars" ] || [ -e "$T/out.tfvars.err" ]; then echo left; else echo none; fi; }
said() { printf '%s' "$ERR" | grep -cF "$1" || true; }

reset; run
check "every output present: exit 0, the path" "$RC:$OUT" "0:$T/out.tfvars"
check "every output present: the file" "$(got)" "$(want true)"
for key in account_id name variant location media_bucket; do
  reset; : > "$T/answers/$key.fail"; echo stale > "$T/out.tfvars"; run
  check "$key read fails: exit 1, no path, no file" "$RC:$OUT:$(left)" "1::none"
  check "$key read fails: says which, with Terraform's message" "$(said "could not read the output $key "):$(said 'Error loading state')" "1:1"
done
for key in account_id name variant location; do
  reset; rm "$T/answers/$key"; run
  check "$key absent: exit 1, no file, says which" "$RC:$(left):$(said "no value for the output $key:")" "1:none:1"
  reset; : > "$T/answers/$key"; run
  check "$key empty: exit 1, no file, says which" "$RC:$(left):$(said "no value for the output $key:")" "1:none:1"
done
reset; rm "$T/answers/media_bucket"; run
check "media_bucket absent: exit 0, media = false" "$RC:$(got)" "0:$(want false)"
reset; : > "$T/answers/media_bucket"; run
check "media_bucket empty: exit 0, media = false" "$RC:$(got)" "0:$(want false)"
reset; : > "$T/answers/select.fail"; run
check "the workspace cannot be selected: exit 1, no file" "$RC:$(left):$(said 'Failed to get existing workspaces')" "1:none:1"
reset; mkdir -p "$T/tf/sites"; : > "$T/tf/sites/site-a.tfvars"; : > "$T/answers/select.fail"; run
check "sites/<NAME>.tfvars in the clone: that file, no Terraform read" "$RC:$OUT:$(left)" "0:$T/tf/sites/site-a.tfvars:none"

echo "$fails failing check(s)"
exit "$fails"
