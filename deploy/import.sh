#!/bin/bash
# Import an existing WordPress site's database into a deploy/ site (issue #31).
#
#   URL=https://my-site.acct.workers.dev SPIKE_TOKEN=... DUMP=site.sql ./deploy/import.sh
#   URL=... NAME=my-site DUMP=site.sql ./deploy/import.sh   (SPIKE_TOKEN from Terraform)
#
# VARIANT: b-dosql (the database is the PHP object's SQLite), c1 (SQLite in
# the container, Litestream to R2; two phases, see deploy/import/c1.sh), or a
# (MySQL or MariaDB through Hyperdrive, a2 included; see deploy/import/mysql.sh).
# Other variants stop with an error; see deploy/import/README.md.
#
# DUMP is the output of "mysqldump --hex-blob" or "wp db export --hex-blob"
# of the source site. The source site is only read; nothing here connects to it.
#
# Steps: driver checkout -> dump to SQLite (wp_ prefix) -> site address to the
# new origin -> SQLite to a dbmove dump -> import into the object (replaces its
# database) -> export again and compare the rows of each table -> GET / and
# check the title. Work files go to WORK (default a private directory removed on exit, except after a DRY_RUN that printed the deploy.sh line: that one is kept, and its path and rm line are printed);
# they hold the site's data (user e-mail addresses, password hashes), so the
# script makes the directory mode 700 and tells you to remove it.
#
# CONTENT (optional) is a tar archive of the source's wp-content. With it, the
# script prints the deploy.sh line that builds the site's theme and active
# plugins in (IMPORT_CONTENT, IMPORT_THEMES, IMPORT_PLUGINS), and puts
# wp-content/uploads into the site's R2 media bucket (MEDIA=1 site; needs NAME,
# CLOUDFLARE_API_TOKEN and ACCOUNT_ID for the short-lived R2 key).
#
# SOURCE_MEDIA_BUCKET pulls uploads from an offloaded S3-compatible bucket.
# SOURCE_S3_ENDPOINT, SOURCE_S3_REGION, SOURCE_S3_PREFIX and SOURCE_MEDIA_CRED_FILE
# identify the source. CONTENT or SSH can still supply local uploads and code.
#
# BUNDLE is a transfer archive from deploy/import/transfer-bundle.py. It
# supplies DUMP and CONTENT together for a or b-dosql.
#
# SSH input: SSH=<user@host> SSH_WP=<WordPress directory on the server> in
# place of DUMP and CONTENT. The script runs deploy/import/remote-export.sh on
# the server over SSH; it only reads there (no file, no lock, no temp file),
# and the database password never leaves the server. The dump and the
# wp-content archive land in WORK. SSH_CMD (default ssh) can add options, for
# example "ssh -p 2222 -i ~/.ssh/key". SSH_CONTENT=0 skips wp-content.
# SSH_EXCLUDE replaces the folders of wp-content that are not copied (default:
# cache upgrade ai1wm-backups updraft backups-dup-lite wflogs).
#
# SQLITE input: SQLITE=<file> in place of DUMP, for a source that is already
# SQLite made by the sqlite-database-integration driver (a c1 container store,
# or its Litestream replica restored to a file). Variant b-dosql only.
# deploy/import/sqlite-source.php copies it (the file is only read) and writes
# the same report as a dump; it refuses a prefix other than wp_, a driver newer
# than the pinned one, a non-empty WAL beside the file and a multisite network.
#
# Media target from the caller: MEDIA_BUCKET, R2_ENDPOINT, R2_KEY_ID and
# R2_SECRET together, in place of NAME, put the uploads with a key the caller
# made and deletes (deploy/wfp "site import" does this for a WfP site).
#
# Pending order emails: the source's pending woocommerce-emails actions are marked
# canceled (step 3b, issue #364); IMPORT_KEEP_PENDING_EMAILS=1 keeps them pending.
#
# Options: OLD_ORIGIN (default: the home option of the dump), DRY_RUN=1 (stop
# before the import; print what would change), SKIP_MEDIA=1 (do not send the
# uploads; the script says that the images are missing).
set -euo pipefail
# These commands use existing database bindings and never need the PlanetScale service token.
unset PLANETSCALE_SERVICE_TOKEN PLANETSCALE_SERVICE_TOKEN_ID
ROOT=$(cd "$(dirname "$0")/.." && pwd)
APP="$ROOT/runtime"
IMP="$ROOT/deploy/import"
# #2235: NAME is optional here (a caller can give the media target instead); when it is set it has the one shape rule.
# shellcheck source=lib/site-name.sh
. "$ROOT/deploy/lib/site-name.sh"
[ -z "${NAME:-}" ] || site_name_check || exit 2
VARIANT=${VARIANT:-b-dosql}
BUNNY_MYSQL_IMPORT=0
if [ "$VARIANT" = bunny-mysql ]; then
  VARIANT=a
  BUNNY_MYSQL_IMPORT=1
  export A_LOAD_VIA=mysql
  export MEDIA_PROTOCOL=${MEDIA_PROTOCOL:-bunny}
