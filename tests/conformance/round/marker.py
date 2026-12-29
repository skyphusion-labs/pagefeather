#!/usr/bin/env python3
"""The open-round marker (#4764, threat model MUST 28). A monitor outside GitHub Actions (skyphusion-monitor) cannot read the run record: the key that reads the results bucket also reads the box
credentials. So a round has one object in a bucket of its own, `run/open/<run_id>`, with the run id and the deadline and nothing else. The monitor alerts when a marker is past its time.

  create   before the lock is taken: an exclusive create, read back, never written a second time (the monitor also uses the upload time)
  release  the ONE function that releases the round lock: the marker goes only after the lock is gone, so a lock that stays still alerts
  discard  for a START that does not hold the lock (it lost it, or it failed before it)

A marker that cannot be deleted gives a false alert, never a missed one: the delete answers a fixed code and changes no result of the round. `locks` and `markers` are stores with get, put_if_absent,
delete (raises on a refused delete) and exists. Stdlib only."""
import json

from kinds import Refused
import record as R

PREFIX = R.RECORD_PREFIX + "open/"
# The monitor's second clock: a marker older than this (by its upload time) is overdue even when its deadline says later. It is the longest legal box token life (kinds.TOKEN_CAP_S) plus
# DEADLINE_SLACK_S (start.py). skyphusion-monitor holds the same number: change both.
MAX_OPEN_S = 93600
DELETE_FAILED = "MARKER_DELETE_FAILED"
LOCK_UNREAD = "MARKER_KEPT_LOCK_UNREAD"


def key_for(run_id):
    R.check_run_id(run_id)
    return PREFIX + run_id


def body(run_id, deadline):
    R.check_run_id(run_id)
    if type(deadline) is not int or deadline <= 0:
        raise Refused("MARKER_DEADLINE_BAD", "the deadline of a marker is not a positive integer")
    return json.dumps({"deadline": deadline, "run_id": run_id}, sort_keys=True, separators=(",", ":")).encode("ascii")


def create(markers, run_id, deadline):
    key, data = key_for(run_id), body(run_id, deadline)
    made = markers.put_if_absent(key, data)
    if made is False:
        raise Refused("MARKER_EXISTS", "a marker of this run is there already")
    if made is not True:
        raise Refused("MARKER_UNREADABLE", "the marker write answered neither created nor exists")
    code, got = markers.get(key)
    if code != 200 or got != data:
        raise Refused("MARKER_NOT_READ_BACK", "the marker did not read back as written")


def _delete(markers, run_id):
    """None when the marker reads gone, else DELETE_FAILED. Never raises: the alert stays, which is the safe side."""
    try:
        key = key_for(run_id)
        markers.delete(key)
        return DELETE_FAILED if markers.exists(key) else None
    except Exception:   # noqa: BLE001 - a fixed code, never the text of an API error (MUST 25e)
        return DELETE_FAILED


def release(locks, markers, run_id):
    """Release the lock of this run (record.release_lock raises when it stays, and then the marker stays too), then drop the marker. Returns None or DELETE_FAILED."""
    R.release_lock(locks, run_id)
    return _delete(markers, run_id)


def discard(locks, markers, run_id):
    """Drop the marker only when the lock reads as not held by this run. A lock that cannot be read keeps the marker and answers LOCK_UNREAD, so the false alert that follows has a cause in the log.
    Returns None, DELETE_FAILED or LOCK_UNREAD."""
    try:
        code, holder = locks.get(R.LOCK_KEY)
    except Exception:   # noqa: BLE001 - a fixed code, never the text of an API error (MUST 25e)
        return LOCK_UNREAD
    if code == 404 or (code == 200 and holder != run_id.encode("ascii")):
        return _delete(markers, run_id)
    return None if code == 200 else LOCK_UNREAD
