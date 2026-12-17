# preflight fake of deploy/wfp/lib.sh: ROOT is a place that does not exist (the real file sets the repo root, #1656), and tfr answers dummies.
ROOT=/nonexistent-lib-root
tfr() {
  local n=${!#}
  case "$*" in
    *"shared output -raw kv_namespace_id"*) printf '%s' 0123456789abcdef0123456789abcdef; return 0 ;;
    *"output -raw"*) printf 'fake-%s-value-0123456789' "$n"; return 0 ;;
  esac
  return 0
}
purge_budget_present() { echo yes; }   # the lead resident (threat model MUST 12): a box reads it and never makes it
