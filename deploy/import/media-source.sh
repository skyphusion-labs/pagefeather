# Pull a bucket's upload prefix into a private wp-content directory.
pull_media_source() (
  local endpoint=$1 bucket=$2 prefix=$3 region=$4 credential=$5 content=$6 manifest=$7
  local refresh="" rt temp=""
  trap '[ -z "$temp" ] || rm -f -- "$temp"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  trap 'exit 129' HUP
  rt="$IMP/../wfp/r2_temp.py"
  S3_PREFIX=$prefix S3_REGION=$region python3 -I "$IMP/media-pull.py" encoded-prefix >/dev/null || return
  if [ -n "$credential" ]; then
    python3 -I -c '
import os, stat, sys
s = os.stat(sys.argv[1], follow_symlinks=False)
sys.exit(not (stat.S_ISREG(s.st_mode) and s.st_uid == os.getuid() and s.st_mode & 0o077 == 0))
' "$credential" || { echo "media source: use a private regular credential file you own" >&2; return 2; }
  else
    [ -n "$prefix" ] || { echo "media source: bucket-root sources need explicit read-only credentials" >&2; return 2; }
    [ "${MEDIA_PROTOCOL:-s3}" != bunny ] || { echo "media source: Bunny needs a storage credential file" >&2; return 2; }
    temp=$(mktemp "${TMPDIR:-/tmp}/source-media.XXXXXX") || return
    credential=$temp
    python3 -I "$rt" mint "$bucket" 900 "$credential" object-read-only "$prefix" || return
    printf -v refresh 'python3 -I %q mint %q 900 %q object-read-only %q' "$rt" "$bucket" "$credential" "$prefix"
  fi
  S3_PREFIX=$prefix S3_REGION=$region R2_CRED_REFRESH=$refresh \
    python3 -I "$IMP/media-pull.py" pull "${endpoint%/}" "$bucket" "$credential" "$content" "$manifest"
)
