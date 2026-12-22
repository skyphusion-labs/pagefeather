# shellcheck shell=bash
# shellcheck disable=SC2034 # HOST, KIND, B, EP, SRC_* are read by the loader that sources this file
# Sourced by load-sample-store.sh: where the site comes from, when it is not a deploy/wfp site (psi1205,
# pagefeather#1772). Split out so a test can drive each source with a fake terraform and a fake curl
# (tests/fixtures/tests/sample-store-sources-test.sh). Needs deploy/wfp/lib.sh sourced first (api, subdomain,
# valid_site, media_bucket, NAMESPACE, ACCOUNT_ID) and, from the caller: WORK (a mode-700 dir), ROOT, s.
#
# Every function sets HOST, KIND (a | b-dosql), B (the media bucket, empty when the site has none), EP (the R2
# endpoint) and, for a deploy source, writes the operator token and the admin password to $WORK/tok and $WORK/pw
# (mode 600). Neither value is ever in argv or printed. A refusal returns 1 and says "nothing loaded".
#
#   deploy    deploy/deploy.sh site: the deploy/terraform workspace NAME=<site> (deploy/tf-backend.sh site_state, so
#             DEPLOY_STATE=r2 with STATE_BUCKET and STATE_ENDPOINT reads the R2 state). spike_token, admin_password,
#             media_bucket, variant and account_id are Terraform outputs. The origin is SITE_ORIGIN (what deploy.sh
#             printed as "site origin"), else https://<site>.<account workers.dev subdomain>.workers.dev.
#   registry  a namespace site (deploy/provision/cli.mjs add, the provisioning Worker Path A, the one-click site
#             manager): there is no Terraform state. The registry entry (the KV site map, WFP_KV_ID) gives the kind
#             and the script; the entry must be THIS site (script site-<site>, else nothing is changed); the hostname is SITE_HOSTNAME, else wp-<site>.<subdomain>.workers.dev
#             (the rule of cli.mjs siteHostname and the Worker; <subdomain> is the account's workers.dev subdomain, read from the API, not lib.sh's WFP_SUBDOMAIN). The operator never received that site's SPIKE_TOKEN
#             (cli.mjs, worker.mjs: it is put on the script as a secret and not returned), so src_registry_creds makes
#             one: a new random SPIKE_TOKEN is set on the namespace script through the Workers secrets API
#             (PUT .../workers/dispatch/namespaces/<ns>/scripts/<script>/secrets, as deploy/provision/ops.mjs
#             putSecret does) and written to a mode-600 file. The old token stops working. A token file that is
#             already there and still accepted by the site is reused, so a second load does not rotate again.

SRC_TOKEN_WAIT_S=${SRC_TOKEN_WAIT_S:-120}
SRC_TOKEN_POLL_S=${SRC_TOKEN_POLL_S:-3}

src_host_ok() { [[ "$1" =~ ^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$ ]]; }

# src_mode600 <file>: 0 when the file is owned by us with no group or other access
src_mode600() { python3 -I -c 'import os, stat, sys; st = os.stat(sys.argv[1]); sys.exit(0 if st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) & 0o077 == 0 else 1)' "$1"; }

# src_mode700 <dir>: 0 when the directory is ours with no group or other access
src_mode700() { python3 -I -c 'import os, stat, sys; st = os.stat(sys.argv[1]); sys.exit(0 if st.st_uid == os.getuid() and stat.S_IMODE(st.st_mode) & 0o077 == 0 else 1)' "$1"; }

# src_write_secret <file> <kind>: a new random value into <file>, mode 600 from the first byte, no line break
src_write_secret() {
  python3 -I -c '
import os, secrets, sys
path, kind = sys.argv[1], sys.argv[2]
v = secrets.token_hex(24) if kind == "token" else secrets.token_urlsafe(18)
try:
    os.unlink(path)
except FileNotFoundError:
    pass
fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
os.fchmod(fd, 0o600)
os.write(fd, v.encode())
os.close(fd)' "$1" "$2"
}

