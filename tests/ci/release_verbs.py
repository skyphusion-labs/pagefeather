#!/usr/bin/env python3
"""Write the verbs and flags of a PUBLISHED pagefeather release into tests/ci/pagefeather-release-verbs.json (#3303).

tests/ci/doc_pins.py checks every `npx pagefeather@<version> <verb> ...` line of the docs against that file. The file must come
from the published tarball, never from the repo, because the repo can be ahead of npm (the 0.6.0 docs used a `site` verb that only
the repo had). This script downloads the tarball, runs the package's own `--help`, and records what it prints.

  python3 -I tests/ci/release_verbs.py 0.6.0     add or replace the entry for 0.6.0 (needs npm and network)

It runs in an empty temp dir with a temp HOME, never in the repo. Run it once for each release you publish.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "pagefeather-release-verbs.json")
FLAG = re.compile(r"(?<![\w-])(--[a-z][a-z0-9-]*)")
CMD = re.compile(r"^  ([a-z][a-z0-9-]*)\s{2,}\S", re.M)
SUBVERB = re.compile(r"[a-z][a-z0-9-]*")


def usage_subverbs(text, verb):
    """The sub-verbs a verb names in its own `usage:` lines, for a help with no `commands:` section (0.7.0 `site --help`).

    The word that follows `pagefeather <verb>` is a sub-verb when it is an alternation `<a|b|c>` (each name) or a plain word
    (`db create`, `auth cloudflare`). A placeholder with no `|` (`<name>`) and a flag are not.
    """
    subs = set()
    usage = re.compile(r"^(?:usage:|\s)\s*pagefeather\s+" + re.escape(verb) + r"\s+(\S+)", re.M)
    for m in usage.finditer(text):
        word = m.group(1).rstrip(",;")
        if word.startswith("<") and word.endswith(">") and "|" in word:
            subs.update(x for x in word[1:-1].split("|") if SUBVERB.fullmatch(x))
        elif SUBVERB.fullmatch(word):
            subs.add(word)
    return sorted(subs)


def run(node, entry, args, env, cwd):
    p = subprocess.run([node, entry] + args, capture_output=True, text=True, env=env, cwd=cwd, timeout=60)
    return p.returncode, p.stdout + p.stderr


def main(version):
    if not re.fullmatch(r"\d+\.\d+\.\d+", version):
        sys.exit("usage: release_verbs.py <major.minor.patch>")
    tmp = tempfile.mkdtemp(prefix="pf-release-verbs-")
    try:
        home = os.path.join(tmp, "home")
        work = os.path.join(tmp, "work")
        os.makedirs(home)
        os.makedirs(work)
        env = {"PATH": os.environ["PATH"], "HOME": home}
        packed = subprocess.run(["npm", "pack", f"pagefeather@{version}", "--silent"], capture_output=True, text=True, env=env, cwd=work)
        if packed.returncode != 0:
            sys.exit(f"npm pack pagefeather@{version} failed: {packed.stderr.strip()}")
        tgz = os.path.join(work, packed.stdout.strip().splitlines()[-1])
        subprocess.run(["tar", "-xzf", tgz, "-C", work], check=True)
        node = shutil.which("node")
        entry = os.path.join(work, "package", "bin", "pagefeather.mjs")
        rc, top = run(node, entry, ["--help"], env, work)
        if rc != 0:
            sys.exit(f"--help exited {rc}")
        verbs = sorted(set(CMD.findall(top.split("commands:", 1)[1])))
        if not verbs:
            sys.exit("no verbs found in --help")
        flags = {}
        open_help = []
        for v in verbs:
            rc, text = run(node, entry, [v, "--help"], env, work)
            found = set(FLAG.findall(text))
            for sub in sorted(set(CMD.findall(text.split("commands:", 1)[1] if "commands:" in text else "")) | set(usage_subverbs(text, v))):
                subtext = run(node, entry, [v, sub, "--help"], env, work)[1]
                found |= set(FLAG.findall(subtext))
                text += subtext
            flags[v] = sorted(found)
            # A help line that ends a flag list with "..." does not list every flag. doc_pins does not check the flags of that verb.
            if " ..." in text or "[...]" in text:
                open_help.append(v)
        table = json.load(open(OUT)) if os.path.exists(OUT) else {}
        table[version] = {"verbs": verbs, "flags": flags, "open_help": open_help}
        with open(OUT, "w") as f:
            json.dump(table, f, indent=1, sort_keys=True)
            f.write("\n")
        print(f"pagefeather@{version}: {len(verbs)} verbs, {sum(len(x) for x in flags.values())} flags -> {OUT}")
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("usage: release_verbs.py <version>")
    main(sys.argv[1])
