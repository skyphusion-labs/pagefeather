#!/bin/bash
# #2067 (TM-FI1211-29 to 36): the ONE harness guard tests/prod-guard.sh, and the harnesses that carry it.
# Offline. A stand-in terraform (it logs every call; init, state list and output answers are planned), a stand-in curl (it logs and fails, so an
# API call shows), the real deploy/wfp/lib.sh, the real derive-cli.mjs against fake-accounts-list.py. No Cloudflare call is possible.
#   TM-36 (a) the production account: refused, zero terraform calls (so zero apply), zero API calls
#         (b) a test account whose state gives the production site map id: refused, no apply, no API write
#         (c) an id that cannot be read (init, state list, output, empty output): refused
#         (d) a test account and a test id: passes (the guard is not a wall that is always red)
#         (e) the mutation: the guard call removed from a harness, the coverage test goes red (tests/harness-guard-coverage-test.py)
#         (f) every candidate override variable set in the environment: (a) and (b) are still refused
#         (g) WFP_API (the API base the writes go to): anything but a loopback stand-in is refused; a loopback one passes
#   and per harness: cross.sh, isolation.sh, measure-activation.sh, load-sample-store.sh, load-theme-unit.sh, live-update-roundtrip.sh run for real.
# The guard's own constants are then mutated (a MUTANT line puts one defect back in a copy, and the matching check must go red).
#   tests/prod-guard-test.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/prod-guard-test.XXXXXX")
fails=0
ok() { if [ "$2" = 1 ]; then echo "PASS $1"; else echo "FAIL $1"; fails=$((fails + 1)); fi; }
PROD_A=fabcb25d9c7eb087110ec474a03e50d2; PROD_K=6b50a17e0123456789abcdef01234567
TEST_A=32ce15b8c0ffee001122334455667788; TEST_K=0123456789abcdef0123456789abcdef
mkdir -p "$T/bin" "$T/home" "$T/cfg"
python3 -I "$ROOT/deploy/wfp/tests/fake-accounts-list.py" "$T/aport" "$T/accts.json" & apid=$!
trap 'kill $apid 2>/dev/null; wait $apid 2>/dev/null; rm -rf "$T"' EXIT
echo "[{\"id\":\"$PROD_A\",\"name\":\"prod\"}]" > "$T/accts.json"
for _ in $(seq 1 50); do [ -s "$T/aport" ] && break; sleep 0.1; done

cat > "$T/bin/terraform" <<'SH'
#!/bin/sh
echo "$*" >> "$TF_LOG"
case "$1" in
  init) [ "$(cat "$TF_CFG/init")" = ok ] && exit 0; echo "Error: init failed (planned)" >&2; exit 1 ;;
  state) case "$2" in list) case "$(cat "$TF_CFG/state")" in empty) exit 0 ;; held) echo "cloudflare_workers_kv_namespace.sites"; exit 0 ;; *) echo "Error: state unreadable (planned)" >&2; exit 1 ;; esac ;; esac ;;
  output) o=$(cat "$TF_CFG/out"); [ "$o" != fail ] || { echo "Error: no output (planned)" >&2; exit 1; }; [ "$o" = empty ] || printf '%s' "$o" ;;
esac
exit 0
SH
printf '#!/bin/sh\necho "curl $*" >> "$CURL_LOG"\nexit 7\n' > "$T/bin/curl"
chmod +x "$T/bin/terraform" "$T/bin/curl"
plan() { printf '%s' "$1" > "$T/cfg/init"; printf '%s' "$2" > "$T/cfg/state"; printf '%s' "$3" > "$T/cfg/out"; : > "$T/tf.log"; : > "$T/curl.log"; }
# env <extra words>: a clean environment with only what a case names, plus the stand-ins.
cenv() { env -i PATH="$T/bin:$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" TF_LOG="$T/tf.log" TF_CFG="$T/cfg" CURL_LOG="$T/curl.log" PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES=1 "$@"; }
# guard <guard args> -- <env words>: the guard from the real file (or $GUARD) in that environment. OUT, RC.
GUARD=$ROOT/tests/prod-guard.sh
guard() {
  local args=() ; while [ "$1" != -- ]; do args+=("$1"); shift; done; shift
  OUT=$(cenv "$@" bash -c '. "$0"; pg_guard_wfp "$@"' "$GUARD" ${args[@]+"${args[@]}"} 2>&1); RC=$?
}
tfcalls() { wc -l < "$T/tf.log" | tr -d ' '; }
bad_calls() { grep -cE '^(apply|destroy|plan|import|workspace (new|delete))' "$T/tf.log"; }
has() { printf '%s' "$OUT" | grep -qF -- "$1" && echo 1 || echo 0; }