elif [ "$VARIANT" = bunny-sqlite ]; then
  export MEDIA_PROTOCOL=${MEDIA_PROTOCOL:-bunny}
fi
if [ -n "${BUNDLE:-}" ]; then
  [ -z "${DUMP:-}${SQLITE:-}${SSH:-}${CONTENT:-}" ] || { echo "BUNDLE replaces DUMP and CONTENT. Give BUNDLE by itself, or use DUMP, SSH or SQLITE." >&2; exit 2; }
  [ -f "$BUNDLE" ] && [ -r "$BUNDLE" ] || { echo "cannot read BUNDLE=$BUNDLE" >&2; exit 2; }
  [ "$VARIANT" != c1 ] || { echo "BUNDLE import supports a, b-dosql, d1 and bunny-sqlite" >&2; exit 2; }
elif [ -n "${SQLITE:-}" ]; then
  [ -z "${DUMP:-}" ] && [ -z "${SSH:-}" ] || { echo "SQLITE replaces DUMP and SSH: set one of them" >&2; exit 2; }
  [ -r "$SQLITE" ] || { echo "cannot read SQLITE=$SQLITE" >&2; exit 2; }
  case "$VARIANT" in b-dosql|d1|bunny-sqlite) ;; *) echo "SQLITE input supports b-dosql, d1 and bunny-sqlite" >&2; exit 2 ;; esac
elif [ -n "${SSH:-}" ]; then
  : "${SSH_WP:?set SSH_WP to the WordPress directory on the server}"
  [ -z "${DUMP:-}" ] && [ -z "${CONTENT:-}" ] || { echo "SSH replaces DUMP and CONTENT: set one or the other" >&2; exit 2; }
else
  : "${DUMP:?set DUMP to the mysqldump file (or SSH and SSH_WP, or SQLITE)}"
  [ -r "$DUMP" ] || { echo "cannot read DUMP=$DUMP" >&2; exit 2; }
fi
if [ "$VARIANT" = a ] && [ -n "${BUNDLE:-}" ]; then export A_LOAD_VIA=${A_LOAD_VIA:-mysql}; fi
case "$VARIANT" in
  d1) : "${D1_DATABASE:?set D1_DATABASE}" "${D1_CONFIG:?set D1_CONFIG to the Wrangler config}" ;;
  bunny-sqlite) : "${BUNNY_SQL_URL:?set BUNNY_SQL_URL}" "${BUNNY_SQL_TOKEN_FILE:?set BUNNY_SQL_TOKEN_FILE}" ;;
  b-dosql|c1|a) ;;
  *) echo "VARIANT=$VARIANT: import supports a, b-dosql, c1, d1 and bunny-sqlite" >&2; exit 2 ;;
esac

# PHP needs pdo_sqlite for every input (#2215): without it the dump step dies with "could not find driver" and exit 255.
# c1 phase 2 (VERIFY) runs no PHP. The pipe is read from a variable so grep -q cannot SIGPIPE php under pipefail.
if [ -z "${VERIFY:-}" ]; then
  php_mods=$(php -m 2>/dev/null) || { echo "php (the CLI) is not installed or does not run: install php-cli and php-sqlite3 (Ubuntu or Debian), or Homebrew php (macOS)" >&2; exit 2; }
  grep -qx pdo_sqlite <<<"$php_mods" || { echo "php has no pdo_sqlite extension, which import needs. Ubuntu or Debian: sudo apt-get install -y php-sqlite3. macOS: Homebrew php includes it. Check: php -m | grep -x pdo_sqlite" >&2; exit 2; }
fi

: "${URL:?set URL to the site address that deploy.sh printed}"
# Terraform state of the site, as deploy.sh keeps it (DEPLOY_STATE; tf-backend.sh).
TF="$ROOT/deploy/terraform"
# #2251: the same child-env list as deploy.sh. tf_init (tf-backend.sh) unsets PF_NOSECRET_INIT_VARS in its init subshell, so
# without this file terraform init in import.sh would hold the Cloudflare token and the database values.
# shellcheck source=SCRIPTDIR/lib/child-env.sh
. "$ROOT/deploy/lib/child-env.sh"
# shellcheck source=SCRIPTDIR/tf-backend.sh
. "$ROOT/deploy/tf-backend.sh"
TF_READY=""
tf_ready() { [ -n "$TF_READY" ] || { site_state "$TF" && TF_READY=1; }; }
tfi() { (cd "$TF" && terraform workspace select "$NAME" >/dev/null && terraform "$@"); }
# Direct SQLite providers use their own database credentials, not a Worker operator token.
case "$VARIANT:$BUNNY_MYSQL_IMPORT" in
  d1:*|bunny-sqlite:*|a:1) ;;
  *)
    if [ -z "${SPIKE_TOKEN:-}" ] && [ -n "${NAME:-}" ]; then
      tf_ready || exit 1
      SPIKE_TOKEN=$(tfi output -raw spike_token)
    fi
    : "${SPIKE_TOKEN:?set SPIKE_TOKEN}"
    export SPIKE_TOKEN
    ;;
