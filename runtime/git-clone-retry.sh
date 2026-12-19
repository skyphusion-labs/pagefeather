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
#   GIT_CLONE_TIMEOUT_S   one try's limit, default 120, 10 to 600; needs `timeout` or `gtimeout` on PATH (GitHub runners have it)
# Time limits. Every clone carries git's low-speed limit (-c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60: under 1000 bytes/s for
# 60 s ends it). That limit does NOT bound a stalled connect, or a slow trickle above 1000 bytes/s. The wall-clock limit above does, but
# it needs `timeout` or `gtimeout`. With neither on PATH: when CI is set (GitHub runners set CI=true) the function REFUSES (exit 2), so
# CI never runs an unbounded clone; when CI is not set it prints one warning line ("no timeout command; this clone is bounded only by
# git's low-speed limit") and clones. That is the macOS laptop case, where a person is watching.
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

git_clone_retry() {
  local url=${1:-} dest=${2:-} tries delay lim to="" tmp rc i=1
  if [ -z "$url" ] || [ -z "$dest" ] || [ "$#" -ne 2 ]; then echo "usage: git_clone_retry <url> <dest dir>" >&2; return 2; fi
  if [ -e "$dest" ] || [ -L "$dest" ]; then echo "git_clone_retry: $dest already exists; refused" >&2; return 2; fi
  tries=$(_gcr_int GIT_CLONE_TRIES 4 1 6) || return 2
  delay=$(_gcr_int GIT_CLONE_DELAY_S 5 0 20) || return 2
  lim=$(_gcr_int GIT_CLONE_TIMEOUT_S 120 10 600) || return 2
  if command -v timeout >/dev/null 2>&1; then to=timeout; elif command -v gtimeout >/dev/null 2>&1; then to=gtimeout; fi
  if [ -z "$to" ]; then
    # No wall-clock limit is possible (macOS has no `timeout`). CI must never run an unbounded clone: refuse. Off CI, say so and go on.
    if [ -n "${CI:-}" ]; then echo "git_clone_retry: no timeout or gtimeout command and CI is set; refused (CI never runs a clone with no time limit)" >&2; return 2; fi
    echo "git_clone_retry: no timeout command; this clone is bounded only by git's low-speed limit" >&2
  fi
  mkdir -p "$(dirname "$dest")" || return 1
  while :; do
    tmp=$(mktemp -d "$dest.try.XXXXXX") || return 1
    rc=0
    # The low-speed options end a transfer that stalls (under 1000 bytes/s for 60 s) even where no timeout command exists (macOS has none).
    if [ -n "$to" ]; then "$to" "$lim" git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 clone -q "$url" "$tmp/c" || rc=$?
    else git -c http.lowSpeedLimit=1000 -c http.lowSpeedTime=60 clone -q "$url" "$tmp/c" || rc=$?; fi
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
