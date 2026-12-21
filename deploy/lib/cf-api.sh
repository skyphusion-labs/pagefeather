# shellcheck shell=bash
# cf_curl: the one way a deploy shell script calls the Cloudflare API (#2078).
# Sourced, not run. The Python twin is deploy/lib/cf_retry.py and the Node twin is cfRetryFetch in
# deploy/provision/cf.mjs; all three follow the same rule and pass the same cases (deploy/lib/cf-retry-vectors.json).
#
# cf_curl [--cf-idempotent] <curl args...>
#   A drop-in for `curl -q <curl args...>` on a Cloudflare API URL. It adds the Authorization header itself, from
#   CLOUDFLARE_API_TOKEN (or CF_CURL_TOKEN when set), through curl config on stdin, never in a file or argv; do not pass -K for it.
#   Stdout, the -o file and the exit code are those of the LAST try, so a caller's own checks run unchanged.
#   A body on stdin (-d @-, --data-binary @-, -T -) is read once into a mode-600 file, so every try sends it.
#
# The rule:
#   - Retried, bounded (CF_RETRY_TRIES, 4 tries in all), with backoff (CF_RETRY_BASE_S, 2 s, doubled each time):
#       HTTP 5xx; Cloudflare error code 10002 in the answer (except 3xx); HTTP 429; a dropped connection; a timeout;
#       a connection that could not be made.
#   - HTTP 429 waits Retry-After seconds when the answer gives it, capped at CF_RETRY_AFTER_MAX_S (60).
#   - Never retried: any 3xx, any other 4xx, and any 2xx without 10002.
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
    { set +x; } 2>/dev/null
    set +e
    set +o pipefail  # preserve curl's status if it stops reading the config early
    umask 077
    w=$(mktemp -d "${TMPDIR:-/tmp}/pf-cfapi.XXXXXX") || exit 1
    # The path is written into the trap text now; the subshell's EXIT removes the response files and the stdin copy.
    trap "rm -rf $(printf '%q' "$w")" EXIT
    chmod 700 "$w" || exit 1
    # Temp-file hygiene under bash 3.2 (the shebang of deploy.sh on macOS): it runs no EXIT trap for a subshell that is
    # started from inside the caller's EXIT trap, nor after a signal. So the normal return below removes $w itself, and
    # HUP, INT, QUIT and TERM remove it and then die of the same signal (exit 128+signal only as a fall-back): bash stops
    # a script on Ctrl-C only when the child died OF SIGINT, so an `exit 130` would let `api DELETE ... || true` go on.
    # A signal the caller ignores on purpose stays ignored. Only an IGNORED signal is skipped: a subshell does not inherit
    # the caller's handlers, and under bash 3.2 `trap -p` in a $( ) prints the caller's handler anyway.
    me=$(exec sh -c 'echo $PPID')
    for sg in HUP:129 INT:130 QUIT:131 TERM:143; do
      case "$(trap -p "${sg%%:*}")" in "trap -- '' "*) continue ;; esac
      # shellcheck disable=SC2064 # the path, the pid and the exit code are fixed into the trap text now, on purpose
      trap "rm -rf $(printf '%q' "$w"); trap - ${sg%%:*}; kill -${sg%%:*} $me; exit ${sg##*:}" "${sg%%:*}"
    done
    # The knobs are digits only, else the default (ernst rt1209 #4: a non-number looped for ever, and bash arithmetic
    # runs a $( ) inside a variable). Tries are capped at 10.
    tries=${CF_RETRY_TRIES:-4}; base=${CF_RETRY_BASE_S:-2}; ramax=${CF_RETRY_AFTER_MAX_S:-60}
    case "$tries" in ''|*[!0-9]*) tries=4 ;; esac
    case "$base" in ''|*[!0-9]*) base=2 ;; esac
    case "$ramax" in ''|*[!0-9]*) ramax=60 ;; esac
    tries=$((10#$tries)); base=$((10#$base)); ramax=$((10#$ramax))
    [ "$tries" -ge 1 ] || tries=1; [ "$tries" -le 10 ] || tries=10
    refuse() { echo "cf_curl: refused: $1 (deploy/lib/cf-api.sh, #2078)" >&2; exit 2; }
    token=${CF_CURL_TOKEN:-${CLOUDFLARE_API_TOKEN:-}}
    [[ "$token" =~ ^[A-Za-z0-9._-]+$ ]] || refuse "malformed Cloudflare API token"
    out=""; method=""; url=""; data=""; head=0; stdin=0; args=()
    while [ $# -gt 0 ]; do
      a=$1; shift
      # Fail closed on a form the parser cannot read (ernst rt1209 #1, #2): a clustered or attached short option that
      # carries the method, a body, the output or a config, e.g. -sX POST, -XPOST, -d@-, -sfo.
      case "$a" in
        --*) ;;
        -?) ;;
        -*[XdTFoKDHu]*) refuse "the clustered or attached option $a; give -X, -d, -T, -F, -o, -K, -D, -H and -u on their own" ;;
      esac
      case "$a" in
        -K|--config|-D|--dump-header|-u|--user|--oauth2-bearer) refuse "$a: cf_curl sends the token itself and reads the headers itself" ;;
        -H|--header)
          case "$(printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]')" in
            authorization:*) refuse "an Authorization header: cf_curl adds it, through stdin, never on argv" ;;
          esac
          args+=("$a" "${1:-}"); shift; continue ;;
        -o|--output) out=${1:-}; shift; continue ;;
        -X|--request) method=${1:-}; args+=("$a" "${1:-}"); shift; continue ;;
        -I|--head) head=1 ;;
        -T|--upload-file)
          v=${1:-}; shift; data=PUT
          case "$v" in -|/dev/stdin|/dev/fd/*) [ "$stdin" = 0 ] || refuse "a second body on stdin"; stdin=1; cat > "$w/stdin"; v=$w/stdin ;; esac
          args+=("$a" "$v"); continue ;;
        -d|--data|--data-binary|--data-raw|--data-ascii|--data-urlencode|-F|--form|--form-string|--json)
          v=${1:-}; shift; [ -n "$data" ] || data=POST
          case "$v" in
            @-) [ "$stdin" = 0 ] || refuse "a second body on stdin"; stdin=1; cat > "$w/stdin"; v=@$w/stdin ;;
            *@-*|*@/dev/stdin*|*@/dev/fd/*|*'<-'*|*'</dev/stdin'*) refuse "a body read from stdin in a form cf_curl does not buffer ($a); use -d @- or --data-binary @-" ;;
          esac
          args+=("$a" "$v"); continue ;;
        http://*|https://*)
          # One URL only: curl calls every URL on its line, and the host check below reads the first (ernst rt1209-b #1).
          [ -z "$url" ] || refuse "a second URL ($a); one cf_curl call is one Cloudflare API call"
          url=$a ;;
      esac
      args+=("$a")
    done
    # The token goes only to the Cloudflare API (ernst rt1209 #3): a site call routed onto cf_curl by mistake would send
    # it to a tenant site. A loopback host is allowed for the test stand-ins.
    # The host ends at / ? or # (curl reads "https://evil#@api.cloudflare.com/" as the host evil); a backslash is refused.
    case "$url" in *\\*) refuse "a backslash in the URL" ;; esac
    host=${url#*://}; host=${host%%/*}; host=${host%%\?*}; host=${host%%#*}; host=${host##*@}
    case "$host" in
      api.cloudflare.com|api.cloudflare.com:443|127.0.0.1|127.0.0.1:*|localhost|localhost:*|'[::1]'|'[::1]:'*) ;;
      *) refuse "the host ${host:-(none)} is not api.cloudflare.com; cf_curl sends the account token, so it calls only the Cloudflare API" ;;
    esac
    if [ -z "$method" ]; then
      if [ -n "$data" ]; then method=$data; elif [ "$head" = 1 ]; then method=HEAD; else method=GET; fi
    fi
    method=$(printf '%s' "$method" | tr '[:lower:]' '[:upper:]')
    case "$method" in GET|HEAD|PUT|DELETE|OPTIONS) idem=1 ;; esac
    path=$(cf_api_path "$url")
    auth_config() {
      printf 'header = "Authorization: Bearer %s"\n' "$token"
    }
    try=1
    while :; do
      : > "$w/h"; : > "$w/out"; rm -f "$w/body"
      rc=0
      if [ -n "$out" ]; then
        auth_config | curl -q -K - -D "$w/h" -o "$w/body" ${args[@]+"${args[@]}"} > "$w/out" || rc=$?
      else
        auth_config | curl -q -K - -D "$w/h" ${args[@]+"${args[@]}"} > "$w/out" || rc=$?
      fi
      code=$(tr -d '\r' < "$w/h" | sed -n 's#^HTTP/[0-9.]* \([0-9][0-9][0-9]\).*#\1#p' | tail -1)
      [ -n "$code" ] || code=000
      why=""; any=0
      case "$rc" in
        6|7|35) why="no connection (exit $rc from the transfer)"; any=1 ;;
        28) why="a timeout (exit 28 from the transfer)" ;;
        16|18|52|55|56|92) why="a dropped connection (exit $rc from the transfer)" ;;
      esac
      if [ -z "$why" ]; then
        case "$code" in 3??) break ;; esac # Never retry a redirect, even with code 10002.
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
    rm -rf "$w"
    exit "$rc"
  )
}