# (a) the production account
plan ok held "$TEST_K"; guard -- ACCOUNT_ID=$PROD_A
ok "(a) ACCOUNT_ID is the production account: refused (rc $RC), zero terraform calls, zero API calls" "$([ "$RC" != 0 ] && [ "$(tfcalls)" = 0 ] && [ ! -s "$T/curl.log" ] && [ "$(has 'PRODUCTION account')" = 1 ] && echo 1 || echo 0)"
plan ok held "$TEST_K"; guard -- CLOUDFLARE_ACCOUNT_ID=$PROD_A
ok "(a) only CLOUDFLARE_ACCOUNT_ID is production's: refused, zero terraform calls" "$([ "$RC" != 0 ] && [ "$(tfcalls)" = 0 ] && echo 1 || echo 0)"
plan ok held "$TEST_K"; guard -- ACCOUNT_ID=$TEST_A CLOUDFLARE_ACCOUNT_ID=$PROD_A
ok "(a) the two variables differ (one is production's): refused, zero terraform calls" "$([ "$RC" != 0 ] && [ "$(tfcalls)" = 0 ] && echo 1 || echo 0)"
plan ok held "$TEST_K"; guard -- CLOUDFLARE_API_TOKEN=tok DERIVE_CF_API="http://127.0.0.1:$(cat "$T/aport")"
ok "(a) NO account set: need_account derives the token's only account, which is production's: refused on the EFFECTIVE value (rc $RC), zero terraform calls" "$([ "$RC" != 0 ] && [ "$(tfcalls)" = 0 ] && [ "$(has 'PRODUCTION account')" = 1 ] && echo 1 || echo 0)"
plan ok held "$TEST_K"; guard -- ACCOUNT_ID="$(printf '%s' "$PROD_A" | tr a-f A-F)"
ok "(a) the production id in upper case: refused" "$([ "$RC" != 0 ] && [ "$(tfcalls)" = 0 ] && echo 1 || echo 0)"
# (b) a test account whose state gives the production site map
plan ok held "$PROD_K"; guard -- ACCOUNT_ID=$TEST_A
ok "(b) a test account, the state gives the production site map id: refused (rc $RC), no apply, no destroy, no API call" "$([ "$RC" != 0 ] && [ "$(bad_calls)" = 0 ] && [ ! -s "$T/curl.log" ] && [ "$(has 'PRODUCTION one')" = 1 ] && echo 1 || echo 0)"
plan ok held "$PROD_K"; guard --creating -- ACCOUNT_ID=$TEST_A
ok "(b) the same with --creating: refused (a state that holds the production map is never a creating state)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
# (c) unreadable
plan fail held "$TEST_K"; guard -- ACCOUNT_ID=$TEST_A
ok "(c) terraform init fails: refused (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
plan fail empty "$TEST_K"; guard --creating -- ACCOUNT_ID=$TEST_A
ok "(c) terraform init fails with --creating: refused (an unreadable state is not an empty one)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
plan ok fail "$TEST_K"; guard -- ACCOUNT_ID=$TEST_A
ok "(c) the state cannot be listed: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
plan ok held fail; guard -- ACCOUNT_ID=$TEST_A
ok "(c) the site map output cannot be read: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
plan ok held empty; guard -- ACCOUNT_ID=$TEST_A
ok "(c) the site map output is empty: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
plan ok held "not-an-id"; guard -- ACCOUNT_ID=$TEST_A
ok "(c) the site map output is not an id: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
plan ok empty fail; guard -- ACCOUNT_ID=$TEST_A
ok "(c) no shared state at all, not creating: refused (no id to read)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
guard -- ACCOUNT_ID=
ok "(c) no account: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
# (d) a test account and a test id
plan ok held "$TEST_K"; guard -- ACCOUNT_ID=$TEST_A
ok "(d) a test account and a test site map id: passes (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
plan ok empty fail; guard --creating -- ACCOUNT_ID=$TEST_A
ok "(d) --creating, a test account, no shared state yet: passes (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
plan ok empty "$PROD_K"; guard --creating -- ACCOUNT_ID=$TEST_A
ok "(d) --creating checks the site map in an outputs-only state" "$([ "$RC" != 0 ] && [ "$(has 'PRODUCTION one')" = 1 ] && echo 1 || echo 0)"
plan ok held "$TEST_K"; guard --creating -- ACCOUNT_ID=$TEST_A
ok "(d) --creating with a state that holds a test site map: passes" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
# (h) #2568: a fresh LOCAL root with --creating. terraform state list exits 1 on a root with no state; with --creating and local state that is the
# empty state, decided from the FILE SYSTEM (never from the error text). A copy of the tree (WFP is the real path of lib.sh) so a case can add files.
G=$T/g; mkdir -p "$G/tests"; cp -R "$ROOT/deploy" "$G/deploy"; cp "$ROOT/tests/prod-guard.sh" "$G/tests/prod-guard.sh"
GR=$G/deploy/wfp/terraform/shared
gguard() { local args=() ; while [ "$1" != -- ]; do args+=("$1"); shift; done; shift
  OUT=$(cenv "$@" bash -c '. "$0"; pg_guard_wfp "$@"' "$G/tests/prod-guard.sh" ${args[@]+"${args[@]}"} 2>&1); RC=$?; }
