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
if [ "$variant" = bunny-mysql ]; then
  variant=a
  export MEDIA_PROTOCOL=${MEDIA_PROTOCOL:-bunny}
fi
prefix=${WP_TABLE_PREFIX:-wp_}
[[ "$prefix" =~ ^[A-Za-z0-9_]{1,40}$ ]] || { echo "export: WP_TABLE_PREFIX is invalid" >&2; exit 2; }
case "$variant" in
  b-dosql) : "${URL:?set URL to the Durable Object SQLite site}" ;;
  d1) : "${D1_DATABASE:?set D1_DATABASE}" "${D1_CONFIG:?set D1_CONFIG to the Wrangler config}" ;;
  bunny-sqlite)
    export MEDIA_PROTOCOL=${MEDIA_PROTOCOL:-bunny}
    if [ -n "${BUNNY_SQLITE_SNAPSHOT:-}" ]; then
      bunny_source=local_snapshot
    elif [ -n "${BUNNY_SQLITE_SNAPSHOT_KEY:-}" ]; then
      : "${MEDIA_BUCKET:?set the Bunny Storage zone name}" "${R2_ENDPOINT:?set the regional Bunny Storage endpoint}" \
        "${R2_CRED_FILE:?set the private Bunny Storage credential file}"
      bunny_source=stored_snapshot
    else
      : "${BUNNY_SQL_URL:?set the Bunny Database URL or select a SQLite snapshot}" \
        "${BUNNY_SQL_TOKEN_FILE:?set the private Bunny Database read token file}"
      bunny_source=database
    fi
    ;;
  a) command -v mysql >/dev/null && command -v mysqldump >/dev/null || { echo "export: install the MySQL mysql and mysqldump clients" >&2; exit 2; } ;;
  *) echo "export: set VARIANT=b-dosql, d1, bunny-sqlite, or a" >&2; exit 2 ;;
esac
if [ "$prefix" != wp_ ] && { [ "$variant" = d1 ] || [ "$variant" = bunny-sqlite ] || \
   { [ "$variant" = b-dosql ] && [ -z "${NATIVE_DDL:-}" ]; }; }; then
  echo "export: native SQLite archives require WP_TABLE_PREFIX=wp_" >&2
  exit 2
fi
if [ -n "${CONTENT:-}" ]; then
  [ -r "$CONTENT" ] || { echo "export: cannot read CONTENT=$CONTENT" >&2; exit 2; }
fi
if [ -n "${MEDIA_BUCKET:-}" ]; then
  ACCT=${CLOUDFLARE_ACCOUNT_ID:-${ACCOUNT_ID:-}}
  EP=${R2_ENDPOINT:-${ACCT:+https://$ACCT.r2.cloudflarestorage.com}}
  : "${EP:?set R2_ENDPOINT or CLOUDFLARE_ACCOUNT_ID}"
elif [ -z "${CONTENT:-}" ]; then
  echo "export: set MEDIA_BUCKET to the source uploads bucket or supply a local CONTENT archive" >&2
  exit 2
fi

WORK=$(mktemp -d "${TMPDIR:-/tmp}/pf-export.XXXXXX")
trap 'rm -rf -- "${WORK:?}"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP
database=(--dump "$WORK/database.sql")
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
elif [ "$variant" = b-dosql ] && [ -n "${NATIVE_DDL:-}" ]; then
  python3 -I "$IMP/dosql-to-mysqldump.py" --url "$URL" --ddl "$NATIVE_DDL" --prefix "$prefix" --out "$WORK/database.sql"
else
  database=(--sqlite "$WORK/database.sqlite")
  format=sql
  input=""
  case "$variant" in
    d1)
      input="$WORK/d1.sql"
      "$HERE/wr" d1 export "$D1_DATABASE" --remote --config "$D1_CONFIG" --output "$input" >&2
      ;;
    bunny-sqlite)
      case "$bunny_source" in
        local_snapshot) input="$BUNNY_SQLITE_SNAPSHOT" ;;
        stored_snapshot)
          input="$WORK/bunny.sql.gz"
          MEDIA_PROTOCOL=bunny python3 -I "$IMP/media-pull.py" snapshot \
            "$EP" "$MEDIA_BUCKET" "$R2_CRED_FILE" "$BUNNY_SQLITE_SNAPSHOT_KEY" "$input"
          ;;
        database)
          python3 -I "$IMP/sqlite-transfer.py" export-bunny "$WORK/database.sqlite" \
            --endpoint "$BUNNY_SQL_URL" --token-file "$BUNNY_SQL_TOKEN_FILE"
          ;;
      esac
      ;;
    b-dosql)
      input="$WORK/rows.jsonl"
      format=ndjson
      python3 -I "$HERE/../runtime/dbmove.py" export "$URL" "$input"
      ;;
  esac
  if [ -n "$input" ]; then
    python3 -I "$IMP/sqlite-transfer.py" materialize "$input" "$WORK/database.sqlite" --format "$format"
  fi
fi
media_types=()
if [ -n "${MEDIA_BUCKET:-}" ]; then
  # shellcheck source=SCRIPTDIR/import/media-source.sh
  . "$IMP/media-source.sh"
  pull_media_source "$EP" "$MEDIA_BUCKET" "${S3_PREFIX-uploads/}" "${S3_REGION:-auto}" \
    "${R2_CRED_FILE:-}" "$WORK/wp-content" "$WORK/media.json" || exit $?
  if [ -n "${CONTENT:-}" ]; then
    python3 -I "$IMP/untar.py" "$CONTENT" "$WORK/content"
    python3 -I "$IMP/media-pull.py" merge "$WORK/wp-content/uploads" "$WORK/content/wp-content/uploads"
    base="$WORK/content"
  else
    base="$WORK"
  fi
  tar czf "$WORK/wp-content.tar.gz" -C "$base" wp-content
  CONTENT="$WORK/wp-content.tar.gz"
  media_types=(--media-types "$WORK/media.json.types")
fi
python3 -I "$IMP/transfer-bundle.py" pack "${database[@]}" --content "$CONTENT" --out "$OUT" \
  ${media_types[@]+"${media_types[@]}"}
printf 'export: wrote %s\n' "$OUT"
