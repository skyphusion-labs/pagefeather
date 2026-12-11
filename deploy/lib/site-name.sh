# shellcheck shell=bash
# site_name_check: the one NAME shape rule of deploy.sh, destroy.sh and import.sh (#2235).
# Sourced, not run. NAME goes into API paths, file paths (sites/$NAME.tfvars, wrangler.deploy.$NAME.toml) and the
# R2 state key, so it is checked at the top of each script, before its first use. The rule is SITE_NAME_RE of
# deploy/provision/shared.mjs (lower case letters, digits and hyphens, 1 to 30, no hyphen at either end); a test
# (deploy/tests/name-guard-test.sh) fails if the two drift apart.
#
#   site_name_check   -> 0 when $NAME passes; 1 with a line on stderr when it does not (the caller exits 2).
SITE_NAME_PATTERN='^[a-z0-9]([a-z0-9-]{0,28}[a-z0-9])?$'
site_name_check() {
  if [[ "${NAME:-}" =~ $SITE_NAME_PATTERN ]]; then return 0; fi
  printf 'NAME=%q is not a valid site name: lower case letters, digits and hyphens, 1 to 30 long, not starting or ending with a hyphen. Nothing was changed.\n' "${NAME:-}" >&2
  return 1
}
