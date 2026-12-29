#!/usr/bin/env python3
"""No `echo`, `printf` or `cat` piped into `grep -q` in a shell file that runs under pipefail (#3405, #3401, #3386), and in a
shipped script no pipe at all that ends in `grep -q` (#4921).

Under `set -o pipefail`, `grep -q` exits at the first line that settles the question. The writer upstream (`printf '%s\\n' "$x"`,
`echo "$x"`, `cat file`) may still be writing, dies of SIGPIPE, and the pipeline status is 141. On Linux bash writes a text one
line at a time, so on a loaded runner "found" reads as "not found" (a false red), or, behind a `!`, as "absent" (a false green).
macOS writes the text once, so a laptop never shows it. Read the text through a here-string instead: `grep -q ... <<<"$x"`.

What it flags: a logical line (a line that ends in `\\` or `|` is joined to the next one) that, outside a comment, has `echo`,
`printf` or `cat` before a `|` that feeds `grep`, `egrep` or `fgrep` with `-q` in any flag cluster (`-q`, `-Eq`, `-qi`), or
`--quiet`, or `--silent`. It reports file:line (the line the logical line starts on).

In a shipped script (under deploy/, tools/, packages/ or runtime/) it flags any command before that pipe, and a pipe with
middle stages (#4921: `terraform state list | grep -q` read a site's Custom Domain as absent). Test files (a `tests`
directory, or a name that ends in `-test.sh`) and files outside those four directories are NOT checked for this wider rule:
they hold many such pipes, and only the `echo`, `printf` and `cat` rule covers them.

Which files: every tracked file, plus untracked files git does not ignore, that is a shell file (name ends in `.sh`, or its first
line is a `sh` or `bash` shebang) AND either has a non-comment line that sets pipefail (`set -o pipefail`, `set -eo pipefail`,
`set -euo pipefail` and so on; `set +o pipefail` does not count) OR is sourced (`. "$d/lib.sh"`, `source lib.sh`) by a shell file
that does. A sourced library runs under the pipefail of its caller. It is matched by base name, so a same-named library elsewhere
is read too (the safe side: a hit there is a rewrite to a here-string, never a loss).

What it cannot see (stated, not wished away): it reads text, not the shell. It does not follow a function or a variable that holds
the pipe, outside shipped scripts a pipe with a middle stage (`printf | tr | grep -q` is not flagged there), a here-document that carries shell code to another
file, a workflow `run:` step (GitHub runs those with pipefail on, but they are YAML, not shell files), and a file that gets
pipefail only from `bash -o pipefail` on its command line. It flags a pipe whose source is one short constant line; that is safe to
run but cheap to rewrite, so the rule has no exception.

  python3 -I tests/ci/pipe_grep_q.py         check the repo (exit 1 on a hit; prints the file and line counts)
  python3 -I tests/ci/pipe_grep_q.py FILE... check these files only
"""
import os
import re
import subprocess
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

PIPEFAIL = re.compile(r"(?:^|[;&|(\s])set\s+(?:-[A-Za-z]+\s+)*-[A-Za-z]*o\s+pipefail\b")
SHEBANG = re.compile(r"^#!\s*(?:/usr/bin/env\s+(?:-S\s+)?)?(?:\S*/)?(?:ba)?sh\b")
# `. path/lib.sh` or `source path/lib.sh`: the base name of the file that is sourced.
SOURCED = re.compile(r"""(?:^|[;&(\s])(?:source|\.)\s+[^;&|]*?([\w.-]+\.sh)\b""")
# A writer, then (no pipe between) a pipe into a grep that has a quiet flag. The grep's own words run to the next pipe,
# `;`, `&` or `)`; a quiet flag is a whole word: -q, or a cluster that holds q (-Eq, -qi), or --quiet, or --silent.
HIT = re.compile(
    r"(?<![\w./-])(?<!<\()(?:echo|printf|cat)\b[^|]*\|\s*(?:e|f)?grep\b[^|;&)]*?\s(?:-[A-Za-z]*q[A-Za-z]*|--quiet|--silent)(?=\s|$|[;&)])"
)
# Shipped scripts: a pipe (not `||`; `|&` too) from anything into a quiet grep.
ANY_HIT = re.compile(
    r"(?<!\|)\|(?!\|)&?\s*(?:[A-Za-z_]\w*=\S*\s+)*(?:command\s+)?(?:e|f)?grep\b[^|;&)]*?\s(?:-[A-Za-z]*q[A-Za-z]*|--quiet|--silent)(?=\s|$|[;&)])"
)
SHIPPED = ("deploy", "tools", "packages", "runtime")