esac
NEW_ORIGIN=$(python3 -c 'import sys,urllib.parse as u; p=u.urlsplit(sys.argv[1]); print(f"{p.scheme}://{p.netloc}")' "$URL")
URL=$NEW_ORIGIN

umask 077
DEFAULT_WORK=
MYSQL_STAGE_DIR=
cleanup_import() {
  [ -z "$MYSQL_STAGE_DIR" ] || rm -rf -- "$MYSQL_STAGE_DIR"
  [ -z "$DEFAULT_WORK" ] && return 0
  # A dry run that printed the deploy.sh line (it writes import-line.txt) keeps its work directory: the line's
  # IMPORT_CONTENT path is in it, and step 3 of the README needs that path to exist (pagefeather#2422).
  if [ -n "${DRY_RUN:-}" ] && [ -s "$DEFAULT_WORK/import-line.txt" ]; then
    printf 'kept for the deploy line above (it holds the site data): %s\nremove it after the deploy: rm -rf -- %q\n' "$DEFAULT_WORK" "$DEFAULT_WORK"
  else
    rm -rf -- "$DEFAULT_WORK"
  fi
}
trap cleanup_import EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
if [ -z "${WORK:-}" ]; then
  if [ "$VARIANT" = c1 ] && { [ -n "${VERIFY:-}" ] || [ -z "${DRY_RUN:-}" ]; }; then
    echo "c1 needs an explicit WORK directory for both the seed and verification steps" >&2
    exit 2
  fi
  DEFAULT_WORK=$(mktemp -d "${TMPDIR:-/tmp}/wp-import.XXXXXX")
  WORK=$DEFAULT_WORK
else
  case "$WORK" in -*) WORK=./$WORK ;; esac
  mkdir -p -- "$WORK"
  chmod 700 "$WORK"
fi
echo "work files: $WORK"

# Kind a client load (#1478): write the login into a mode-600 option file NOW and unset MYSQL_PASSWORD, so no later child
# (terraform, curl, php, python, the R2 steps) inherits it; only the mysql step reads the file. A loader that staged it
# already (tests/fixtures/load-sample-store.sh) sets MYSQL_STAGED_CNF and owns the directory. The directory goes on EXIT
# and on INT, TERM and HUP, also when this script is run directly.
if [ "$VARIANT" = a ] && [ "${A_LOAD_VIA:-}" = mysql ] && [ -z "${MYSQL_STAGED_CNF:-}" ]; then
  # shellcheck source=SCRIPTDIR/import/mysql-login.sh
  . "$IMP/mysql-login.sh"
  mysql_login_stage "$WORK" || exit 1
fi
# A staged login from the environment (the loader made it) is checked NOW, before any step: it must be this run's own.
if [ "$VARIANT" = a ] && [ "${A_LOAD_VIA:-}" = mysql ] && [ -n "${MYSQL_STAGED_CNF:-}" ]; then
  # shellcheck source=SCRIPTDIR/import/mysql-login.sh
  . "$IMP/mysql-login.sh"
  mysql_login_check || exit 1
fi

if [ -n "${BUNDLE:-}" ]; then
  python3 -I "$IMP/transfer-bundle.py" unpack "$BUNDLE" "$WORK/transfer"
  if [ -f "$WORK/transfer/database.sqlite" ]; then
    if [ "$VARIANT" = a ]; then
      : "${NATIVE_DDL:?importing a SQLite archive into MySQL needs NATIVE_DDL from the destination}"
      DUMP="$WORK/transfer/database.sql"
      python3 -I "$IMP/dosql-to-mysqldump.py" --sqlite "$WORK/transfer/database.sqlite" --ddl "$NATIVE_DDL" --out "$DUMP"
    else
      SQLITE="$WORK/transfer/database.sqlite"
    fi
  else
    DUMP="$WORK/transfer/database.sql"
  fi
  CONTENT="$WORK/transfer/wp-content.tar.gz"
  if [ -r "$WORK/transfer/media-types.tsv" ]; then
    export R2_TYPES_FILE="$WORK/transfer/media-types.tsv" R2_TYPES_FILE_SAFE=1
  fi
fi

