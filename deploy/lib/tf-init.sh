# shellcheck shell=bash
# The ONE place that runs `terraform init` for deploy/ (#2085). Sourced (tf_init) or run:
#   bash deploy/lib/tf-init.sh <root dir> [-input=false] [-reconfigure] [-no-color] [-backend=false]
# Every other file under deploy/ calls this, never `terraform init` itself (deploy/tests/tf-init-grep-test.sh keeps it so).
#
# What it does, and what it never does:
#  - It retries ONE kind of failure: the provider registry or the network did not answer. The classifier is an ALLOWLIST
#    (a registry door text AND a network cause) and a DENY list wins over it (a changed backend, a state lock, a lock or
#    checksum mismatch, an R2 or S3 credential answer, a core version, a state read). Anything else fails at once, with
#    the attempt's own exit status. A classifier that cannot run (no temp file, no text) is a failure without a retry.
#  - Every attempt runs the SAME argv: the caller's flags, then -lockfile=readonly. The helper adds no backend, upgrade or
#    migrate flag. deploy/ passes -reconfigure; deploy/wfp passes none, so a clone last used on another bucket or account
#    is still REFUSED by init (lib.sh tfr, cf1209 N1). The caller writes backend_override.tf before this runs.
#  - It is for init only: a word that is not one of the four init flags above is refused (exit 2), so nobody wraps
#    `apply -var ...` here and gets its argv echoed.
#  - Bounds. PF_TF_INIT_TRIES (default 4, 1 to 6) attempts; PF_TF_INIT_DELAY_S (default 5, 0 to 20) is the base wait, the
#    wait after attempt N is base * N; all waits of one init together never pass 60 s. A value that is not a plain
#    integer inside its range is REFUSED (exit 2), never obeyed. Worst case of one init with the defaults: 4 attempts and
#    5 + 10 + 15 = 30 s of waiting. The time of one attempt is Terraform's own (its registry timeouts; this helper does
#    not change TF_REGISTRY_CLIENT_TIMEOUT or the retry count). One command that fails for good ends the caller, so the
#    worst case of one command is one cycle.
#  - Per-try limit (#3140). Each attempt runs under `timeout` (or `gtimeout`): PF_TF_INIT_TIMEOUT_S, default 180, 30 to 900 (a value
#    that is not a plain integer in range is REFUSED, exit 2). A try that hits the limit (status 124) is retried like a registry
#    failure. With neither command on PATH, CI (CI set) is REFUSED (exit 2); off CI the init runs unbounded, with one warning.
#  - The plugin cache. TF_PLUGIN_CACHE_DIR is set for the init child ONLY. The default is $HOME/.pagefeather/tf-plugin-cache,
#    mode 0700, never under /tmp or $TMPDIR. A cache path (the default or the operator's own TF_PLUGIN_CACHE_DIR) that is a
#    symlink, is owned by another user, or is writable by group or other is REFUSED (exit 2): the provider binary in it runs
#    with the deploy credentials. HOME unset, empty, not absolute or "/": no cache, and it says so. PF_TF_PLUGIN_CACHE=off
#    turns the cache off. TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE is removed from the child, and -lockfile=readonly
#    means no init through the cache can add or change a hash: the tracked .terraform.lock.hcl decides which bytes run.
#    The helper writes no ~/.terraformrc and sets no TF_CLI_CONFIG_FILE.
#  - Limits. The cache saves the provider DOWNLOAD only. Measured 2026-12-10 (Terraform 1.17.3, deploy/tests/tf-init-cache-test.sh):
#    an init with a warm cache and the lock file made no download but still asked the registry, and failed with the registry
#    cut; a first init needs the registry too. So the retry is what covers a slow registry, not the cache. The
#    cache directory is not safe for two parallel `terraform init` runs: parallel jobs on one home set a TF_PLUGIN_CACHE_DIR
#    each. The check of the cache path is made once, before the child starts; a path swapped after the check is not caught.
#    A bad cache entry fails every later init until it is removed; the helper never deletes the cache, it names it.
#  - Output. The helper's own lines are fixed text (the root name, the attempt number, the wait, the cache path). Terraform's
#    stderr is captured in a mode 0600 temp file (removed on every exit path, never copied anywhere else) and replayed once to
#    the caller's stderr, unchanged. Terraform's stdout passes through. No `env`, no `set -x`, no backend values.
# Bash 3.2 (macOS /bin/bash) safe. No `set -e` here: the caller decides, and checks the status in the line.

