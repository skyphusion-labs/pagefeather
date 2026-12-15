#!/bin/bash
# Export a Pagefeather database and its uploads as one transfer archive.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
IMP="$HERE/import"
: "${OUT:?set OUT to a new transfer archive path}"
if [ -e "$OUT" ] || [ -L "$OUT" ]; then
  echo "export: OUT already exists" >&2
  exit 2
fi
OUT=$(python3 -I -c 'import os, sys; print(os.path.abspath(sys.argv[1]))' "$OUT")
variant=${VARIANT:-b-dosql}
prefix=${WP_TABLE_PREFIX:-wp_}
[[ "$prefix" =~ ^[A-Za-z0-9_]{1,40}$ ]] || { echo "export: WP_TABLE_PREFIX is invalid" >&2; exit 2; }
case "$variant" in
  b-dosql) : "${URL:?set URL to the SQLite site}" "${NATIVE_DDL:?set NATIVE_DDL to a native MySQL schema for the site tables}" ;;
  a) command -v mysql >/dev/null && command -v mysqldump >/dev/null || { echo "export: install the MySQL mysql and mysqldump clients" >&2; exit 2; } ;;
  *) echo "export: set VARIANT=b-dosql or VARIANT=a" >&2; exit 2 ;;
esac
if [ -n "${CONTENT:-}" ]; then
  [ -r "$CONTENT" ] || { echo "export: cannot read CONTENT=$CONTENT" >&2; exit 2; }
else
  : "${MEDIA_BUCKET:?set MEDIA_BUCKET to the source uploads bucket, or give a local CONTENT archive}"
  ACCT=${CLOUDFLARE_ACCOUNT_ID:-${ACCOUNT_ID:-}}
  EP=${R2_ENDPOINT:-${ACCT:+https://$ACCT.r2.cloudflarestorage.com}}
  : "${EP:?set R2_ENDPOINT or CLOUDFLARE_ACCOUNT_ID}"
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/pf-export.XXXXXX")
trap 'rm -rf -- "${WORK:?}"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
if [ "$variant" = a ]; then
  # shellcheck source=SCRIPTDIR/import/mysql-login.sh
  . "$IMP/mysql-login.sh"
  unset MYSQL_PWD
  mysql_login_stage "$WORK"
  client=(--defaults-file="$MYSQL_STAGED_CNF" --no-login-paths --protocol=TCP)
  mysql "${client[@]}" --batch --skip-column-names \
    -e "SHOW FULL TABLES WHERE Table_type = 'BASE TABLE'" -- "$MYSQL_DATABASE" > "$WORK/tables.tsv"
  tables=()
  while IFS=$'\t' read -r table type; do
    [[ "$table" == "$prefix"* && "$table" != "${prefix}skyph_cache_versions" ]] || continue
    [[ "$type" == "BASE TABLE" && "$table" =~ ^[A-Za-z0-9_]{1,64}$ ]] || { echo "export: the site has an unsupported table name" >&2; exit 1; }
    tables+=("$table")
  done < "$WORK/tables.tsv"
  [ "${#tables[@]}" -gt 0 ] || { echo "export: no site tables match WP_TABLE_PREFIX=$prefix" >&2; exit 1; }
  # Operators hold writes for the export. Avoid source table locks, including on Vitess.
  mysqldump "${client[@]}" --hex-blob --no-tablespaces --set-gtid-purged=OFF \
    --skip-lock-tables --skip-add-locks --skip-triggers -- "$MYSQL_DATABASE" "${tables[@]}" > "$WORK/database.sql"
  rm -f -- "$MYSQL_STAGED_CNF"
  unset MYSQL_STAGED_CNF
else
  python3 -I "$IMP/dosql-to-mysqldump.py" --url "$URL" --ddl "$NATIVE_DDL" --prefix "$prefix" --out "$WORK/database.sql"
fi
if [ -z "${CONTENT:-}" ]; then
  credential="${R2_CRED_FILE:-$WORK/source.cred}"
  refresh=""
  if [ -n "${R2_CRED_FILE:-}" ]; then
    python3 -I -c '
import os, stat, sys
s = os.stat(sys.argv[1], follow_symlinks=False)
sys.exit(not (stat.S_ISREG(s.st_mode) and s.st_uid == os.getuid() and s.st_mode & 0o077 == 0))
' "$credential" || { echo "export: R2_CRED_FILE must be a private regular file you own" >&2; exit 2; }
  else
    python3 -I "$HERE/wfp/r2_temp.py" mint "$MEDIA_BUCKET" 900 "$credential" object-read-only uploads/
    printf -v refresh 'python3 -I %q mint %q 900 %q object-read-only uploads/' "$HERE/wfp/r2_temp.py" "$MEDIA_BUCKET" "$credential"
  fi
  R2_CRED_REFRESH=$refresh python3 -I "$IMP/media-pull.py" pull "$EP" "$MEDIA_BUCKET" "$credential" "$WORK/wp-content" "$WORK/media.json"
  tar czf "$WORK/wp-content.tar.gz" -C "$WORK" wp-content
  CONTENT="$WORK/wp-content.tar.gz"
fi
python3 -I "$IMP/transfer-bundle.py" pack --dump "$WORK/database.sql" --content "$CONTENT" --out "$OUT"
printf 'export: wrote %s\n' "$OUT"
