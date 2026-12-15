#!/bin/bash
# preflight fake of prepare-content.sh: no repo is cloned; it prints the one line the job reads.
mkdir -p "${1:?}/wp-content/themes" "$1/wp-content/plugins"; echo preflight > "$1/wp-content/index.php"
echo "IMPORT_CONTENT=$1/wp-content"
