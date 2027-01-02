# Applies the patches of the pinned SQLite driver (pagefeather#5277). build.sh and the driver tests call it.
#
#   apply-driver-patches.py <class-wp-mysql-on-sqlite.php> [--without name]... [--dir folder]
#   apply-driver-patches.py --list [--without name]... [--dir folder]
#
# A patch is driver-patches/NNNNN-name.py. It takes the engine file as its one argument and stops when a text that it
# expects is not there. The patches run in the order of the numbers. A new patch takes its issue number. Two header
# lines, each with names and not numbers:
#   # after: name    this patch edits text that the other patch writes, so the other one must run earlier
#   # needs: name    this patch calls what the other one adds, so the other one must be there
# --without leaves a patch out, and each patch that says after or needs for it.
import argparse
import os
import re
import subprocess
import sys

FILE = re.compile(r"(\d{5})-([a-z0-9]+(?:-[a-z0-9]+)*)\.py")
HEADER = re.compile(r"^# (after|needs): (.*)$", re.M)


def stop(message):
    sys.exit("apply-driver-patches: " + message)


def read(folder):
    """The patches of the folder in their order: (name, path, after, needs)."""
    numbers, names, patches = {}, {}, []
    for entry in sorted(os.listdir(folder)):
        if entry == "__pycache__" or entry.startswith("."):
            continue
        match = FILE.fullmatch(entry)
        if not match:
            stop("%s is not of the form NNNNN-name.py" % entry)
        number, name = match.groups()
        if number in numbers:
            stop("%s and %s have one number" % (numbers[number], entry))
        if name in names:
            stop("%s and %s have one name" % (names[name], entry))
        numbers[number] = names[name] = entry
        path = os.path.join(folder, entry)
        with open(path, encoding="utf-8") as handle:
            head = handle.read()
        wants = {"after": [], "needs": []}
        for kind, value in HEADER.findall(head):
            wants[kind] += value.replace(",", " ").split()
        patches.append((name, path, wants["after"], wants["needs"]))
    if not patches:
        stop("no patch in " + folder)
    order = [patch[0] for patch in patches]
    for at, (name, _, after, needs) in enumerate(patches):
        for other in after + needs:
            if other not in order:
                stop("%s names %s, which is not there" % (name, other))
        for other in after:
            if order.index(other) >= at:
                stop("%s runs before %s, which its after line names" % (name, other))
    return patches


def leave_out(patches, without):
    gone = set(without)
    for name in gone:
        if name not in [patch[0] for patch in patches]:
            stop("--without %s: there is no such patch" % name)
    while True:
        more = {name for name, _, after, needs in patches if name not in gone and gone.intersection(after + needs)}
        if not more:
            return [patch for patch in patches if patch[0] not in gone]
        gone |= more


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("engine", nargs="?")
    parser.add_argument("--list", action="store_true")
    parser.add_argument("--without", action="append", default=[])
    parser.add_argument("--dir", default=os.path.join(os.path.dirname(os.path.abspath(__file__)), "driver-patches"))
    args = parser.parse_args()
    if args.list == bool(args.engine):
        parser.error("give the engine file, or --list")
    patches = leave_out(read(args.dir), args.without)
    for name, path, _, _ in patches:
        if args.list:
            print(name)
            continue
        status = subprocess.run([sys.executable, "-I", path, args.engine]).returncode
        if status != 0:
            stop("%s failed with status %d" % (name, status))


main()
