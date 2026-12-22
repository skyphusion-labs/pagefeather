#!/bin/bash
# #2085: the mutation proof of the init helper and of its grep test. Each mutant is an edit of a COPY; the test that guards the rule
# must go red on it, and the run prints the names of the failing checks. A mutant that stays green is a failure of this runner
# (the test cannot see that rule), and so is a mutant whose edit did not load (the copy equals the original).
#   bash deploy/tests/tf-init-mutations.sh
# The originals are never touched. Needs bash, sed, cmp, rsync or cp.
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/tfinit-mut.XXXXXX"); trap 'rm -rf "$T"' EXIT
fails=0
H=$ROOT/deploy/lib/tf-init.sh
cp "$ROOT/deploy/lib/retry.sh" "$T/retry.sh"  # #3140: the helper sources retry.sh from its own directory

# unit <name> <sed script>: edit a copy of the helper, check the edit loaded, run tf-init-test.sh against it.
unit() {
  local name=$1 script=$2 m="$T/mut-$1.sh" out
  sed -E -e "$script" "$H" > "$m"
  if cmp -s "$H" "$m"; then echo "FAIL mutant $name: the edit did not load (the copy equals the original)"; fails=$((fails + 1)); return; fi
  out=$(TF_INIT_SH="$m" bash "$HERE/tf-init-test.sh" 2>&1); local rc=$?
  if [ "$rc" = 0 ]; then echo "FAIL mutant $name: tf-init-test.sh stayed GREEN (it cannot see this rule)"; fails=$((fails + 1)); return; fi
  echo "PASS mutant $name: tf-init-test.sh went red on it. Failing checks:"
  printf '%s\n' "$out" | grep '^FAIL' | cut -c1-170 | head -6 | sed 's/^/     /'
}
# The helper must pass its own test first, or red means nothing.
base=$(bash "$HERE/tf-init-test.sh" 2>&1); brc=$?
if [ "$brc" != 0 ]; then echo "FAIL the unmutated helper does not pass tf-init-test.sh (rc $brc)"; printf '%s\n' "$base" | grep '^FAIL' | head -5; exit 1; fi
echo "PASS control: the unmutated helper passes tf-init-test.sh ($(printf '%s\n' "$base" | grep -c '^PASS') checks)"

# (a) retries a config error: the classifier says retry for everything.
unit a-retries-a-config-error '/^_tf_init_classify\(\)/,/^}/ s/echo stop/echo retry/'
# (b) never retries a registry error: the classifier says stop for everything.
unit b-never-retries-a-registry-error '/^_tf_init_classify\(\)/,/^}/ s/^  echo retry$/  echo stop/'
# (c) the deny list is dropped: a lock or backend error that also names the registry is retried.
unit c-deny-list-ignored 's/^(  \[ "\$rc" = 1 \] \|\| \{ echo stop; return 0; \})$/  :/'
# (d) the bound is dropped: tries is read as 99.
unit d-unbounded-attempts 's/tries=\$\(_tf_init_int PF_TF_INIT_TRIES 4 1 6\) \|\| return 2/tries=99/'
# (e) the lock-break variable is passed on to the child.
unit e-lock-break-kept 's/unset TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE;?//'
# (f) the readonly lockfile flag is dropped.
unit f-no-readonly-lockfile 's/ -lockfile=readonly//'
# (l) #3140: the per-try limit is dropped from the init command.
unit l-no-per-try-limit 's/\$lim terraform init/terraform init/'
# (p) #4123: a bare EOF on the provider zip is not read as a network cause.
unit p-zip-eof-not-retried 's/\|\(get\|head\) "https:\/\/\[\^"\]\*": eof\( \|\$\)//'
# (m) #3140: a try the limit stopped (status 124) is not retried.
unit m-timeout-not-retried '/^    \[ "\$rc" != 124 \]/d'

# (j) N1: trailing slashes are not cut, so a symlink named with a trailing slash passes the symlink check.
unit j-trailing-slash-not-cut 's/^  while \[ "\$\{#p\}" -gt 1 \].*$/  :/'

# (k) #2146: a final dot component hides the symlink from the cache check.
unit k-dot-component-allowed '/# The last component must name a directory/,/^    esac$/d'

# R1: the grep test goes red when a bare init comes back. A copy of deploy/ gets one bare line in a real caller.
CP="$T/copy"; mkdir -p "$CP"
( cd "$ROOT" && tar -cf - --exclude='.terraform' --exclude='node_modules' --exclude='results' --exclude='deploy/wfp/gen' deploy ) | ( cd "$CP" && tar -xf - )
g=$(bash "$HERE/tf-init-grep-test.sh" "$CP" 2>&1); grc=$?
if [ "$grc" != 0 ]; then echo "FAIL control: the grep test fails on an unmutated copy of deploy/"; printf '%s\n' "$g" | grep '^FAIL' | head -3; fails=$((fails + 1)); fi
grepmut() { # grepmut <name> <file> <line to append>
  cp "$CP/$2" "$T/orig"; printf '%s\n' "$3" >> "$CP/$2"
  if cmp -s "$T/orig" "$CP/$2"; then echo "FAIL mutant $1: the edit did not load"; fails=$((fails + 1)); return; fi
  g=$(bash "$HERE/tf-init-grep-test.sh" "$CP" 2>&1); local rc=$?
  cp "$T/orig" "$CP/$2"
  if [ "$rc" = 0 ] || ! printf '%s\n' "$g" | grep -q '^FAIL no terraform init outside the helper'; then echo "FAIL mutant $1: the scan did not report the bare init"; fails=$((fails + 1)); return; fi
  echo "PASS mutant $1: tf-init-grep-test.sh went red on it. Failing checks:"
  printf '%s\n' "$g" | grep -E '^FAIL' | cut -c1-150 | head -2 | sed 's/^/     /'
}
grepmut g-bare-tfr-init-in-site-sh deploy/wfp/site.sh 'tfr site init -input=false >/dev/null'
grepmut h-bare-terraform-init-in-deploy-sh deploy/deploy.sh 'terraform -chdir="$d" init -input=false'
grepmut i-array-form-init-in-onboard deploy/onboard/onboard.mjs "await tf(run, dir, ['init', '-input=false']);"

grepmut l-tf-wrapper-init deploy/deploy.sh 'tf "$M" init -input=false'
grepmut m-quoted-init deploy/deploy.sh 'terraform "init" -input=false'
grepmut n-continued-init deploy/deploy.sh $'terraform \\\n  init -input=false'
grepmut o-shell-string-init deploy/onboard/onboard.mjs 'const command = `terraform init -input=false`;'

# A git checkout must scan a new deploy script before it is added to the index.
git -C "$CP" init -q
git -C "$CP" add -f deploy
printf '%s\n' 'terraform init -input=false' > "$CP/deploy/untracked-init.sh"
g=$(bash "$HERE/tf-init-grep-test.sh" "$CP" 2>&1)
if printf '%s\n' "$g" | grep -q '^   deploy/untracked-init.sh:1:'; then
  echo "PASS mutant p-untracked-init: the scan reported the new file"
else
  echo "FAIL mutant p-untracked-init: the scan missed the new file"
  fails=$((fails + 1))
fi

echo "$fails failing check(s)"
exit "$fails"
