#!/bin/bash
# #2233: each child process of deploy.sh gets only the secrets it needs. The real deploy.sh runs with stubs that record
# their own environment: npm, prepare.sh, build.sh and opcache.sh (the build steps), and terraform. The caller's shell
# holds a sentinel for every secret, as an operator's does. A build step that sees one fails.
#   deploy/tests/child-env-test.sh
# No Cloudflare, no network: terraform and every other step are stubs, and the run stops when opcache.sh stub exits 1.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/child-env.XXXXXX")
NAME=pf2233-childenv
SITES="$ROOT/deploy/terraform/sites"
clean_sites() { rm -f "$SITES/$NAME".*; }
clean_sites
trap 'clean_sites; rm -rf "${T:?}"' EXIT
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
SECRET_NAMES="CLOUDFLARE_API_TOKEN CLOUDFLARE_API_KEY CF_CURL_TOKEN TF_VAR_mysql_password TF_VAR_mysql_access_client_id TF_VAR_mysql_access_client_secret MYSQL_PASSWORD MYSQL_ACCESS_CLIENT_ID MYSQL_ACCESS_CLIENT_SECRET VULTR_API_KEY PLANETSCALE_SERVICE_TOKEN PLANETSCALE_SERVICE_TOKEN_ID AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN"
# terraform init is the one step that needs the AWS_ names (the R2 state backend); it gets every other name of SECRET_NAMES removed.
INIT_KEEP="AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN"

mkdir -p "$T/bin" "$T/app/build" "$T/rec"
# recorder <path>: a script that writes its environment (and its name) to $T/rec/<name>.<n>, then does <rest>.
recorder() { # recorder <path> <name> <exit code>
  printf '#!/bin/sh\nn=$(ls "%s" | wc -l | tr -d " ")\nenv > "%s/%s.$n"\nexit %s\n' "$T/rec" "$T/rec" "$2" "$3" > "$1"; chmod +x "$1"
}
recorder "$T/bin/npm" npm 0
recorder "$T/app/prepare.sh" prepare 0
recorder "$T/app/build.sh" build 0
recorder "$T/app/opcache.sh" opcache 1   # exits 1: deploy.sh stops right after the build, before any step that is not a stub
# terraform: records its environment; a redeploy (the state has a resource); outputs and applies succeed.
cat > "$T/bin/terraform" <<STUB
#!/bin/sh
n=\$(ls "$T/rec" | wc -l | tr -d " ")
if [ "\$1" = init ]; then env > "$T/rec/tfinit.\$n"; else env > "$T/rec/terraform.\$n"; fi
cmd=\$1
shift
case "\$cmd" in
  workspace) [ "\$1" = list ] && printf '%s\n' '* default' '  $NAME'; exit 0 ;;
  state) echo cloudflare_d1_database.this; exit 0 ;;
  output) for a in "\$@"; do n2=\$a; done; [ "\$n2" = deploy_inputs ] && { echo 'Error: Output "deploy_inputs" not found' >&2; exit 1; }; echo stub; exit 0 ;;
  plan) for a in "\$@"; do case "\$a" in -out=*) printf '%s\n' '{"resource_changes":[]}' > "\${a#-out=}" ;; esac; done; exit 0 ;;
  show) file=; for a in "\$@"; do file=\$a; done; cat "\$file"; exit 0 ;;
esac
exit 0
STUB
chmod +x "$T/bin/terraform"
# dirname is the first external command in each door. Record the names only.
mkdir "$T/earlybin"
real_dirname=$(command -v dirname)
cat > "$T/earlybin/dirname" <<'STUB'
#!/bin/bash
for name in PLANETSCALE_SERVICE_TOKEN PLANETSCALE_SERVICE_TOKEN_ID; do
  if printenv "$name" >/dev/null; then printf '%s\n' "$name" >> "$FIRST_CHILD"; fi
