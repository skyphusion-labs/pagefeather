#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
npm ci
bash prepare.sh
cp vendor/php_8_3.js vendor/php_8_3.mjs
WOO=0 bash build.sh
