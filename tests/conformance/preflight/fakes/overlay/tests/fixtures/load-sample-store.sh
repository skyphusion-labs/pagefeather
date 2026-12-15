#!/bin/bash
# preflight fake of the sample-store loader: it loads only when SAMPLE_STORE names a non-empty file (the fetched fixture).
[ -s "${SAMPLE_STORE:-}" ] || { echo "sample store: no fixture file at ${SAMPLE_STORE:-unset}; nothing loaded" >&2; exit 1; }
echo "  ok   published products (Store API x-wp-total): 2609"; echo "  ok   orders (wp_wc_orders): 900"
echo "sample store: loaded into $1, every check passed"
