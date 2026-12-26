#!/bin/bash
# #1521: deploy/rotate-token.sh. Fake terraform, wrangler and curl: no Cloudflare. A fake Worker holds one token;
# the fake curl answers 200 for it and 403 for any other, as the real /_build does.
#   deploy/tests/rotate-token-test.sh
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
ROOT=$(cd "$HERE/../.." && pwd)
fails=0
ok() { if [ "$2" = 1 ]; then echo "  ok   $1"; else echo "  FAIL $1"; fails=$((fails + 1)); fi; }
W=$(mktemp -d "${TMPDIR:-/tmp}/rotate-test.XXXXXX"); trap 'rm -rf "$W"' EXIT
mkdir -p "$W/bin"
cat > "$W/bin/terraform" <<'FAKE'
#!/bin/bash
# state token in $FAKE/state; workspace select is a no-op; apply -replace makes the next token
case "$*" in
  *"workspace select"*) exit 0 ;;
  *"output -raw spike_token"*) cat "$FAKE/state"; exit 0 ;;
  *apply*)
    echo "$*" >> "$FAKE/tf-args"
    case "$*" in *-replace=random_password.spike_token*) n=$(($(cat "$FAKE/n" 2>/dev/null || echo 0) + 1)); echo "$n" > "$FAKE/n"; printf 'NEWTOKEN%s' "$n" > "$FAKE/state" ;; esac
    [ -z "${FAKE_TF_FAIL:-}" ] || { echo boom >&2; exit 1; }
    exit 0 ;;