def is_shipped(rel):
    """rel is a path from the repo root."""
    parts = rel.replace(os.sep, "/").split("/")
    return parts[0] in SHIPPED and "tests" not in parts[:-1] and not parts[-1].endswith("-test.sh")


def repo_files(root=ROOT):
    out = subprocess.run(["git", "-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"],
                         check=True, stdout=subprocess.PIPE).stdout.decode("utf-8", "replace")
    return sorted(p for p in out.split("\0") if p)


def read_lines(path):
    try:
        with open(path, "rb") as f:
            return f.read().decode("utf-8", "replace").split("\n")
    except OSError:
        return None


def is_shell(path, lines):
    return path.endswith(".sh") or (bool(lines) and bool(SHEBANG.match(lines[0])))


def is_comment(text):
    return text.lstrip().startswith("#")


def logical_lines(lines):
    """Yield (first line number, text) with a line that ends in a backslash or a pipe joined to the next one."""
    i = 0
    while i < len(lines):
        start = i
        text = lines[i]
        while i + 1 < len(lines) and not is_comment(text) and (text.rstrip().endswith("\\") or text.rstrip().endswith("|")):
            text = text.rstrip().rstrip("\\") + " " + lines[i + 1].strip()
            i += 1
        yield start + 1, text
        i += 1


def sets_pipefail(lines):
    return any(not is_comment(t) and PIPEFAIL.search(t) for _, t in logical_lines(lines))


def sourced_names(lines):
    names = set()
    for _, t in logical_lines(lines):
        if not is_comment(t):
            names.update(m.group(1) for m in SOURCED.finditer(t))
    return names


def scan_text(lines, shipped=False):
    """The (line, text) hits of one file's lines. The caller has decided that the file runs under pipefail."""
    return [(n, t.strip()) for n, t in logical_lines(lines)
            if not is_comment(t) and (HIT.search(t) or (shipped and ANY_HIT.search(t)))]


def full_path(p, base):
    return p if os.path.isabs(p) else os.path.join(base, p)


def sourced_by_pipefail_files(paths, base):
    names = set()
    for p in paths:
        full = full_path(p, base)
        if os.path.isdir(full):
            continue
        lines = read_lines(full)
        if lines is not None and is_shell(full, lines) and sets_pipefail(lines):
            names |= sourced_names(lines)
    return names


def scan_file(path, sourced=frozenset(), shipped=False):
    """(is_checked, hits): checked means a shell file that sets pipefail, or one that such a file sources."""
    lines = read_lines(path)
    if lines is None or not is_shell(path, lines):
        return False, []
    if not sets_pipefail(lines) and os.path.basename(path) not in sourced:
        return False, []
    return True, scan_text(lines, shipped)


def main(argv):
    everything = repo_files()
    paths = argv or everything
    base = os.getcwd() if argv else ROOT
    sourced = sourced_by_pipefail_files(everything, ROOT)
    checked = 0
    hits = []
    for p in paths:
        full = full_path(p, base)
        if os.path.isdir(full):
            continue
        ok, found = scan_file(full, sourced, is_shipped(os.path.relpath(full, ROOT)))
        checked += ok
        hits.extend((p, n, t) for n, t in found)
    for p, n, t in hits:
        print("%s:%d: %s" % (p, n, t[:200]))
    print("pipe-grep-q: %d file(s) read, %d under pipefail, %d hit(s) in %d file(s)"
          % (len(paths), checked, len(hits), len({h[0] for h in hits})))
    if hits:
        print("FAIL: a pipe into grep -q under pipefail is a SIGPIPE race (#3386). Use: grep -q ... <<<\"$x\"")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
