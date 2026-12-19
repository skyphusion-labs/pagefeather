# shellcheck shell=bash
# A bounded retry for `git clone` of a repository on github.com (#3084). Sourced, or run:
#   . runtime/git-clone-retry.sh; git_clone_retry <url> <dest dir>
#   bash runtime/git-clone-retry.sh <url> <dest dir>
# Why: one dropped connection to github.com ("Connection timed out after 300003 milliseconds") used to fail a CI job, and the merge
# queue then dropped the pull request. Each try clones into a FRESH directory beside <dest>, so a try that died half way leaves
# nothing behind; only a finished clone is moved to <dest> (the move is checked). A clone that failed is removed.
# Bounds (a value that is not a plain integer in its range is REFUSED, exit 2, never obeyed):
#   GIT_CLONE_TRIES       tries, default 4, 1 to 6
#   GIT_CLONE_DELAY_S     base wait, default 5, 0 to 20; the wait after try N is base * N
#   GIT_CLONE_TIMEOUT_S   one try's limit in seconds, default 120, 1 to 600. `timeout` or `gtimeout` enforces it when on PATH; else a watchdog does
#                         (every try also has git's low-speed limit: under 1000 bytes/s for 60 s ends it)
# A real failure still fails: after the last try the function returns the status of the last git clone, never 0.
# It does not hide the failure: git's own message is printed on every try. <dest> must not exist (exit 2 if it does).
# Bash 3.2 (macOS /bin/bash) safe. No `set -e` or `set -u` here: the caller decides, and checks the status.

_gcr_int() { # _gcr_int <name> <default> <min> <max>: prints the value; status 2 and a line on stderr for a bad one
  local name=$1 def=$2 min=$3 max=$4 v
  eval "v=\${$name-}"
  [ -n "$v" ] || v=$def
  case $v in
    0|[1-9]|[1-9][0-9]|[1-9][0-9][0-9]) ;;
    *) echo "git_clone_retry: $name must be a plain integer from $min to $max; refused" >&2; return 2 ;;
  esac
  if [ "$v" -lt "$min" ] || [ "$v" -gt "$max" ]; then echo "git_clone_retry: $name must be a plain integer from $min to $max; refused" >&2; return 2; fi
  printf '%s\n' "$v"
}

# _gcr_watch <limit s> <marker file> <git clone args...>: one clone with a time limit and no `timeout` command (Bash 3.2 safe).
# git runs in the background; a watchdog subshell sleeps the limit, writes the marker, then stops git and its direct children (TERM, then
# KILL 3 s later). The try returns 124 when the marker exists. The watchdog and its sleep are removed when git ends first.
_gcr_watch() {
  local lim=$1 mark=$2 pid wd rc
  shift 2
  "$@" &
  pid=$!
  # `sleep && ...`: when git ends first, the sleep is killed (status 143) and the chain stops, so a late kill never writes the marker.
  ( sleep "$lim" && : > "$mark" && { pkill -TERM -P "$pid"; kill -TERM "$pid"; sleep 3; pkill -KILL -P "$pid"; kill -KILL "$pid"; } ) >/dev/null 2>&1 &
  wd=$!
  wait "$pid" 2>/dev/null
  rc=$?
  pkill -TERM -P "$wd" 2>/dev/null; kill "$wd" 2>/dev/null; wait "$wd" 2>/dev/null
  if [ -e "$mark" ]; then echo "git_clone_retry: git clone passed the limit of $lim s and was stopped" >&2; return 124; fi
  return "$rc"
}

git_clone_retry() {
  local url=${1:-} dest=${2:-} tries delay lim to="" tmp rc i=1
  if [ -z "$url" ] || [ -z "$dest" ] || [ "$#" -ne 2 ]; then echo "usage: git_clone_retry <url> <dest dir>" >&2; return 2; fi
  if [ -e "$dest" ] || [ -L "$dest" ]; then echo "git_clone_retry: $dest already exists; refused" >&2; return 2; fi
  tries=$(_gcr_int GIT_CLONE_TRIES 4 1 6) || return 2
  delay=$(_gcr_int GIT_CLONE_DELAY_S 5 0 20) || return 2
  lim=$(_gcr_int GIT_CLONE_TIMEOUT_S 120 1 600) || return 2
  if command -v timeout >/dev/null 2>&1; then to=timeout; elif command -v gtimeout >/dev/null 2>&1; then to=gtimeout; fi
  mkdir -p "$(dirname "$dest")" || return 1
  while :; do
    tmp=$(mktemp -d "$dest.try.XXXXXX") || return 1
    rc=0
    # The low-speed options end a transfer that stalls (under 1000 bytes/s for 60 s) even where no timeout command exists (macOS has none).
    if [ -n "$to" ]; then "$to" "$lim" git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 clone -q "$url" "$tmp/c" || rc=$?
    else _gcr_watch "$lim" "$tmp/timed-out" git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 clone -q "$url" "$tmp/c" || rc=$?; fi
    if [ "$rc" = 0 ]; then
      if mv "$tmp/c" "$dest"; then rm -rf "$tmp"; return 0; fi
      rc=1
      echo "git_clone_retry: the clone finished but moving it to $dest failed" >&2
    fi
    rm -rf "$tmp"
    if [ "$i" -ge "$tries" ]; then
      echo "git_clone_retry: git clone of $url failed after $i tries (status $rc); giving up" >&2
      return "$rc"
    fi
    echo "git_clone_retry: try $i of $tries failed (status $rc); next in $((delay * i)) s" >&2
    [ $((delay * i)) -le 0 ] || sleep "$((delay * i))"
    i=$((i + 1))
  done
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  git_clone_retry "$@"
  exit $?
fi
