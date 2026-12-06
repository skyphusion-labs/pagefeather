# shellcheck shell=bash
# The data-plane `terraform apply` of deploy.sh, with a bounded retry for ONE failure only (#1793).
# Hyperdrive checks the database when it makes its config, and a new database needs a few minutes before it answers.
# That failure (Hyperdrive cannot connect to the origin) can pass on a later try. Nothing else can: a name clash (API code
# 2017, "A Hyperdrive config with the given name already exists") or an auth error (code 10000) fails the same way every
# time, so it stops at once with its own message instead of waiting 10 minutes as "database not ready yet".
# Sourced, not run. Needs tf (deploy.sh) and VARIANT. APPLY_TRIES (20) and APPLY_RETRY_S (30) bound the wait.

# apply_retryable <apply log>: 0 only when the log shows the origin-connect failure and no permanent one.
# A permanent code wins over any wording: a log that holds both is not retried. The wording is the Hyperdrive origin
# check's (cannot connect, no endpoints, refused, timed out, unreachable, not resolved); an apply error that names none of
# them is NOT retried (the real error is shown at once, never hidden behind a wait).
apply_retryable() {
  local log=$1
  [ -s "$log" ] || return 1
  grep -Eq '"code": *(2017|10000)\b' "$log" && return 1
  grep -Eiq 'already exists|authentication error|unauthorized|forbidden' "$log" && return 1
  grep -Eiq '(failed|unable|could not|cannot|can.t) to connect|connection (refused|timed out|reset)|no endpoints|unreachable|timed out|could not resolve|name or service not known' "$log"
}

# apply_with_retry <tf dir> <tfvars> <log>: 0 applied; 1 stopped (the tail of the log is printed, with a hint for a name clash).
apply_with_retry() {
  local d=$1 vars=$2 log=$3 tries=${APPLY_TRIES:-20} nap=${APPLY_RETRY_S:-30} try
  for try in $(seq 1 "$tries"); do
    tf "$d" apply -input=false -auto-approve -var-file="$vars" > "$log" 2>&1 && return 0
    if [ "${VARIANT:-}" = a ] && [ "$try" -lt "$tries" ] && apply_retryable "$log"; then
      echo "  database not ready yet (try $try): Hyperdrive could not connect to it; waiting $nap s"; sleep "$nap"; continue
    fi
    tail -20 "$log"
    if grep -Eq '"code": *2017\b|A Hyperdrive config with the given name already exists' "$log"; then
      echo "  A Hyperdrive config named like this site already exists in the account (a config deploy/onboard made, or one left by an earlier run). This deploy makes its own with the site name: delete the old one first, then run the deploy again (docs/guide/start-here-mysql.md, step 4)." >&2
    fi
    return 1
  done
}