# 0. SSH input: read the source over SSH (deploy/import/remote-export.sh).
if [ -n "${SSH:-}" ]; then
  read -r -a ssh_cmd <<< "${SSH_CMD:-ssh}"
  # ssh joins the remote arguments into one command line: quote each.
  remote() { "${ssh_cmd[@]}" "$SSH" "bash -s -- $(printf '%q ' "$SSH_WP" "$@")" < "$IMP/remote-export.sh"; }
  echo "ssh: reading the database of $SSH:$SSH_WP (read-only)"
  remote db > "$WORK/source.sql"
  grep -q '^CREATE TABLE ' "$WORK/source.sql" || { echo "ssh: the dump from $SSH has no CREATE TABLE" >&2; exit 1; }
  DUMP="$WORK/source.sql"
  echo "ssh: dump $(wc -c < "$DUMP" | tr -d ' ') bytes"
  if [ "${SSH_CONTENT:-1}" != 0 ]; then
    echo "ssh: reading wp-content (read-only)"
    remote content ${SSH_EXCLUDE:+"$SSH_EXCLUDE"} > "$WORK/source-wp-content.tar.gz"
    CONTENT="$WORK/source-wp-content.tar.gz"
    echo "ssh: wp-content archive $(wc -c < "$CONTENT" | tr -d ' ') bytes"
  fi
fi
# c1, phase 2: the seed phase made the files in WORK; only the check runs.
if [ "$VARIANT" = c1 ] && [ -n "${VERIFY:-}" ]; then
  # shellcheck source=SCRIPTDIR/import/c1.sh
  . "$IMP/c1.sh"
  code=$(curl -q -s -m 120 -A wp-on-cf-import/1 -o /dev/null -w '%{http_code}' "$URL/?nocache=import$RANDOM")
  echo "GET / -> $code"; [ "$code" = 200 ] || { echo "the home page is not 200" >&2; exit 1; }
  exit 0
fi

# 1. The driver at the ref the build uses, so its _wp_sqlite_* tables match.
REF=$(sed -n 's/^SQLITE_DI_REF=//p' "$APP/build.sh")
if [ "$VARIANT" = c1 ]; then
  C1REF=$(sed -n 's/^SQLITE_DI_REF=//p' "$ROOT/research/c1-woo-container/build.sh")
  [ "$C1REF" = "$REF" ] || { echo "c1 pins SQLITE_DI_REF=$C1REF, b2 pins $REF: the seed must be made with c1's ref" >&2; exit 1; }
fi
DRV="$APP/build/cache/sqlite-database-integration"
[ -d "$DRV/.git" ] || git clone -q https://github.com/WordPress/sqlite-database-integration "$DRV"
[ "$(git -C "$DRV" rev-parse --short=7 HEAD)" = "${REF:0:7}" ] || git -C "$DRV" checkout -q "$REF"

# 2. Dump to SQLite. The MySQL-on-SQLite parser builds an AST of the whole
# dump, so a real store's dump needs more than PHP's default 128 MB CLI limit
# (measured 2026-11-07: a 300-product, 200-order WooCommerce dump exhausted
# 128 MB). IMPORT_PHP_MEM overrides; -1 removes the cap.
if [ -n "${SQLITE:-}" ]; then
  php "$IMP/sqlite-source.php" "$DRV" "$SQLITE" "$WORK/site.sqlite" > "$WORK/report.json"
else
  # #5286: a SQLite target cannot compute a generated column, and the step refuses the dump. MySQL (variant a) can.
  IMPORT_GENERATED_OK=$([ "$VARIANT" != a ] || echo 1) \
  php -d memory_limit="${IMPORT_PHP_MEM:-2048M}" "$IMP/dump-to-sqlite.php" "$DRV" "$DUMP" "$WORK/site.sqlite" > "$WORK/report.json"
fi
python3 - "$WORK/report.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
s = r["site"]
print(f"prefix {r['prefix']}" + (" -> wp_" if r["renamed"] else "") + f", {r['statements']} statements, {sum(r['rows'].values())} rows in {len(r['rows'])} tables")
print(f"home {s['home']}  siteurl {s['siteurl']}")
print(f"theme {s['stylesheet']} (parent {s['template']})")
print("active plugins: " + (", ".join(s["active_plugins"] or []) or "none"))
if r["without_prefix"]:
    print("tables without the prefix (kept): " + ", ".join(r["without_prefix"]))
PY

# 2b. The source must not be newer than the build (#2215): WordPress sends every admin page to upgrade.php when the
# database version is not the code's. The report has the source's db_version for every input (DUMP, SSH, SQLITE).
# The build's value comes from the build's own wp-includes/version.php (or the cached zip of the pinned version).
# IMPORT_SKIP_VERSION_CHECK=1 skips it (the offline tests of the wiring use it; do not set it for a real import).
if [ "${IMPORT_SKIP_VERSION_CHECK:-0}" != 1 ]; then
  if [ "$VARIANT" = c1 ]; then VBUILD="$ROOT/research/c1-woo-container/build.sh"; else VBUILD="$APP/build.sh"; fi
  VPIN=$(sed -n 's/^WP_VERSION=//p' "$VBUILD")
  [ -n "$VPIN" ] || { echo "no WP_VERSION in $VBUILD" >&2; exit 1; }
  if [ "$VARIANT" = c1 ]; then VWP="$ROOT/research/c1-woo-container/build/wordpress"; else VWP="$APP/build/wordpress"; fi
  python3 -I "$IMP/version-check.py" "$WORK/report.json" "$VWP" "$APP/build/cache/wordpress-$VPIN.zip" "$VPIN"
