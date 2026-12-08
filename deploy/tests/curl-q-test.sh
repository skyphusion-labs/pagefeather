#!/usr/bin/env bash
# Deploy and test scripts ignore the caller's curl config (curl -q). curl reads ~/.curlrc (or
# $CURL_HOME) only when -q is NOT its first argument, so every curl call in a shell script under
# deploy/, tools/, tests/, runtime/ and research/ and in .github/workflows/ starts with -q. This fails on a curl
# call that does not, proves the scan flags one, and proves it read a real population.
# Calls are found by position: a curl that starts a command (line start, after $( ( ; & | { ` *) !
# then do else if while until, or after run:). Prose, comments and quoted text are not calls.
# This file and curl-argv-test.sh hold bare curl calls on purpose (controls), so they are not scanned.
# shellcheck disable=SC2016  # the fixtures below are literal shell text on purpose
set -uo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
cd "$ROOT" || exit 2
fails=0
check() { if [ "$2" = "$3" ]; then echo "  ok   $1"; else echo "  FAIL $1: got '$2', want '$3'"; fails=$((fails+1)); fi; }

# scan <file>...: prints file:line:text for each curl call whose first argument is not -q.
scan() {
  perl -ne '
    next if /^\s*#/;
    while (/(?:^|\$\(|\(|[;&|`{!]|\*\)|\b(?:then|do|else|if|while|until)\b|\brun:)\s*curl( |$)(?! ?-q(?![\w-]))/g) {
      print "$ARGV:$.:$_"; last;
    }
    close ARGV if eof;
  ' "$@" 2>/dev/null
}
# calls <file>...: how many curl calls the scan recognises, with or without -q.
calls() {
  perl -ne '
    next if /^\s*#/;
    while (/(?:^|\$\(|\(|[;&|`{!]|\*\)|\b(?:then|do|else|if|while|until)\b|\brun:)\s*curl( |$)/g) { $n++ }
    END { print $n + 0, "\n" }
  ' "$@" 2>/dev/null
}

T=$(mktemp -d); trap 'rm -rf "$T"' EXIT
printf '%s\n' 'curl -s "$URL"' > "$T/a.sh"
printf '%s\n' 'x=$(curl -sf -m 5 "$URL")' > "$T/b.sh"
printf '%s\n' 'printf x | curl -s -K - "$URL"' > "$T/c.sh"
printf '%s\n' '[ -f f ] || curl -sfL "$URL" -o f' > "$T/d.sh"
printf '%s\n' '        run: curl -s "$URL"' > "$T/e.yml"
printf '%s\n' 'if curl -s "$URL"; then :; fi' > "$T/f.sh"
printf '%s\n' 'case x in *) curl -s "$U" ;; esac' > "$T/g.sh"
printf '%s\n' 'curl -q -s "$URL"' 'x=$(curl -q -sf "$URL")' 'printf x | curl -q -s -K - "$URL"' > "$T/ok.sh"
printf '%s\n' '# curl -s "$URL"' 'echo "  curl -sI https://example.com/"' 'command -v curl >/dev/null' 'for c in node curl; do :; done' > "$T/prose.sh"
check "control: a bare curl at the start of a line is found" "$(scan "$T/a.sh" | wc -l | tr -d ' ')" "1"
check "control: a bare curl in \$( ) is found" "$(scan "$T/b.sh" | wc -l | tr -d ' ')" "1"
check "control: a bare curl after a pipe is found" "$(scan "$T/c.sh" | wc -l | tr -d ' ')" "1"
check "control: a bare curl after || is found" "$(scan "$T/d.sh" | wc -l | tr -d ' ')" "1"
check "control: a bare curl after run: is found" "$(scan "$T/e.yml" | wc -l | tr -d ' ')" "1"
check "control: a bare curl after if is found" "$(scan "$T/f.sh" | wc -l | tr -d ' ')" "1"
check "control: a bare curl in a case arm is found" "$(scan "$T/g.sh" | wc -l | tr -d ' ')" "1"
check "control: curl -q is not flagged" "$(scan "$T/ok.sh" | wc -l | tr -d ' ')" "0"
check "control: comments, quoted prose, command -v and for lists are not flagged" "$(scan "$T/prose.sh" | wc -l | tr -d ' ')" "0"

FILES=()
while IFS= read -r f; do
  case "$f" in
    deploy/tests/curl-argv-test.sh|deploy/tests/curl-q-test.sh) continue ;;
    */vendor/*|*/node_modules/*) continue ;;
    *.sh|.github/workflows/*.yml) FILES+=("$f") ;;
    *.*) ;;
    *) [[ $(head -n 1 "$f" 2>/dev/null) =~ ^#!.*(sh|bash) ]] && FILES+=("$f") ;;
  esac
done < <(git ls-files 'deploy' 'tools' 'tests' 'runtime' 'research' '.github/workflows' | sort -u)
check "the scan read a real population of files" "$([ "${#FILES[@]}" -gt 100 ] && echo yes || echo no)" "yes"
echo "        scanned ${#FILES[@]} files, $(printf "%s\n" "${FILES[@]}" | grep -c "^runtime/" || true) of them under runtime/, $(printf "%s\n" "${FILES[@]}" | grep -c "^research/" || true) under research/"
check "the scan reads the engine directory (runtime/), so a stale directory list cannot shrink it" "$([ "$(printf "%s\n" "${FILES[@]}" | grep -c "^runtime/" || true)" -gt 0 ] && echo yes || echo no)" "yes"
check "the scan reads the research directory (research/), so a stale directory list cannot shrink it" "$([ "$(printf "%s\n" "${FILES[@]}" | grep -c "^research/" || true)" -gt 0 ] && echo yes || echo no)" "yes"
NCALLS=$(calls "${FILES[@]}")
check "the scan recognised a real population of curl calls" "$([ "$NCALLS" -gt 200 ] && echo yes || echo no)" "yes"
BAD=$(scan "${FILES[@]}")
check "every curl call in a deploy or test script starts with -q" "$(printf '%s' "$BAD" | grep -c .)" "0"
[ -z "$BAD" ] || printf '%s\n' "$BAD" | cut -c1-200 | sed 's/^/        /'

echo "$fails failing case(s)"
exit "$fails"
