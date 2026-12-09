# shellcheck shell=bash
# cf_curl: the one way a deploy shell script calls the Cloudflare API (#2078).
# Sourced, not run. The Python twin is deploy/lib/cf_retry.py and the Node twin is cfRetryFetch in
# deploy/provision/cf.mjs; all three follow the same rule and pass the same cases (deploy/lib/cf-retry-vectors.json).
#
# cf_curl [--cf-idempotent] <curl args...>
#   A drop-in for `curl -q <curl args...>` on a Cloudflare API URL. It adds the Authorization header itself, from
#   CLOUDFLARE_API_TOKEN (or CF_CURL_TOKEN when set), in a mode-600 config file, never in argv; do not pass -K for it.
#   Stdout, the -o file and the exit code are those of the LAST try, so a caller's own checks run unchanged.
#   A body on stdin (-d @-, --data-binary @-, -T -) is read once into a mode-600 file, so every try sends it.
#
# The rule:
#   - Retried, bounded (CF_RETRY_TRIES, 4 tries in all), with backoff (CF_RETRY_BASE_S, 2 s, doubled each time):
#       HTTP 5xx; Cloudflare error code 10002 in the answer (any HTTP status); HTTP 429; a dropped connection; a timeout;
#       a connection that could not be made.
#   - HTTP 429 waits Retry-After seconds when the answer gives it, capped at CF_RETRY_AFTER_MAX_S (60).
#   - Never retried: any other 4xx, and any 2xx or 3xx without 10002.
#   - A call that may have changed something is retried only when it is idempotent. GET, HEAD, PUT, DELETE and OPTIONS
#     are; POST and PATCH are not, unless the caller says so with --cf-idempotent (a PATCH that sets the same values, a
#     POST that is read back). A non-idempotent call is still retried on 429 and on a connection that was never made,
#     because Cloudflare did not act on it.
#   - Each retry prints one line on stderr: the method, the path (the account id masked, no query string), the code,
#     and the try number. The token is never printed.
#   - When the tries run out, the last answer is returned as it is, and the caller's failure path runs.

# The wait between tries. A test redefines it after it sources this file.
cf_retry_sleep() { sleep "$1"; }

# The path a retry line prints: no scheme, host, /client/v4 or query string; the account id masked.
cf_api_path() {
  local u=$1
  case "$u" in *://*) u=${u#*://}; case "$u" in */*) u=/${u#*/} ;; *) u=/ ;; esac ;; esac
  u=${u%%\?*}
  u=${u#/client/v4}
  printf '%s' "$u" | sed -E 's#/accounts/[^/]+#/accounts/<acct>#'
}

cf_curl() {
  local idem=0
  if [ "${1:-}" = --cf-idempotent ]; then idem=1; shift; fi
  (
    set +e
    w=$(mktemp -d "${TMPDIR:-/tmp}/pf-cfapi.XXXXXX") || exit 1
    # The path is written into the trap text now; the subshell's EXIT removes the token file, the body and the stdin copy.
    trap "rm -rf $(printf '%q' "$w")" EXIT
    chmod 700 "$w" || exit 1
    tries=${CF_RETRY_TRIES:-4}; base=${CF_RETRY_BASE_S:-2}; ramax=${CF_RETRY_AFTER_MAX_S:-60}
    out=""; method=""; url=""; data=""; head=0; args=()
    while [ $# -gt 0 ]; do
      a=$1; shift
      case "$a" in
        -o|--output) out=${1:-}; shift; continue ;;
        -X|--request) method=${1:-}; args+=("$a" "${1:-}"); shift; continue ;;
        -I|--head) head=1 ;;
        -T|--upload-file)
          v=${1:-}; shift; data=PUT
          if [ "$v" = - ]; then cat > "$w/stdin"; v=$w/stdin; fi
          args+=("$a" "$v"); continue ;;
        -d|--data|--data-binary|--data-raw|--data-ascii|--data-urlencode|-F|--form|--json)
          v=${1:-}; shift; [ -n "$data" ] || data=POST
          if [ "$v" = @- ]; then cat > "$w/stdin"; v=@$w/stdin; fi
          args+=("$a" "$v"); continue ;;
        http://*|https://*) [ -n "$url" ] || url=$a ;;
      esac
      args+=("$a")
    done
    if [ -z "$method" ]; then
      if [ -n "$data" ]; then method=$data; elif [ "$head" = 1 ]; then method=HEAD; else method=GET; fi
    fi
    method=$(printf '%s' "$method" | tr '[:lower:]' '[:upper:]')
    case "$method" in GET|HEAD|PUT|DELETE|OPTIONS) idem=1 ;; esac
    path=$(cf_api_path "$url")
    umask 077
    printf 'header = "Authorization: Bearer %s"\n' "${CF_CURL_TOKEN:-${CLOUDFLARE_API_TOKEN:-}}" > "$w/cfg" || exit 1
    try=1
    while :; do
      : > "$w/h"; : > "$w/out"; rm -f "$w/body"
      rc=0
      if [ -n "$out" ]; then
        curl -q -K "$w/cfg" -D "$w/h" -o "$w/body" ${args[@]+"${args[@]}"} > "$w/out" || rc=$?
      else
        curl -q -K "$w/cfg" -D "$w/h" ${args[@]+"${args[@]}"} > "$w/out" || rc=$?
      fi
      code=$(tr -d '\r' < "$w/h" | sed -n 's#^HTTP/[0-9.]* \([0-9][0-9][0-9]\).*#\1#p' | tail -1)
      [ -n "$code" ] || code=000
      why=""; any=0
      case "$rc" in
        6|7|35) why="no connection (curl exit $rc)"; any=1 ;;
        28) why="a timeout (curl exit 28)" ;;
        16|18|52|55|56|92) why="a dropped connection (curl exit $rc)" ;;
      esac
      if [ -z "$why" ]; then
        if [ "$code" = 429 ]; then
          why="HTTP 429"; any=1
        elif grep -Eqs '"code"[[:space:]]*:[[:space:]]*10002([^0-9]|$)' "$w/out" "$w/body"; then
          why="HTTP $code (Cloudflare code 10002)"
        else
          case "$code" in 5??) why="HTTP $code" ;; esac
        fi
      fi
      [ -n "$why" ] || break
      if [ "$any" = 0 ] && [ "$idem" = 0 ]; then
        echo "cf api: $method $path answered $why on try $try; not retried ($method is not idempotent here)" >&2
        break
      fi
      if [ "$try" -ge "$tries" ]; then
        echo "cf api: $method $path answered $why on try $try of $tries; no tries left" >&2
        break
      fi
      wait=$((base * (1 << (try - 1))))
      if [ "$code" = 429 ]; then
        ra=$(tr -d '\r' < "$w/h" | sed -n 's/^[Rr][Ee][Tt][Rr][Yy]-[Aa][Ff][Tt][Ee][Rr]:[[:space:]]*\([0-9][0-9]*\)[[:space:]]*$/\1/p' | tail -1)
        if [ -n "$ra" ]; then wait=$ra; [ "$wait" -le "$ramax" ] || wait=$ramax; fi
      fi
      echo "cf api: $method $path answered $why on try $try of $tries; retrying in $wait s" >&2
      cf_retry_sleep "$wait"
      try=$((try + 1))
    done
    cat "$w/out"
    if [ -n "$out" ] && [ "$out" != /dev/null ]; then
      if [ "$out" = - ]; then cat "$w/body" 2>/dev/null; else cat "$w/body" > "$out" 2>/dev/null || : > "$out"; fi
    fi
    exit "$rc"
  )
}