esac
exit 1
FAKE
cat > "$W/bin/wr" <<'FAKE'
#!/bin/bash
echo "$*" >> "$FAKE/wr-args"
[ -z "${FAKE_WR_FAIL:-}" ] || { echo "wrangler failed" >&2; exit 1; }
v=$(cat)
[ -n "${FAKE_WR_NOOP:-}" ] || { [ -z "${FAKE_WR_WRONG:-}" ] || v=somethingelse; printf '%s' "$v" > "$FAKE/worker"; }
FAKE
cat > "$W/bin/curl" <<'FAKE'
#!/bin/bash
cfg=$(cat); tok=$(printf '%s' "$cfg" | sed -n 's/.*x-spike-token: \(.*\)"$/\1/p')
if [ -n "${FAKE_BOTH:-}" ] && [ "$tok" = "$(cat "$FAKE/old")" ]; then printf 200; exit 0; fi
if [ "$tok" = "$(cat "$FAKE/worker")" ]; then printf 200; else printf 403; fi
FAKE
chmod +x "$W"/bin/*
mkdir -p "$W/tf/sites"; : > "$W/tf/sites/site1.tfvars"
fresh() { rm -f "$W/n" "$W/tf-args" "$W/wr-args"; printf OLDTOKEN > "$W/state"; printf OLDTOKEN > "$W/worker"; printf OLDTOKEN > "$W/old"; }
# The script reads its Terraform root from ROOT/deploy/terraform; run a copy of it under a fake root.
mkdir -p "$W/root/deploy"; cp "$ROOT/deploy/rotate-token.sh" "$W/root/deploy/"; ln -s "$W/tf" "$W/root/deploy/terraform"
run() { env -i PATH="$PATH" FAKE="$W" TERRAFORM="$W/bin/terraform" WR="$W/bin/wr" CURL="$W/bin/curl" CLOUDFLARE_API_TOKEN=cf ACCOUNT_ID=acct NAME=site1 SITE_ORIGIN=https://site1.example.workers.dev VERIFY_S=2 "$@" bash "$W/root/deploy/rotate-token.sh"; }

fresh; out=$(run 2>&1); rc=$?
ok "a rotation exits 0 (rc $rc)" "$([ $rc = 0 ] && echo 1 || echo 0)"
ok "the Worker now holds the new token and the old one is not the state's" "$([ "$(cat "$W/worker")" = NEWTOKEN1 ] && [ "$(cat "$W/state")" = NEWTOKEN1 ] && echo 1 || echo 0)"
ok "terraform replaced only the spike token resource" "$(grep -q -- '-replace=random_password.spike_token' "$W/tf-args" && grep -q -- '-target=random_password.spike_token' "$W/tf-args" && echo 1 || echo 0)"
ok "wrangler got secret put SPIKE_TOKEN for the site, with no token in its arguments" "$(grep -qx 'secret put SPIKE_TOKEN --name site1' "$W/wr-args" && ! grep -q 'NEWTOKEN\|OLDTOKEN' "$W/wr-args" && echo 1 || echo 0)"
ok "no token is printed" "$(! grep -q 'NEWTOKEN\|OLDTOKEN' <<<"$out" && echo 1 || echo 0)"
ok "the read-back says old 403 and new 200" "$(grep -q 'new token answers 200 and the old one 403' <<<"$out" && echo 1 || echo 0)"

# The gate can fail: a Worker that never takes the new secret must fail the run (watch it go red).
fresh; out=$(run FAKE_WR_NOOP=1 2>&1); rc=$?
ok "a Worker still on the old token fails the read-back (rc $rc)" "$([ $rc = 1 ] && grep -q 'read back FAILED: new token answers 403 (want 200), old token answers 200 (want 403)' <<<"$out" && echo 1 || echo 0)"

# ernst D2: "the old token answers 403" is the whole claim. Each half of the read-back must be able to fail alone.
# (1) A Worker that still accepts the OLD token while serving the new one must fail the run.
fresh; out=$(run FAKE_BOTH=1 2>&1); rc=$?
ok "a Worker that accepts both tokens fails the read-back (rc $rc)" "$([ $rc = 1 ] && grep -q 'new token answers 200 (want 200), old token answers 200 (want 403)' <<<"$out" && echo 1 || echo 0)"
# (1b) A Worker that serves a third token (neither old nor new) must fail too: old 403 alone is not enough.
fresh; out=$(run FAKE_WR_WRONG=1 2>&1); rc=$?
ok "a Worker that answers 403 to the new token fails the read-back even though the old one is refused (rc $rc)" "$([ $rc = 1 ] && grep -q 'new token answers 403 (want 200), old token answers 403 (want 403)' <<<"$out" && echo 1 || echo 0)"
# (2) A terraform that returns the same token must fail the run before the Worker is touched.
cat > "$W/bin/terraform-same" <<'FAKE'
#!/bin/bash
case "$*" in
  *"workspace select"*) exit 0 ;;
  *"output -raw spike_token"*) cat "$FAKE/state"; exit 0 ;;
  *apply*) exit 0 ;;
esac
exit 1
FAKE
chmod +x "$W/bin/terraform-same"
fresh; out=$(run TERRAFORM="$W/bin/terraform-same" 2>&1); rc=$?
ok "a terraform that returns the same token fails and the Worker is not touched (rc $rc)" "$([ $rc = 1 ] && grep -q 'the token did not change' <<<"$out" && [ ! -e "$W/wr-args" ] && echo 1 || echo 0)"
# (3) A Worker that takes the new token but whose old-token probe never answers 403 (curl error) must fail too.
cat > "$W/bin/curl-oldonly" <<'FAKE'
#!/bin/bash
cfg=$(cat); tok=$(printf '%s' "$cfg" | sed -n 's/.*x-spike-token: \(.*\)"$/\1/p')
if [ "$tok" = "$(cat "$FAKE/old")" ]; then printf 000; elif [ "$tok" = "$(cat "$FAKE/worker")" ]; then printf 200; else printf 403; fi
FAKE
chmod +x "$W/bin/curl-oldonly"
fresh; out=$(run CURL="$W/bin/curl-oldonly" 2>&1); rc=$?
ok "an old token that answers neither 403 nor anything fails the read-back (rc $rc)" "$([ $rc = 1 ] && grep -q 'old token answers 000 (want 403)' <<<"$out" && echo 1 || echo 0)"

# A failed push leaves the state ahead of the Worker; PUSH_ONLY recovers without making another token.
fresh; out=$(run FAKE_WR_FAIL=1 2>&1); rc=$?
ok "a failed secret push exits 1 and names PUSH_ONLY (rc $rc)" "$([ $rc = 1 ] && grep -q 'PUSH_ONLY=1' <<<"$out" && [ "$(cat "$W/worker")" = OLDTOKEN ] && [ "$(cat "$W/state")" = NEWTOKEN1 ] && echo 1 || echo 0)"
out=$(run PUSH_ONLY=1 2>&1); rc=$?
ok "PUSH_ONLY pushes the state's token and reads it back (rc $rc)" "$([ $rc = 0 ] && [ "$(cat "$W/worker")" = NEWTOKEN1 ] && [ "$(cat "$W/n")" = 1 ] && echo 1 || echo 0)"

# Terraform failing never touches the Worker.
fresh; out=$(run FAKE_TF_FAIL=1 2>&1); rc=$?
ok "a terraform failure leaves the Worker alone (rc $rc)" "$([ $rc = 1 ] && [ ! -e "$W/wr-args" ] && echo 1 || echo 0)"

# Refusals before any step.
fresh; out=$(env -i PATH="$PATH" FAKE="$W" TERRAFORM="$W/bin/terraform" WR="$W/bin/wr" CURL="$W/bin/curl" CLOUDFLARE_API_TOKEN=cf ACCOUNT_ID=acct NAME=nope SITE_ORIGIN=https://x.example.workers.dev bash "$W/root/deploy/rotate-token.sh" 2>&1); rc=$?
ok "a site this machine did not deploy is refused (rc $rc)" "$([ $rc = 2 ] && grep -q 'did not deploy nope' <<<"$out" && echo 1 || echo 0)"
fresh; out=$(run SITE_ORIGIN=http://x 2>&1); rc=$?
ok "a non-https origin is refused (rc $rc)" "$([ $rc = 2 ] && echo 1 || echo 0)"
[ "$fails" = 0 ] || { echo "$fails failed"; exit 1; }
echo "all passed"
