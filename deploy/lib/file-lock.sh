# shellcheck shell=bash
# The command locks (#5089, #5157). Each is a flock on one fd of the command (macOS has no flock command), so the kernel drops
# it when the command and every child that holds the fd have ended, after kill -9 too. A child that sources this inherits the
# fd and locks the same open file again, so it does not wait for its parent. A process that can outlive the command must not
# keep the fds: runtime/run.sh closes 8 and 9 for the local server of a build.
# lock_holds <fd> <path>: 0 when <fd> is open on the file at <path>.
lock_holds() {
  python3 -I -c 'import os, sys
try: a, b = os.fstat(int(sys.argv[1])), os.stat(sys.argv[2])
except OSError: sys.exit(1)
sys.exit(0 if (a.st_dev, a.st_ino) == (b.st_dev, b.st_ino) else 1)' "$1" "$2"
}
# With core.fsmonitor=true a git call starts `git fsmonitor--daemon`, which outlives the command and keeps its fds, so the lock
# would stay held. Every git child of a command that holds a lock therefore reads core.fsmonitor=false from the environment:
# one more GIT_CONFIG pair, after the pairs that the caller has set. A child process that locks again adds no second pair.
lock_no_fsmonitor() {
  local n="${GIT_CONFIG_COUNT-}" last key value
  case "$n" in ''|*[!0-9]*) n=0 ;; *) n=$((10#$n)) ;; esac
  if [ "$n" -gt 0 ]; then
    last=$((n - 1)); key="GIT_CONFIG_KEY_$last"; value="GIT_CONFIG_VALUE_$last"
    [ "${!key-} ${!value-}" != "core.fsmonitor false" ] || return 0
  fi
  export "GIT_CONFIG_KEY_$n=core.fsmonitor" "GIT_CONFIG_VALUE_$n=false" "GIT_CONFIG_COUNT=$((n + 1))"
}
# lock_now <fd>: 0 locked, 75 another command holds the lock, other: the lock could not be taken. It never waits.
# On 0 it also switches fsmonitor off for the git children (lock_no_fsmonitor).
lock_now() {
  python3 -I -c 'import fcntl, sys
try: fcntl.flock(int(sys.argv[1]), fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError: sys.exit(75)' "$1" || return $?
  lock_no_fsmonitor
}
# #5157: every site of a clone builds into $APP/build, and the upload reads it from there. So one command at a time builds and
# uploads from a clone: it takes this lock (fd 8) before the build and keeps it until it ends. Take it after the site lock and
# before any change in an account.
# build_lock: 0 held, 2 another command holds it, 1 the lock could not be made.
build_lock() {
  local path="$APP/.build.lock" rc=0
  if ! lock_holds 8 "$path"; then
    { mkdir -p "$APP" && exec 8>>"$path"; } || { echo "build lock: $path could not be opened; nothing was changed" >&2; return 1; }
  fi
  lock_now 8 || rc=$?
  [ "$rc" != 0 ] || return 0
  exec 8>&-
  [ "$rc" = 75 ] || { echo "build lock: the lock on $path could not be taken; nothing was changed" >&2; return 1; }
  echo "build lock: another command is building or uploading from this clone (lock $path; lsof $path shows the process that holds it). Run this one again when it ends, or run it from another clone; nothing was changed" >&2
  return 2
}