fi

# 3. The site address. Home and siteurl must be one origin with no path.
OLD_ORIGIN=${OLD_ORIGIN:-$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["site"]["home"] or "")' "$WORK/report.json")}
SITEURL=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["site"]["siteurl"] or "")' "$WORK/report.json")
[ "${SITEURL%/}" = "${OLD_ORIGIN%/}" ] || { echo "siteurl ($SITEURL) is not home ($OLD_ORIGIN): WordPress in a subdirectory is not supported" >&2; exit 1; }
OLD_ORIGIN=${OLD_ORIGIN%/}
SRC_CONTENT=""
MEDIA_CONTENT=""
if [ -n "${CONTENT:-}" ]; then
  python3 -I "$IMP/untar.py" "$CONTENT" "$WORK/content"
  SRC_CONTENT="$WORK/content/wp-content"
fi
MEDIA_REWRITE=()
if [ -n "${MEDIA_FROM_URL:-}" ]; then MEDIA_REWRITE=(--media-from-url "$MEDIA_FROM_URL"); fi
if [ -n "$SRC_CONTENT" ] && [ -d "$SRC_CONTENT/fonts" ]; then
  python3 -I "$IMP/media-pull.py" merge "$SRC_CONTENT/fonts" "$SRC_CONTENT/uploads/fonts"
  MEDIA_REWRITE+=(--legacy-fonts)
fi
python3 "$IMP/search-replace.py" "$WORK/site.sqlite" "$OLD_ORIGIN" "$NEW_ORIGIN" ${MEDIA_REWRITE[@]+"${MEDIA_REWRITE[@]}"} ${DRY_RUN:+--dry-run} | tee "$WORK/replace.json"

# 3b. The source site's pending order emails (issue #364): WooCommerce's deferred emails in the
# woocommerce-emails group belong to the source site, so the new site would send them late or a
# second time. They are marked canceled, never deleted. IMPORT_KEEP_PENDING_EMAILS=1 keeps them.
# Variant a builds its statements from the dump, not from this copy: mysql.sh marks them there,
# with the ids from this copy (mysql-prepare.py --emails).
if [ "$VARIANT" != a ]; then
  python3 "$IMP/cancel-emails.py" "$WORK/site.sqlite" ${DRY_RUN:+--dry-run} $([ "${IMPORT_KEEP_PENDING_EMAILS:-0}" = 1 ] && echo --keep) | tee "$WORK/emails.txt"
  [ "${PIPESTATUS[0]}" = 0 ] || { echo "the pending email step failed" >&2; exit 1; }
fi

