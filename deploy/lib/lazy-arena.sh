# shellcheck shell=bash
# LAZY_ARENA (hb1202 #1607): the inflate arena is ON by default in the Worker (spikes/b2-wordpress/index.js, arenaOn).
# The only scripted setting is the opt-out, so every deploy path can turn it off: deploy/wfp (lib.sh lazy_arena_var),
# deploy/provision (wp-site-config.mjs lazyArenaInputs, variant a) and deploy.sh (this file, b-dosql and b-do; variant a
# through a-vars-toml.mjs). "on" or "off"; unset or empty renders nothing (the default, on). Sourced, not run.

# lazy_arena_check: status 1 and the reason on stderr when LAZY_ARENA is not on, off or unset.
lazy_arena_check() {
  case "${LAZY_ARENA:-}" in ""|on|off) return 0 ;; esac
  echo "LAZY_ARENA must be on, off or unset, not ${LAZY_ARENA}" >&2
  return 1
}

# lazy_arena_line: the [vars] line when it is set. Run lazy_arena_check first.
lazy_arena_line() {
  lazy_arena_check || return 1  # #1721: the value is checked at the line that writes it
  [ -z "${LAZY_ARENA:-}" ] || echo "LAZY_ARENA = \"${LAZY_ARENA}\""
  return 0
}