# #3140: the per-try time limit comes from retry_limit_words, beside this file.
# shellcheck source=retry.sh
. "$(dirname "${BASH_SOURCE[0]}")/retry.sh"

# _tf_init_int <name> <default> <min> <max>: prints the value; status 2 and a line on stderr when it is not a plain integer in range.
_tf_init_int() {
  local name=$1 def=$2 min=$3 max=$4 v
  eval "v=\${$name-}"
  [ -n "$v" ] || v=$def
  case $v in
    0|[1-9]|[1-9][0-9]|[1-9][0-9][0-9]) ;;
    *) echo "tf_init: $name must be a plain integer from $min to $max; refused" >&2; return 2 ;;
  esac
  if [ "$v" -lt "$min" ] || [ "$v" -gt "$max" ]; then echo "tf_init: $name must be a plain integer from $min to $max; refused" >&2; return 2; fi
  printf '%s\n' "$v"
}

# _tf_init_dir_safe <path>: 0 only for a real directory (not a symlink), owned by this user, not writable by group or other.
# Trailing slashes are cut first: `test -L link/` follows the link, so a symlink named with a trailing slash would pass.
_tf_init_strip() { # _tf_init_strip <path>: the path without trailing slashes ("/" stays "/")
  local p=$1
  while [ "${#p}" -gt 1 ] && [ "${p%/}" != "$p" ]; do p=${p%/}; done
  printf '%s' "$p"
}
_tf_init_dir_safe() {
  local d; d=$(_tf_init_strip "$1")
  [ ! -L "$d" ] && [ -d "$d" ] || return 1
  [ -n "$(find "$d" -maxdepth 0 -user "$(id -u)" 2>/dev/null)" ] || return 1
  [ -z "$(find "$d" -maxdepth 0 \( -perm -020 -o -perm -002 \) 2>/dev/null)" ] || return 1
}

# _tf_init_mkdir <path>: makes the directory (mode 0700) when nothing is there. A path that exists is left for the check.
_tf_init_mkdir() {
  local d; d=$(_tf_init_strip "$1")
  [ -e "$d" ] || [ -L "$d" ] || mkdir -m 700 "$d" 2>/dev/null
  return 0
}

