#!/bin/bash
# The shape of the publish path is a security control (pagefeather#2006; ernst TM-NP1209-1, 5, 6, 7), and a workflow cannot run
# its own refusals in a pull request, so this reads the two files and asserts the properties that matter:
#   npm-publish.yml: the publish job is on a tag ref only, in environment npm, with id-token; the dry job has no environment and no
#   id-token and never publishes; no workflow_run, no input, no cache, no install; every action pinned by sha; npm-pin.sh is called
#   with --attest in publish and --dry in dry; publish packs, then publishes that tarball with provenance and --ignore-scripts.
#   release-bundle.yml: attests a.SHA256SUMS, dispatches npm-publish.yml on the tag ref, holds actions: write in one job only.
# A mutation per property turns it red (shown at the bottom). WF_DIR=<folder> runs the same checks on a copy of the workflows.
set -u
cd "$(dirname "$0")/../../.." || exit 1
wf=${WF_DIR:-.github/workflows}
npm="$wf/npm-publish.yml"; rb="$wf/release-bundle.yml"
fail=0
ok() { if [ "$2" = 0 ]; then echo "PASS $1"; else echo "FAIL $1"; fail=1; fi; }
# job <file> <name>: the lines of one job (two-space indent under jobs:)
job() { awk -v j="$2:" '/^jobs:/{inj=1; next} inj && /^  [A-Za-z0-9_-]+:/{on=($1==j)} inj && on' "$1"; }
has() { grep -qE -e "$2" <<< "$1"; }   # has <text> <regex>
body() { grep -vE '^\s*#' "$1"; }       # the file without comment lines

if [ -z "${MUTANT:-}" ]; then :; fi
pub=$(job "$npm" publish); dry=$(job "$npm" dry); rpub=$(job "$rb" publish)
[ -n "$pub" ] && [ -n "$dry" ] && [ -n "$rpub" ]; ok "the jobs publish, dry and release-bundle publish are found" $?

has "$pub" "^    if: .*github\.ref_type == 'tag'" && has "$pub" "startsWith\(github\.ref, 'refs/tags/v'\)" && has "$pub" "workflow_dispatch"; ok "publish runs only on a v* tag ref, by dispatch" $?
! has "$(grep -E '^    if:' <<< "$pub")" "pull_request"; ok "publish's condition never names pull_request" $?
has "$pub" '^    environment: npm$'; ok "publish is in environment npm" $?
has "$pub" '^      id-token: write$' && has "$pub" '^      contents: read$'; ok "publish holds id-token: write and contents: read" $?
! has "$pub" '(contents|actions|attestations|pull-requests|packages): write'; ok "publish holds no other write permission" $?
! has "$dry" 'environment:|id-token'; ok "the dry job has no environment and no id-token" $?
! has "$dry" 'npm publish|--attest|--provenance'; ok "the dry job never publishes and never claims an attestation" $?
has "$dry" 'npm-pin\.sh .*--dry' ; ok "the dry job pins with --dry" $?
has "$pub" 'npm-pin\.sh .*--attest "\$GITHUB_REPOSITORY" "\$GITHUB_SHA"'; ok "publish pins only with --attest at the run's commit" $?
has "$pub" 'npm publish "\$TGZ" --provenance --access public --ignore-scripts' && has "$pub" 'TGZ: \$\{\{ steps\.pack\.outputs\.tgz \}\}'; ok "publish publishes the packed tarball with provenance and --ignore-scripts" $?
has "$pub" 'npm-pack-check\.sh' && has "$dry" 'npm-pack-check\.sh'; ok "both jobs pack and check through npm-pack-check.sh" $?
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

has "$rpub" 'uses: actions/attest-build-provenance@[0-9a-f]{40}' && has "$rpub" 'subject-path: .*/published/a\.SHA256SUMS'; ok "release-bundle attests the downloaded a.SHA256SUMS" $?
has "$rpub" 'gh workflow run npm-publish\.yml --ref "\$TAG"' && ! has "$rpub" 'workflow run npm-publish\.yml.*(-f|--field|--raw-field)'; ok "release-bundle dispatches npm-publish.yml on the tag ref with no input" $?
[ "$(body "$rb" | grep -c 'actions: write')" = 1 ] && has "$rpub" '^      actions: write$'; ok "actions: write is in the release-bundle publish job only, once" $?
! has "$(job "$rb" package)" 'write'; ok "the release-bundle pull request job holds no write permission" $?
a=$(grep -n 'attest-build-provenance' "$rb" | head -1 | cut -d: -f1); u=$(grep -n 'gh release upload' "$rb" | head -1 | cut -d: -f1); d=$(grep -n 'gh workflow run npm-publish' "$rb" | head -1 | cut -d: -f1)
[ -n "$a" ] && [ -n "$u" ] && [ -n "$d" ] && [ "$u" -lt "$a" ] && [ "$a" -lt "$d" ]; ok "order in release-bundle: upload, attest, dispatch" $?

# ---- mutations: only at the top level
if [ -z "${WF_DIR:-}" ]; then
  work=$(mktemp -d "${TMPDIR:-/tmp}/npm-wf-test.XXXXXX") || exit 1
  trap 'rm -rf "$work"' EXIT
  mutate() { # name, file, old, new
    local d="$work/$1"; mkdir -p "$d"; cp "$wf"/npm-publish.yml "$wf"/release-bundle.yml "$d/"
    local s; s=$(cat "$d/$2"); printf '%s\n' "${s//"$3"/"$4"}" > "$d/$2"
    if cmp -s "$wf/$2" "$d/$2"; then echo "FAIL mutation $1: the edit did not change the file"; fail=1; return; fi
    WF_DIR="$d" bash "$0" > "$work/out" 2>&1
    if [ $? -ne 0 ]; then echo "PASS mutation $1 turns the test red ($(grep -c '^FAIL' "$work/out") check(s))"; else echo "FAIL mutation $1 stayed green"; fail=1; fi
  }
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
  mutate cache npm-publish.yml "node-version: '24'" "node-version: '24'
          cache: npm"
  mutate npm-ci npm-publish.yml "      - name: npm is 11.5.1 or later (the trusted-publishing floor)
        run: node -e" "      - run: npm ci
      - name: npm is 11.5.1 or later (the trusted-publishing floor)
        run: node -e"
  mutate unpinned npm-publish.yml "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0" "actions/setup-node@v4"
  mutate no-provenance npm-publish.yml " --provenance --access public" " --access public"
  mutate scripts-run npm-publish.yml '--access public --ignore-scripts' '--access public'
  mutate no-attest-in-rb release-bundle.yml "uses: actions/attest-build-provenance@" "uses: actions/checkout@"
  mutate dispatch-input release-bundle.yml 'gh workflow run npm-publish.yml --ref "$TAG"' 'gh workflow run npm-publish.yml --ref "$TAG" -f tag="$TAG"'
  mutate dispatch-on-main release-bundle.yml 'gh workflow run npm-publish.yml --ref "$TAG"' 'gh workflow run npm-publish.yml'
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
fi
exit "$fail"