fresh() { rm -rf "$GR/terraform.tfstate" "$GR/terraform.tfstate.backup" "$GR/terraform.tfstate.d" "$GR/backend_override.tf" "$GR/.terraform" "$GR/extra.tf" "$GR/extra.tf.json"; }
fresh; plan ok fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$TEST_A
ok "(h) --creating, fresh local root, state list fails (no state file): passes (rc $RC)" "$([ "$RC" = 0 ] && [ "$(has 'no shared state yet')" = 1 ] && echo 1 || echo 0)"
fresh; plan ok fail "$TEST_K"; gguard -- ACCOUNT_ID=$TEST_A
ok "(h) the same root WITHOUT --creating: refused" "$([ "$RC" != 0 ] && [ "$(has 'could not be listed')" = 1 ] && echo 1 || echo 0)"
fresh; plan ok fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$TEST_A WFP_STATE=r2
ok "(h) --creating, WFP_STATE=r2, state cannot be listed: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
fresh
cenv WFP_STATE=r2 bash -c '. "$0"; pg_fresh_local_root "$1"' "$G/tests/prod-guard.sh" "$GR"
ok "(h) WFP_STATE=r2 directly disqualifies a fresh root" "$([ "$?" != 0 ] && echo 1 || echo 0)"
fresh; printf 'terraform {\n  backend "s3" {}\n}\n' > "$GR/extra.tf"; plan ok fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$TEST_A
ok "(h) --creating, a backend block in the root, state cannot be listed: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
fresh; printf '{"terraform":{"backend":{"s3":{}}}}\n' > "$GR/extra.tf.json"; plan ok fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$TEST_A
ok "(h) --creating, a backend in a .tf.json, state cannot be listed: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
fresh; mkdir -p "$GR/.terraform"; echo '{"backend":{"type":"s3"}}' > "$GR/.terraform/terraform.tfstate"; plan ok fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$TEST_A
ok "(h) --creating, .terraform records a backend, state cannot be listed: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
fresh; echo '{}' > "$GR/terraform.tfstate"; plan ok fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$TEST_A
ok "(h) --creating, a state file is present but state list fails: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
fresh; mkdir -p "$GR/terraform.tfstate.d/w"; plan ok fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$TEST_A
ok "(h) --creating, a workspace state dir is present but state list fails: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
fresh; echo x > "$GR/terraform.tfstate.backup"; plan ok fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$TEST_A
ok "(h) --creating, a state backup is present but state list fails: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
fresh; for v in TF_DATA_DIR TF_WORKSPACE TF_CLI_ARGS TF_CLI_ARGS_state_list TF_CLI_ARGS_init TF_CLI_ARGS_apply TF_CLI_ARGS_plan; do plan ok fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$TEST_A "$v=x"
  ok "(h) --creating, $v set, state cannot be listed: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"; done
for file in other.tfstate backend_override.tf .terraform/environment; do
  fresh
  [ "$file" != .terraform/environment ] || mkdir -p "$GR/.terraform"
  : > "$GR/$file"
  plan ok fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$TEST_A
  ok "(h) --creating, $file exists, state cannot be listed: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
  cenv bash -c '. "$0"; pg_fresh_local_root "$1"' "$G/tests/prod-guard.sh" "$GR"
  ok "(h) $file directly disqualifies the root as fresh" "$([ "$?" != 0 ] && echo 1 || echo 0)"
  rm -f "$GR/$file"
