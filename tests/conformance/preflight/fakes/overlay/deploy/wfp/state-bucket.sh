#!/bin/bash
# preflight fake of deploy/wfp/state-bucket.sh: harden then check; the bucket is the box's own (the create is a fake curl call, recorded there).
case "${1:-}" in harden|check) [ -e "${PF_PREFLIGHT_ROOT:?}/fake-stack/bucket-${STATE_BUCKET:-${WFP_STATE_BUCKET:-none}}" ] || { echo "state-bucket.sh: no such bucket" >&2; exit 2; }; echo "ok   bucket exists"; exit 0 ;; esac
exit 2
