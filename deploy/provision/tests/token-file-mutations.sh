#!/bin/bash
# Mutation run of the pagefeather#1802 checks (the site token file and the post-check output). Each check is broken in a COPY of
# deploy/provision and deploy/onboard, the copy is proved to differ from the original (the old text occurs once), and cli-add-test.mjs
# run against the copy (PF_SRC) must go RED. The original is run before and must be green. Exit 0 only when every mutant is killed.
#   deploy/provision/tests/token-file-mutations.sh
set -u
HERE=$(cd "$(dirname "$0")" && pwd)
DEPLOY=$(cd "$HERE/../.." && pwd)
T=$(mktemp -d "${TMPDIR:-/tmp}/token-file-mut.XXXXXX")
trap 'rm -rf "$T"' EXIT
node "$HERE/cli-add-test.mjs" > "$T/before" 2>&1 || { echo "FAIL the original is not green before the mutations"; tail -3 "$T/before"; exit 1; }
echo "PASS the original is green before the mutations"
bad=0; n=0
mutate() { # <name> <file under provision/> <old> <new>
  n=$((n + 1))
  local d=$T/m$n
  mkdir -p "$d"
  cp -R "$DEPLOY/provision" "$d/provision" && cp -R "$DEPLOY/onboard" "$d/onboard" && cp -R "$DEPLOY/release" "$d/release" || { bad=$((bad + 1)); return; }
  python3 -I - "$d/provision/$2" "$3" "$4" << 'PY' || { echo "FAIL $1: the mutation did not apply (the text to break is not in $2 once)"; bad=$((bad + 1)); return; }
import sys
f, old, new = sys.argv[1:4]
s = open(f).read()
if s.count(old) != 1:
    raise SystemExit(1)
open(f, "w").write(s.replace(old, new))
PY
  if cmp -s "$DEPLOY/provision/$2" "$d/provision/$2"; then echo "FAIL $1: the copy equals the original"; bad=$((bad + 1)); return; fi
  PF_SRC=$d node "$HERE/cli-add-test.mjs" > "$T/out.$n" 2>&1
  if [ $? != 0 ] && grep -q '^FAIL ' "$T/out.$n"; then
    echo "PASS $1: red ($(grep -c '^FAIL' "$T/out.$n") case(s) failed)"
  else
    echo "FAIL $1: no assertion failed on the mutant"
    tail -4 "$T/out.$n"
    bad=$((bad + 1))
  fi
}
mutate "the upload start is never signalled (the file would be removed after an upload)" provision.mjs "if (typeof cfg.onUploadStart === 'function') cfg.onUploadStart();" ""
mutate "the file is removed whenever the provision threw" cli.mjs "if (tokenFile && !uploadStarted) {" "if (tokenFile) {"
mutate "the callback is set before the overrides spread" cli.mjs "      ...cfg, ...provisionOverrides, initialPassword,
      onUploadStart: () => { uploadStarted = true; }," "      onUploadStart: () => { uploadStarted = true; },
      ...cfg, ...provisionOverrides, initialPassword,"
mutate "the file is never removed" cli.mjs "if (tokenFile && !uploadStarted) {" "if (false) {"
mutate "the kept file is not named" cli.mjs "so the site may exist with the token in \${tokenFile}. KEEP that file." "so the site may exist. KEEP that file."
mutate "the already-exists hint runs the placeholder" cli.mjs "The command below is a template: replace <the earlier token file> with the path of that file before you run it; do not run it as printed: " ""
mutate "the token goes into the failed-check line" cli.mjs "ADDED, but the post-install check FAILED (read it above). The site stays; \${how}" "ADDED, but the post-install check FAILED (read it above, token \${token}). The site stays; \${how}"
mutate "the password goes into the failed-check line" cli.mjs "ADDED, but the post-install check FAILED (read it above). The site stays; \${how}" "ADDED, but the post-install check FAILED (read it above, password \${admin.password}). The site stays; \${how}"
mutate "the check exit code is 0 on a failed check" cli.mjs "    err(\`site add \${r.name}: ADDED, but the post-install check FAILED (read it above). The site stays; \${how}\`);
    return { exitCode: 1," "    err(\`site add \${r.name}: ADDED, but the post-install check FAILED (read it above). The site stays; \${how}\`);
    return { exitCode: 0,"
mutate "the WfP password is still sent to stdout with a file selected" cli.mjs "    delete admin.password;" "    void admin.password;"
mutate "the readiness request follows a redirect" site-check.mjs "method: 'GET', redirect: 'manual'" "method: 'GET', redirect: 'follow'"
echo "$n mutants, $bad not killed"
[ "$bad" = 0 ]