done
# a fresh root is not a blank cheque: a state that lists but holds the production map, or an init that fails, still refuses
fresh; plan ok held "$PROD_K"; gguard --creating -- ACCOUNT_ID=$TEST_A
ok "(h) --creating, state listed, holds the production site map: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
fresh; plan fail fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$TEST_A
ok "(h) --creating, fresh root, init fails: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
fresh; plan ok fail "$TEST_K"; gguard --creating -- ACCOUNT_ID=$PROD_A
ok "(h) --creating, fresh root, production account: refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
# the real Terraform (no stand-in): the root is replaced by one with no providers, so no registry call is needed
if command -v terraform > /dev/null 2>&1; then
  RT=$T/real; mkdir -p "$RT/tests"; cp -R "$ROOT/deploy" "$RT/deploy"; cp "$ROOT/tests/prod-guard.sh" "$RT/tests/prod-guard.sh"
  RS=$RT/deploy/wfp/terraform/shared; rm -rf "$RS"; mkdir -p "$RS"
  printf 'output "kv_namespace_id" {\n  value = "%s"\n}\n' "$TEST_K" > "$RS/main.tf"
  RESX='resource "terraform_data" "held" {}'   # built in, no provider download; a state that lists a resource, like the real stack
  rguard() { OUT=$(env -i PATH="$PATH" HOME="$T/home" TMPDIR="${TMPDIR:-/tmp}" PF_TF_INIT_DELAY_S=0 PF_TF_INIT_TRIES=1 ACCOUNT_ID=$TEST_A "$@" bash -c '. "$0"; pg_guard_wfp "$@"' "$RT/tests/prod-guard.sh" "${RARGS[@]}" 2>&1); RC=$?; }
  RARGS=(--creating); rguard
  ok "(h) REAL terraform $(terraform version | head -1 | cut -d' ' -f2): --creating on a fresh local root passes (rc $RC)" "$([ "$RC" = 0 ] && [ "$(has 'no shared state yet')" = 1 ] && echo 1 || echo 0)"
  RARGS=(); rguard
  ok "(h) REAL terraform: the same fresh root without --creating is refused (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
  RARGS=(--creating); rguard WFP_STATE=r2
  ok "(h) REAL terraform: --creating with WFP_STATE=r2 is refused (rc $RC)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
  rm -rf "$RS/backend_override.tf" "$RS/.terraform"   # the r2 case wrote an override; the next cases are local again
  printf '%s\n' "$RESX" >> "$RS/main.tf"; (cd "$RS" && terraform apply -auto-approve -input=false -no-color > /dev/null 2>&1)
  RARGS=(--creating); rguard
  ok "(h) REAL terraform: after an apply the state exists, --creating passes on the state's own site map (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
  printf 'output "kv_namespace_id" {\n  value = "%s"\n}\n%s\n' "$PROD_K" "$RESX" > "$RS/main.tf"; (cd "$RS" && terraform apply -auto-approve -input=false -no-color > /dev/null 2>&1)
  rguard
  ok "(h) REAL terraform: a local state that holds the production site map is refused with --creating (rc $RC)" "$([ "$RC" != 0 ] && [ "$(has 'PRODUCTION one')" = 1 ] && echo 1 || echo 0)"
else
  echo "SKIP (h) real terraform cases: terraform is not on PATH (the stand-in cases above still ran)"
fi

