# shellcheck shell=bash
# The grants guard of the approach A product path (deploy.sh VARIANT=a), sprint az1212 (#2305; ernst threat model F9).
#
# site add --kind a (kind-a.sh) and the conformance box (box-job.sh) ran this guard since #1545. deploy.sh VARIANT=a did not: a
# MySQL user with rights on other databases, or (on Azure) with GRANT OPTION, reached the PHP of the site unchecked.
#
#   pf_grants_guard <origin> <token> <database>
#
# pf_grants_retry is the ONE retry rule (#2748): kind-a.sh (kind_a_grants_check) asks it too.
#
# GET <origin>/_sqlimport?grants=1 answers, through the site's own Hyperdrive binding, the grants of the MySQL user the site
# connects as and its DATABASE(); deploy/wfp/grants_check.py judges them. HYPERDRIVE_PROVIDER=azure selects the strict mode
# (--azure: the privilege allowlist, no GRANT OPTION, no pattern in the schema name). FAIL CLOSED: any non-200, a timeout or
# a body that is not JSON is a refusal (return 1). What is asked again is pf_grants_retry, below. After the last try the guard
# refuses (fail closed) and logs the status, the try count and the first 120 bytes of the body. The token reaches the HTTP client
# through -K on stdin, never argv; the reply is a mode 600 file.

# pf_grants_retry <status> <tries made> <reply body file>: 0 = wait GRANTS_RETRY_S (default 10 s; a test seam) and ask again;
# non-zero = that answer is final. It decides only whether to ask again: it never turns an answer into a pass.
#   5xx and no answer (000, a cold boot): three tries.
#   404 whose body is NOT the runtime's own 404 text: ten tries, 90 s of waits. This is a new or re-created script that the
#     edge has not routed yet (seen on a workers.dev site, canary c15, mr1214), or the dispatcher's no-site / not-deployed
#     (site add --kind a, #2748). A site map (KV) write can take 60 s or more to reach every location, so six tries (50 s)
#     are not enough. 90 s is the bound check.py probe_get already uses; site.sh has waited for the site before this.
#   The runtime's own 404 ("/_sqlimport is for variant a only", a site with no MySQL handler) is a real answer: final at once.
#   Any other status: final at once.
pf_grants_retry() {
  case $1 in
    5*|000) [ "$2" -lt 3 ] ;;
    404) ! grep -qF '/_sqlimport is for variant a only' "$3" && [ "$2" -lt 10 ] ;;
    *) return 1 ;;
  esac
}
pf_grants_guard() {
  local origin=$1 token=$2 db=$3 f code try=0 rc=1 mode=()
  [ "${HYPERDRIVE_PROVIDER:-}" != azure ] || mode=(--azure)
  f=$(mktemp) || return 1; chmod 600 "$f"
  while :; do
    try=$((try + 1))
    code=$(printf 'header = "x-spike-token: %s"\n' "$token" | curl -q -s -K - -m 90 -A pf-deploy-grants/1 -o "$f" -w '%{http_code}' "$origin/_sqlimport?grants=1") || code=000
    pf_grants_retry "$code" "$try" "$f" || break
    sleep "${GRANTS_RETRY_S:-10}"
  done
  if [ "$code" != 200 ]; then
    echo "grants guard: GET /_sqlimport?grants=1 answered HTTP $code after $try tries (body: $(head -c 120 "$f" | LC_ALL=C tr -c "[:print:]" "?")); the grants could not be read, so the site is REFUSED (fail closed)" >&2
  else
    python3 -I "$ROOT/deploy/wfp/grants_check.py" "$db" ${mode[@]+"${mode[@]}"} < "$f" && rc=0
  fi
  rm -f "$f"
  return "$rc"
}
