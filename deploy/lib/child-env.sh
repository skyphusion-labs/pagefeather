# shellcheck shell=bash
# Which child process gets which secret (#2233, TM-ADOPT1211-T2). Sourced by deploy.sh.
#
# deploy.sh needs CLOUDFLARE_API_TOKEN, and for variant a a database password and maybe an Access client secret. A child
# that does not use one must not hold it: the build downloads code (npm packages, WordPress, plugins) and runs Node and PHP
# on it, and the deploy token can edit Workers, D1 and R2 on the whole account.
#
#   Terraform                    gets the Cloudflare token (it is in the environment) and TF_VAR_mysql_password and the two
#                                Access client values, through the terraform function below, for that one process only.
#   Wrangler, cf_curl            get the Cloudflare token. They are never passed the database secrets.
#   the build (npm ci, prepare.sh, build.sh, the OPcache run, the pack steps)
#                                run through nosecrets: none of the names in PF_NOSECRET_VARS.
#
# TF_VAR_mysql_password and its two Access siblings are shell variables of deploy.sh, never exported: a TF_VAR_ that the
# operator exported is made unexported here, so only the terraform function hands it on. MYSQL_PASSWORD and the Access
# client values are unexported by deploy.sh once they are copied.

# Every name a build step must not see. A test (deploy/tests/child-env-test.sh) runs the real deploy.sh against stubs that
# record their environment and fails when one of these reaches them.
PF_NOSECRET_VARS="CLOUDFLARE_API_TOKEN CLOUDFLARE_API_KEY CF_CURL_TOKEN TF_VAR_mysql_password TF_VAR_mysql_access_client_id TF_VAR_mysql_access_client_secret MYSQL_PASSWORD MYSQL_ACCESS_CLIENT_ID MYSQL_ACCESS_CLIENT_SECRET VULTR_API_KEY PLANETSCALE_SERVICE_TOKEN PLANETSCALE_SERVICE_TOKEN_ID"

# nosecrets <command...>: run a command or a shell function with none of PF_NOSECRET_VARS. A subshell, so deploy.sh keeps
# its own copy (it needs the token again for the upload). Works for functions (opcache) as well as programs.
nosecrets() {
  # shellcheck disable=SC2086 # the names are a fixed word list
  ( unset $PF_NOSECRET_VARS; "$@" )
}

# child_env_init: a TF_VAR_ secret the operator exported is no longer exported (its value stays, for the terraform function).
child_env_init() {
  export -n TF_VAR_mysql_password TF_VAR_mysql_access_client_id TF_VAR_mysql_access_client_secret
}

# terraform <args...>: the terraform program with the TF_VAR_ secrets, for this one process. Every `terraform` call of
# deploy.sh and its sourced libs, in subshells too, goes through this function. `env` finds the program on PATH, not this
# function. A variable that is not set is not passed.
terraform() {
  local -a pass=()
  [ -z "${TF_VAR_mysql_password+x}" ] || pass+=("TF_VAR_mysql_password=$TF_VAR_mysql_password")
  [ -z "${TF_VAR_mysql_access_client_id+x}" ] || pass+=("TF_VAR_mysql_access_client_id=$TF_VAR_mysql_access_client_id")
  [ -z "${TF_VAR_mysql_access_client_secret+x}" ] || pass+=("TF_VAR_mysql_access_client_secret=$TF_VAR_mysql_access_client_secret")
  env ${pass[@]+"${pass[@]}"} terraform "$@"
}
