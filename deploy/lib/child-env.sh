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
# operator exported is made unexported here, so only the terraform function hands it on. The same goes for MYSQL_PASSWORD
# and the two MYSQL_ACCESS_CLIENT_ values: child_env_init unexports them, deploy.sh copies the shell values later.
#
# This is a denylist. Only the names below are removed; any other secret the operator exported (GITHUB_TOKEN, NPM_TOKEN,
# another TF_VAR_) still reaches every child, the build included. The README says so too.

# Every name terraform init must not see: the secrets of the list below, without the R2 state key. Init downloads providers
# and reads the state; it needs the AWS_ names (the R2 backend, DEPLOY_STATE=r2) and no token or database value.
PF_NOSECRET_INIT_VARS="CLOUDFLARE_API_TOKEN CLOUDFLARE_API_KEY CF_CURL_TOKEN TF_VAR_mysql_password TF_VAR_mysql_access_client_id TF_VAR_mysql_access_client_secret MYSQL_PASSWORD MYSQL_ACCESS_CLIENT_ID MYSQL_ACCESS_CLIENT_SECRET VULTR_API_KEY PLANETSCALE_SERVICE_TOKEN PLANETSCALE_SERVICE_TOKEN_ID"

# Every name a build step must not see: the init list plus the R2 state key (the state holds the database password, the
# admin password, the salt and the spike token, so a build that reads the bucket has all of them). A test
# (deploy/tests/child-env-test.sh) runs the real deploy.sh against stubs that record their environment and fails when one
# of these reaches them.
PF_NOSECRET_VARS="$PF_NOSECRET_INIT_VARS AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN"

# nosecrets <command...>: run a command or a shell function with none of PF_NOSECRET_VARS. A subshell, so deploy.sh keeps
# its own copy (it needs the token again for the upload). Works for functions (opcache) as well as programs.
nosecrets() {
  # shellcheck disable=SC2086 # the names are a fixed word list
  ( unset $PF_NOSECRET_VARS; "$@" )
}

# nosecrets_init <command...>: the same for terraform init: PF_NOSECRET_INIT_VARS only, the AWS_ names stay. The unset also
# drops the TF_VAR_ shell variables, so the terraform function has nothing to hand on. tf_init (lib/tf-init.sh) calls it.
nosecrets_init() {
  # shellcheck disable=SC2086 # the names are a fixed word list
  ( unset $PF_NOSECRET_INIT_VARS; "$@" )
}

# child_env_init: a TF_VAR_ secret or a MYSQL_ credential the operator exported is no longer exported (its value stays as a
# shell variable, for the terraform function and for the copy in deploy.sh). Every child from here on is without them.
child_env_init() {
  export -n TF_VAR_mysql_password TF_VAR_mysql_access_client_id TF_VAR_mysql_access_client_secret MYSQL_PASSWORD MYSQL_ACCESS_CLIENT_ID MYSQL_ACCESS_CLIENT_SECRET
}

# terraform <args...>: the terraform program with the TF_VAR_ secrets, for this one process. Every `terraform` call of
# deploy.sh and its sourced libs, in subshells too, goes through this function. No `env` program: a value on an argument
# list can be read with ps. A subshell exports the names that are set; `command` skips this function and finds the
# program on PATH. A variable that is not set is not passed.
terraform() (
  [ -z "${TF_VAR_mysql_password+x}" ] || export TF_VAR_mysql_password
  [ -z "${TF_VAR_mysql_access_client_id+x}" ] || export TF_VAR_mysql_access_client_id
  [ -z "${TF_VAR_mysql_access_client_secret+x}" ] || export TF_VAR_mysql_access_client_secret
  command terraform "$@"
)
