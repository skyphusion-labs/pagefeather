#!/bin/bash
# The dash gate of the "No em or en dashes" ci step. -I skips binary files. A gzip matched these code points by chance
# while its text had none (#593). no-em-en-dash-test.sh reads the git grep line below and runs it on fixtures, so keep it
# one line. deploy/tests/precheck.sh calls this same script.
set -u
cd "$(dirname "$0")/../.." || exit 1
if git grep -nIP '\x{2014}|\x{2013}' -- . ':!**/package-lock.json'; then echo 'em or en dash found'; exit 1; fi
