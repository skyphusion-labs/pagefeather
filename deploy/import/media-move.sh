#!/bin/bash
# Copy the uploads of a b-dosql site's R2 media bucket into the media bucket of a new approach A
# site, then read the two buckets back (#1750, the media leg of the move; design: the "#1750 move
# design" comment, section 3, PR 3).
#
#   CLOUDFLARE_API_TOKEN=... CLOUDFLARE_ACCOUNT_ID=... media-move.sh <source bucket> <target bucket>
#
# Steps, each of which must succeed before the next:
#   1. Two temporary R2 credentials (deploy/wfp/r2_temp.py), one bucket each: the SOURCE one is
#      object-read-only AND limited to the uploads/ prefix (M12: the source also holds database
#      snapshots under _snapshots/, with password hashes; the credential cannot write the source and
#      cannot read them), with a short TTL (SRC_TTL, 900 s) and a refresh on a refusal. The TARGET one
#      is object-read-write. Or give your own files (see below).
#   2. media-pull.py pulls every key under uploads/ of the source into a work folder (list count,
#      bytes; keys media.sh would not send are counted apart, never "missing").
#   3. media.sh pushes the folder to the target (the existing tool: resumable, a key with the same
#      size is not sent again), then runs again: the second run must send 0.
#   4. media-pull.py verify lists the target: object count and total bytes must equal the source's
#      (the pulled set), key by key.
# Uploads are copied as they are, HTML and SVG included: nothing is filtered.
# Exit 0 only when all four hold. Any failure exits 1 and names the counts; a partial copy is
# finished by running the same command again.
#
# Environment:
#   CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID   to mint the credentials and form the endpoints
#   SRC_CRED_FILE, DST_CRED_FILE                  use these credential files (shell lines R2_KEY_ID,
#                                                 R2_SECRET, R2_SESSION_TOKEN) instead of minting;
#                                                 the source one SHOULD be object-read-only
#   SRC_R2_ENDPOINT, DST_R2_ENDPOINT              default https://<account>.r2.cloudflarestorage.com
#   R2_TEMP_TTL, SRC_TTL (60 to 3600)                           seconds for the target (7200) and the source (900) credential;
#                                                 a credential cannot be revoked alone, so this is how long it
#                                                 keeps working
#   WFP_API                                       tests only: the mint's API base
# No credential value is in an argument or in the output. The work folder is mktemp -d, mode 700,
# and is removed on exit, INT and TERM; it needs about the size of the uploads in free disk.
set -euo pipefail
umask 077
HERE=$(cd "$(dirname "$0")" && pwd)
SRC=${1:?source bucket} DST=${2:?target bucket}
TTL=${R2_TEMP_TTL:-7200} STTL=${SRC_TTL:-900}
case $STTL in ''|*[!0-9]*) echo "media move: SRC_TTL must be seconds, 60 to 3600" >&2; exit 2 ;; esac
[ "$STTL" -ge 60 ] && [ "$STTL" -le 3600 ] || { echo "media move: SRC_TTL must be seconds, 60 to 3600" >&2; exit 2; }
# A credential file must not be readable by group or others.
private() { python3 -I -c 'import os, stat, sys; sys.exit(1 if stat.S_IMODE(os.stat(sys.argv[1]).st_mode) & 0o077 else 0)' "$1"; }
ACCT=${CLOUDFLARE_ACCOUNT_ID:-${ACCOUNT_ID:-}}
SRC_EP=${SRC_R2_ENDPOINT:-${ACCT:+https://$ACCT.r2.cloudflarestorage.com}}
DST_EP=${DST_R2_ENDPOINT:-${ACCT:+https://$ACCT.r2.cloudflarestorage.com}}
[ -n "$SRC_EP" ] && [ -n "$DST_EP" ] || { echo "media move: set CLOUDFLARE_ACCOUNT_ID, or SRC_R2_ENDPOINT and DST_R2_ENDPOINT" >&2; exit 2; }
SRC_EP=${SRC_EP%/} DST_EP=${DST_EP%/}
src_prefix=${SRC_S3_PREFIX-uploads/} dst_prefix=${DST_S3_PREFIX-uploads/}
src_region=${SRC_S3_REGION:-auto} dst_region=${DST_S3_REGION:-auto}
src_protocol=${SRC_MEDIA_PROTOCOL:-s3} dst_protocol=${DST_MEDIA_PROTOCOL:-s3}
[ "$src_protocol" != bunny ] || [ -n "${SRC_CRED_FILE:-}" ] || { echo "media move: Bunny needs SRC_CRED_FILE" >&2; exit 2; }
[ "$dst_protocol" != bunny ] || [ -n "${DST_CRED_FILE:-}" ] || { echo "media move: Bunny needs DST_CRED_FILE" >&2; exit 2; }
MEDIA_PROTOCOL=$src_protocol S3_PREFIX=$src_prefix S3_REGION=$src_region python3 -I "$HERE/media-pull.py" encoded-prefix >/dev/null
MEDIA_PROTOCOL=$dst_protocol S3_PREFIX=$dst_prefix S3_REGION=$dst_region python3 -I "$HERE/media-pull.py" encoded-prefix >/dev/null
source_id=$(python3 -I "$HERE/media-pull.py" endpoint-id "$SRC_EP")
target_id=$(python3 -I "$HERE/media-pull.py" endpoint-id "$DST_EP")
if [ "$source_id/$SRC" = "$target_id/$DST" ]; then
  if [[ "$src_prefix" == "$dst_prefix"* || "$dst_prefix" == "$src_prefix"* ]]; then
    echo "media move: overlapping prefixes in the same bucket" >&2
    exit 2
  fi
fi
W=$(mktemp -d "${TMPDIR:-/tmp}/media-move.XXXXXX")
cleanup() { rm -rf "${W:?}"; }
trap cleanup EXIT
trap 'echo "media move: interrupted" >&2; exit 130' INT TERM HUP
mkdir -p "$W/wp-content" "$W/tmp"; chmod 700 "$W" "$W/tmp"

RT="$HERE/../wfp/r2_temp.py"
refresh="" srefresh=""
if [ -n "${SRC_CRED_FILE:-}" ]; then
  [ -r "$SRC_CRED_FILE" ] || { echo "media move: SRC_CRED_FILE is not readable" >&2; exit 2; }
  private "$SRC_CRED_FILE" || { echo "media move: SRC_CRED_FILE must be mode 600" >&2; exit 2; }
  scred=$SRC_CRED_FILE
else
  [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || { echo "media move: set CLOUDFLARE_API_TOKEN, or SRC_CRED_FILE and DST_CRED_FILE" >&2; exit 2; }
  [ -n "$src_prefix" ] || { echo "media move: bucket-root sources need an explicit read-only SRC_CRED_FILE" >&2; exit 2; }
  scred=$W/src.cred
  python3 -I "$RT" mint "$SRC" "$STTL" "$scred" object-read-only "$src_prefix" || { echo "media move: no source credential; nothing was read or written" >&2; exit 1; }
  printf -v srefresh 'python3 -I %q mint %q %q %q object-read-only %q' "$RT" "$SRC" "$STTL" "$scred" "$src_prefix"
fi
if [ -n "${DST_CRED_FILE:-}" ]; then
  [ -r "$DST_CRED_FILE" ] || { echo "media move: DST_CRED_FILE is not readable" >&2; exit 2; }
  private "$DST_CRED_FILE" || { echo "media move: DST_CRED_FILE must be mode 600" >&2; exit 2; }
  dcred=$DST_CRED_FILE
else
  [ -n "${CLOUDFLARE_API_TOKEN:-}" ] || { echo "media move: set CLOUDFLARE_API_TOKEN, or SRC_CRED_FILE and DST_CRED_FILE" >&2; exit 2; }
  dcred=$W/dst.cred
  python3 -I "$RT" mint "$DST" "$TTL" "$dcred" || { echo "media move: no target credential; nothing was written" >&2; exit 1; }
  # media.sh mints a fresh one on a refusal (an expired temporary key), as import.sh does.
  printf -v refresh 'python3 -I %q mint %q %q %q' "$RT" "$DST" "$TTL" "$dcred"
fi

export TMPDIR=$W/tmp
echo "media move: pulling $SRC"
MEDIA_PROTOCOL=$src_protocol S3_PREFIX=$src_prefix S3_REGION=$src_region R2_CRED_REFRESH=$srefresh python3 -I "$HERE/media-pull.py" pull "$SRC_EP" "$SRC" "$scred" "$W/wp-content" "$W/manifest.json" \
  || { echo "media move: FAILED while pulling $SRC; the target $DST was not touched" >&2; exit 1; }

echo "media move: pushing to $DST"
MEDIA_PROTOCOL=$dst_protocol S3_PREFIX=$dst_prefix S3_REGION=$dst_region MEDIA_VERIFY_SHA256=1 R2_TYPES_FILE=$W/manifest.json.types R2_CRED_FILE=$dcred R2_CRED_REFRESH=$refresh bash "$HERE/media.sh" "$DST_EP" "$DST" "$W/wp-content" \
  || { echo "media move: FAILED while pushing to $DST; run the same command again to finish" >&2; exit 1; }
MEDIA_PROTOCOL=$dst_protocol S3_PREFIX=$dst_prefix S3_REGION=$dst_region MEDIA_VERIFY_SHA256=1 R2_TYPES_FILE=$W/manifest.json.types R2_CRED_FILE=$dcred R2_CRED_REFRESH=$refresh bash "$HERE/media.sh" "$DST_EP" "$DST" "$W/wp-content" > "$W/second.txt" 2>&1 \
  || { cat "$W/second.txt" >&2; echo "media move: FAILED on the second run" >&2; exit 1; }
cat "$W/second.txt"
grep -q '^media: 0 sent, [0-9]* already there, 0 failed$' "$W/second.txt" \
  || { echo "media move: FAILED: the second run did not send 0 (see above)" >&2; exit 1; }

MEDIA_PROTOCOL=$dst_protocol S3_PREFIX=$dst_prefix S3_REGION=$dst_region R2_CRED_REFRESH=$refresh python3 -I "$HERE/media-pull.py" verify "$DST_EP" "$DST" "$dcred" "$W/manifest.json" \
  || { echo "media move: FAILED the read-back; the target $DST is not equal to $SRC" >&2; exit 1; }
echo "media move: done; $SRC was only read"
