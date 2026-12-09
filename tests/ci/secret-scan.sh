#!/bin/bash
# The "Secret scan" ci step: a git grep over tracked files for key shapes. deploy/tests/precheck.sh calls this same script.
set -u
cd "$(dirname "$0")/../.." || exit 1
if git grep -nE 'AKIA[0-9A-Z]{16}|cfut_[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,}|BEGIN [A-Z ]*PRIVATE KEY|xox[bap]-[A-Za-z0-9-]{10,}|pscale_(tkn|pw)_[A-Za-z0-9_.-]{20,}'; then echo 'possible secret'; exit 1; fi
