#!/usr/bin/env python3
"""Run a list of test scripts in parallel and report every one (#2634, ernst TM-CT1216-17).

The list comes on stdin, one command per line. A blank line or a line that starts with # is skipped.
The line `--- serial tail` ends the parallel part: the commands after it run one at a time, after
the parallel part is done. A script that cannot be made independent of the others goes there.

  python3 -I tests/ci/par_run.py [-j N] [--timeout SECONDS] [--logs DIR] [--private-tree [--link PATH]...] < list

Each command runs with its output in its own log file and its own TMPDIR (a fresh directory under
the log directory), so two scripts never share a temp dir. With --private-tree each command also
runs in its own checkout of the repo (git worktree of HEAD, with this tree's uncommitted changes on
top), so a script that writes into the tree, scans it or copies it never sees another script's
files. The plain run is from the repo root. --link PATH links one ignored path of the real tree into
each private tree (a node_modules that was installed once). A command that
runs longer than the timeout is killed with everything it started (its process group) and counts
as a failure named TIMEOUT. The runner prints one line per script as it ends, then a table, then the
full log of every failed script, then every failure by name. It exits 1 if any script failed, if the
list is empty, or if a script was not run.

When a script ends, the runner scans the process table for anything of that script's tree still
running: a process in the script's process group, or a process that carries the script's marker in
its environment (PAR_RUN_MARK, which survives a setsid). Each survivor is named (pid and command) in
the script's log, killed, and the script fails as ORPHAN (#2671): a script that leaves a process
behind did not clean up after itself, and on a seat that process may outlive the run for hours.

  -j N          scripts at once (default: the PAR_JOBS variable, else the core count)
  --timeout S   seconds per script (default: the PAR_TIMEOUT variable, else 900)
  --logs DIR    keep the logs here (default: a new temp directory, removed when all pass)
  --private-tree, --link PATH   see above
"""
import argparse
import concurrent.futures
import os
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
TAIL_MARK = "--- serial tail"
GRACE_S = 1.0  # a process the script told to stop may still be exiting when the script ends
TREE_LOCK = threading.Lock()  # git takes its own lock on a worktree add; one at a time keeps the error out of the log


