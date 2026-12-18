#!/bin/bash
# #2085 (R1): no `terraform init` is left under deploy/ outside the helper deploy/lib/tf-init.sh.
#   bash deploy/tests/tf-init-grep-test.sh [root of a copy of the repo]
# A literal grep misses calls through wrappers and JavaScript.
# The scan checks command positions and shell strings in JS. It joins continued lines before the check.
#   terraform init ...                 terraform -chdir=<dir> init ...        (bash)
#   tfr <root> init ...                the deploy/wfp wrapper                 (bash)
#   ['init', ...]   , 'init'           the array form of deploy/onboard and of a Python or Node caller
# The only spellings that may run init are tf_init (deploy/lib/tf-init.sh) and tfr_init (deploy/wfp/lib.sh, which calls tf_init).
# Every file with a match is named in EXCLUDED below, each with its reason; there is no directory glob. A new file with a bare
# init is a failure until the file is named here (and the reason says why it is not a deploy path), or it calls the helper.
# A control proves the matcher can see each spelling (and does not see a message). The mutation proof is
# deploy/tests/tf-init-mutations.sh: it puts a bare `tfr site init` and a bare `terraform init` back in a copy; this test goes red.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=${1:-$(cd "$HERE/../.." && pwd)}
fails=0
check() { if [ "$2" = "$3" ]; then echo "PASS $1"; else echo "FAIL $1: got [$2], want [$3]"; fails=$((fails + 1)); fi; }

# The exclusions, by exact path. Each is a file that is not on a deploy path or is the helper itself.
EXCLUDED="
deploy/lib/tf-init.sh
deploy/tests/tf-init-grep-test.sh
deploy/tests/tf-init-test.sh
deploy/tests/tf-init-mutations.sh
deploy/tests/tf-init-cache-test.sh
deploy/tests/tf-warm-cache.sh
deploy/tests/destroy-test.sh
deploy/wfp/tests/tf-test.sh
deploy/wfp/tests/custom-domain-test.sh
deploy/wfp/tests/saas-cf-test.py
deploy/wfp/tests/saas-oldstate-test.py
deploy/wfp/tests/saas-order-test.py
deploy/wfp/tests/saas-zone-test.py
deploy/wfp/tests/waf-by-plan-test.py
deploy/wfp/tests/tf-init-retry-test.py
deploy/wfp/tests/tf_init_retry.py
deploy/wfp/tests/down-saas-teardown-test.py
deploy/azure-mysql/README.md
"
# deploy/lib/tf-init.sh              the helper: the one place that runs init
# deploy/tests/tf-init-*             this test, the helper's tests and mutation runner (they name or fake `terraform init`)
# deploy/tests/tf-warm-cache.sh      the CI warm step: a copy of a root, -backend=false, its own bounded retry (#2071); not a deploy path
# deploy/tests/destroy-test.sh       a test that prepares a copy of deploy/terraform with the real provider
# deploy/wfp/tests/*                 tests that init a COPY of a root with -backend=false to run real Terraform on crafted state
# deploy/azure-mysql/README.md       the operator steps for the shared Azure MySQL server root (#2303): run by hand once per environment, not a site deploy path

# The matcher. A command position is the line start or one of ( ; & | { ` then / do / $( , then optional VAR=value words.
POS='(^|[;&|{]|[[:space:]]then|[[:space:]]do|\$\()[[:space:]]*(([A-Za-z_][A-Za-z0-9_]*=[^[:space:]]*|if|while|until|env|sudo|exec|time|nohup|command|!)[[:space:]]+)*(retry_bounded[[:space:]]+[^[:space:]]+[[:space:]]+[^[:space:]]+[[:space:]]+)?'
INIT="(\"init\"|'init'|init)([[:space:]);&|\"']|\$)"
RE_TF="${POS}terraform([[:space:]]+-[^[:space:]]+)*[[:space:]]+${INIT}"
RE_TFR="${POS}(tf|tfr)[[:space:]]+[^[:space:]]+[[:space:]]+${INIT}"
RE_ARR="\\[[[:space:]]*['\"]init['\"]|,[[:space:]]*['\"]init['\"][],]"
RE_JS="([=,(][[:space:]]*)[\"\`'](terraform([[:space:]]+-[^[:space:]]+)*|tfr?[[:space:]]+[^[:space:]]+)[[:space:]]+init([[:space:]]+-|[[:space:]]*[;|&\"\`'])"
scan_init() {
  TF_PAT="$RE_TF" WRAP_PAT="$RE_TFR" ARRAY_PAT="$RE_ARR" JS_PAT="$RE_JS" awk '
    FNR == 1 { line = "" }
    line == "" { first = FNR }
    /^[[:space:]]*#/ && line == "" { next }
    /\\$/ { line = line substr($0, 1, length($0) - 1); next }
    {
      line = line $0
      if (line ~ ENVIRON["TF_PAT"] || line ~ ENVIRON["WRAP_PAT"] || line ~ ENVIRON["ARRAY_PAT"] ||
          (FILENAME ~ /\.[cm]?js$/ && line ~ ENVIRON["JS_PAT"])) {
        print FILENAME ":" first ":" line
      }
      line = ""
    }
  ' "$@"
}
matches() { [ -n "$(printf '%s\n' "$1" | scan_init)" ]; }