# Uploads, with CONTENT: into the media bucket through the S3 API, with a
# temporary R2 credential for that bucket only (#1031, deploy/wfp/r2_temp.py).
# Used by step 6b, and by deploy/import/c1.sh in the c1 seed phase.
media_step() {
  if [ -n "$MEDIA_CONTENT" ] && [ -d "$MEDIA_CONTENT/uploads" ] && [ -n "${SKIP_MEDIA:-}" ]; then
    echo "media: SKIP_MEDIA is set: the uploads are NOT in R2, so the site's images are missing"
  elif [ -n "$MEDIA_CONTENT" ] && [ -d "$MEDIA_CONTENT/uploads" ] && [ -n "${MEDIA_BUCKET:-}" ] &&
       { [ -n "${R2_CRED_FILE:-}" ] || [ -n "${R2_KEY_ID:-}${R2_SECRET:-}" ]; }; then
    # The caller made the key (deploy/wfp "site import", from the site's own
    # workspace) and deletes it after: this step reads no Terraform state.
    # The key: R2_KEY_ID and R2_SECRET, or R2_CRED_FILE (a temporary credential, deploy/wfp #273,
    # with R2_CRED_REFRESH to mint a fresh one on a refusal).
    : "${R2_ENDPOINT:?MEDIA_BUCKET needs R2_ENDPOINT}"
    if [ -n "${R2_CRED_FILE:-}" ]; then
      [ -r "$R2_CRED_FILE" ] || { echo "MEDIA_BUCKET: R2_CRED_FILE $R2_CRED_FILE is not readable" >&2; exit 1; }
      export R2_CRED_FILE R2_CRED_REFRESH="${R2_CRED_REFRESH:-}"
    else
      : "${R2_KEY_ID:?MEDIA_BUCKET needs R2_KEY_ID or R2_CRED_FILE}" "${R2_SECRET:?MEDIA_BUCKET needs R2_SECRET}"
      export R2_KEY_ID R2_SECRET
    fi
    MEDIA_VERIFY_SHA256=1 "$IMP/media.sh" "$R2_ENDPOINT" "$MEDIA_BUCKET" "$MEDIA_CONTENT"
    MEDIA_VERIFY_SHA256=1 "$IMP/media.sh" "$R2_ENDPOINT" "$MEDIA_BUCKET" "$MEDIA_CONTENT" | tee "$WORK/media-check.txt"
    grep -q '^media: 0 sent, [0-9]* already there, 0 failed$' "$WORK/media-check.txt" || { echo "media: the check run sent files again" >&2; exit 1; }
  elif [ -n "$MEDIA_CONTENT" ] && [ -d "$MEDIA_CONTENT/uploads" ]; then
    [ "${MEDIA_PROTOCOL:-s3}" = s3 ] || { echo "media: supply a private credential file for this storage provider" >&2; exit 2; }
    : "${CLOUDFLARE_API_TOKEN:?set CLOUDFLARE_API_TOKEN}"
    export CLOUDFLARE_ACCOUNT_ID=${CLOUDFLARE_ACCOUNT_ID:-${ACCOUNT_ID:?set ACCOUNT_ID or CLOUDFLARE_ACCOUNT_ID}}
    if [ -n "${MEDIA_BUCKET:-}" ]; then
      BUCKET=$MEDIA_BUCKET
      EP=${R2_ENDPOINT:-https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com}
      [ "$EP" = "https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com" ] ||
        { echo "media: a custom endpoint needs its own credential file" >&2; exit 2; }
    else
      : "${NAME:?set NAME or MEDIA_BUCKET to put the uploads in R2, or SKIP_MEDIA=1}"
      tf_ready || exit 1
      BUCKET=$(tfi output -raw media_bucket)
      EP=$(tfi output -raw r2_endpoint)
      [ -n "$BUCKET" ] || { echo "$NAME has no media bucket: deploy it with MEDIA=1" >&2; exit 1; }
    fi
    # The key (#1031): a temporary R2 credential for this one bucket, minted from the deploy token
    # (deploy/wfp/r2_temp.py, #273, as deploy/wfp "site import" does). It needs R2 Storage Write,
    # not API Tokens Write (the account token of media-import.tf, removed). It cannot be revoked
    # alone, so it expires after R2_TEMP_TTL (21600 s, the deploy/wfp import value); media.sh mints
    # a fresh one on a refusal. The file is mode 600 in WORK (mode 700) and removed after the step.
    local cf="$WORK/r2-temp.cred" ttl=${R2_TEMP_TTL:-21600}
    python3 -I "$ROOT/deploy/wfp/r2_temp.py" mint "$BUCKET" "$ttl" "$cf" || { echo "media: no temporary R2 credential for $BUCKET (the deploy token needs Workers R2 Storage Write); nothing was sent" >&2; exit 1; }
    export R2_CRED_FILE=$cf R2_CRED_REFRESH
    R2_CRED_REFRESH=$(printf 'python3 -I %q mint %q %q %q' "$ROOT/deploy/wfp/r2_temp.py" "$BUCKET" "$ttl" "$cf")
    MEDIA_VERIFY_SHA256=1 "$IMP/media.sh" "$EP" "$BUCKET" "$MEDIA_CONTENT"
    # The second run is the check: every file is there with its size.
    MEDIA_VERIFY_SHA256=1 "$IMP/media.sh" "$EP" "$BUCKET" "$MEDIA_CONTENT" | tee "$WORK/media-check.txt"
    grep -q '^media: 0 sent, [0-9]* already there, 0 failed$' "$WORK/media-check.txt" || { echo "media: the check run sent files again" >&2; exit 1; }
    rm -f "$cf" "$cf.flock" "$cf.minted"; unset R2_CRED_FILE R2_CRED_REFRESH
    echo "media: the temporary credential file is removed; the credential expires within $ttl s"
  fi
}

