#!/bin/bash
# THE harness guard (#2067; TM-FI1211-29 to 36): a test harness never writes to the production account or the production site map.
# Source it, then call the guard BEFORE the first write and AGAIN in every subshell that calls deploy/wfp:
#
#   . "$ROOT/tests/prod-guard.sh"
#   pg_guard_wfp || exit 23              # a harness that uses deploy/wfp/lib.sh: reads the EFFECTIVE account and site map
#   pg_guard_wfp --creating || exit 23   # the first call of a harness that makes the shared stack itself (up.sh, setup): no state yet is allowed
#   pg_check_account "$id" || exit 23    # a harness that has an account id and no lib.sh
#   pg_check_sitemap "$id" || exit 23    # ... and the site map id it is about to write to
#
# MUSTs it carries (TM-FI1211 in the epic #2169 comment "fi1211 threat model (ernst)"):
#  29  BOTH ids refuse, either one alone: the production account (fabcb25d...) AND the production site map (6b50a17e...).
#  30  The EFFECTIVE values are read: the account after need_account (it can derive the account from the token) and the site map from the
#      same state, same WFP_STATE, bucket and credentials, same environment as the write. An id that cannot be read is a refusal.
#  31  The ids are constants IN THIS CODE (inside the functions, not in a variable): no environment variable, flag or file changes them or
#      turns the guard off. The production deploy is not a harness and does not run through this file.
#  35  Harness code, not product code: deploy/wfp/lib.sh does not name these ids (no-skyphusion-defaults-test.py, render-test.sh).
# A harness never reads deploy/wfp/reference.env, the production account (tests/harness-guard-coverage-test.py greps every shell file for it).

# BEGIN pg-core
# The core has no dependency: a job that must stand alone (np1209, no clone on the box) carries this block byte for byte; the test compares.
pg_account_is_prod() { case $1 in fabcb25d*) return 0 ;; esac; return 1; }
pg_sitemap_is_prod() { case $1 in 6b50a17e*) return 0 ;; esac; return 1; }
pg_check_account() {  # pg_check_account <id>: 0 only when <id> is an account id and not the production one. Prints at most 8 characters of an id.
  local a
  a=$(printf '%s' "${1-}" | tr 'A-F' 'a-f')
  [[ $a =~ ^[0-9a-f]{32}$ ]] || { echo "harness guard: the account id is missing or is not 32 hex characters: REFUSED" >&2; return 1; }
  if pg_account_is_prod "$a"; then echo "harness guard: the account is the PRODUCTION account (${a:0:8}...): a harness runs on a test account only: REFUSED" >&2; return 1; fi
  return 0
}
pg_check_sitemap() {  # pg_check_sitemap <id>: 0 only when <id> was read, is a KV namespace id and is not the production site map
  local k
  k=$(printf '%s' "${1-}" | tr 'A-F' 'a-f')
  [[ $k =~ ^[0-9a-f]{32}$ ]] || { echo "harness guard: the site map id is missing or could not be read (not 32 hex characters): REFUSED" >&2; return 1; }
  if pg_sitemap_is_prod "$k"; then echo "harness guard: the site map is the PRODUCTION one (${k:0:8}...): a harness writes to a test stack only: REFUSED" >&2; return 1; fi
  return 0
}
# END pg-core

# Where this file is, read once at source time from the file itself (never from the environment).
_pg_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

# pg_guard_account: the account half of the guard, for a harness that has deploy/wfp/lib.sh and no shared stack to read (a loader of a
# deploy.sh or registry site). A subshell, so the caller's variables stay as they were: it sources lib.sh, runs need_account (the
# effective account, derived from the token when no account is set) and checks every variable the product reads for the account.
pg_guard_account() {
  (
    set -u
    # shellcheck disable=SC1091
    . "$_pg_root/deploy/wfp/lib.sh" || exit 1
    need_account > /dev/null || exit 1
    for v in ACCOUNT_ID CLOUDFLARE_ACCOUNT_ID TF_VAR_account_id; do
      pg_check_account "${!v-}" || { echo "harness guard: ($v)" >&2; exit 1; }
    done
    # The id that goes in the URL is the id that is checked (the #2184 review MUST-2): WFP_API replaces the account base of every api call in
    # deploy/wfp/lib.sh, so a harness never takes one that is not a loopback stand-in (host 127.0.0.1 or localhost, a numeric port, then end or a
    # path: "http://127.0.0.1:1@host/" has another host and is refused). Unset, the base is the one lib.sh builds from the checked account.
    if [ -n "${WFP_API-}" ]; then
      [[ $WFP_API =~ ^http://(127\.0\.0\.1|localhost):[0-9]+(/|$) ]] || { echo "harness guard: WFP_API is not a loopback stand-in (a harness writes through the account base it checked): REFUSED" >&2; exit 1; }
    else
      [ "${API-}" = "https://api.cloudflare.com/client/v4/accounts/$ACCOUNT_ID" ] || { echo "harness guard: the API base is not the checked account's: REFUSED" >&2; exit 1; }
    fi
  )
}

# pg_guard_wfp [--creating]: the guard of a harness that uses deploy/wfp: the account (above), then the site map id read from the
# stack's own state, in the environment of the writes. With --creating (the harness makes the shared stack itself), a shared state
# that holds NOTHING passes the site map check; a state that cannot be read, or that holds an id which is production's, never does.
pg_guard_wfp() {
  local creating=0
  case "${1-}" in --creating) creating=1 ;; "") ;; *) echo "harness guard: unknown argument: REFUSED" >&2; return 1 ;; esac
  pg_guard_account || return 1
  (
    set -u
    # shellcheck disable=SC1091
    . "$_pg_root/deploy/wfp/lib.sh" || exit 1
    need_account > /dev/null || exit 1
    tfr_init shared -input=false > /dev/null || { echo "harness guard: the shared state could not be initialised: the site map id cannot be read: REFUSED" >&2; exit 1; }
    held=$(tfr shared state list 2> /dev/null) || { echo "harness guard: the shared state could not be listed: REFUSED" >&2; exit 1; }
    if [ -z "$held" ] && [ "$creating" = 1 ]; then echo "harness guard: no shared state yet (the harness makes it): the account is not production's, so it may go on"; exit 0; fi
    id=$(tfr shared output -raw kv_namespace_id 2> /dev/null) || id=""
    pg_check_sitemap "$id" || exit 1
  )
}
