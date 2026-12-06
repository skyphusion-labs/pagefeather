#!/bin/bash
# #1721 (B1): the provider-table checks must hold from ANY checkout path. The first version of the CLI ran only when
# `import.meta.url === file://argv[1]`, which is false for a path with a space or a symlink: node printed nothing, exited
# 0, and every caller read that as a pass. This suite runs the key checks from a copy of the tree at a path WITH A SPACE,
# from a SYMLINKED path, and from a symlink to the spaced copy, and goes red if any refusal check passes open or any
# positive control fails (a check that cannot go red proves nothing). The trees live under a scratch dir made here.
# Offline. No Cloudflare call.
#   bash deploy/wfp/tests/provider-path-test.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd -P); REPO=$(cd "$HERE/../../.." && pwd -P)
T=$(mktemp -d "${TMPDIR:-/tmp}/provider-path-test.XXXXXX"); trap 'rm -rf "${T:?}"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
PS_MODE=ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION

# the trees: a real copy at a path with a space, a symlink to the repo, a symlink to the spaced copy
mkdir -p "$T/a path with space"
( cd "$REPO" && git ls-files -co --exclude-standard -z | rsync -a --from0 --files-from=- . "$T/a path with space/tree/" ) || { echo "could not copy the tree"; exit 1; }
ln -s "$REPO" "$T/link-to-repo"
ln -s "$T/a path with space/tree" "$T/link-to-spaced"
TREES=("$T/a path with space/tree" "$T/link-to-repo" "$T/link-to-spaced")
NAMES=("a path with a space" "a symlinked path" "a symlink to a spaced path")