done
echo called >> "$FIRST_CHILD"
exec "$REAL_DIRNAME" "$@"
STUB
chmod +x "$T/earlybin/dirname"
mkdir -p "$T/wr-root/tools/node_modules/.bin"
cp "$ROOT/deploy/wr" "$T/wr-root/wr"
printf '#!/bin/sh\nexit 0\n' > "$T/wr-root/tools/node_modules/.bin/wrangler"
chmod +x "$T/wr-root/tools/node_modules/.bin/wrangler"
for door in deploy destroy import install wr; do
  case "$door" in
    wr) script="$T/wr-root/wr" ;;
    *) script="$ROOT/deploy/$door.sh" ;;
  esac
  env -i PATH="$T/earlybin:$PATH" FIRST_CHILD="$T/first-$door" REAL_DIRNAME="$real_dirname" \
    PLANETSCALE_SERVICE_TOKEN=fixture PLANETSCALE_SERVICE_TOKEN_ID=fixture bash "$script" >/dev/null 2>&1
  ok "$door starts its first child without PlanetScale credentials" \
    "$([ "$(cat "$T/first-$door")" = called ] && echo 1 || echo 0)"
done
# Any other tool the run reaches is a step the test did not mean to run.
for c in node npx curl docker wrangler; do
  printf '#!/bin/sh\necho "STUB %s called: the deploy went past the stubbed steps" >&2\nexit 97\n' "$c" > "$T/bin/$c"; chmod +x "$T/bin/$c"
done
cat > "$T/bash-env.sh" <<EOF2
cd() {
  if [ "\${1:-}" = "$ROOT/runtime" ]; then builtin cd "$T/app"; else builtin cd "\$@"; fi
}
EOF2

set +e
env -i PATH="$T/bin:$PATH" HOME="${HOME:-/tmp}" TMPDIR="${TMPDIR:-/tmp}" BASH_ENV="$T/bash-env.sh" \
  PHP_ENGINE=npm NAME="$NAME" ACCOUNT_ID=0123456789abcdef0123456789abcdef VARIANT=b-do LOCATION=enam MEDIA=0 WOO_ACTIVE=0 \
  CLOUDFLARE_API_TOKEN=sentinel-cf-token CLOUDFLARE_API_KEY=sentinel-cf-key CF_CURL_TOKEN=sentinel-cf-curl \
  TF_VAR_mysql_password=sentinel-tfvar-pw TF_VAR_mysql_access_client_id=sentinel-tfvar-id TF_VAR_mysql_access_client_secret=sentinel-tfvar-secret \
  MYSQL_PASSWORD=sentinel-mysql-pw MYSQL_ACCESS_CLIENT_ID=sentinel-acc-id MYSQL_ACCESS_CLIENT_SECRET=sentinel-acc-secret \
  VULTR_API_KEY=sentinel-vultr PLANETSCALE_SERVICE_TOKEN=sentinel-ps-token PLANETSCALE_SERVICE_TOKEN_ID=sentinel-ps-id \
  AWS_ACCESS_KEY_ID=sentinel-aws-id AWS_SECRET_ACCESS_KEY=sentinel-aws-secret AWS_SESSION_TOKEN=sentinel-aws-session \
  bash "$ROOT/deploy/deploy.sh" > "$T/out" 2>&1
rc=$?

latest_tf() { local d=$T/rec n; n=$(ls "$d" | sed -n "s/^terraform\.//p" | sort -n | tail -1); echo "$d/terraform.$n"; }
has() { ls "$T/rec" | grep -q "^$1\."; }
for step in npm prepare build opcache; do
  ok "the $step step ran" "$(has $step && echo 1 || echo 0)"
done
leak=""
for f in "$T"/rec/npm.* "$T"/rec/prepare.* "$T"/rec/build.* "$T"/rec/opcache.*; do
  [ -e "$f" ] || continue
  for n in $SECRET_NAMES; do grep -q "^$n=" "$f" && leak="$leak $(basename "$f"):$n"; done
  grep -q 'sentinel-' "$f" && leak="$leak $(basename "$f"):a-sentinel-value"