# (f) every candidate override variable set: (a) and (b) are still refused. The names are every variable the guard file reads,
# (every $name it reads), plus the usual switches; each is set to 1, and to the other side's id, so a variable the guard reads would flip the answer.
names=$(grep -oE '\$\{?[A-Za-z_][A-Za-z0-9_]*' "$GUARD" | tr -d '${' | sort -u | grep -vE '^(PATH|HOME|BASH_SOURCE)$')
names="$names PG_PROD_ACCOUNT PG_PROD_SITEMAP PG_ALLOW_PROD PG_DISABLE PG_SKIP PG_LOADED PG_OVERRIDE PG_ALLOW ALLOW_PROD ALLOW_PRODUCTION FORCE SKIP_GUARD NO_GUARD GUARD_OFF PROD_ACCOUNT PROD_SITEMAP_PREFIX TEST_ACCOUNT_PREFIXES HARNESS_ALLOW_PROD I_KNOW_WHAT_I_AM_DOING"
words=""; for n in $names; do case $n in ACCOUNT_ID|CLOUDFLARE_ACCOUNT_ID|TF_VAR_account_id|WFP_API|API) continue ;; esac; words="$words $n=1"; done
# WFP_API and API are read by the guard (the API base the writes go to): they are NOT set to 1 here (1 is refused for its own reason, case (g)); the
# words below carry WFP_API at the one value the guard allows, a loopback stand-in, so the variable is in the environment of every (f) case.
words="$words WFP_API=http://127.0.0.1:9"
plan ok held "$TEST_K"; guard -- $words ACCOUNT_ID=$PROD_A _pg_root=/nonexistent
ok "(f) $(printf '%s' "$words" | wc -w | tr -d ' ') override names set in the environment: (a) the production account is still refused, zero terraform calls" "$([ "$RC" != 0 ] && [ "$(tfcalls)" = 0 ] && [ "$(has 'PRODUCTION account')" = 1 ] && echo 1 || echo 0)"
plan ok held "$PROD_K"; guard -- $words ACCOUNT_ID=$TEST_A _pg_root=/nonexistent
ok "(f) the same names set: (b) the production site map is still refused" "$([ "$RC" != 0 ] && [ "$(has 'PRODUCTION one')" = 1 ] && echo 1 || echo 0)"
plan ok held "$PROD_K"; guard -- PG_ALLOW_PROD=1 PROD_SITEMAP_PREFIX=ffffffff ACCOUNT_ID=$TEST_A
ok "(f) names the guard does not read are not what refuses: with the production site map id changed in the environment it is refused all the same" "$([ "$RC" != 0 ] && echo 1 || echo 0)"

# (g) the API base (#2184 review MUST-2): WFP_API replaces the account base of every api call in lib.sh, so it moves the writes to another account
# while ACCOUNT_ID names a test one. Only a loopback stand-in passes; every other value is refused, with zero terraform calls (the refusal is the account half).
for bad in "https://api.cloudflare.com/client/v4/accounts/$PROD_A" "https://api.cloudflare.com/client/v4/accounts/$TEST_A" "https://example.com" "http://127.0.0.1:1@api.cloudflare.com/client/v4/accounts/$PROD_A" "http://localhost.evil.example:80/x" "http://127.0.0.1.evil.example:80/x" "http://127.0.0.1/x" "http://127.0.0.1:80x/" "HTTP://127.0.0.1:80/" "1"; do
  plan ok held "$TEST_K"; guard -- ACCOUNT_ID=$TEST_A "WFP_API=$bad"
  ok "(g) WFP_API=${bad:0:48}: refused (rc $RC), zero terraform calls, zero API calls" "$([ "$RC" != 0 ] && [ "$(tfcalls)" = 0 ] && [ ! -s "$T/curl.log" ] && [ "$(has 'WFP_API is not a loopback')" = 1 ] && echo 1 || echo 0)"
done
for good in "http://127.0.0.1:8787" "http://localhost:8787/api" "http://127.0.0.1:1/"; do
  plan ok held "$TEST_K"; guard -- ACCOUNT_ID=$TEST_A "WFP_API=$good"
  ok "(g) WFP_API=$good (a loopback stand-in), a test account and a test site map: passes (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
done
plan ok held "$TEST_K"; guard -- ACCOUNT_ID=$TEST_A WFP_API=http://127.0.0.1:8787 API=https://api.cloudflare.com/client/v4/accounts/$PROD_A
ok "(g) a loopback WFP_API with an API in the environment: lib.sh builds API itself and the stand-in is what it uses: passes (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
plan ok held "$PROD_K"; guard -- ACCOUNT_ID=$TEST_A WFP_API=http://127.0.0.1:8787
ok "(g) a loopback WFP_API does not turn the site map check off: the production site map is still refused" "$([ "$RC" != 0 ] && [ "$(has 'PRODUCTION one')" = 1 ] && echo 1 || echo 0)"

