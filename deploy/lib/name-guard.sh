# shellcheck shell=bash
# new_site_worker_guard: a first deploy of NAME refuses a NAME whose Worker is already on the account (#2235).
# Sourced by deploy.sh after the Terraform init, before anything is created. Needs tf, TF, NAME, ACCOUNT_ID, CF_API
# and cf_curl.
#
# deploy.sh uploads the Worker under the name NAME. With a new state nothing else says that Worker is not someone
# else's, so a first deploy with NAME=blog would replace the code of an existing Worker called blog.
#
#   The state for NAME has resources            -> a redeploy of our own site: no check, return 0.
#   The state for NAME is new (empty, or none)  -> GET .../workers/scripts/NAME:
#       404            -> go on (return 0)
#       200            -> refuse (return 2): the Worker is named and nothing was made
#       anything else  -> fail closed (return 1): the state of the Worker is not known
#   The state itself cannot be read              -> fail closed (return 1)
new_site_worker_guard() {
  local listing rc=0 code
  listing=$(tf "$TF" state list 2>&1) || rc=$?
  if [ "$rc" != 0 ]; then
    # An empty workspace has no state file: "No state file was found!" is the answer for new, not an error.
    case "$listing" in
      *"No state file was found"*) listing="" ;;
      *) echo "cannot read the Terraform state for $NAME, so I cannot tell a first deploy from a redeploy. Nothing was made:" >&2
         printf '%s\n' "$listing" | tail -5 >&2
         return 1 ;;
    esac
  fi
  [ -z "$listing" ] || return 0
  code=$(cf_curl -s -o /dev/null -w '%{http_code}' -m 30 "$CF_API/accounts/$ACCOUNT_ID/workers/scripts/$NAME") || code=000
  case "$code" in
    404) return 0 ;;
    200)
      echo "refused: a Worker named $NAME is already on this account and this is a first deploy for NAME=$NAME (no Terraform state for it)." >&2
      echo "  Uploading would replace that Worker's code. Nothing was made. Pick another NAME, or remove or rename the Worker $NAME first." >&2
      return 2 ;;
    *)
      echo "cannot tell whether a Worker named $NAME is already on this account (the API answered HTTP $code, not 404). Nothing was made." >&2
      return 1 ;;
  esac
}