# Control: the matcher sees every spelling and passes the allowed ones and the messages.
for l in 'terraform init -input=false' '  (cd "$d" && terraform init -input=false -reconfigure >/dev/null)' 'terraform -chdir="$T/$r" init -backend=false' \
         'if TF_PLUGIN_CACHE_DIR="$M" retry_bounded 4 5 terraform -chdir=x init -x' 'tfr site init -input=false >/dev/null' 'tfr shared init -input=false >/dev/null || exit 1' \
         '  tfr site init -input=false >/dev/null; tfr site workspace select "$s" >/dev/null' 'x=$(tfr site init)' "  await tf(run, dir, ['init', '-input=false', '-reconfigure']);" \
         'i = tf_run(d, ["init", "-input=false", "-no-color"])' 'subprocess.run([tf, "-chdir=" + d, "init", "-no-color"])' 'FOO=1 terraform init'; do
  matches "$l" && r=1 || r=0
  check "matcher sees: $l" "$r" 1
done
for l in 'tfr_init shared -input=false >/dev/null || exit 1' '  tf_init "$M" -input=false -reconfigure >/dev/null || exit 1' 'echo "terraform init failed in $dir" >&2' \
         'remove_stop "terraform init of the shared root failed"' '# terraform init is run by the helper' '  # tfr site init was here' 'echo "run terraform init in deploy/terraform first"' \
         'tfr site workspace select "$s"' 'terraform workspace select -or-create "$NAME"' 'tfr shared output -raw kv_namespace_id' "await tf(run, dir, ['workspace', 'select'])"; do
  matches "$l" && r=1 || r=0
  check "matcher passes: $l" "$r" 0
done

# Scan files that can enter the checkout, including new files that git does not ignore.
if git -C "$ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1 && [ "$(git -C "$ROOT" rev-parse --show-toplevel)" = "$(cd "$ROOT" && pwd -P)" ]; then
  files=$(git -C "$ROOT" ls-files --cached --others --exclude-standard deploy)
else
  files=$(cd "$ROOT" && find deploy -type f -not -path '*/.terraform/*' -not -path '*/node_modules/*' -not -path '*/results/*' -not -path 'deploy/wfp/gen/*' | sort)
fi
nfiles=$(printf '%s\n' "$files" | grep -c .)
[ "$nfiles" -gt 100 ] || { echo "FAIL the scan sees only $nfiles files under deploy/"; fails=$((fails + 1)); }
paths=()
while IFS= read -r f; do
  [ -f "$ROOT/$f" ] || continue
  case $f in *.lock.hcl|*.zip|*.wasm|*.gz|*.png|*.ico|*.jpg) continue ;; esac
  case "$EXCLUDED" in *"
$f
"*) continue ;; esac
  paths+=("$f")
done <<EOT
$files
EOT
hits=$(cd "$ROOT" && scan_init "${paths[@]}") || exit 1
check "no terraform init outside the helper in deploy/ ($nfiles files scanned, the excluded files named in this test)" "${hits:-none}" none
[ -z "$hits" ] || printf '%s\n' "$hits" | sed 's/^/   /'
# The positive control of the scan itself: the files that must call the helper do.
for f in deploy/deploy.sh deploy/tf-backend.sh deploy/onboard/onboard.mjs deploy/wfp/lib.sh deploy/wfp/site deploy/wfp/site.sh deploy/wfp/up.sh deploy/wfp/down.sh; do
  check "$f calls the helper (tf_init, tfr_init or tf-init.sh)" "$(grep -cE '(^|[^A-Za-z0-9_])(tf_init|tfr_init)[[:space:]]|tf-init\.sh' "$ROOT/$f" | awk '{print ($1 > 0) ? "yes" : "no"}')" yes
done
check "the excluded files all exist (a stale name would hide a new file)" "$(for f in $EXCLUDED; do [ -f "$ROOT/$f" ] || echo "missing $f"; done | tr '\n' ' ')" ""

echo "$fails failing check(s)"
exit "$fails"