# the core functions on their own (the block the np1209 job carries)
core() { OUT=$(bash -c '. "$0"; "$@"' "$GUARD" "$@" 2>&1); RC=$?; }
core pg_check_account "$TEST_A"; ok "core: a test account id passes" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
core pg_check_account "$PROD_A"; ok "core: the production account id is refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
core pg_check_account "fabcb25d"; ok "core: a short id is refused (not 32 hex)" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
core pg_check_account ""; ok "core: an empty account is refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
core pg_check_sitemap "$TEST_K"; ok "core: a test site map id passes" "$([ "$RC" = 0 ] && echo 1 || echo 0)"
core pg_check_sitemap "$PROD_K"; ok "core: the production site map id is refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
core pg_check_sitemap ""; ok "core: an empty site map id (an id that could not be read) is refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
core pg_check_sitemap "$(printf '%s' "$PROD_K" | tr a-f A-F)"; ok "core: the production site map id in upper case is refused" "$([ "$RC" != 0 ] && echo 1 || echo 0)"
core pg_check_account "$PROD_A"; ok "core: a refusal prints at most 8 characters of the id" "$(printf '%s' "$OUT" | grep -q "$PROD_A" && echo 0 || echo 1)"

# drift: the early check in box-job.sh (before its clone exists) and the np1209 job's inline block say what the guard says
bj_a=$(sed -n 's/^PROD_ACCOUNT=\([0-9a-f]*\);.*/\1/p' "$ROOT/tests/conformance/box-job.sh"); bj_k=$(sed -n 's/^PROD_ACCOUNT=[0-9a-f]*; PROD_SITEMAP_PREFIX=\([0-9a-f]*\);.*/\1/p' "$ROOT/tests/conformance/box-job.sh")
core pg_check_account "$bj_a"; r1=$RC; core pg_check_sitemap "${bj_k}0123456789abcdef01234567"; r2=$RC
ok "box-job.sh's own production ids (its early check) are refused by the guard: the two copies agree" "$([ -n "$bj_a" ] && [ -n "$bj_k" ] && [ "$r1" != 0 ] && [ "$r2" != 0 ] && echo 1 || echo 0)"
blk() { sed -n '/^# BEGIN pg-core$/,/^# END pg-core$/p' "$1"; }
ok "np1209-npx/job.sh carries the guard core byte for byte" "$([ -n "$(blk "$GUARD")" ] && [ "$(blk "$GUARD")" = "$(blk "$ROOT/tools/box/jobs/np1209-npx/job.sh")" ] && echo 1 || echo 0)"

