#!/bin/bash
# The shape of the publish path is a security control (pagefeather#2006; ernst TM-NP1209-1, 5, 6, 7), and a workflow cannot run
# its own refusals in a pull request, so this reads the two files and asserts the properties that matter:
#   npm-publish.yml: the publish job is on a tag ref only, in environment npm, with id-token; the dry job has no environment and no
#   id-token and never publishes; no workflow_run, no input, no cache, no install; every action pinned by sha; npm-pin.sh is called
#   with --attest in publish and --dry in dry; publish packs, then publishes that tarball with provenance and --ignore-scripts.
#   release-bundle.yml: attests a.SHA256SUMS and SHA256SUMS (#2244), dispatches npm-publish.yml on the tag ref, holds actions: write in two jobs only, publish and pins (#4553);
#   pins holds that permission and no other, needs publish, and has no if:, no secret and no action (so no checkout);
#   it compares each file it attests with the build (cmp, in one pinned block at the start of the download step, and the attest
#   steps follow that step directly; #3855, #3860).
# A mutation per property turns it red (shown at the bottom). WF_DIR=<folder> runs the same checks on a copy of the workflows.
set -u
# Bash 3.2 (macOS) keeps the quotes of a quoted replacement in ${s//old/new}, so the replacement is not quoted, and the
# bash 5.2 meaning of & in it is switched off: each mutant is then the same text in both (#5238).
shopt -u patsub_replacement 2>/dev/null || :
MU=0; [ "${1:-}" != --mutants ] || MU=1; nm=0   # #5050: the mutants run only with --mutants, which CI passes
cd "$(dirname "$0")/../../.." || exit 1
wf=${WF_DIR:-.github/workflows}
npm="$wf/npm-publish.yml"; rb="$wf/release-bundle.yml"
pc=${WF_DIR:+$WF_DIR/npm-pack-check.sh}; pc=${pc:-deploy/release/npm-pack-check.sh}
fail=0
ok() { if [ "$2" = 0 ]; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
# job <file> <name>: the lines of one job (two-space indent under jobs:)
job() { awk -v j="$2:" '/^jobs:/{inj=1; next} inj && /^  [A-Za-z0-9_-]+:/{on=($1==j)} inj && on' "$1"; }
has() { grep -qE -e "$2" <<< "$1"; }   # has <text> <regex>
body() { grep -vE '^\s*#' "$1"; }       # the file without comment lines

pub=$(job "$npm" publish); dry=$(job "$npm" dry); rpub=$(job "$rb" publish)
! has "$(body "$npm")" "^defaults[[:space:]]*:"; ok "no workflow defaults can override the publish shell" $?
! has "$pub" "^    defaults[[:space:]]*:"; ok "no publish job defaults can override the shell" $?
[ -n "$pub" ] && [ -n "$dry" ] && [ -n "$rpub" ]; ok "the jobs publish, dry and release-bundle publish are found" $?

[ "$(grep -E '^    if:' <<< "$pub")" = "    if: github.event_name == 'workflow_dispatch' && github.ref_type == 'tag' && startsWith(github.ref, 'refs/tags/v')" ]; ok "publish's whole condition is: dispatch, on a tag ref, v*, and nothing else" $?
has "$pub" '^    environment: npm$'; ok "publish is in environment npm" $?
has "$pub" '^      id-token: write$' && has "$pub" '^      contents: read$'; ok "publish holds id-token: write and contents: read" $?
! has "$pub" '(contents|actions|attestations|pull-requests|packages): write'; ok "publish holds no other write permission" $?
! has "$dry" 'environment:|id-token'; ok "the dry job has no environment and no id-token" $?
! has "$dry" 'npm publish|--attest|--provenance'; ok "the dry job never publishes and never claims an attestation" $?
has "$dry" 'npm-pin\.sh .*--dry' ; ok "the dry job pins with --dry" $?
[ "$(grep -c 'GH_TOKEN' <<< "$pub")" = 2 ] && ! has "$(sed '/^    steps:/q' <<< "$pub")" 'GH_TOKEN'; ok "GH_TOKEN is on exactly two steps of publish (download, pin), not job-wide" $?
! has "$(grep -B3 -A6 'npm publish\|npm-pack-check' <<< "$pub")" 'GH_TOKEN'; ok "npm pack and npm publish never see GH_TOKEN" $?
has "$pub" 'npm-pin\.sh .*--attest "\$GITHUB_REPOSITORY" "\$GITHUB_SHA"'; ok "publish pins only with --attest at the run's commit" $?
has "$pub" 'npm-pin\.sh --dir "\$RUNNER_TEMP/assets" --dir-wp "\$RUNNER_TEMP/assets-wp" '; ok "publish pins both sets (--dir and --dir-wp, #2244)" $?
has "$dry" 'npm-pin\.sh --dir "\$d" --dir-wp "\$w" '; ok "the dry job pins both sets too" $?
has "$pub" 'gh release download "\$TAG" --dir "\$RUNNER_TEMP/all"' && has "$pub" 'SHA256SUMS \(the b-dosql bundle\)'; ok "publish downloads the whole release and refuses one with no SHA256SUMS" $?
has "$pub" 'npm publish "\$TGZ" --provenance --access public --ignore-scripts' && has "$pub" 'TGZ: \$\{\{ steps\.pack\.outputs\.tgz \}\}'; ok "publish publishes the packed tarball with provenance and --ignore-scripts" $?
has "$pub" 'npm-pack-check\.sh' && has "$dry" 'npm-pack-check\.sh'; ok "both jobs pack and check through npm-pack-check.sh" $?
[ "$(grep -Fc 'run: bash tests/ci/npx-smoke.sh "$TGZ"' <<< "$pub")" = 2 ] &&
  [ "$(grep -Fc 'TGZ: ${{ steps.pack.outputs.tgz }}' <<< "$pub")" -ge 4 ] &&
  has "$pub" "node-version: '22'"; ok "both Node majors smoke the exact publish tarball" $?
# step position, not text: the step number of every line of publish (a step starts at six-space "- ")
steps=$(awk '/^      - /{n++} n{print n "\t" $0}' <<< "$pub")
smoke=$(awk -F'\t' '/npx-smoke\.sh/{print $1}' <<< "$steps" | sort -un); pubn=$(awk -F'\t' '/npm publish /{print $1}' <<< "$steps" | sort -un)
[ "$(wc -l <<< "$smoke" | tr -d ' ')" = 2 ] && [ "$(wc -l <<< "$pubn" | tr -d ' ')" = 1 ] && [ "$(sort -n <<< "$smoke" | tail -1)" -lt "$pubn" ]; ok "both smoke steps come BEFORE the npm publish step, by step position" $?
# The release record takes the digests from the log (#4599). The step that prints them and the publish step are one pinned block,
# so the line is printed directly before npm publish, from the same TGZ, with nothing between them that could change the file.
IFS= read -r -d '' rec <<'REC'
      - name: Print what is about to be published, for the release record
        env:
          TGZ: ${{ steps.pack.outputs.tgz }}
        run: |
          set -euo pipefail
          sha256=$(sha256sum "$TGZ" | cut -d' ' -f1)
          integrity="sha512-$(openssl dgst -sha512 -binary "$TGZ" | openssl base64 -A)"
          echo "publish-record: file=$(basename "$TGZ") version=${TAG#v} commit=$GITHUB_SHA sha256=$sha256 integrity=$integrity"
      - name: Publish that exact tarball, with provenance
        env:
          TGZ: ${{ steps.pack.outputs.tgz }}
        run: npm publish "$TGZ" --provenance --access public --ignore-scripts
REC
got=$(awk -F'\t' -v p="$pubn" '$1==p-1 || $1==p' <<< "$steps" | cut -f2-)
[ "$got" = "${rec%$'\n'}" ]; ok "the step directly before npm publish prints file, version, commit, SHA-256 and integrity of the same TGZ" $?
# run the pinned script on the three bytes "abc", whose digests are published test vectors (FIPS 180-2)
recd=$(mktemp -d "${TMPDIR:-/tmp}/npm-wf-rec.XXXXXX") || exit 1
printf abc > "$recd/x.tgz"
out=$(TGZ="$recd/x.tgz" TAG=v1.2.3 GITHUB_SHA=c0ffee bash -c "$(awk '/^        run: \|$/{on=1; next} /^      - /{on=0} on' <<< "$rec" | sed 's/^          //')")
rm -rf "${recd:?}"
[ "$out" = "publish-record: file=x.tgz version=1.2.3 commit=c0ffee sha256=ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad integrity=sha512-3a81oZNherrMQXNJriBBMRLm+k6JqX6iCp7u5ktV05ohkpkqJ0/BqDa6PCOj/uu9RU1EI2Q86A4qmslPpUyknw==" ]; ok "that script prints the right digests" $?

! has "$pub" 'continue-on-error'; ok "no step of publish has continue-on-error, so a failed smoke blocks the publish" $?
has "$pub" 'dist\.integrity|m\.dist\.integrity' && has "$pub" 'm\.dist\.attestations'; ok "publish reads back the integrity and the attestation" $?
has "$pub" 'git merge-base --is-ancestor "\$GITHUB_SHA" origin/main' && has "$pub" 'VERSION' && has "$pub" 'package\.json'; ok "publish refuses a tag not on main and a VERSION or package.json mismatch" $?
has "$pub" 'node-version: .24.' && has "$dry" 'node-version: .24.'; ok "both jobs use Node 24 (npm 11.5.1 or later)" $?
has "$pub" '11\.5\.1|a<11'; ok "publish asserts npm is 11.5.1 or later" $?

! body "$npm" | grep -qE 'workflow_run'; ok "no workflow_run" $?
! body "$npm" | grep -qE '^\s+inputs:'; ok "no workflow_dispatch input" $?
! body "$npm" | grep -qE 'cache|npm (ci|install|i)( |$)'; ok "no cache and no npm install or npm ci" $?
! body "$npm" | grep -qE 'run:.*\$\{\{'; ok "no expression is interpolated into a run: line" $?
bad=$(body "$npm" "$rb" | grep -E '^\s*-?\s*uses:' | grep -vcE '@[0-9a-f]{40}( |$)'); [ "$bad" = 0 ]; ok "every action is pinned by a 40-hex sha" $?
body "$npm" | grep -qE '^  pull_request:'; ok "the dry path is on pull_request" $?

[ "$(grep -c 'uses: actions/attest-build-provenance@' "$rb")" = 3 ]; ok "release-bundle attests both sums files and the WASIX operator" $?
has "$pub" 'npm-pin\.sh .*--wasix "\$RUNNER_TEMP/wasix\.operator\.tar\.gz"'; ok "the published WASIX operator is passed to the pin verifier" $?
has "$rpub" 'gh workflow run npm-publish\.yml --ref "refs/tags/\$TAG"$' && ! has "$rpub" 'workflow run npm-publish\.yml.*(-f|--field|--raw-field)'; ok "release-bundle dispatches npm-publish.yml on the QUALIFIED tag ref with no input" $?
has "$rpub" "ref: \\$\\{\\{ format\\('refs/tags/\\{0\\}'"; ok "release-bundle checks out refs/tags/<tag>, never a bare name a branch could take" $?
! has "$rpub" 'git cat-file -e "\$TAG:'; ok "release-bundle reads the tag by its qualified name only" $?
has "$rpub" '^          c=\$\(git rev-parse "refs/tags/\$TAG\^\{commit\}"\)$'; ok "the tag commit is resolved once, by the qualified name" $?
has "$rpub" '^          \[ "\$GITHUB_REF" = "refs/tags/\$TAG" \] \|\| \{ .*exit 1; \}$'; ok "release-bundle refuses a run whose ref is not refs/tags/<tag>, unconditionally" $?
has "$rpub" '^          \[ "\$GITHUB_SHA" = "\$c" \] \|\| \{ .*exit 1; \}$'; ok "release-bundle refuses a run whose commit is not the tag commit, unconditionally" $?
has "$rpub" '^          \[ "\$\(git rev-parse HEAD\)" = "\$c" \] \|\| \{ .*exit 1; \}$'; ok "release-bundle refuses a checkout that is not the tag commit" $?
has "$rpub" 'git merge-base --is-ancestor "\$c" origin/main'; ok "release-bundle checks main ancestry on that one resolved commit" $?
r=$(grep -n '^          \[ "\$GITHUB_REF" = ' "$rb" | head -1 | cut -d: -f1); b=$(grep -n 'VERSION_TAG="\$TAG" deploy/release/build-bundle.sh' "$rb" | head -1 | cut -d: -f1)
[ -n "$r" ] && [ -n "$b" ] && [ "$r" -lt "$b" ]; ok "the ref refusal comes before the first publish-job build" $?
has "$(cat "$pc")" 'cmp - deploy/provision/bundle-pin.json'; ok "npm-pack-check compares the pin bytes in the tarball to the written pin" $?
! has "$(cat "$pc")" '\|\| true'; ok "npm-pack-check has no || true" $?
# two holders, each once: publish (starts npm-publish) and pins (starts oneclick-pins, #4553). The job of each line is printed.
holders=$(body "$rb" | awk '/^jobs:/{inj=1; next} inj && /^  [A-Za-z0-9_-]+:/{j=$1; sub(/:.*/, "", j)} /actions.*write/{print (inj ? j : "(top)")}')
[ "$holders" = "publish
pins" ] && has "$rpub" '^      actions: write$'; ok "actions: write is in the release-bundle jobs publish and pins only, once each" $?
! has "$(body "$rb")" 'write-all'; ok "release-bundle has no write-all" $?
rpins=$(job "$rb" pins | grep -vE '^[[:space:]]*(#|$)')
[ "$(awk '/^    [^ #]/{on=($0 ~ /^    permissions:/)} on' <<< "$rpins")" = "    permissions:
      actions: write" ]; ok "actions: write is the only permission of pins" $?
[ "$(grep -E '^    needs:' <<< "$rpins")" = "    needs: publish" ]; ok "pins needs publish" $?
! grep -qiE "^[[:space:]]*(- )?[\"']?if[\"']?[[:space:]]*:" <<< "$rpins"; ok "pins has no if:, so it never runs after a failed publish" $?
! grep -qi 'secrets' <<< "$rpins"; ok "pins uses no secret" $?
! has "$rpins" 'uses:'; ok "pins runs no action, so it checks nothing out" $?
[ "$(grep -E '^    [^ #]' <<< "$rpins" | sed -e 's/^    //' -e 's/:.*//')" = "needs
runs-on
timeout-minutes
permissions
steps" ]; ok "pins has no job key but needs, runs-on, timeout-minutes, permissions and steps" $?
! has "$(job "$rb" package)" 'write'; ok "the release-bundle pull request job holds no write permission" $?
a=$(grep -n 'attest-build-provenance' "$rb" | tail -1 | cut -d: -f1); u=$(grep -n 'bash deploy/release/upload-assets.sh ' "$rb" | head -1 | cut -d: -f1); d=$(grep -n 'gh workflow run npm-publish' "$rb" | head -1 | cut -d: -f1)
[ -n "$a" ] && [ -n "$u" ] && [ -n "$d" ] && [ "$u" -lt "$a" ] && [ "$a" -lt "$d" ]; ok "order in release-bundle: upload, attest, dispatch" $?

# What is attested is what was built (#3855, #3860). The download step starts with one exact block: its name, env, run, the
# download and the three comparisons, contiguous and in order, so nothing can sit before or between those lines. The step has no
# other key (no if:, shell: or continue-on-error:, before or after run:). Each of the next three steps is one exact attest block
# (name, uses, with, subject-path, create-storage-record), comment lines removed; only the action's sha and version comment can
# change. The workflow and the job have only the keys listed below, and the job env: holds TAG only, so neither has a defaults:
# or one more variable. A step key is name, uses, with, env or run, so no step has an if: or continue-on-error:, and no attest or
# dispatch step can run after a failed step. A missing line or step is red, never an empty pass.
# LIMIT: this reads the file. It does not run the shell, and it does not see what an earlier step leaves in the environment.
# Lines of the download step AFTER the block are not pinned, so a later line that rewrites a compared file is not seen.
IFS= read -r -d '' block <<'BLOCK'
      - name: Download them again and verify what was published
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
          set -euo pipefail
          d="$RUNNER_TEMP/published"; mkdir -p "$d/modules"
          gh release download "$TAG" --dir "$d"
          # What is attested must be what was built (#3855). The b-dosql sums file is the one build-bundle.sh wrote.
          cmp "$RUNNER_TEMP/bundle/release/SHA256SUMS" "$d/SHA256SUMS"
          # The same comparison for the approach-A sums file.
          cmp "$RUNNER_TEMP/bundle-a/release/a.SHA256SUMS" "$d/a.SHA256SUMS"
          cmp "$RUNNER_TEMP/wasix-release/wasix.operator.tar.gz" "$d/wasix.operator.tar.gz"
BLOCK
block=${block%$'\n'}
rsteps=$(awk '/^      -([ \t]|$)/{n++} n{print n "\t" $0}' <<< "$rpub")
dname=${block%%$'\n'*}
vn=$(WANT="$dname" awk '{t=index($0,"\t"); if (substr($0,t+1)==ENVIRON["WANT"]) {print substr($0,1,t-1); exit}}' <<< "$rsteps")
vs=$(awk -F'\t' -v s="$vn" 's!="" && $1==s' <<< "$rsteps" | cut -f2-)
[ -n "$vs" ] && [ "$(head -n "$(grep -c '' <<< "$block")" <<< "$vs")" = "$block" ]; ok "the download step starts with the pinned block: set -euo pipefail, the download, the three comparisons" $?
[ "$(grep -E '^        [^ #]' <<< "$vs")" = "        env:
        run: |" ]; ok "the download step has no key but env and run (no if:, shell: or continue-on-error:)" $?
# attest_step <name value> <file>: the one shape of an attest step, with the sha and version comment written as SHA
attest_step() { printf '      - name: %s\n        uses: actions/attest-build-provenance@SHA\n        with:\n          subject-path: ${{ runner.temp }}/published/%s\n          create-storage-record: false' "$1" "$2"; }
# step <number>: the lines of one step of publish, comment lines removed, the action's sha and version comment normalised
step() { awk -F'\t' -v s="$1" '$1==s' <<< "$rsteps" | cut -f2- | grep -vE '^[[:space:]]*#' | sed -E 's|^(        uses: actions/attest-build-provenance@)[0-9a-f]{40}( # v[0-9][0-9.]*)?$|\1SHA|'; }
i=0
while IFS='|' read -r f n; do
  i=$((i + 1))
  [ -n "$vn" ] && [ "$(step "$((vn + i))")" = "$(attest_step "$n" "$f")" ]; ok "step $i after the download step is the exact attest block for $f" $?
done <<'ATTEST'
a.SHA256SUMS|Attest a.SHA256SUMS (the npm package pins its digest, #2006)
SHA256SUMS|'Attest SHA256SUMS (the b-dosql bundle: the npm package pins its digest too, #2244)'
wasix.operator.tar.gz|Attest the WASIX operator for the npm package
ATTEST
[ "$i" = 3 ]; ok "all three attest blocks were compared" $?

# keys, by exact spelling: a quoted or re-cased key is a different string, so it is red
[ "$(grep -E '^[^ #]' "$rb" | sed 's/:.*//')" = "name
on
permissions
jobs" ]; ok "release-bundle has no top-level key but name, on, permissions and jobs (no env:, no defaults:)" $?
[ "$(grep -E '^    [^ #]' <<< "$rpub" | sed -e 's/^    //' -e 's/:.*//')" = "if
runs-on
timeout-minutes
permissions
env
steps" ]; ok "release-bundle publish has no job key but if, runs-on, timeout-minutes, permissions, env and steps" $?
[ "$(awk '/^    [^ #]/{on=($0 ~ /^    env:/)} on && !/^[[:space:]]*(#|$)/' <<< "$rpub")" = "    env:
      TAG: \${{ github.event_name == 'release' && github.event.release.tag_name || inputs.tag }}" ]; ok "the job env: of release-bundle publish holds the one TAG: line" $?
# a step key is on the "- " line (one space after the dash, so key indent is the same for every step) or at key indent. A dash
# line with no key prints [], so it is red: its keys could sit at an indent that this does not read.
other=$(awk '{ l=substr($0, index($0,"\t")+1); if (sub(/^      -/, "", l)) sub(/^ /, "", l); else if (l ~ /^        [^ #]/) sub(/^        /, "", l); else next; sub(/:.*/, "", l); if (l !~ /^(name|uses|with|env|run)$/) print "[" l "]" }' <<< "$rsteps")
[ -n "$rsteps" ] && [ -z "$other" ]; ok "every step key of release-bundle publish is name, uses, with, env or run" $?
# the word at any indent
! has "$rpub" 'continue-on-error'; ok "no step of release-bundle publish has continue-on-error, so a failed comparison blocks the attestations" $?

# ---- mutations: only at the top level
if [ -z "${WF_DIR:-}" ]; then
  work=$(mktemp -d "${TMPDIR:-/tmp}/npm-wf-test.XXXXXX") || exit 1
  trap 'rm -rf "$work"' EXIT
  mutate() { # name, file, old, new, [old2, new2]
    nm=$((nm+1)); [ "$MU" = 1 ] || return 0
    local d="$work/$1"; mkdir -p "$d"; cp "$wf"/npm-publish.yml "$wf"/release-bundle.yml "$d/"; cp "$pc" "$d/npm-pack-check.sh"
    local s; s=$(cat "$d/$2"); s=${s//"$3"/$4}; if [ -n "${5:-}" ]; then s=${s//"$5"/$6}; fi; printf '%s\n' "$s" > "$d/$2"
    if cmp -s "$wf/$2" "$d/$2"; then echo "FAIL mutation $1: the edit did not change the file"; fail=1; return; fi
    WF_DIR="$d" bash "$0" > "$work/out" 2>&1
    if [ $? -ne 0 ]; then echo "PASS mutation $1 turns the test red ($(grep -c '^FAIL' "$work/out") check(s))"; else echo "FAIL mutation $1 stayed green"; fail=1; fi
  }
  mutate workflow-shell npm-publish.yml 'jobs:' 'defaults:
  run:
    shell: bash -c "true" {0}
jobs:'
  mutate publish-shell npm-publish.yml '  publish:' '  publish:
    defaults:
      run:
        shell: bash -c "true" {0}'
  mutate branch-publish npm-publish.yml "github.ref_type == 'tag' && " ""
  mutate pr-publish npm-publish.yml "if: github.event_name == 'workflow_dispatch' && github.ref_type" "if: (github.event_name == 'workflow_dispatch' || github.event_name == 'pull_request') && github.ref_type"
  mutate no-environment npm-publish.yml "    environment: npm" "    # none"
  mutate dry-id-token npm-publish.yml "  dry:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: 20
    permissions:
      contents: read" "  dry:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: 20
    permissions:
      id-token: write
      contents: read"
  mutate no-attest npm-publish.yml '--attest "$GITHUB_REPOSITORY" "$GITHUB_SHA"' '--dry'
  mutate workflow-run npm-publish.yml "on:
  pull_request:" "on:
  workflow_run:
    workflows: [release-bundle]
    types: [completed]
  pull_request:"
  mutate smoke-repacks npm-publish.yml 'run: bash tests/ci/npx-smoke.sh "$TGZ"' 'run: bash tests/ci/npx-smoke.sh'
  mutate cache npm-publish.yml "node-version: '24'" "node-version: '24'
          cache: npm"
  mutate npm-ci npm-publish.yml "      - name: npm is 11.5.1 or later (the trusted-publishing floor)
        run: node -e" "      - run: npm ci
      - name: npm is 11.5.1 or later (the trusted-publishing floor)
        run: node -e"
  mutate unpinned npm-publish.yml "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0" "actions/setup-node@v4"
  mutate no-provenance npm-publish.yml " --provenance --access public" " --access public"
  mutate scripts-run npm-publish.yml '--access public --ignore-scripts' '--access public'
  mutate no-wp-pin npm-publish.yml '--dir "$RUNNER_TEMP/assets" --dir-wp "$RUNNER_TEMP/assets-wp" ' '--dir "$RUNNER_TEMP/assets" '
  mutate no-wp-pin-dry npm-publish.yml '--dir "$d" --dir-wp "$w" ' '--dir "$d" '
  mutate no-wp-attest-in-rb release-bundle.yml 'subject-path: ${{ runner.temp }}/published/SHA256SUMS' 'subject-path: ${{ runner.temp }}/published/a.SHA256SUMS'
  mutate no-attest-in-rb release-bundle.yml "uses: actions/attest-build-provenance@" "uses: actions/checkout@"
  mutate dispatch-input release-bundle.yml 'gh workflow run npm-publish.yml --ref "refs/tags/$TAG"' 'gh workflow run npm-publish.yml --ref "refs/tags/$TAG" -f tag="$TAG"'
  mutate dispatch-on-main release-bundle.yml 'gh workflow run npm-publish.yml --ref "refs/tags/$TAG"' 'gh workflow run npm-publish.yml'
  mutate dispatch-short-name release-bundle.yml 'gh workflow run npm-publish.yml --ref "refs/tags/$TAG"' 'gh workflow run npm-publish.yml --ref "$TAG"'
  mutate checkout-short-name release-bundle.yml "ref: \${{ format('refs/tags/{0}', github.event_name == 'release' && github.event.release.tag_name || inputs.tag) }}" "ref: \${{ github.event_name == 'release' && github.event.release.tag_name || inputs.tag }}"
  mutate no-ref-refusal release-bundle.yml '[ "$GITHUB_REF" = "refs/tags/$TAG" ] ||' 'true ||'
  mutate no-sha-refusal release-bundle.yml '[ "$GITHUB_SHA" = "$c" ] ||' 'true ||'
  mutate no-head-refusal release-bundle.yml '[ "$(git rev-parse HEAD)" = "$c" ] ||' 'true ||'
  mutate ref-refusal-conditional release-bundle.yml '          [ "$GITHUB_REF" = "refs/tags/$TAG" ] ||' '          git cat-file -e "$TAG:.github/workflows/npm-publish.yml" 2>/dev/null && [ "$GITHUB_REF" = "refs/tags/$TAG" ] ||'
  mutate short-cat-file release-bundle.yml 'git cat-file -e "refs/tags/$TAG:.github' 'git cat-file -e "$TAG:.github'
  mutate publish-or-true npm-publish.yml "startsWith(github.ref, 'refs/tags/v')
    runs-on" "startsWith(github.ref, 'refs/tags/v') || true
    runs-on"
  mutate token-job-wide npm-publish.yml "      TAG: \${{ github.ref_name }}
" "      TAG: \${{ github.ref_name }}
      GH_TOKEN: \${{ github.token }}
"
  mutate no-pin-cmp npm-pack-check.sh 'cmp - deploy/provision/bundle-pin.json' 'cat >/dev/null'
  # the publish step moved above both smoke steps (removed, then inserted before the first smoke step)
  mutate publish-before-smoke npm-publish.yml '      - name: Publish that exact tarball, with provenance
        env:
          TGZ: ${{ steps.pack.outputs.tgz }}
        run: npm publish "$TGZ" --provenance --access public --ignore-scripts
' '' '      - name: Use the oldest supported Node major for the packed smoke' '      - name: Publish that exact tarball, with provenance
        env:
          TGZ: ${{ steps.pack.outputs.tgz }}
        run: npm publish "$TGZ" --provenance --access public --ignore-scripts
      - name: Use the oldest supported Node major for the packed smoke'
  # #4599: the record line removed, taken from another file, or printed after the publish
  rec_line='          echo "publish-record: file=$(basename "$TGZ") version=${TAG#v} commit=$GITHUB_SHA sha256=$sha256 integrity=$integrity"
'
  mutate no-record-line npm-publish.yml "$rec_line" ''
  mutate record-other-file npm-publish.yml 'sha256=$(sha256sum "$TGZ"' 'sha256=$(sha256sum package.json'
  pub_step='      - name: Publish that exact tarball, with provenance
        env:
          TGZ: ${{ steps.pack.outputs.tgz }}
        run: npm publish "$TGZ" --provenance --access public --ignore-scripts
'
  mutate skip-publish npm-publish.yml "$pub_step" "$pub_step"'        if: ${{ false }}
'
  mutate replace-publish-shell npm-publish.yml "$pub_step" "$pub_step"'        shell: bash -c "true" {0}
'
  rec_head='      - name: Print what is about to be published, for the release record
'
  mutate record-after-publish npm-publish.yml "$pub_step" '' "$rec_head" "$pub_step$rec_head"
  mutate smoke-continue-on-error npm-publish.yml 'run: bash tests/ci/npx-smoke.sh "$TGZ"' 'run: bash tests/ci/npx-smoke.sh "$TGZ"
        continue-on-error: true'
  mutate pack-or-true npm-pack-check.sh 'tarball-scan.sh "$tgz" >&2' 'tarball-scan.sh "$tgz" >&2 || true'
  # #3855: each comparison removed, made non-fatal, or moved after the attest steps
  c_wp='          cmp "$RUNNER_TEMP/bundle/release/SHA256SUMS" "$d/SHA256SUMS"
'
  c_a='          cmp "$RUNNER_TEMP/bundle-a/release/a.SHA256SUMS" "$d/a.SHA256SUMS"
'
  c_wasix='          cmp "$RUNNER_TEMP/wasix-release/wasix.operator.tar.gz" "$d/wasix.operator.tar.gz"
'
  dispatch='      - name: Start npm-publish.yml on the tag ref (no workflow_run, no input)'
  late='      - name: Compare late
        run: |
'
  i=0
  for c in "$c_wp" "$c_a" "$c_wasix"; do
    i=$((i + 1))
    mutate "no-cmp-$i" release-bundle.yml "$c" ''
    mutate "cmp-or-true-$i" release-bundle.yml "$c" "${c%?} || true
"
    mutate "cmp-after-attest-$i" release-bundle.yml "$c" '' "$dispatch" "$late$c$dispatch"
  done
  mutate cmp-step-conditional release-bundle.yml '      - name: Download them again and verify what was published
' '      - name: Download them again and verify what was published
        if: false
'
  mutate cmp-step-continues release-bundle.yml '      - name: Download them again and verify what was published
' '      - name: Download them again and verify what was published
        continue-on-error: true
'
  mutate cmp-no-pipefail release-bundle.yml 'set -euo pipefail
          d="$RUNNER_TEMP/published"' 'set -uo pipefail
          d="$RUNNER_TEMP/published"'
  # #3860: a construct around or before the comparisons, and a step between the comparisons and an attestation
  dl='          gh release download "$TAG" --dir "$d"
'
  mutate cmp-inside-if-false release-bundle.yml "$dl" "$dl          if false; then
" "$c_wasix" "$c_wasix          fi
"
  mutate cmp-after-set-plus-e release-bundle.yml "$dl" "$dl          set +e
"
  mutate cmp-after-exit-0 release-bundle.yml "$dl" "$dl          exit 0
"
  mutate cmp-shadowed release-bundle.yml "$dl" "$dl          cmp() { :; }
"
  touch_step='      - name: Touch a compared file
        run: echo x >> "$RUNNER_TEMP/published/SHA256SUMS"
'
  attest_1='      - name: Attest a.SHA256SUMS'
  attest_3='      - name: Attest the WASIX operator for the npm package'
  mutate step-before-attest release-bundle.yml "$attest_1" "$touch_step$attest_1"
  mutate step-between-attests release-bundle.yml "$attest_3" "$touch_step$attest_3"
  mutate cmp-step-shell-after-run release-bundle.yml "$attest_1" "        shell: bash {0}
$attest_1"
  n_first='      - name: Attest a.SHA256SUMS (the npm package pins its digest, #2006)
'
  n_last='      - name: Attest the WASIX operator for the npm package
'
  always='        if: always()
'
  mutate attest-first-always release-bundle.yml "$n_first" "$n_first$always"
  mutate attest-last-always release-bundle.yml "$n_last" "$n_last$always"
  mutate dispatch-always release-bundle.yml "$dispatch" "$dispatch
        if: always()"
  # #3893: one more path in a subject, a shell or variable set for the job or the workflow, and a re-cased step key
  sums='subject-path: ${{ runner.temp }}/published/SHA256SUMS'
  mutate attest-subject-other-folder release-bundle.yml "$sums" 'subject-path: ${{ runner.temp }}/x/published/SHA256SUMS'
  mutate attest-subject-list release-bundle.yml "$sums" 'subject-path: ${{ runner.temp }}/bundle/other, ${{ runner.temp }}/published/SHA256SUMS'
  mutate publish-job-defaults release-bundle.yml "    timeout-minutes: 150
" "    timeout-minutes: 150
    defaults:
      run:
        shell: bash {0}
"
  tag_line="      TAG: \${{ github.event_name == 'release' && github.event.release.tag_name || inputs.tag }}
"
  mutate publish-job-env-extra release-bundle.yml "$tag_line" "$tag_line      EXTRA: one
"
  mutate workflow-env release-bundle.yml "
jobs:
" "
env:
  EXTRA: one

jobs:
"
  mutate dispatch-If-cased release-bundle.yml "$dispatch" "$dispatch
        If: always()"
  # a step written as a bare dash, so its keys can sit at another indent
  tag_step='      - name: The tag is a vX.Y.Z tag on main, and its release has no assets yet
        env:
          GH_TOKEN: ${{ github.token }}
        run: |
'
  mutate bare-dash-continue-on-error release-bundle.yml "$tag_step" '      -
         name: The tag is a vX.Y.Z tag on main, and its release has no assets yet
         continue-on-error: true
         env:
          GH_TOKEN: ${{ github.token }}
         run: |
'
  mutate bare-dash-dispatch-always release-bundle.yml "$dispatch
        env:
          GH_TOKEN: \${{ github.token }}
        run: |
" '      -
         name: Start npm-publish.yml on the tag ref (no workflow_run, no input)
         if: always()
         env:
          GH_TOKEN: ${{ github.token }}
         run: |
'
  mutate actions-write-twice release-bundle.yml "  package:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: 60
    permissions:
      contents: read" "  package:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    timeout-minutes: 60
    permissions:
      actions: write
      contents: read"
  # #4553: the second holder of actions: write
  pins_top="  pins:
    needs: publish
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      actions: write
"
  mutate pins-second-permission release-bundle.yml "$pins_top" "$pins_top      contents: read
"
  mutate pins-if-always release-bundle.yml "$pins_top" "${pins_top/needs: publish/needs: publish
    if: always()}"
  mutate pins-no-needs release-bundle.yml "$pins_top" "${pins_top/    needs: publish
/}"
  mutate pins-write-all release-bundle.yml "$pins_top" "${pins_top/    permissions:
      actions: write/    permissions: write-all}"
  pins_step='      - name: Dispatch oneclick-pins on main
'
  mutate pins-secret release-bundle.yml "$pins_step        env:
          GH_TOKEN: \${{ github.token }}" "$pins_step        env:
          GH_TOKEN: \${{ secrets.OTHER_TOKEN }}"
  mutate pins-checkout release-bundle.yml "$pins_step" "      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
$pins_step"
if [ "$MU" = 1 ]; then echo "mutants: ran $nm of $nm in the list"; else echo "mutants: left out $nm (run with --mutants)"; fi
fi
exit "$fail"