done
ok "no build step sees any secret name or value (leaks:${leak:- none})" "$([ -z "$leak" ] && echo 1 || echo 0)"
ok "the build steps keep PATH (a stripped env is not an empty one)" "$(grep -q '^PATH=' "$(ls "$T"/rec/build.* | head -1)" && echo 1 || echo 0)"
tfs=$(ls "$T"/rec/terraform.* 2>/dev/null | wc -l | tr -d ' ')
ok "terraform ran ($tfs calls)" "$([ "$tfs" -gt 0 ] && echo 1 || echo 0)"
tfbad=0
for f in "$T"/rec/terraform.*; do
  grep -q '^CLOUDFLARE_API_TOKEN=sentinel-cf-token$' "$f" && grep -q '^TF_VAR_mysql_password=sentinel-tfvar-pw$' "$f" \
    && grep -q '^TF_VAR_mysql_access_client_secret=sentinel-tfvar-secret$' "$f" || tfbad=$((tfbad + 1))
done
ok "every terraform call still gets the Cloudflare token and the TF_VAR_ secrets (bad: $tfbad)" "$([ "$tfbad" = 0 ] && echo 1 || echo 0)"
# F2: terraform init gets none of the secret names except the AWS_ names (R2 backend), which it must keep.
ninit=$(ls "$T"/rec/tfinit.* 2>/dev/null | wc -l | tr -d ' ')
ok "terraform init ran ($ninit calls)" "$([ "$ninit" -gt 0 ] && echo 1 || echo 0)"
initleak=""; initmiss=""
for f in "$T"/rec/tfinit.*; do
  [ -e "$f" ] || continue
  for n in $SECRET_NAMES; do
    case " $INIT_KEEP " in *" $n "*) grep -q "^$n=sentinel-" "$f" || initmiss="$initmiss $n" ;; *) grep -q "^$n=" "$f" && initleak="$initleak $n" ;; esac
  done
done
ok "terraform init sees none of the secret names but the AWS_ ones (leaks:${initleak:- none})" "$([ "$ninit" -gt 0 ] && [ -z "$initleak" ] && echo 1 || echo 0)"
ok "terraform init keeps the AWS_ names for the R2 backend (missing:${initmiss:- none})" "$([ "$ninit" -gt 0 ] && [ -z "$initmiss" ] && echo 1 || echo 0)"
ok "deploy.sh reached the build and stopped at the opcache stub (rc $rc)" "$([ "$rc" = 1 ] && grep -q 'opcache.sh failed' "$T/out" && echo 1 || echo 0)"