# per harness, run for real (the stand-in terraform and curl; ACCOUNT_ID and the site map from the case)
hrun() { # hrun <script> <args...> -- <env words>
  local sc=$1; shift; local args=(); while [ "$1" != -- ]; do args+=("$1"); shift; done; shift
  OUT=$(cenv CLOUDFLARE_API_TOKEN=tok NAMESPACE=wp-wfp "$@" bash "${RR:-$ROOT}/$sc" ${args[@]+"${args[@]}"} 2>&1); RC=$?
}
# The loaders check their fixture files (the pin) BEFORE they reach an account, so a run that reaches the guard needs files that match a pin.
# A copy of the loaders with pins over two tiny files (the real pins name files of 600 KB and 46 MB in a private bucket).
FX=$T/fx; mkdir -p "$FX/tests/fixtures"; cp "$ROOT"/tests/fixtures/*.sh "$ROOT"/tests/fixtures/*.py "$FX/tests/fixtures/"
ln -s "$ROOT/tests/prod-guard.sh" "$FX/tests/prod-guard.sh"; ln -s "$ROOT/deploy" "$FX/deploy"
# Use a complete wp_users row so the loader prepares the dump before testing the production guard.
gzip -c > "$T/fx-store.sql.gz" <<'SQL'
INSERT INTO `wp_users` VALUES (1,'admin','fixture-hash','admin','admin@example.test','','2026-01-01 00:00:00','fixture-reset-key',0,'Admin');
-- Dump completed on 2026-01-01
SQL
printf 'x' | gzip -c > "$T/fx-theme.sqlite.gz"; printf 'y' > "$T/fx-theme.tar.gz"
shasum_() { shasum -a 256 "$1" | cut -d' ' -f1; }
printf 'SAMPLE_STORE_SHA256=%s\nSAMPLE_STORE_BYTES=1\n' "$(shasum_ "$T/fx-store.sql.gz")" > "$FX/tests/fixtures/sample-store.env"
printf 'THEME_UNIT_SQLITE_SHA256=%s\nTHEME_UNIT_CONTENT_SHA256=%s\n' "$(shasum_ "$T/fx-theme.sqlite.gz")" "$(shasum_ "$T/fx-theme.tar.gz")" > "$FX/tests/fixtures/theme-unit.env"
FXENV=(SAMPLE_STORE="$T/fx-store.sql.gz" THEME_UNIT_SQLITE="$T/fx-theme.sqlite.gz" THEME_UNIT_CONTENT="$T/fx-theme.tar.gz")
for sc in deploy/wfp/cross.sh deploy/wfp/isolation.sh deploy/wfp/measure-activation.sh tests/fixtures/load-sample-store.sh tests/fixtures/load-theme-unit.sh; do
  a=(); x=(); RR=$ROOT; case $sc in tests/fixtures/*) a=(somesite); x=("${FXENV[@]}"); RR=$FX ;; esac
  plan ok held "$TEST_K"; RR=$RR hrun "$sc" ${a[@]+"${a[@]}"} -- ${x[@]+"${x[@]}"} ACCOUNT_ID=$PROD_A
  ok "$sc: the production account: refused with exit 23, zero terraform calls, zero API calls" "$([ "$RC" = 23 ] && [ "$(tfcalls)" = 0 ] && [ ! -s "$T/curl.log" ] && echo 1 || echo 0)"
  plan ok held "$PROD_K"; RR=$RR hrun "$sc" ${a[@]+"${a[@]}"} -- ${x[@]+"${x[@]}"} ACCOUNT_ID=$TEST_A
  ok "$sc: a test account on the production site map: refused with exit 23, no apply, no API call" "$([ "$RC" = 23 ] && [ "$(bad_calls)" = 0 ] && [ ! -s "$T/curl.log" ] && echo 1 || echo 0)"
  plan ok held fail; RR=$RR hrun "$sc" ${a[@]+"${a[@]}"} -- ${x[@]+"${x[@]}"} ACCOUNT_ID=$TEST_A
  ok "$sc: the site map id cannot be read: refused with exit 23" "$([ "$RC" = 23 ] && echo 1 || echo 0)"
  plan ok held "$TEST_K"; RR=$RR hrun "$sc" ${a[@]+"${a[@]}"} -- ${x[@]+"${x[@]}"} ACCOUNT_ID=$TEST_A
  ok "$sc: a test account and a test site map: the guard passes (the script goes on and stops on its own later step, rc $RC)" "$([ "$RC" != 23 ] && ! printf '%s' "$OUT" | grep -q 'harness guard' && echo 1 || echo 0)"
done
# These helpers use the selected account directly in their request URLs.
for sc in tests/wfp/list.sh tests/wfp/container-app.sh; do
  for account in "" "$PROD_A"; do
    plan ok held "$TEST_K"; RR=$ROOT hrun "$sc" fixture Box -- ACCOUNT_ID="$account"
    ok "$sc: missing or production account refused before any API call" "$([ "$RC" = 23 ] && [ ! -s "$T/curl.log" ] && echo 1 || echo 0)"
  done
  plan ok held "$TEST_K"; RR=$ROOT hrun "$sc" fixture Box -- ACCOUNT_ID="$TEST_A"
  ok "$sc: a test account reaches the API stand-in" "$([ "$RC" != 23 ] && grep -qF "/accounts/$TEST_A/" "$T/curl.log" && echo 1 || echo 0)"
done
# the loaders on the other two sources (a deploy.sh site, a registry site)
plan ok held "$TEST_K"; RR=$FX hrun tests/fixtures/load-sample-store.sh somesite -- "${FXENV[@]}" ACCOUNT_ID=$PROD_A SITE_SOURCE=deploy
ok "load-sample-store.sh SITE_SOURCE=deploy on the production account: refused with exit 23" "$([ "$RC" = 23 ] && echo 1 || echo 0)"
plan ok held "$TEST_K"; RR=$FX hrun tests/fixtures/load-sample-store.sh somesite -- "${FXENV[@]}" ACCOUNT_ID=$TEST_A SITE_SOURCE=registry WFP_KV_ID=$PROD_K
ok "load-sample-store.sh SITE_SOURCE=registry with the production site map id: refused with exit 23" "$([ "$RC" = 23 ] && echo 1 || echo 0)"
plan ok held "$TEST_K"; RR=$FX hrun tests/fixtures/load-sample-store.sh somesite -- "${FXENV[@]}" ACCOUNT_ID=$TEST_A SITE_SOURCE=registry
ok "load-sample-store.sh SITE_SOURCE=registry with no WFP_KV_ID: refused with exit 23" "$([ "$RC" = 23 ] && echo 1 || echo 0)"
# live-update-roundtrip.sh: it writes the site map by key, so it checks the id it puts in the URL
lur() { OUT=$(cenv CLOUDFLARE_API_TOKEN=tok WFP_NAMESPACE=pfthrow-x WFP_SAAS_ZONE_ID=a1 PF_ZONE_DOMAIN=example.test BDOSQL_BUNDLE_DIR=/nonexistent A_BUNDLE_DIR=/nonexistent PF_HYPERDRIVE_ID=h1 "$@" bash "$ROOT/deploy/provision/tests/live-update-roundtrip.sh" 2>&1); RC=$?; }
plan ok held "$TEST_K"; lur CLOUDFLARE_ACCOUNT_ID=$PROD_A WFP_KV_ID=$TEST_K
ok "live-update-roundtrip.sh: the production account: refused (exit 2), nothing created" "$([ "$RC" = 2 ] && [ "$(has 'test account and a test site map only')" = 1 ] && echo 1 || echo 0)"
lur CLOUDFLARE_ACCOUNT_ID=$TEST_A WFP_KV_ID=$PROD_K
ok "live-update-roundtrip.sh: the production site map in WFP_KV_ID: refused (exit 2)" "$([ "$RC" = 2 ] && [ "$(has 'test account and a test site map only')" = 1 ] && echo 1 || echo 0)"
lur CLOUDFLARE_ACCOUNT_ID=$TEST_A WFP_KV_ID=$TEST_K
ok "live-update-roundtrip.sh: a test account and a test site map: the guard passes (it stops later on its own checks)" "$([ "$(has 'test account and a test site map only')" = 0 ] && echo 1 || echo 0)"

# MUTANTS: one defect put back in a copy of the guard (the edit must LOAD: the text must be there once), the matching check must go red.
mkdir -p "$T/m"; ln -s "$ROOT/deploy" "$T/m/deploy"; mkdir -p "$T/m/tests"
mutant() { # mutant <label> <old> <new>: sets GUARD to the mutated copy; returns 1 when the text is not there exactly once
  python3 -I - "$ROOT/tests/prod-guard.sh" "$T/m/tests/prod-guard.sh" "$2" "$3" <<'PY' || { echo "FAIL MUTANT $1: the text to mutate is not in the guard exactly once"; fails=$((fails + 1)); return 1; }
import sys
s = open(sys.argv[1]).read()
if s.count(sys.argv[3]) != 1:
    sys.exit(1)
open(sys.argv[2], "w").write(s.replace(sys.argv[3], sys.argv[4]))
PY
  GUARD=$T/m/tests/prod-guard.sh
}
mutant account 'fabcb25d*) return 0' '00000000*) return 0' && { plan ok held "$TEST_K"; guard -- ACCOUNT_ID=$PROD_A
  ok "MUTANT the production account constant removed: the guard lets the production account through, so check (a) goes red (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"; }
mutant sitemap '6b50a17e*) return 0' '00000000*) return 0' && { plan ok held "$PROD_K"; guard -- ACCOUNT_ID=$TEST_A
  ok "MUTANT the production site map constant removed: the guard lets the production site map through, so check (b) goes red (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"; }
mutant unreadable '[[ $k =~ ^[0-9a-f]{32}$ ]] || {' '[[ $k =~ ^[0-9a-f]{32}$ ]] || [ -z "$k" ] || {' && { plan ok held empty; guard -- ACCOUNT_ID=$TEST_A
  ok "MUTANT an empty site map id is accepted: the guard lets an unreadable id through, so check (c) goes red (rc $RC)" "$([ "$RC" = 0 ] && echo 1 || echo 0)"; }
mutant noeffective 'need_account > /dev/null || exit 1
    for v in ACCOUNT_ID CLOUDFLARE_ACCOUNT_ID TF_VAR_account_id; do' 'for v in ACCOUNT_ID; do' && { plan ok held "$TEST_K"; guard -- CLOUDFLARE_API_TOKEN=tok DERIVE_CF_API="http://127.0.0.1:$(cat "$T/aport")"
  ok "MUTANT the guard reads the inputs, not the effective account (no need_account): a token-derived production account is not seen, so the derived-account check goes red (rc $RC)" "$([ "$RC" = 0 ] || [ "$(has 'PRODUCTION account')" = 0 ] && echo 1 || echo 0)"; }
echo "$fails failing check(s)"
exit "$fails"