# _tf_init_cache: prints the cache directory to use, or nothing for "no cache". Status 2 (and a line on stderr) for a refused path.
_tf_init_cache() {
  local p d
  p=$(_tf_init_strip "${TF_PLUGIN_CACHE_DIR:-}")
  if [ "${PF_TF_PLUGIN_CACHE:-}" = off ]; then echo "tf_init: no plugin cache (PF_TF_PLUGIN_CACHE=off)" >&2; return 0; fi
  if [ -n "$p" ]; then
    # The last component must name a directory so the symlink check sees it.
    case "${p##*/}" in
      .|..)
        echo "tf_init: refused: TF_PLUGIN_CACHE_DIR must not end in . or .." >&2
        return 2
        ;;
    esac
    _tf_init_mkdir "$p"
    if _tf_init_dir_safe "$p"; then printf '%s\n' "$p"; return 0; fi
    echo "tf_init: refused: the plugin cache $p (TF_PLUGIN_CACHE_DIR) is not a real directory of this user that only this user can write (a symlink, another owner, or group or world write); fix it or set another path" >&2
    return 2
  fi
  case "${HOME:-}" in
    /) echo "tf_init: HOME is not usable; no plugin cache" >&2; return 0 ;;
    /*) ;;
    *) echo "tf_init: HOME is not usable; no plugin cache" >&2; return 0 ;;
  esac
  for d in "$HOME/.pagefeather" "$HOME/.pagefeather/tf-plugin-cache"; do
    _tf_init_mkdir "$d"
    if [ ! -e "$d" ] && [ ! -L "$d" ]; then echo "tf_init: cannot make $d; no plugin cache" >&2; return 0; fi
    if ! _tf_init_dir_safe "$d"; then
      echo "tf_init: refused: $d is not a real directory of this user that only this user can write (a symlink, another owner, or group or world write); fix it, or set TF_PLUGIN_CACHE_DIR to another path" >&2
      return 2
    fi
  done
  printf '%s\n' "$HOME/.pagefeather/tf-plugin-cache"
}

# _tf_init_clean: inside the init subshell, drop the secrets init does not use (#2233). deploy.sh sources lib/child-env.sh,
# which sets PF_NOSECRET_INIT_VARS (the token, the database values, not the AWS_ R2 key). deploy/wfp does not source it
# and sets none, so nothing is dropped there.
_tf_init_clean() {
  # shellcheck disable=SC2086 # a fixed word list
  [ -z "${PF_NOSECRET_INIT_VARS:-}" ] || unset $PF_NOSECRET_INIT_VARS
}

# _tf_init_norm <file>: the text of the file on one line: no colour codes, no box bars, white space squeezed. Terraform wraps its
# messages at the box edge, so a phrase can sit on two lines.
_tf_init_norm() {
  local esc; esc=$(printf '\033')
  LC_ALL=C sed -e "s/$esc\\[[0-9;]*[A-Za-z]//g" -e 's/│/ /g' "$1" | LC_ALL=C tr -s '\r\n\t ' ' '
}

# _tf_init_has <ERE> <text>: 0 match, 1 none, 2 grep failed (read as "do not retry" by the caller).
_tf_init_has() {
  grep -qiE -- "$1" <<<"$2"
}

# _tf_init_classify <file>: prints retry or stop. Retry needs a registry door AND a network cause AND no deny signature.
# #4123: a connection closed before any answer to the provider zip prints only `Get "https://...zip": EOF` (measured
# 2026-12-22, Terraform 1.17.3); Terraform does not try that download again, so the cause list has that one shape.
_tf_init_classify() {
  local txt rc
  local deny='backend configuration changed|backend initialization required|error acquiring the state lock|state lock|match any of the checksums|inconsistent dependency lock file|dependency lock file|shared cache|invalidaccesskeyid|signaturedoesnotmatch|accessdenied|access denied|forbidden|unauthorized|(^|[^0-9])(401|403)([^0-9]|$)|unsupported terraform core version|error refreshing state|error loading state|failed to get existing workspaces|no available releases match'
  local door='could not query provider registry|could not connect to registry|failed to request discovery document|failed to install provider|error while installing|failed to query available provider packages'
  local cause='context deadline exceeded|client\.timeout|timeout|timed out|connection reset|connection refused|no such host|unexpected eof|tls handshake|temporary failure|the request failed after|(^|[^0-9])50[0-9]([^0-9]|$)|service unavailable|bad gateway|gateway timeout|too many requests|network is unreachable|broken pipe|(get|head) "https://[^"]*": eof( |$)'
  txt=$(_tf_init_norm "$1") || { echo stop; return 0; }
  [ -n "$txt" ] || { echo stop; return 0; }
  rc=0; _tf_init_has "$deny" "$txt" || rc=$?
  [ "$rc" = 1 ] || { echo stop; return 0; }
  rc=0; _tf_init_has "$door" "$txt" || rc=$?
  [ "$rc" = 0 ] || { echo stop; return 0; }
  rc=0; _tf_init_has "$cause" "$txt" || rc=$?
  [ "$rc" = 0 ] || { echo stop; return 0; }
  echo retry
}

_tf_init_platform() {
  local os arch
  os=$(uname -s 2>/dev/null | tr "[:upper:]" "[:lower:]"); arch=$(uname -m 2>/dev/null)
  case $arch in x86_64) arch=amd64 ;; aarch64) arch=arm64 ;; esac
  printf '%s_%s\n' "${os:-unknown}" "${arch:-unknown}"
}

# _tf_init_main <root dir> [flags]: the body, run in a subshell by tf_init (its traps are its own).
_tf_init_main() {
  local dir=${1:-} a tries delay cache err="" rc i=1 slept=0 wait root cls txt tlim lim
  [ -n "$dir" ] || { echo "tf_init: usage: tf_init <root dir> [init flags]" >&2; return 2; }
  shift
  for a in "$@"; do
    case $a in
      -input=false|-reconfigure|-no-color|-backend=false) ;;
      *) echo "tf_init: init only: an argument that is not one of -input=false -reconfigure -no-color -backend=false is refused" >&2; return 2 ;;
    esac
  done
  [ -d "$dir" ] || { echo "tf_init: no such root directory" >&2; return 2; }
  root=$(basename "$dir")
  tries=$(_tf_init_int PF_TF_INIT_TRIES 4 1 6) || return 2
  delay=$(_tf_init_int PF_TF_INIT_DELAY_S 5 0 20) || return 2
  tlim=$(_tf_init_int PF_TF_INIT_TIMEOUT_S 180 30 900) || return 2
  # Each attempt runs under `timeout <s>` (or gtimeout) so a stalled try cannot use the whole job. The default is generous (180 s)
  # because operator deploys run this too; PF_TF_INIT_TIMEOUT_S sets it, 30 to 900. In CI with neither command the init is refused
  # (rc 2); off CI it runs unbounded with one warning. A try the limit stopped (status 124) is retried like a registry failure.
  lim=$(retry_limit_words "$tlim") || return 2
  cache=$(_tf_init_cache) || return 2
  if ! err=$(mktemp "${TMPDIR:-/tmp}/tf-init.XXXXXX" 2>/dev/null) || [ -z "$err" ]; then
    # No capture file means no classifier: one attempt, no retry, Terraform's stderr straight through.
    echo "tf_init: no temp file for the classifier; one attempt, no retry" >&2
    err=""; tries=1
  else
    trap 'exit 143' TERM; trap 'exit 130' INT
    # The path is put into the trap text now: $err is a local of this function and is gone when the EXIT trap of the subshell runs.
    # shellcheck disable=SC2064 # expanded now on purpose, see above
    trap "rm -f -- $(printf '%q' "$err")" EXIT
  fi
  while :; do
    rc=0
    if [ -n "$err" ]; then
      ( unset TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE
        if [ -n "$cache" ]; then export TF_PLUGIN_CACHE_DIR="$cache"; else unset TF_PLUGIN_CACHE_DIR; fi
        cd "$dir" || exit 127
        _tf_init_clean
        $lim terraform init "$@" -lockfile=readonly ) 2>"$err" || rc=$?
      cat "$err" >&2
    else
      ( unset TF_PLUGIN_CACHE_MAY_BREAK_DEPENDENCY_LOCK_FILE
        if [ -n "$cache" ]; then export TF_PLUGIN_CACHE_DIR="$cache"; else unset TF_PLUGIN_CACHE_DIR; fi
        cd "$dir" || exit 127
        _tf_init_clean
        $lim terraform init "$@" -lockfile=readonly ) || rc=$?
    fi
    [ "$rc" = 0 ] && return 0
    cls=stop
    [ -z "$err" ] || cls=$(_tf_init_classify "$err")
    [ "$rc" != 124 ] || [ -z "$lim" ] || cls=retry
    if [ "$cls" != retry ]; then
      echo "tf_init: terraform init in $root failed (status $rc) and it is not a registry or network error; not retried" >&2
      if [ -n "$err" ]; then
        txt=$(_tf_init_norm "$err" 2>/dev/null) || txt=""
        if grep -qiE -- 'match any of the checksums|inconsistent dependency lock file|dependency lock file|shared cache' <<<"$txt"; then
          echo "tf_init: the tracked lock file (deploy .terraform.lock.hcl) does not accept what was found, on platform $(_tf_init_platform)${cache:+, plugin cache $cache}. The helper does not delete the cache and does not change the lock. If the cache holds a bad entry, clear it yourself: rm -rf '${cache:-<the plugin cache>}'. If the lock lacks this platform, add its hashes in a reviewed change" >&2
        fi
      fi
      return "$rc"
    fi
    if [ "$i" -ge "$tries" ]; then
      echo "tf_init: terraform init in $root failed after $i attempts (registry or network error); giving up" >&2
      return "$rc"
    fi
    wait=$((delay * i))
    if [ $((slept + wait)) -gt 60 ]; then wait=$((60 - slept)); fi
    slept=$((slept + wait))
    echo "tf_init: attempt $i of $tries in $root failed (registry or network error); next in $wait s" >&2
    [ "$wait" -le 0 ] || sleep "$wait"
    i=$((i + 1))
  done
}

# tf_init <root dir> [flags]: init that root. 0 only when one attempt returned 0; else the status of the last attempt (2 for a refusal).
tf_init() {
  ( _tf_init_main "$@" )
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  tf_init "$@"
  exit $?
fi