def git(*a):
    return subprocess.run(("git",) + a, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def make_tree(dest, links):
    """A checkout of HEAD at dest, this tree's uncommitted changes on top, the --link paths linked in. Returns an error text or ''."""
    with TREE_LOCK:
        r = git("worktree", "add", "--detach", "--force", dest, "HEAD")
        if r.returncode != 0:
            return "git worktree add failed: " + r.stderr.decode("utf-8", "replace")
        changed = git("diff", "--name-only", "-z", "HEAD").stdout.split(b"\0")
        changed += git("ls-files", "-z", "-o", "--exclude-standard").stdout.split(b"\0")
        for raw in changed:
            if not raw:
                continue
            rel = raw.decode("utf-8", "surrogateescape")
            src, dst = os.path.join(ROOT, rel), os.path.join(dest, rel)
            if os.path.isfile(src):
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                shutil.copy2(src, dst)
            elif not os.path.lexists(src) and os.path.lexists(dst):
                os.remove(dst)
        for rel in links:
            src, dst = os.path.join(ROOT, rel), os.path.join(dest, rel)
            if os.path.exists(src):
                os.makedirs(os.path.dirname(dst), exist_ok=True)
                if os.path.lexists(dst):
                    shutil.rmtree(dst) if os.path.isdir(dst) and not os.path.islink(dst) else os.remove(dst)
                os.symlink(src, dst)
    return ""


def ps_table(with_env):
    """Rows (pid, pgid, stat, text) of every process, or None when ps could not be read. With_env, text ends with the environment."""
    r = subprocess.run(["ps", "axeww" if with_env else "axww", "-o", "pid=,pgid=,stat=,command="],
                       stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if r.returncode != 0 or not r.stdout.strip():
        return None
    rows = []
    for line in r.stdout.decode("utf-8", "replace").splitlines():
        f = line.split(None, 3)
        if len(f) >= 3 and f[0].isdigit() and f[1].isdigit():
            rows.append((int(f[0]), int(f[1]), f[2], f[3] if len(f) > 3 else ""))
    return rows


def survivors(pgid, mark):
    """{pid: command} of what is still running of one script's tree: its process group, or the marker in its environment.
    Returns None when the process table could not be read (the caller must not read that as 'none')."""
    plain, env = ps_table(False), ps_table(True)
    if plain is None or env is None:
        return None
    me = os.getpid()
    found = {}
    for pid, pg, stat, cmd in plain:
        if pid != me and pg == pgid and not stat.startswith("Z"):
            found[pid] = cmd
    names = {pid: cmd for pid, _, _, cmd in plain}
    for pid, _, stat, text in env:
        if pid != me and mark in text and not stat.startswith("Z"):
            found.setdefault(pid, names.get(pid, text[:160]))
    return found


def reap_survivors(pgid, mark, out):
    """Name and kill whatever is left of a script's tree. Returns True when something was, or when the scan could not run."""
    deadline = time.monotonic() + GRACE_S
    left = survivors(pgid, mark)
    while left and time.monotonic() < deadline:
        time.sleep(0.1)
        left = survivors(pgid, mark)
    if left is None:
        out.write(b"\nORPHAN CHECK: the process table could not be read, so this script's tree was not proven empty\n")
        return True
    if not left:
        return False
    for pid, cmd in sorted(left.items()):
        out.write(("\nORPHAN: pid %d still running after the script ended: %s\n" % (pid, cmd[:400])).encode("utf-8", "replace"))
        try:
            os.kill(pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError):
            pass
    return True


def parse(text):
    """([parallel commands], [serial tail commands]) from the list text."""
    par, tail = [], []
    cur = par
    for raw in text.split("\n"):
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        if line == TAIL_MARK:
            cur = tail
            continue
        cur.append(line)
    return par, tail


def run_one(idx, cmd, logdir, timeout, private=False, links=()):
    """Run one command. Returns (idx, cmd, rc, seconds, status) with status ok, FAIL or TIMEOUT."""
    tmp = os.path.join(logdir, "tmp", "%03d" % idx)
    os.makedirs(tmp, exist_ok=True)
    log = os.path.join(logdir, "%03d.log" % idx)
    env = dict(os.environ)
    env["TMPDIR"] = tmp
    mark = "parrun.%d.%03d.%d" % (os.getpid(), idx, time.time_ns())
    env["PAR_RUN_MARK"] = mark
    cwd = ROOT
    tree = None
    status = "ok"
    with open(log, "wb") as out:
        out.write(("$ %s\n" % cmd).encode())
        out.flush()
        if private:
            tree = os.path.join(logdir, "trees", "%03d" % idx)
            err = make_tree(tree, links)
            if err:
                out.write(err.encode())
                shutil.rmtree(tree, ignore_errors=True)
                return idx, cmd, 125, 0.0, "FAIL"
            cwd = tree
            out.write(("(runs in its own tree %s)\n" % tree).encode())
            out.flush()
        start = time.monotonic()
        try:
            proc = subprocess.Popen(shlex.split(cmd), cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                                    stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
        except OSError as e:
            out.write(("could not start: %s\n" % e).encode())
            if tree:
                shutil.rmtree(tree, ignore_errors=True)
            return idx, cmd, 127, time.monotonic() - start, "FAIL"
        try:
            rc = proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            status = "TIMEOUT"
            for sig in (signal.SIGTERM, signal.SIGKILL):
                try:
                    os.killpg(proc.pid, sig)
                except ProcessLookupError:
                    break
                try:
                    proc.wait(timeout=5)
                    break
                except subprocess.TimeoutExpired:
                    continue
            rc = proc.returncode if proc.returncode is not None else -9
            # The first signal can land while the script is forking, so what it started last may have missed it.
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
            out.write(("\nTIMEOUT: killed after %d s\n" % timeout).encode())
        # #2671: what the script left running is NAMED, then killed, and the script fails; it is never killed unseen.
        try:
            os.killpg(proc.pid, 0)
            in_group = True
        except (ProcessLookupError, PermissionError):
            in_group = False
        orphaned = reap_survivors(proc.pid, mark, out)
        if in_group or orphaned:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass
        if orphaned and status != "TIMEOUT":
            status = "ORPHAN"
    if status == "ok" and rc != 0:
        status = "FAIL"
    secs = time.monotonic() - start
    shutil.rmtree(tmp, ignore_errors=True)
    if tree:
        shutil.rmtree(tree, ignore_errors=True)
    return idx, cmd, rc, secs, status


def main(argv=None, stdin=None):
    ap = argparse.ArgumentParser(description="run test scripts in parallel")
    ap.add_argument("-j", type=int, default=int(os.environ.get("PAR_JOBS") or os.cpu_count() or 2))
    ap.add_argument("--timeout", type=int, default=int(os.environ.get("PAR_TIMEOUT") or 900))
    ap.add_argument("--logs", default=None)
    ap.add_argument("--private-tree", action="store_true")
    ap.add_argument("--link", action="append", default=[])
    args = ap.parse_args(argv)
    par, tail = parse((stdin or sys.stdin).read())
    total = len(par) + len(tail)
    if total == 0:
        print("par_run: the list is empty, nothing ran")
        return 1
    if args.j < 1 or args.timeout < 1:
        print("par_run: -j and --timeout must be 1 or more")
        return 1
    keep = args.logs is not None
    logdir = os.path.abspath(args.logs) if keep else tempfile.mkdtemp(prefix="par-run.")
    os.makedirs(logdir, exist_ok=True)
    print("par_run: %d scripts (%d parallel at -j %d, %d in the serial tail), timeout %d s each, %s, logs in %s"
          % (total, len(par), args.j, len(tail), args.timeout,
             "each in its own tree" if args.private_tree else "in the shared tree", logdir))
    sys.stdout.flush()
    t0 = time.monotonic()
    results = {}
    cmds = par + tail

    def finish(res):
        results[res[0]] = res
        print("%-7s %7.1fs rc=%-4s %s" % (res[4], res[3], res[2], res[1]))
        if res[4] == "ok":   # #5050: a passing log is not printed, so its mutant count is printed here (a failed log is printed whole)
            try:
                with open(os.path.join(logdir, "%03d.log" % res[0]), encoding="utf-8", errors="replace") as fh:
                    for line in fh:
                        if line.startswith("mutants: "):
                            print("        " + line.rstrip("\n"))
            except OSError as e:
                print("        (log unreadable: %s)" % e)
        sys.stdout.flush()

    with concurrent.futures.ThreadPoolExecutor(max_workers=args.j) as ex:
        futs = [ex.submit(run_one, i, c, logdir, args.timeout, args.private_tree, args.link) for i, c in enumerate(par)]
        for f in concurrent.futures.as_completed(futs):
            finish(f.result())
    for i, c in enumerate(tail, start=len(par)):
        finish(run_one(i, c, logdir, args.timeout, args.private_tree, args.link))
    wall = time.monotonic() - t0
    if args.private_tree:
        git("worktree", "prune")
    bad = [results[i] for i in range(total) if i in results and results[i][4] != "ok"]
    missing = [cmds[i] for i in range(total) if i not in results]
    busy = sum(r[3] for r in results.values())
    for r in bad:
        print("\n===== %s: %s (rc=%s, %.1fs) =====" % (r[4], r[1], r[2], r[3]))
        try:
            with open(os.path.join(logdir, "%03d.log" % r[0]), "rb") as fh:
                sys.stdout.write(fh.read().decode("utf-8", "replace"))
        except OSError as e:
            print("(log unreadable: %s)" % e)
        sys.stdout.flush()
    print("\npar_run: %d of %d ran, %d passed, %d failed, wall %.1fs, sum of script times %.1fs"
          % (len(results), total, len(results) - len(bad), len(bad), wall, busy))
    for r in bad:
        print("par_run FAILED: %s [%s rc=%s] log %s/%03d.log" % (r[1], r[4], r[2], logdir, r[0]))
    for c in missing:
        print("par_run NOT RUN: %s" % c)
    if not bad and not missing and not keep:
        shutil.rmtree(logdir, ignore_errors=True)
    return 1 if (bad or missing) else 0


if __name__ == "__main__":
    sys.exit(main())