# 4. The theme and plugins must be in the build: the import does not add them.
# This reads the local build (runtime/build, or for c1
# research/c1-woo-container/build), so build what you deployed. With CONTENT (a
# wp-content archive), the archive is extracted and the deploy.sh line that
# builds the theme and plugins in is printed (and kept in WORK/import-line.txt).
# For c1 the deploy comes after the seed, with that line, so a theme or plugin
# may be in the c1 build or in the archive.
if [ -n "${SOURCE_MEDIA_BUCKET:-}" ] && [ -z "${DRY_RUN:-}${SKIP_MEDIA:-}" ]; then
  [ "$VARIANT" != c1 ] || { echo "media source: use variant a or b-dosql for S3 import" >&2; exit 2; }
  SOURCE_ACCT=${CLOUDFLARE_ACCOUNT_ID:-${ACCOUNT_ID:-}}
  SOURCE_EP=${SOURCE_S3_ENDPOINT:-${SOURCE_ACCT:+https://$SOURCE_ACCT.r2.cloudflarestorage.com}}
  : "${SOURCE_EP:?set SOURCE_S3_ENDPOINT or CLOUDFLARE_ACCOUNT_ID}"
  # shellcheck source=SCRIPTDIR/import/media-source.sh
  . "$IMP/media-source.sh"
  MEDIA_PROTOCOL=${SOURCE_MEDIA_PROTOCOL:-s3} pull_media_source "$SOURCE_EP" "$SOURCE_MEDIA_BUCKET" "${SOURCE_S3_PREFIX-uploads/}" \
    "${SOURCE_S3_REGION:-auto}" "${SOURCE_MEDIA_CRED_FILE:-}" "$WORK/bucket-content" "$WORK/source-media.json" || exit $?
  if [ -n "$SRC_CONTENT" ]; then
    python3 -I "$IMP/media-pull.py" merge "$WORK/bucket-content/uploads" "$SRC_CONTENT/uploads"
  else
    MEDIA_CONTENT="$WORK/bucket-content"
  fi
  if [ -n "${R2_TYPES_FILE:-}" ]; then
    cat "$R2_TYPES_FILE" "$WORK/source-media.json.types" > "$WORK/merged-media-types.tsv"
    export R2_TYPES_FILE="$WORK/merged-media-types.tsv"
  else
    export R2_TYPES_FILE="$WORK/source-media.json.types"
  fi
  export R2_TYPES_FILE_SAFE=1
fi
MEDIA_CONTENT=${MEDIA_CONTENT:-$SRC_CONTENT}
BUILD_WC="$APP/build/wordpress/wp-content"
[ "$VARIANT" != c1 ] || BUILD_WC="$ROOT/research/c1-woo-container/build/wordpress/wp-content"
VARIANT=$VARIANT BUNNY_MYSQL_IMPORT=$BUNNY_MYSQL_IMPORT python3 - "$WORK/report.json" "$BUILD_WC" "$SRC_CONTENT" "$WORK/import-line.txt" <<'PY'
import json, os, shlex, sys, zipfile
r = json.load(open(sys.argv[1]))["site"]
wc, src, line_file = sys.argv[2], sys.argv[3], sys.argv[4]
c1 = os.environ.get("VARIANT") == "c1"
themes = sorted({t for t in (r["template"], r["stylesheet"]) if t})
plugins = r["active_plugins"] or []
names = sorted({p.split("/", 1)[0] for p in plugins})
bunny = os.environ["VARIANT"] == "bunny-sqlite" or os.environ["BUNNY_MYSQL_IMPORT"] == "1"
build_zip = os.environ.get("BUNNY_BUILD_ARCHIVE") if bunny else None
entries = set()
if build_zip:
    with zipfile.ZipFile(build_zip) as archive:
        entries = set(archive.namelist())
def there(kind, name):
    sub = "themes" if kind == "theme" else "plugins"
    if build_zip:
        path = f"wordpress/wp-content/{sub}/{name}"
        return any(entry.startswith(path + "/") for entry in entries) if kind == "theme" else path in entries
    test = os.path.isdir if kind == "theme" else os.path.exists
    return test(os.path.join(wc, sub, name)) or (c1 and src and test(os.path.join(src, sub, name)))
missing = [f"theme {t}" for t in themes if not there("theme", t)]
missing += [f"plugin {p}" for p in plugins if not there("plugin", p)]
if src and (missing or not build_zip):
    absent = [f"theme {t}" for t in themes if not os.path.isdir(os.path.join(src, "themes", t))]
    absent += [f"plugin {p}" for p in plugins if not os.path.exists(os.path.join(src, "plugins", p))]
    if absent:
        print("NOT IN THE ARCHIVE either: " + ", ".join(absent))
    # Only what the archive has: content.sh refuses a name it cannot find.
    t_in = [t for t in themes if os.path.isdir(os.path.join(src, "themes", t))]
    p_in = [n for n in names if n != "sqlite-database-integration" and os.path.exists(os.path.join(src, "plugins", n))]
    line = f"IMPORT_CONTENT={shlex.quote(src)} IMPORT_THEMES={shlex.quote(' '.join(t_in))} IMPORT_PLUGINS={shlex.quote(' '.join(p_in))}"
    open(line_file, "w").write(line + "\n")
    print("to build the site's theme and plugins in, deploy with: " + line + " ./deploy/deploy.sh")
if missing:
    print("NOT IN THE BUILD (the site will not look or work the same): " + ", ".join(missing))
    print("Deploy again with the line above (CONTENT=...), or add plugins with PLUGINS=... (tests/plugins/suite.txt), or import anyway with ALLOW_MISSING=1.")
    sys.exit(0 if os.environ.get("ALLOW_MISSING") == "1" else 1)
print("theme and active plugins: all in the build" + (" or the archive (deploy with the line above)" if c1 and src else ""))
PY

# c1: the seed phase (deploy/import/c1.sh) exits here.
# shellcheck source=SCRIPTDIR/import/c1.sh
[ "$VARIANT" != c1 ] || . "$IMP/c1.sh"

# Variant a: the MySQL statements (deploy/import/mysql.sh). The address changes
# in them, not in the SQLite copy above, which only gave the prefix and facts.
if [ "$VARIANT" = a ]; then
  # shellcheck source=SCRIPTDIR/import/mysql.sh
  . "$IMP/mysql.sh"
  a_prepare
fi

[ -z "${DRY_RUN:-}" ] || { echo "DRY_RUN: stopped before the import"; exit 0; }

target_loader=()
case "$VARIANT" in
  d1) target_loader=(load-d1 "$WORK/site.sqlite" --config "$D1_CONFIG" --target "$D1_DATABASE") ;;
  bunny-sqlite) target_loader=(load-bunny "$WORK/site.sqlite" --endpoint "$BUNNY_SQL_URL" --token-file "$BUNNY_SQL_TOKEN_FILE") ;;
