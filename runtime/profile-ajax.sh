# shellcheck shell=bash
# #582 E3: the admin-ajax calls the product editor makes, for profile-pages.sh and file-trace.sh. The first request of a fresh
# isolate on a busy admin screen is often one of these (measured on pfbwk), so their bodies belong in the hot set and their
# boots in the pack order. Sourced after fetch-bound.sh; needs B (the origin), J (a logged-in cookie jar) and bcurl.
#   pf_ajax_init <product id>   reads the three nonces from the editor page of that product
#   pf_ajax_call heartbeat|permalink|variations   one POST; prints the HTTP status. A 4xx is a call that ran and said no; a 5xx is
#                               returned as a failure so the caller can stop.
pf_ajax_init() {
  PF_PID=$1
  local html; html=$(bcurl -s -b "$J" -c "$J" "$B/wp-admin/post.php?post=$PF_PID&action=edit")
  PF_HB=$(printf '%s' "$html" | grep -o '"nonce":"[a-f0-9]*"' | head -1 | cut -d'"' -f4 || true)
  PF_SPN=$(printf '%s' "$html" | grep -o 'id="samplepermalinknonce" name="samplepermalinknonce" value="[a-f0-9]*"' | head -1 | grep -o 'value="[a-f0-9]*"' | cut -d'"' -f2 || true)
  PF_LV=$(printf '%s' "$html" | grep -o '"load_variations_nonce":"[a-f0-9]*"' | head -1 | cut -d'"' -f4 || true)
}
pf_ajax_call() {
  local code
  case "$1" in
    heartbeat) code=$(bcurl -s -b "$J" -c "$J" -o /dev/null -w '%{http_code}' --data-urlencode "action=heartbeat" --data-urlencode "_nonce=$PF_HB" --data-urlencode "interval=60" --data-urlencode "screen_id=product" --data-urlencode "has_focus=true" "$B/wp-admin/admin-ajax.php") || return $? ;;
    permalink) code=$(bcurl -s -b "$J" -c "$J" -o /dev/null -w '%{http_code}' --data-urlencode "action=sample-permalink" --data-urlencode "post_id=$PF_PID" --data-urlencode "new_title=profile product" --data-urlencode "new_slug=profile-product" --data-urlencode "samplepermalinknonce=$PF_SPN" "$B/wp-admin/admin-ajax.php") || return $? ;;
    variations) code=$(bcurl -s -b "$J" -c "$J" -o /dev/null -w '%{http_code}' --data-urlencode "action=woocommerce_load_variations" --data-urlencode "product_id=$PF_PID" --data-urlencode "security=$PF_LV" --data-urlencode "page=1" --data-urlencode "per_page=10" "$B/wp-admin/admin-ajax.php") || return $? ;;
    *) echo "pf_ajax_call: unknown call $1" >&2; return 2 ;;
  esac
  echo "$code AJAX $1"
  case "$code" in 5*) return 1 ;; esac
}