check_tree() { # check_tree <label> <root as given, not resolved>
  local label=$1 R=$2 cli o rc
  cli="$R/deploy/provision/provider-caps-cli.mjs"
  echo "== $label"
  # positive controls: the instrument can say yes, so a refusal below is a real one
  o=$(node "$cli" check-mode "$PS_MODE" 2>/dev/null); ok "CLI check-mode, a good mode: prints mode-ok" "$([ "$o" = mode-ok ] && echo 1 || echo 0)"
  o=$(node "$cli" check-provider planetscale 2>/dev/null); ok "CLI check-provider planetscale: prints provider-ok" "$([ "$o" = provider-ok ] && echo 1 || echo 0)"
  o=$(node "$cli" triggers planetscale 2>/dev/null); ok "CLI triggers planetscale: prints 0" "$([ "$o" = 0 ] && echo 1 || echo 0)"
  o=$(node "$cli" mode-for planetscale 2>/dev/null); ok "CLI mode-for planetscale: prints mode:<the mode>" "$([ "$o" = "mode:$PS_MODE" ] && echo 1 || echo 0)"
  # the three refusals of the CLI: exit 2 and no positive word
  o=$(node "$cli" check-mode NO_BACKSLASH_ESCAPES 2>/dev/null); rc=$?; ok "CLI check-mode NO_BACKSLASH_ESCAPES: exit 2, no mode-ok (exit $rc)" "$([ $rc = 2 ] && [ "$o" != mode-ok ] && echo 1 || echo 0)"
  o=$(node "$cli" check-provider __proto__ 2>/dev/null); rc=$?; ok "CLI check-provider __proto__: exit 2, no provider-ok (exit $rc)" "$([ $rc = 2 ] && [ "$o" != provider-ok ] && echo 1 || echo 0)"
  o=$(node "$cli" no-such-command 2>/dev/null); rc=$?; ok "CLI unknown command: exit 2 (exit $rc)" "$([ $rc = 2 ] && echo 1 || echo 0)"
  # the bash door: provider_apply
  pa() { ( ROOT="$R"; . "$R/deploy/lib/provider.sh"; unset HYPERDRIVE_PROVIDER HYPERDRIVE_SQL_MODE OBJECT_CACHE_VERSIONS; for a in "$@"; do export "$a"; done
      provider_apply a >/dev/null 2>&1; rc=$?; echo "rc=$rc mode=${HYPERDRIVE_SQL_MODE:-} ocv=${OBJECT_CACHE_VERSIONS:-}" ); }
  o=$(pa HYPERDRIVE_PROVIDER=planetscale); ok "provider_apply planetscale derives the mode and OCV=0 ($o)" "$([ "$o" = "rc=0 mode=$PS_MODE ocv=0" ] && echo 1 || echo 0)"
  o=$(pa HYPERDRIVE_PROVIDER=__proto__); ok "provider_apply refuses __proto__ ($o)" "$(printf '%s' "$o" | grep -q '^rc=2' && echo 1 || echo 0)"
  o=$(pa HYPERDRIVE_SQL_MODE=NO_BACKSLASH_ESCAPES); ok "provider_apply refuses a bad mode ($o)" "$(printf '%s' "$o" | grep -q '^rc=2' && echo 1 || echo 0)"
  # the render door: render_conf, kind a
  local APP="$R/spikes/b2-wordpress" COMPAT
  COMPAT=$(sed -n 's/^compatibility_date = "\(.*\)"/\1/p' "$APP/wrangler.toml" | head -1)
  rend() { env -i PATH="$PATH" HOME="$T" ROOT="$R" APP="$APP" COMPAT="$COMPAT" NAME=pfa-render VARIANT=a LOCATION=wnam \
      SITE_ORIGIN=https://pfa-render.example.workers.dev BUCKET=MEDIA_BUCKET AI=0 PLACEMENT=aws:us-east-1 THROWAWAY=1 "$@" bash -c '
        . "$ROOT/deploy/a-settings.sh"; . "$ROOT/deploy/observability.sh"; . "$ROOT/deploy/render-conf.sh"
        out() { case "$1" in hyperdrive_id) echo HYPERDRIVE_ID ;; oc_kv_id) echo OC_KV_ID ;; d1_name) echo D1 ;; d1_id) echo D1ID ;; *) return 1 ;; esac; }
        cd "$APP" && render_conf' > "$T/r.toml" 2> "$T/r.err"; }
  rend HYPERDRIVE_SQL_MODE="$PS_MODE"; rc=$?
  ok "render_conf, a good mode: rc 0 and the line is written (rc $rc)" "$([ $rc = 0 ] && grep -qx "HYPERDRIVE_SQL_MODE = \"$PS_MODE\"" "$T/r.toml" && echo 1 || echo 0)"
  rend HYPERDRIVE_SQL_MODE=NO_BACKSLASH_ESCAPES; rc=$?
  ok "render_conf, a mode off the list: refused, the line is NOT written (rc $rc)" "$([ $rc != 0 ] && ! grep -q NO_BACKSLASH_ESCAPES "$T/r.toml" && echo 1 || echo 0)"
  # the Python door: site_settings.py merge of a recorded value
  printf '{"v":1,"settings":{"HYPERDRIVE_SQL_MODE":"%s"},"secrets":[]}' "$PS_MODE" > "$T/good.json"
  printf '{"v":1,"settings":{"HYPERDRIVE_SQL_MODE":"NO_BACKSLASH_ESCAPES"},"secrets":[]}' > "$T/badmode.json"
  printf '{"v":1,"settings":{"HYPERDRIVE_PROVIDER":"__proto__"},"secrets":[]}' > "$T/badprov.json"
  env -i PATH="$PATH" python3 -I "$R/deploy/wfp/site_settings.py" merge "$T/good.json" >/dev/null 2>&1; rc=$?
  ok "site_settings merge, a good mode: accepted (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"
  env -i PATH="$PATH" python3 -I "$R/deploy/wfp/site_settings.py" merge "$T/badmode.json" >/dev/null 2>&1; rc=$?
  ok "site_settings merge, a mode off the list: refused with exit 7 (rc $rc)" "$([ $rc = 7 ] && echo 1 || echo 0)"
  env -i PATH="$PATH" python3 -I "$R/deploy/wfp/site_settings.py" merge "$T/badprov.json" >/dev/null 2>&1; rc=$?
  ok "site_settings merge, provider __proto__: refused with exit 7 (rc $rc)" "$([ $rc = 7 ] && echo 1 || echo 0)"
}

for i in 0 1 2; do check_tree "${NAMES[$i]}" "${TREES[$i]}"; done

echo "== deploy.sh resolves its checkout physically"
ok "deploy.sh: ROOT is cd ... && pwd -P (as deploy/wfp/lib.sh)" "$(grep -q '^ROOT=$(cd "$(dirname "$0")/.." && pwd -P)' "$REPO/deploy/deploy.sh" && echo 1 || echo 0)"

[ "$fails" = 0 ] && echo "provider-path-test: all ok" || { echo "provider-path-test: $fails failed"; exit 1; }
