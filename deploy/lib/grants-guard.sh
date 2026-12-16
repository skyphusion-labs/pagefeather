# shellcheck shell=bash
# The grants guard of the approach A product path (deploy.sh VARIANT=a), sprint az1212 (#2305; ernst threat model F9).
#
# site add --kind a (kind-a.sh) and the conformance box (box-job.sh) ran this guard since #1545. deploy.sh VARIANT=a did not: a
# MySQL user with rights on other databases, or (on Azure) with GRANT OPTION, reached the PHP of the site unchecked.
#
#   pf_grants_guard <origin> <token> <database>
#
# GET <origin>/_sqlimport?grants=1 answers, through the site's own Hyperdrive binding, the grants of the MySQL user the site
# connects as and its DATABASE(); deploy/wfp/grants_check.py judges them. HYPERDRIVE_PROVIDER=azure selects the strict mode
# (--azure: the privilege allowlist, no GRANT OPTION, no pattern in the schema name). FAIL CLOSED: any non-200, a timeout or
# a body that is not JSON is a refusal (return 1). Two cases are retried. 5xx and no answer (a cold boot): three tries.
# A 404 whose body is NOT the runtime's own 404 text (the edge has not routed the new or re-created script yet; seen on a
# workers.dev site, canary c15, mr1214): six tries. The runtime's own 404 ("/_sqlimport is for variant a only", a site with no
# MySQL handler) is a real answer and stays a final refusal on the first try. Tries are GRANTS_RETRY_S apart (default 10 s; a
# test seam). After the last try the guard refuses (fail closed) and logs the status, the try count and the first 120 bytes of
# the body. The token reaches the HTTP client through -K on stdin, never argv; the reply is a mode 600 file.
pf_grants_guard() {
  local origin=$1 token=$2 db=$3 f code try=0 rc=1 mode=()
  [ "${HYPERDRIVE_PROVIDER:-}" != azure ] || mode=(--azure)
  f=$(mktemp) || return 1; chmod 600 "$f"
  while :; do
    try=$((try + 1))
    code=$(printf 'header = "x-spike-token: %s"\n' "$token" | curl -q -s -K - -m 90 -A pf-deploy-grants/1 -o "$f" -w '%{http_code}' "$origin/_sqlimport?grants=1") || code=000
    case "$code" in
      5*|000) [ "$try" -lt 3 ] && { sleep "${GRANTS_RETRY_S:-10}"; continue; } ;;
      404) grep -qF '/_sqlimport is for variant a only' "$f" || { [ "$try" -lt 6 ] && { sleep "${GRANTS_RETRY_S:-10}"; continue; }; } ;;
    esac
    break
  done
  if [ "$code" != 200 ]; then
    echo "grants guard: GET /_sqlimport?grants=1 answered HTTP $code after $try tries (body: $(head -c 120 "$f" | tr -c "[:print:]" "?")); the grants could not be read, so the site is REFUSED (fail closed)" >&2
  else
    python3 -I "$ROOT/deploy/wfp/grants_check.py" "$db" ${mode[@]+"${mode[@]}"} < "$f" && rc=0
  fi
  rm -f "$f"
  return "$rc"
}
