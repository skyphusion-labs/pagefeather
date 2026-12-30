#!/bin/bash
# #1786 (ernst F2): the two callers of bindings.py pass the right Hyperdrive id.
#   bindings_args (up.sh): a site's id comes from ITS workspace only; a failed workspace select never leaves the
#     previous site's id behind (the select and the output are one && chain).
#   bindings_site_arg (site add): the id goes only to a kind a add; a SITE_HD_ID left in the environment never
#     reaches a kind b add.
# Offline: a stub terraform answers `workspace select` and `output -raw hyperdrive_id` from files.
#   bash deploy/wfp/tests/bindings-callers-test.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); WFP=$(cd "$HERE/.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/bindings-callers-test.XXXXXX"); trap 'rm -rf "${T:?}"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
A=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; B=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb
mkdir -p "$T/bin" "$T/ws" "$T/id"
# `workspace select <n>` succeeds only when $T/ws/<n> exists, and then makes <n> the selected workspace. `output -raw
# hyperdrive_id` prints the id of the SELECTED workspace (what a real terraform does), or fails when it has none.
cat > "$T/bin/terraform" <<STUB
#!/bin/bash
case "\$1" in
  workspace) [ "\$2" = select ] && [ -e "$T/ws/\$3" ] && { echo "\$3" > "$T/cur"; exit 0; }; exit 1 ;;
  output) cur=\${TF_WORKSPACE:-\$(cat "$T/cur" 2>/dev/null)}; [ -s "$T/id/\$cur" ] && { cat "$T/id/\$cur"; exit 0; }; exit 1 ;;
esac
exit 0
STUB
chmod +x "$T/bin/terraform"
export PATH="$T/bin:$PATH"
WFP_REAL=$WFP
# kind-a.sh alone: bindings_args reads "$WFP/terraform/site", which must be a directory.
export WFP; . "$WFP/kind-a.sh"
# The real tfr of lib.sh, with no state backend.
eval "$(sed -n '/^tfr() {/,/^}/p' "$WFP/lib.sh")"; tfr_backend() { :; }
touch "$T/ws/one" "$T/ws/three"          # site "two" has NO workspace: its select fails
printf '%s' "$A" > "$T/id/one"; printf '%s' "$B" > "$T/id/three"
got=$(bindings_args one two three | paste -sd' ' -)
ok "each site gets its own workspace's id; a failed select (two) gets none, never one's id ($got)" "$([ "$got" = "one=$A two three=$B" ] && echo 1 || echo 0)"
touch "$T/ws/two"                         # two has a workspace but records no id
got=$(bindings_args one two | paste -sd' ' -)
ok "a workspace that records no id gets the bare name ($got)" "$([ "$got" = "one=$A two" ] && echo 1 || echo 0)"
printf '%s\n' "${A}x" > "$T/id/two"
got=$(bindings_args two | paste -sd' ' -)
ok "a recorded value that is not 32 hex is dropped ($got)" "$([ "$got" = "two" ] && echo 1 || echo 0)"
printf 'not-a-site' > "$T/id/two"; rm -f "$T/ws/two"

# site add: only a kind a add that has an id passes it.
r=$(SITE_KIND=a SITE_HD_ID=$A bindings_site_arg blog); ok "kind a with an id: blog=<id> ($r)" "$([ "$r" = "blog=$A" ] && echo 1 || echo 0)"
r=$(SITE_KIND=b-dosql SITE_HD_ID=$A bindings_site_arg blog); ok "kind b with a SITE_HD_ID left in the environment: the bare name ($r)" "$([ "$r" = "blog" ] && echo 1 || echo 0)"
r=$(SITE_KIND=a SITE_HD_ID= bindings_site_arg blog); ok "kind a with no id: the bare name ($r)" "$([ "$r" = "blog" ] && echo 1 || echo 0)"
r=$(SITE_KIND=a SITE_HD_ID="$A"$'\n' bindings_site_arg blog); ok "kind a with a malformed id: the bare name ($r)" "$([ "$r" = "blog" ] && echo 1 || echo 0)"
# The callers use the functions (a revert to an inline copy would not be held by the cases above).
ok "up.sh builds its bindings.py arguments with bindings_args" "$(grep -q 'bindings_args \$SITES' "$WFP/up.sh" && grep -q 'bindings.py" "\${BARGS\[@\]}"' "$WFP/up.sh" && echo 1 || echo 0)"
ok "site add passes bindings_site_arg to bindings.py" "$(grep -q 'bindings.py" "$(bindings_site_arg "$s")"' "$WFP/site" && echo 1 || echo 0)"
[ "$fails" = 0 ] && echo "bindings-callers-test: all ok" || { echo "bindings-callers-test: $fails failed"; exit 1; }