esac
if [ "${#target_loader[@]}" -gt 0 ]; then
  # Check before touching media. Send media first so a failed upload does not
  # leave a formerly empty target that refuses a database retry.
  python3 -I "$IMP/sqlite-transfer.py" "${target_loader[@]}" --check-only
  media_step
  python3 -I "$IMP/sqlite-transfer.py" "${target_loader[@]}"
elif [ "$VARIANT" = a ]; then
  a_load
else
# 5. To a dbmove dump, then into the object. --replace drops the site's tables.
python3 "$IMP/dbmove-file.py" from-sqlite "$WORK/site.sqlite" "$WORK/site.jsonl"
python3 "$APP/dbmove.py" import "$URL" "$WORK/site.jsonl" --replace

# 6. Verify the rows. A full-DB export does not complete for a large object
# (issue #165: a 54 MB database truncated the export stream), so compare the
# counts the import sent (the jsonl) against the object's own per-table
# COUNT(*) (/_dbcounts), which is bounded. count-check.py exits 1 on a
# mismatch (naming the tables), so set -e fails the import.
python3 "$IMP/dbmove-file.py" counts "$WORK/site.jsonl" > "$WORK/counts-in.json"
python3 "$APP/dbmove.py" counts "$URL" > "$WORK/counts-do.json"
python3 "$IMP/count-check.py" "$WORK/counts-in.json" "$WORK/counts-do.json"
fi

# 6b. Existing Worker destinations send uploads after loading the database.
[ "${#target_loader[@]}" -gt 0 ] || media_step

# 7. The home page, uncached: status and title.
if [ "${BUNNY_DEFER_SITE_CHECK:-}" = 1 ] && { [ "$VARIANT" = bunny-sqlite ] || [ "$BUNNY_MYSQL_IMPORT" = 1 ]; }; then
  echo "Database and media restored. The Bunny installer will check the home page after publish."
  exit 0
fi
home_curl_config=""
if { [ "$VARIANT" = bunny-sqlite ] || [ "$BUNNY_MYSQL_IMPORT" = 1 ]; } && [ -n "${BUNNY_SITE_TOKEN:-}" ]; then
  home_curl_config=$(python3 -I -c '
import os, re, sys, urllib.parse
u = urllib.parse.urlsplit(sys.argv[1]); token = os.environ["BUNNY_SITE_TOKEN"]
if u.scheme != "https" or not re.fullmatch(r"[a-z0-9-]+\.bunny\.run", u.netloc) or not re.fullmatch(r"[A-Za-z0-9_-]+", token):
    sys.exit("import: invalid Bunny site origin or probe token")
print("header = " + chr(34) + "X-Pagefeather-Probe: " + token + chr(34))
' "$URL")
fi
code=$(printf '%s\n' "$home_curl_config" | curl -q -s -m 120 -K - -A wp-on-cf-import/1 -o "$WORK/home.html" -w '%{http_code}' "$URL/?nocache=import$RANDOM")
unset home_curl_config
title=$(python3 -c 'import re,sys,html; m=re.search(r"<title[^>]*>(.*?)</title>", open(sys.argv[1], encoding="utf-8", errors="replace").read(), re.S); print(html.unescape(m.group(1).strip()) if m else "")' "$WORK/home.html")
echo "GET / -> $code, title: $title"
[ "$code" = 200 ] || { echo "the home page is not 200" >&2; exit 1; }
echo "done. Log in with the source site's users."
[ -n "$DEFAULT_WORK" ] || echo "Remove $WORK when you are done: it holds the site's data."