# The terraform function and nosecrets, apart from deploy.sh: terraform gets the TF_VAR_ values, no other child does,
# and a TF_VAR_ the operator exported is not exported any more.
out=$(env -i PATH="$T/bin:$PATH" HOME="${HOME:-/tmp}" TF_VAR_mysql_password=pw1 TF_VAR_mysql_access_client_id=id1 \
  bash -c '. "$1/deploy/lib/child-env.sh"; child_env_init
    TF_VAR_mysql_access_client_secret=sec1
    echo "other-child: $(env | grep -c "^TF_VAR_")"
    echo "own-shell: ${TF_VAR_mysql_password}"
    terraform workspace list >/dev/null
    echo "nosecrets-function: $(nosecrets bash -c "env | grep -c ^TF_VAR_")"' _ "$ROOT" 2>&1)
last=$(latest_tf)
ok "a TF_VAR_ secret is in no other child's environment, and the shell still holds its value" "$(grep -q '^other-child: 0$' <<<"$out" && grep -q '^own-shell: pw1$' <<<"$out" && echo 1 || echo 0)"
ok "terraform gets all three TF_VAR_ values (set by the operator or by deploy.sh)" "$(grep -q '^TF_VAR_mysql_password=pw1$' "$last" && grep -q '^TF_VAR_mysql_access_client_id=id1$' "$last" && grep -q '^TF_VAR_mysql_access_client_secret=sec1$' "$last" && echo 1 || echo 0)"
ok "a TF_VAR_ that is not set is not passed" "$(env -i PATH="$T/bin:$PATH" HOME="${HOME:-/tmp}" bash -c '. "$1/deploy/lib/child-env.sh"; child_env_init; terraform workspace list >/dev/null' _ "$ROOT"; l=$(latest_tf); ! grep -q '^TF_VAR_' "$l" && echo 1 || echo 0)"
ok "deploy.sh exports no TF_VAR_ secret" "$(! grep -nE '^[[:space:]]*export[[:space:]]+TF_VAR_mysql' "$ROOT/deploy/deploy.sh" >/dev/null && echo 1 || echo 0)"

# F3: the terraform function starts no `env` program (a value on an argument list is readable with ps). A stub env on PATH
# records its arguments; Terraform still gets the three values.
mkdir -p "$T/envbin"
printf '#!/bin/sh\nfor a in "$@"; do printf "%%s\\n" "$a"; done >> "%s/env-args"\nexec /usr/bin/env "$@"\n' "$T" > "$T/envbin/env"; chmod +x "$T/envbin/env"
: > "$T/env-args"
env -i PATH="$T/envbin:$T/bin:$PATH" HOME="${HOME:-/tmp}" TF_VAR_mysql_password=pw3 TF_VAR_mysql_access_client_id=id3 TF_VAR_mysql_access_client_secret=sec3 \
  bash -c '. "$1/deploy/lib/child-env.sh"; child_env_init; terraform workspace list >/dev/null' _ "$ROOT"
l=$(latest_tf)
ok "the terraform function puts no TF_VAR_ value on any program's argument list" "$(! grep -q 'TF_VAR_\|pw3\|sec3' "$T/env-args" && echo 1 || echo 0)"
ok "terraform still gets all three values through the function" "$(grep -q '^TF_VAR_mysql_password=pw3$' "$l" && grep -q '^TF_VAR_mysql_access_client_secret=sec3$' "$l" && echo 1 || echo 0)"

# Note 1: MYSQL_* an operator exported are unexported by child_env_init, the values stay as shell variables.
out=$(env -i PATH="$PATH" HOME="${HOME:-/tmp}" MYSQL_PASSWORD=mp MYSQL_ACCESS_CLIENT_ID=mi MYSQL_ACCESS_CLIENT_SECRET=ms \
  bash -c '. "$1/deploy/lib/child-env.sh"; child_env_init; echo "child: $(env | grep -c "^MYSQL_")"; echo "own: $MYSQL_PASSWORD $MYSQL_ACCESS_CLIENT_ID $MYSQL_ACCESS_CLIENT_SECRET"' _ "$ROOT" 2>&1)
ok "child_env_init unexports MYSQL_* (no child sees them) and the shell keeps the values" "$(grep -q '^child: 0$' <<<"$out" && grep -q '^own: mp mi ms$' <<<"$out" && echo 1 || echo 0)"

# nosecrets runs a shell FUNCTION too (opcache, a_build_primed and remote_pack_build are functions), and the caller's shell keeps the token.
out=$(env -i PATH="$PATH" HOME="${HOME:-/tmp}" CLOUDFLARE_API_TOKEN=tok MYSQL_PASSWORD=pw bash -c '. "$1/deploy/lib/child-env.sh"
  fn() { env | grep -c "^CLOUDFLARE_API_TOKEN=\\|^MYSQL_PASSWORD="; }
  echo "function-in-nosecrets: $(nosecrets fn)"; echo "after: ${CLOUDFLARE_API_TOKEN}"
  nosecrets false; echo "status-kept: $?"' _ "$ROOT" 2>&1)
ok "nosecrets runs a function with no secret, keeps its exit status, and leaves the caller's token alone" "$(grep -q '^function-in-nosecrets: 0$' <<<"$out" && grep -q '^after: tok$' <<<"$out" && grep -q '^status-kept: 1$' <<<"$out" && echo 1 || echo 0)"
# Every build call site of deploy.sh goes through nosecrets (the variant a and b-dosql steps are not run here: they need a stub API and a MySQL).
sites=0; unwrapped=""
code=$(grep -vE '^[[:space:]]*#' "$ROOT/deploy/deploy.sh")
for tok in './prepare.sh' './build.sh' 'npm ci' 'opcache' 'remote_pack_build "' 'a_build_primed ||'; do
  if [ "$tok" = opcache ]; then total=$(grep -cE '(^|[ ])opcache( |$)' <<<"$code"); else total=$(grep -cF -- "$tok" <<<"$code"); fi
  wrapped=$(grep -cF -- "nosecrets $tok" <<<"$code")
  sites=$((sites + total)); [ "$total" = "$wrapped" ] && [ "$total" -ge 1 ] || unwrapped="$unwrapped [$tok: $wrapped of $total]"
done
ok "all $sites build call sites in deploy.sh go through nosecrets (not wrapped:${unwrapped:- none})" "$([ "$sites" = 8 ] && [ -z "$unwrapped" ] && echo 1 || echo 0)"

# #2251 item 1: every function of child-env.sh has a caller outside it. A helper nobody calls (nosecrets_init was one) is
# a comment that says "tf_init calls it" and nothing does.
orphans=""
for fn in $(sed -nE 's/^([a-z_]+)\(\) *[({].*/\1/p' "$ROOT/deploy/lib/child-env.sh"); do
  grep -rqE "(^|[^A-Za-z0-9_])$fn([^A-Za-z0-9_]|$)" "$ROOT/deploy" --include='*.sh' --exclude=child-env.sh --exclude=child-env-test.sh \
    || orphans="$orphans $fn"
done
ok "every function of child-env.sh has a caller (without:${orphans:- none})" "$([ -z "$orphans" ] && echo 1 || echo 0)"

# #2251 item 2: import.sh runs terraform init with the same name list as deploy.sh. The real import.sh runs with a terraform
# stub that records the environment of init and then fails `output`, so import stops right after init (no network).
rm -rf "$T/rec2"; mkdir -p "$T/rec2" "$T/ibin"
cat > "$T/ibin/terraform" <<STUB
#!/bin/sh
[ "\$1" = init ] && env > "$T/rec2/tfinit"
[ "\$1" = output ] && exit 1
exit 0
STUB
printf '#!/bin/sh\necho pdo_sqlite\n' > "$T/ibin/php"
chmod +x "$T/ibin/terraform" "$T/ibin/php"
echo 'CREATE TABLE wp_options (a int);' > "$T/dump.sql"
env -i PATH="$T/ibin:$PATH" HOME="${HOME:-/tmp}" TMPDIR="${TMPDIR:-/tmp}" NAME=pf2251-import URL=https://x.example DUMP="$T/dump.sql" \
  CLOUDFLARE_API_TOKEN=sentinel-cf-token CLOUDFLARE_API_KEY=sentinel-cf-key CF_CURL_TOKEN=sentinel-cf-curl \
  TF_VAR_mysql_password=sentinel-tfvar-pw MYSQL_PASSWORD=sentinel-mysql-pw VULTR_API_KEY=sentinel-vultr \
  AWS_ACCESS_KEY_ID=sentinel-aws-id AWS_SECRET_ACCESS_KEY=sentinel-aws-secret \
  bash "$ROOT/deploy/import.sh" > "$T/import.out" 2>&1
ok "import.sh ran terraform init" "$([ -s "$T/rec2/tfinit" ] && echo 1 || echo 0)"
iileak=""
for n in $SECRET_NAMES; do
  case " $INIT_KEEP " in *" $n "*) ;; *) grep -q "^$n=" "$T/rec2/tfinit" 2>/dev/null && iileak="$iileak $n" ;; esac
done
ok "import.sh's terraform init sees none of the secret names but the AWS_ ones (leaks:${iileak:- none})" "$([ -s "$T/rec2/tfinit" ] && [ -z "$iileak" ] && echo 1 || echo 0)"
ok "import.sh's terraform init keeps the AWS_ names for the R2 backend" "$(grep -q '^AWS_ACCESS_KEY_ID=sentinel-aws-id$' "$T/rec2/tfinit" 2>/dev/null && grep -q '^AWS_SECRET_ACCESS_KEY=sentinel-aws-secret$' "$T/rec2/tfinit" && echo 1 || echo 0)"

[ "$fails" = 0 ] && echo "child-env: all checks pass" || echo "child-env: $fails failing check(s)"
exit $((fails > 0))
