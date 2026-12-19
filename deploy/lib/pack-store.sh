# shellcheck shell=bash
# PACK_STORE (pagefeather#3212, #3176): the one rule every door that renders a Worker [vars] block uses. Sourced.
# PACK_STORE is on, off or unset. Any other value is refused, and the message names the variable.
#   deploy/deploy.sh          checks it before any step, then (b-dosql only) derives the default from the plan (see below).
#   deploy/render-conf.sh     renders the line for deploy.sh and for a kind a site of deploy/wfp.
#   deploy/wfp/lib.sh         renders it for a b-dosql site of deploy/wfp (Workers for Platforms is Paid: no default there).
# PACK_STORE_DEFAULT is set by deploy.sh ONLY, for a b-dosql run whose operator left PACK_STORE unset on a Free account or an
# account whose plan could not be read. It is never recorded: an operator value is. The operator value always wins.
# PACK_STORE_DEFAULT is checked HERE, in the one function that prints it (on, off or unset; anything else is refused, set PACK_STORE or not), because the
# environment can carry it into any door (a kind a render of deploy/wfp inherits it). Test: deploy/tests/pack-store-test.sh.
pack_store_check() {
  case "${PACK_STORE:-}" in
    ""|on|off) return 0 ;;
    *) echo "PACK_STORE must be on, off or unset, not ${PACK_STORE}" >&2; return 1 ;;
  esac
}
# The [vars] line, or nothing. Returns 1 (and prints why) for a bad value.
pack_store_var() {
  pack_store_check || return 1
  case "${PACK_STORE_DEFAULT:-}" in
    ""|on|off) ;;
    *) echo "PACK_STORE_DEFAULT must be on, off or unset (deploy.sh sets it); the value is not printed" >&2; return 1 ;;
  esac
  case "${PACK_STORE:-}" in
    "") [ -z "${PACK_STORE_DEFAULT:-}" ] || echo "PACK_STORE = \"$PACK_STORE_DEFAULT\"" ;;
    *) echo "PACK_STORE = \"$PACK_STORE\"" ;;
  esac
}