# ---- deploy.sh ----------------------------------------------------------------------------------------------------
src_deploy_resolve() { # src_deploy_resolve <site>
  local s=$1 variant origin sub state_account
  [ -n "${ACCOUNT_ID:-}" ] && [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || { echo "sample store: a deploy.sh site needs ACCOUNT_ID and CLOUDFLARE_API_TOKEN (the R2 clear and the workers.dev name); nothing loaded" >&2; return 1; }
  valid_site "$s" || { echo "sample store: bad site name '$s'; nothing loaded" >&2; return 1; }
  # shellcheck disable=SC2034 # NAME and TF are read by tf-backend.sh site_state
  NAME=$s; TF=$ROOT/deploy/terraform
  # shellcheck disable=SC1091
  . "$ROOT/deploy/tf-backend.sh"
  site_state "$TF" || { echo "sample store: no deploy.sh state for $s; nothing loaded" >&2; return 1; }
  state_account=$(cd "$TF" && terraform output -raw account_id 2>/dev/null) || state_account=""
  [ "$state_account" = "$ACCOUNT_ID" ] || { echo "sample store: missing or different account_id in deploy.sh state for $s; nothing loaded" >&2; return 1; }
  variant=$(cd "$TF" && terraform output -raw variant 2>/dev/null) || variant=""
  case "$variant" in
    a) KIND=a ;;
    b-dosql) KIND=b-dosql ;;
    *) echo "sample store: deploy.sh site $s is variant '${variant:-unknown}'; the loader loads variant a and b-dosql only; nothing loaded" >&2; return 1 ;;
  esac
  origin=${SITE_ORIGIN:-}
  if [ -z "$origin" ]; then
    sub=$(subdomain) || sub=""
    [ -n "$sub" ] || { echo "sample store: cannot read the workers.dev subdomain; set SITE_ORIGIN to the origin deploy.sh printed; nothing loaded" >&2; return 1; }
    origin="https://$s.$sub.workers.dev"
  fi
  [[ "$origin" =~ ^https://[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$ ]] || { echo "sample store: SITE_ORIGIN must be https://<host> with no port or path; nothing loaded" >&2; return 1; }
  # A workers.dev origin must be this site's own name on this account; a custom domain cannot be derived from the state,
  # so SITE_ORIGIN must then be this site's origin (the variable is also read by the provisioner: unset a stale one).
  case "$origin" in
    *.workers.dev)
      sub=$(subdomain) || sub=""
      [ -n "$sub" ] && [ "$origin" = "https://$s.$sub.workers.dev" ] || { echo "sample store: SITE_ORIGIN $origin is not https://$s.<this account's subdomain>.workers.dev; nothing loaded" >&2; return 1; } ;;
  esac
  HOST=${origin#https://}
  # mode 600 from the first byte, inside the mode-700 WORK
  ( umask 077; cd "$TF" && terraform output -raw spike_token > "$WORK/tok" ) || { echo "sample store: no spike_token in the state of $s; nothing loaded" >&2; return 1; }
  ( umask 077; cd "$TF" && terraform output -raw admin_password > "$WORK/pw" ) || { echo "sample store: no admin_password in the state of $s; nothing loaded" >&2; return 1; }
  B=$(cd "$TF" && terraform output -raw media_bucket 2>/dev/null) || B=""
  EP="https://$ACCOUNT_ID.r2.cloudflarestorage.com"
}

# ---- the registry (cli.mjs, Path A, the site manager) ---------------------------------------------------------------
src_registry_resolve() { # src_registry_resolve <site>
  local s=$1 sub resp code body parsed
  [ -n "${ACCOUNT_ID:-}" ] && [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || { echo "sample store: a registry site needs ACCOUNT_ID and CLOUDFLARE_API_TOKEN; nothing loaded" >&2; return 1; }
  [[ "${WFP_KV_ID:-}" =~ ^[0-9a-f]{32}$ ]] || { echo "sample store: a registry site needs WFP_KV_ID (the wp-wfp-sites map id, 32 hex); nothing loaded" >&2; return 1; }
  SRC_NS=${WFP_NAMESPACE:-$NAMESPACE}
  [[ "$SRC_NS" =~ ^[a-z0-9][a-z0-9-]{0,62}$ ]] || { echo "sample store: bad namespace name; nothing loaded" >&2; return 1; }
  valid_site "$s" || { echo "sample store: bad site name '$s'; nothing loaded" >&2; return 1; }
  # WP_HOSTNAME is NOT read: it stays exported from an add and would name another site's host. Only SITE_HOSTNAME,
  # set for this load, or the site's own default name.
  HOST=${SITE_HOSTNAME:-}
  if [ -z "$HOST" ]; then
    sub=$(subdomain) || sub=""
    [ -n "$sub" ] || { echo "sample store: cannot read the workers.dev subdomain; set SITE_HOSTNAME to the site's registry key; nothing loaded" >&2; return 1; }
    HOST="wp-$s.$sub.workers.dev"
  fi
  src_host_ok "$HOST" || { echo "sample store: bad host name; nothing loaded" >&2; return 1; }
  resp=$(api GET "/storage/kv/namespaces/$WFP_KV_ID/values/$HOST") || resp=""
  code=$(printf '%s\n' "$resp" | tail -1); body=$(printf '%s\n' "$resp" | sed '$d')
  [ "$code" = 200 ] || { echo "sample store: no registry entry for $HOST (HTTP $code); nothing loaded" >&2; return 1; }
  parsed=$(printf '%s' "$body" | python3 -I -c '
import json, re, sys
try:
    e = json.load(sys.stdin)
except ValueError:
    sys.exit(1)
if not isinstance(e, dict) or e.get("kind") not in ("a", "wp"):
    sys.exit(1)
sc = e.get("script")
# every namespace path names the script site-<name> (wp-site-config.mjs siteNames, server-config.mjs): the entry must be
# THIS site, not another one the host happens to name
if sc != "site-" + sys.argv[1] or not re.fullmatch(r"[A-Za-z0-9_-]{1,63}", sc):
    sys.exit(1)
print("a" if e["kind"] == "a" else "b-dosql", sc)' "$s") || { echo "sample store: the registry entry for $HOST is not site $s (kind a or wp and script site-$s); nothing loaded" >&2; return 1; }
  read -r KIND SRC_SCRIPT <<< "$parsed"
  B=$(media_bucket "$s")
  EP="https://$ACCOUNT_ID.r2.cloudflarestorage.com"
}

# src_probe <kind> <token file>: the HTTP code of a read-only operator request with that token (000 when no answer).
# kind a: /_sqlimport?info=1 (the table prefix); b-dosql: /_dbcounts. Both answer 403 to a wrong token.
src_probe() {
  local path cfg code=""
  case "$1" in a) path="/_sqlimport?info=1" ;; *) path="/_dbcounts" ;; esac
  cfg=$(mktemp "$WORK/probe.XXXXXX") || return 1
  chmod 600 "$cfg"
  printf 'header = "x-spike-token: %s"\n' "$(cat "$2")" > "$cfg"
  code=$(curl -q -s -o /dev/null -m 60 -w '%{http_code}' -K "$cfg" "https://$HOST$path") || true
  rm -f "$cfg"
  printf '%s' "${code:-000}"
}

# src_registry_creds: the operator token and the admin password of a registry site, in a mode-700 directory
# (<SITE_CRED_DIR, else $XDG_STATE_HOME/pagefeather/sites, else ~/.local/state/pagefeather/sites>/<host>), and
# copied to $WORK/tok and $WORK/pw. Run it AFTER every refusal that changes nothing: it changes the site's secret.
src_registry_creds() {
  local dir tokf pwf code deadline
  # One directory per host, also under a SITE_CRED_DIR the operator names, so two sites never share a token or a password.
  dir=${SITE_CRED_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/pagefeather/sites}/$HOST
  if [ -e "$dir" ]; then
    [ -d "$dir" ] && [ ! -L "$dir" ] && src_mode700 "$dir" || { echo "sample store: $dir exists and is not a mode-700 directory of ours; fix it or remove it; nothing loaded" >&2; return 1; }
  else
    ( umask 077; mkdir -p "$dir" ) || { echo "sample store: cannot make $dir; nothing loaded" >&2; return 1; }
  fi
  tokf=$dir/spike_token; pwf=$dir/admin_password
  if [ -s "$tokf" ]; then
    src_mode600 "$tokf" || { echo "sample store: $tokf is not mode 600 or not ours; remove it or fix it; nothing loaded" >&2; return 1; }
    code=$(src_probe "$KIND" "$tokf")
    case "$code" in
      200) echo "sample store: the operator token in $tokf is accepted by $HOST; reused, no new secret set" ;;
      401|403) echo "sample store: the operator token in $tokf is no longer accepted ($code); setting a new one"; rm -f "$tokf" ;;
      *) echo "sample store: $HOST answered $code to the token check; nothing changed, nothing loaded" >&2; return 1 ;;
    esac
  fi
  if [ ! -s "$tokf" ]; then
    src_write_secret "$tokf.new" token || { rm -f "$tokf.new"; echo "sample store: cannot write the new token; nothing loaded" >&2; return 1; }
    python3 -I -c '
