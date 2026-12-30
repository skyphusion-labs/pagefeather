#!/bin/bash
# pc1202 stage s2, KIND A PREP. Runs on the LAPTOP, as strummer, BEFORE the box is created (the database is PlanetScale, reached with a password over TLS: no firewall rule, #1820).
# It is NEVER run on the box: the box gets no database name, no password and no route to the database (lead ruling, #1649).
# It does every database step kind a needs, and only those:
#   1. reads the table prefix and counts the orders (must be 900) with a SQL client, as the site's own database user;
#   2. reads the published products through the Store API (must be 2609);
#   3. reads /_ocversions status. A_OCV=1: if the table or its 3 triggers are not there, installs them and reads back. A_OCV=0 (PlanetScale, no triggers):
#      the passing state is NO table and NO trigger, checked by name; it never installs (kind a has no store import: /_sqlimport answers 409, #1478, so none is used);
#   4. makes the harness admin identity with pc_lib.py itself and puts its password hash into user ID 1 (ROW_COUNT must read 1);
#   5. writes two files OUTSIDE any git work tree, mode 600, never committed:
#        $A_PREP_OUT         the record: time, orders, products, versions state, build id, prefix (no secret)
#        $A_PREP_OUT.creds   two lines for the lead to append to the creds.env of the box: PC_ADMIN_PASSWORD_A=... and A_PREP_AT=...
# Inputs (environment; values are never printed):
#   A_MYSQL_ENV           a 0600 env file with MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE: on PlanetScale a password for the site's OWN database
#                         (`pscale password create <db> main <name> --role readwriter --ttl 2h`; host us-east.connect.psdb.cloud, not the aws.connect one). A file that
#                         group or others can read is refused. It never goes in the box creds.env (creds_keys_ok refuses any other key). Delete it, and the
#                         password, when the prep ends (ernst R10).
#   A_OCV                 0 or 1: the OBJECT_CACHE_VERSIONS the site records (0 on PlanetScale). No default: a wrong guess would install triggers or skip a check
#   A_URL                 https://wp-pc1202a.<subdomain>.workers.dev
#   A_SPIKE_TOKEN_FILE    a 0600 file holding the site's operator token (one line)
#   A_PREP_OUT            the record path (under ~/scratch, outside any repo)
# Run from the root of the integration checkout (it calls tests/plugins/pc_lib.py). NOT RUN yet: the first real run is s2.
set -euo pipefail
WANT_PRODUCTS=2609; WANT_ORDERS=900; SITE=pc1202a
log() { echo "$(date -u +%FT%TZ) $*" >&2; }
# BEGIN aprep
# The box reads its operator token from the R2 workspace. Check it before
# the laptop changes the database, and do not print the token.
a_state_ready() (
  export WFP_STATE=r2
  . deploy/wfp/lib.sh &&
    tfr_init site -input=false >/dev/null &&
    tfr site workspace select "$SITE" >/dev/null &&
    SITE_TF_WORKSPACE=$SITE tfr site output -raw spike_token >/dev/null
)
sqlcnf() {  # the database password goes through a 0600 defaults file in $RT, never argv; the trap removes $RT
  [ -f "$A_MYSQL_ENV" ] || { log "CHECK: no A_MYSQL_ENV file"; return 1; }
  [ "$(ls -ld "$A_MYSQL_ENV" | cut -c5-10)" = "------" ] || { log "CHECK: A_MYSQL_ENV is readable by group or others (it must be mode 0600)"; return 1; }
  set -a
  # shellcheck source=/dev/null
  . "$A_MYSQL_ENV"
  set +a
  case "$MYSQL_HOST$MYSQL_USER$MYSQL_DATABASE$MYSQL_PASSWORD" in *[\"\\]*) log "CHECK: a database value has a quote or backslash"; return 1;; esac
  [ -n "${MYSQL_HOST:-}" ] && [ -n "${MYSQL_USER:-}" ] && [ -n "${MYSQL_PASSWORD:-}" ] && [ -n "${MYSQL_DATABASE:-}" ] || { log "CHECK: the four database names are not all in the env file"; return 1; }
  : > "$RT/my.cnf"; chmod 600 "$RT/my.cnf"
  printf '[client]\nhost="%s"\nuser="%s"\npassword="%s"\ndatabase="%s"\nssl-mode=REQUIRED\n' "$MYSQL_HOST" "$MYSQL_USER" "$MYSQL_PASSWORD" "$MYSQL_DATABASE" >> "$RT/my.cnf"
}
mq() { mysql --defaults-extra-file="$RT/my.cnf" -N -B -e "$1"; }
ocv_complete() {  # the object-cache versions table is there, with exactly its 3 triggers, and the site calls it complete
  python3 -I -c 'import json,sys; d=json.loads(sys.argv[1]); sys.exit(0 if d.get("ok") is True and d.get("table") and len(d.get("triggers") or []) == 3 and d.get("complete") is True else 1)' "$1" 2>/dev/null
}
ocv_none() {  # #1820: the passing state of a site that records OBJECT_CACHE_VERSIONS=0: a real answer (ok true) with no table and no trigger. A table or a trigger fails it
  python3 -I -c 'import json,sys; d=json.loads(sys.argv[1]); sys.exit(0 if d.get("ok") is True and d.get("table") is False and d.get("triggers") == [] and d.get("complete") is False else 1)' "$1" 2>/dev/null
}
tokhdr() { printf 'header = "x-spike-token: %s"\n' "$(head -n 1 "$A_SPIKE_TOKEN_FILE")"; }
a_reads() {  # prefix, orders, products: a mismatch returns 60, 51 or 51 before anything is written
  PRE_A=$(mq "SELECT SUBSTRING(table_name, 1, CHAR_LENGTH(table_name) - 5) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name LIKE '%\\_users'") || PRE_A=""
  [[ $PRE_A =~ ^[A-Za-z0-9_]{1,40}$ ]] || { log "CHECK: the table prefix is unreadable or not one"; return 60; }
  ORDERS=$(mq "SELECT COUNT(*) FROM \`${PRE_A}wc_orders\`") || ORDERS=""
  [ "$ORDERS" = "$WANT_ORDERS" ] || { log "CHECK: orders are '$ORDERS', not $WANT_ORDERS: STOP"; return 51; }
  PRODUCTS=$(curl -q -s -o /dev/null -D - -m 120 "$A_URL/?rest_route=/wc/store/v1/products&per_page=1&nocache=$RANDOM" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-wp-total"{print $2}') || PRODUCTS=""
  [ "$PRODUCTS" = "$WANT_PRODUCTS" ] || { log "CHECK: published products (Store API) are '$PRODUCTS', not $WANT_PRODUCTS: STOP"; return 51; }
}
a_ocv() {  # the versions table: read, install if it is not complete, read back. Sets OCV to "present" or "installed", or "none" when A_OCV=0 and there is no table and no trigger.
  local st; OCV=present
  st=$(curl -q -s -f -m 60 -K <(tokhdr) "$A_URL/_ocversions?op=status") || st='{}'
  if [ "${A_OCV:-}" = 0 ]; then   # a site with no triggers: nothing to install, and a table or a trigger here is a state nobody expected
    ocv_none "$st" || { log "CHECK: A_OCV=0 but the versions state is not 'no table, no trigger': STOP"; return 52; }
    OCV=none; return 0
  fi
  if ! ocv_complete "$st"; then
    curl -q -s -f -m 120 -X POST -K <(tokhdr) "$A_URL/_ocversions?op=install" > /dev/null || { log "CHECK: the versions table install failed"; return 52; }
    st=$(curl -q -s -f -m 60 -K <(tokhdr) "$A_URL/_ocversions?op=status") || st='{}'
    ocv_complete "$st" || { log "CHECK: the versions table and its 3 triggers are not complete after the install"; return 52; }
    OCV=installed
  fi
}
a_build() {  # the build id the site reports; "unread" is recorded, not fatal. Kind a answers it at /_cron-build, field "worker", in the Worker.
  # NEVER /_build here: kind a has no such route, so a tokened /_build falls through to PHP with the operator token (B5, RV3-CREDS-LATE).
  BUILD=$(curl -q -s -f -m 60 -K <(tokhdr) "$A_URL/_cron-build" | python3 -I -c 'import json,re,sys; b=str(json.load(sys.stdin).get("worker") or ""); print(b if re.fullmatch(r"[A-Za-z0-9._-]{1,80}", b) else "unread")') || BUILD=unread
  [ -n "$BUILD" ] || BUILD=unread
}
a_identity() {  # the identity is made by pc_lib itself; its password hash goes into user ID 1 through the SQL client, the SQL on stdin
  local d=$RT/ident hash
  mkdir -m 700 "$d"
  python3 -I tests/plugins/pc_lib.py identity "$SITE" "$d/vals" "$d/env" "$d/rec" > /dev/null || { log "CHECK: pc_lib identity failed"; return 61; }
  PW=$(sed -n 's/^PC_ADMIN_PASSWORD=//p' "$d/env")
  [[ $PW =~ ^[A-Za-z0-9_-]{20,80}$ ]] || { log "CHECK: the identity password is not in the expected form"; return 61; }
  printf %s "$PW" | php -r '$p = stream_get_contents(STDIN); echo "\$wp" . password_hash(base64_encode(hash_hmac("sha384", $p, "wp-sha384", true)), PASSWORD_BCRYPT);' > "$d/hash" || { log "CHECK: php could not hash"; return 61; }
  python3 -I -c 'import re,sys; h=open(sys.argv[2]).read(); assert re.fullmatch(r"[A-Za-z0-9./$]{20,100}", h); print("UPDATE `%susers` SET `user_pass` = \x27%s\x27, `user_activation_key` = \x27\x27 WHERE `ID` = 1; SELECT ROW_COUNT();" % (sys.argv[1], h))' "$PRE_A" "$d/hash" > "$d/q.sql" || { log "CHECK: the hash is not in the expected form"; return 61; }
  hash=$(mysql --defaults-extra-file="$RT/my.cnf" -N -B < "$d/q.sql") || { log "CHECK: the identity UPDATE failed"; return 61; }
  [ "$hash" = 1 ] || { log "CHECK: the identity UPDATE changed $hash rows, not 1"; return 61; }
}
a_outside_git() {  # the record and the creds lines are never committed: refuse a path inside any git work tree
  local dir; dir=$(dirname "$1")
  [ -d "$dir" ] || { log "CHECK: $dir does not exist"; return 70; }
  if [ "$(cd "$dir" && git rev-parse --is-inside-work-tree 2>/dev/null || echo false)" = true ]; then log "CHECK: $1 is inside a git work tree: refused"; return 70; fi
}
a_write() {  # the record (no secret) and the two creds lines, both 0600
  AT=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  ( umask 077
    python3 -I -c 'import json,sys; at,orders,products,ocv,build,prefix,out=sys.argv[1:8]; open(out,"w").write(json.dumps({"at":at,"orders":int(orders),"products":int(products),"versions_table":ocv,"build":build,"prefix":prefix,"load_path":"SQL client load in s1 from the laptop, #1478"},sort_keys=True)+"\n")' "$AT" "$ORDERS" "$PRODUCTS" "$OCV" "$BUILD" "$PRE_A" "$A_PREP_OUT"
    printf 'PC_ADMIN_PASSWORD_A=%s\nA_PREP_AT=%s\n' "$PW" "$AT" > "$A_PREP_OUT.creds" )
  chmod 600 "$A_PREP_OUT" "$A_PREP_OUT.creds"
}
a_prep() {
  a_outside_git "$A_PREP_OUT" && a_outside_git "$A_PREP_OUT.creds" || return $?
  a_state_ready 2>/dev/null || {
    log "CHECK: cannot read the operator token for $SITE from R2 state. Add the workspace with WFP_STATE=r2 or move it to R2 before prep."
    return 71
  }
  sqlcnf && a_reads && a_ocv && a_build && a_identity && a_write
}
# END aprep
if [ "${A_PREP_SOURCE_ONLY:-0}" != 1 ]; then
  for v in A_MYSQL_ENV A_URL A_SPIKE_TOKEN_FILE A_PREP_OUT A_OCV; do [ -n "${!v:-}" ] || { log "CHECK: $v is not set"; exit 2; }; done
  case $A_OCV in 0|1) ;; *) log "CHECK: A_OCV is not 0 or 1"; exit 2;; esac
  [ -f tests/plugins/pc_lib.py ] || { log "CHECK: run this from the root of the integration checkout"; exit 2; }
  RT=$(mktemp -d "${TMPDIR:-/tmp}/a-prep.XXXXXX"); chmod 700 "$RT"; trap 'rm -rf "$RT"' EXIT
  a_prep || { prc=$?; log "kind a prep FAILED (exit $prc): nothing is to be handed to the box"; rm -f "$A_PREP_OUT" "$A_PREP_OUT.creds"; exit "$prc"; }
  log "kind a prep ok at $AT: record $A_PREP_OUT, creds lines $A_PREP_OUT.creds (append them to the box creds.env)"
fi