import json, os, sys
try:
    os.unlink(sys.argv[2])
except FileNotFoundError:
    pass
fd = os.open(sys.argv[2], os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
os.fchmod(fd, 0o600)
os.write(fd, json.dumps({"name": "SPIKE_TOKEN", "text": open(sys.argv[1]).read(), "type": "secret_text"}).encode())
os.close(fd)' "$tokf.new" "$WORK/secret.json" || { rm -f "$tokf.new" "$WORK/secret.json"; return 1; }
    code=$(api PUT "/workers/dispatch/namespaces/$SRC_NS/scripts/$SRC_SCRIPT/secrets" -H 'content-type: application/json' --data-binary "@$WORK/secret.json" | tail -1) || code=000
    rm -f "$WORK/secret.json"
    if [ "$code" != 200 ]; then
      rm -f "$tokf.new"
      echo "sample store: setting SPIKE_TOKEN on $SRC_SCRIPT was refused (HTTP $code); the site's token is unchanged; nothing loaded" >&2
      return 1
    fi
    mv "$tokf.new" "$tokf"   # the new value is kept from this point: the old one may already be dead
    echo "sample store: a new SPIKE_TOKEN is set on $SRC_SCRIPT ($SRC_NS); the old one no longer works once the new version is live"
    deadline=$((SECONDS + SRC_TOKEN_WAIT_S))
    while :; do
      code=$(src_probe "$KIND" "$tokf")
      [ "$code" = 200 ] && break
      if [ "$SECONDS" -ge "$deadline" ]; then
        echo "sample store: $HOST does not accept the new token after ${SRC_TOKEN_WAIT_S}s (last answer $code). The token is in $tokf. Nothing loaded; run the load again to re-check it." >&2
        return 1
      fi
      sleep "$SRC_TOKEN_POLL_S"
    done
    echo "sample store: $HOST accepts the new operator token (read back)"
  fi
  if [ -s "$pwf" ]; then
    src_mode600 "$pwf" || { echo "sample store: $pwf is not mode 600 or not ours; nothing loaded" >&2; return 1; }
  else
    src_write_secret "$pwf" password || { rm -f "$pwf"; echo "sample store: cannot write the admin password; nothing loaded" >&2; return 1; }
  fi
  ( umask 077; cat "$tokf" > "$WORK/tok"; cat "$pwf" > "$WORK/pw" ) || return 1
  SRC_TOKEN_FILE=$tokf; SRC_PW_FILE=$pwf
}

# src_import_direct: the bulk load of a site that deploy/wfp/site does not know: deploy/import.sh with the
# site's own origin and token (one process's environment, never argv). NAME="" so import.sh reads no Terraform state.
src_import_direct() {
  local dump=$WORK/store.sql iwork=$WORK/import
  VARIANT="$KIND" URL="https://$HOST" SPIKE_TOKEN="$(cat "$WORK/tok")" DUMP="$dump" WORK="$iwork" NAME="" "$ROOT/deploy/import.sh"
}
