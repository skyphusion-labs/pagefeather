#!/usr/bin/env python3
"""Client of /_sqlimport (variant a; runtime/sql-import.js), issue #31.

  sqlimport.py info   <base-url>                 server version, flavour, max_allowed_packet
  sqlimport.py counts <base-url>                 rows and lowest auto_increment id per table of the site's prefix (#487)
  sqlimport.py load   <base-url> <file.jsonl> [--replace]
  sqlimport.py unversion <base-url>              remove the object-cache and page-cache versions tables and triggers, read back table false and no triggers
  sqlimport.py versions <base-url>               install the object-cache and page-cache versions tables and triggers, read them back (#1659, #1736)
  sqlimport.py hold   <base-url> [ms]            hold the site's cron (POST /_hold?ms=, default HOLD_MS) and read it back (#2594)
  sqlimport.py unhold <base-url>                 end that hold and read it back

SPIKE_TOKEN in the environment is sent as x-spike-token, with User-Agent
wp-on-cf-import/1 (the edge refuses urllib's default, #72). load sends the
file in parts of at most PART_BYTES; --replace goes with part 0 only, and the
endpoint then drops every table of the site's own prefix first (#487). Before that, every CREATE TABLE of
the file goes to preflight=1 (each runs under a scratch name in the endpoint's
DDL mode, then is dropped): a CREATE the server refuses stops the load while
the site is still whole. A part that fails stops the load:
the script prints the part, the line and the error, and the parts before it
stay in the database.
"""
import json
import os
import sys
import urllib.error
import urllib.request

PART_BYTES = 1_500_000
# #2594: how long a client load holds the site's cron. A load that stops keeps it held until then (never longer than
# move-hold.mjs MOVE_HOLD_MAX_MS, 2 h), so the cron never runs on a partial database; POST /_hold?off=1 ends it sooner.
HOLD_MS = 3_600_000
# #2594: how long the hold waits for a cron leg that started before it (a DO alarm runs at most 15 minutes), and the gap
# between the two quiet reads.
LEG_WAIT_S = int(os.environ.get("HOLD_LEG_WAIT_S") or 900)
LEG_SETTLE_S = float(os.environ.get("HOLD_LEG_SETTLE_S") or 5)
USER_AGENT = "wp-on-cf-import/1"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


OPENER = urllib.request.build_opener(NoRedirect())


def call(method, url, body=None):
    h = {"User-Agent": USER_AGENT, "x-spike-token": os.environ.get("SPIKE_TOKEN", "")}
    if body is not None:
        h["content-type"] = "application/x-ndjson"
    req = urllib.request.Request(url, data=body, method=method, headers=h)
    try:
        with OPENER.open(req, timeout=300) as r:
            return r.status, json.loads(r.read() or b"{}")
    except urllib.error.HTTPError as e:
        raw = e.read()
        try:
            return e.code, json.loads(raw)
        except ValueError:
            return e.code, {"ok": False, "error": raw[:300].decode(errors="replace")}


def parts(path):
    with open(path, "rb") as f:
        yield from parts_of(f)


def parts_of(lines):
    part, size = [], 0
    for line in lines:
        if len(line) > PART_BYTES:
            sys.exit(f"a statement is {len(line)} bytes, more than a part ({PART_BYTES})")
        if part and size + len(line) > PART_BYTES:
            yield b"".join(part)
            part, size = [], 0
        part.append(line)
        size += len(line)
    if part:
        yield b"".join(part)


# The two version schemas a whole-database load drops: the object cache (cache-versions.mjs) and the page cache (page-versions.mjs).
VERSION_ROUTES = (("/_ocversions", "object-cache"), ("/_pcversions", "page-cache"))


def versions_gone(base):
    """True when the route status reads table false and no triggers; else a short description of what it read."""
    code, st = call("GET", base + "?op=status")
    if code != 200 or not st.get("ok"):
        return f"status {code}: {json.dumps(st)[:200]}"
    if st.get("table") is not False or st.get("triggers") != []:
        return json.dumps(st)[:200]
    return True


def wait_leg(base, ro):
    """#2594 (#1748 live run 2): the hold stops the next cron leg, not one in flight; a leg that started seconds before
    the hold wrote a row after the load had made its table (ROWS DIFFER). Wait until /_hold reads legRunning false twice,
    LEG_SETTLE_S apart (an alarm that read the hold as off just before it was set starts its leg in that gap). A build
    without the field (legRunning absent) cannot say: warn and go on, the row check stays the gate. Still running after
    LEG_WAIT_S: stop (exit 1), nothing has changed yet."""
    import time
    if "legRunning" not in ro:
        print("WARNING cron hold: this build does not report a running cron leg; a leg that started before the hold can "
              "still write during the load (the row check then stops it). Deploy again from this clone.", file=sys.stderr)
        return True
    deadline, quiet, waited = time.monotonic() + LEG_WAIT_S, 0, False
    while True:
        if ro.get("legRunning") is False:
            quiet += 1
            if quiet >= 2:
                if waited:
                    print("cron hold: the running cron leg has ended (read back twice)")
                return True
        else:
            quiet, waited = 0, True
        if time.monotonic() >= deadline:
            print(f"CRON LEG STILL RUNNING after {LEG_WAIT_S} s with the hold set. Nothing was changed. Run the import again "
                  "(the hold stays set until its time).", file=sys.stderr)
            return False
        if waited and quiet == 0:
            print("cron hold: a cron leg that started before the hold is still running; waiting for it to end", file=sys.stderr)
        time.sleep(LEG_SETTLE_S)
        try:
            rcode, ro = call("GET", base)
        except (ValueError, OSError):
            rcode, ro = 0, {}
        if rcode != 200 or ro.get("held") is not True:
            print(f"CRON NOT HELD while waiting for a running leg: read back {rcode} {json.dumps(ro)[:160]}. Nothing was changed.",
                  file=sys.stderr)
            return False


def main(a):
    if len(a) >= 3 and a[1] in ("info", "counts"):
        code, o = call("GET", a[2].rstrip("/") + "/_sqlimport?" + a[1] + "=1")
        print(json.dumps(o, indent=1, sort_keys=True))
        sys.exit(0 if code == 200 else 1)
    if len(a) >= 4 and a[1] == "load":
        url = a[2].rstrip("/") + "/_sqlimport"
        replace = "--replace" in a[4:]
        creates = [l for l in open(a[3], "rb") if json.loads(l).get("sql", "").startswith("CREATE TABLE ")]
        checked = 0
        for i, body in enumerate(parts_of(creates)):
            code, o = call("POST", url + "?preflight=1", body)
            if code != 200 or not o.get("ok"):
                n = checked + (o.get("line") or 0)
                print(f"PREFLIGHT REFUSED CREATE TABLE {n} of {len(creates)}: {o.get('error')}. Nothing was dropped or imported.", file=sys.stderr)
                sys.exit(1)
            checked += o["preflight"]
        print(f"preflight: {checked} CREATE TABLE statements run under scratch names and dropped")
        total = 0
        for i, body in enumerate(parts(a[3])):
            code, o = call("POST", url + ("?replace=1" if replace and i == 0 else ""), body)
            if code != 200 or not o.get("ok"):
                print(f"STOPPED at part {i}, line {o.get('line')}: {o.get('error')} (statements that ran in this part: {o.get('ran')}, tables dropped first: {o.get('dropped')})", file=sys.stderr)
                if replace and i == 0 and code == 409:
                    # The Worker refuses replace=1 (and a DROP in the body) on approach A before any statement runs
                    # (runtime/sqlimport-route.mjs), so nothing was dropped. Saying otherwise sends the operator after
                    # a loss that did not happen.
                    print("The site refused the load before any statement ran (409): nothing was dropped or imported. Use the client path (A_LOAD_VIA=mysql, deploy/import/README.md#approach-a-on-wfp).", file=sys.stderr)
                elif replace:
                    print("The site's own tables (its prefix) were dropped before part 0, so the database is now EMPTY or PARTIAL. Fix the cause and import again (with --replace).", file=sys.stderr)
                sys.exit(1)
            total += o["statements"]
            print(f"part {i}: {o['statements']} statements" + (f", {o['dropped']} tables dropped first" if o.get("dropped") else ""))
        print(f"imported {total} statements")
        return
    if len(a) >= 3 and a[1] == "unversion":
        # BEFORE a client load drops <prefix>options (#1478) and the page tables (skyphusion-labs/pagefeather#1736): their
        # triggers go with them but the versions tables stay, and a row with no trigger is a salt that never moves (the
        # runtime reads only the row). Remove both schemas first, each read back.
        for route, what in VERSION_ROUTES:
            base = a[2].rstrip("/") + route
            code, o = call("POST", base + "?op=remove", b"")
            if code != 200 or not o.get("ok"):
                print(f"VERSIONS REMOVE FAILED ({route}, {code}): {json.dumps(o)[:300]}", file=sys.stderr)
                sys.exit(1)
            gone = versions_gone(base)
            if gone is not True:
                print(f"VERSIONS REMOVE NOT READ BACK ({route}; want table false and no triggers): {gone}", file=sys.stderr)
                sys.exit(1)
            print(f"versions: {what} table and triggers removed and read back (table false, no triggers)")
        return
    if len(a) >= 3 and a[1] == "versions":
        # A whole-database load drops the versions tables and their triggers (#1659, skyphusion-labs/pagefeather#1736): put
        # them back and read them back. Both routes are approach A only and POST for install (cache-versions.mjs,
        # page-versions.mjs). versioned false is an honest answer (no triggers can be made) ONLY when the status
        # then reads no row and no triggers: a row left with no trigger is a salt that never moves. ok false is a failure.
        for route, what in VERSION_ROUTES:
            base = a[2].rstrip("/") + route
            code, o = call("POST", base + "?op=install", b"")
            if code != 200 or not o.get("ok"):
                print(f"VERSIONS INSTALL FAILED ({route}, {code}): {json.dumps(o)[:300]}", file=sys.stderr)
                sys.exit(1)
            code, st = call("GET", base + "?op=status")
            if code != 200 or not st.get("ok"):
                print(f"VERSIONS STATUS FAILED ({route}, {code}): {json.dumps(st)[:300]}", file=sys.stderr)
                sys.exit(1)
            if o.get("versioned"):
                if not st.get("complete"):
                    print(f"VERSIONS READ-BACK INCOMPLETE ({route}): {json.dumps(st)[:300]}", file=sys.stderr)
                    sys.exit(1)
                print(f"versions: {what} table and triggers installed and read back")
            else:
                # The table alone, with no row and no trigger, is what a failed install leaves (skyphusion-labs/pagefeather#5067).
                if st.get("inert") is not True and (st.get("table") is not False or st.get("triggers") != []):
                    print(f"VERSIONS NOT INSTALLED BUT A PART IS LEFT ({route}; want table false, no triggers): {json.dumps(st)[:300]}", file=sys.stderr)
                    sys.exit(1)
                left = "the table alone, no row and no triggers" if st.get("inert") is True else "table false, no triggers"
                again = "; a long transaction held the table: run the import's versions step again" if o.get("busy") else ""
                print(f"versions: {what} not installed, stays unversioned ({o.get('reason')}); status reads {left}{again}")
        return
    if len(a) >= 3 and a[1] in ("hold", "unhold"):
        # #2594: stop the site's cron (Action Scheduler, WP-Cron) while a client load replaces the database, else its writes
        # make the row check fail (ROWS DIFFER). A build before the route (404) gets a WARNING and the load goes on: the row
        # check stays the gate. A wrong token, a transport error, a 5xx or a hold that does not read back is a stop (exit 1;
        # HOLD_OPTIONAL=1 makes those a WARNING); nothing has changed yet.
        base = a[2].rstrip("/") + "/_hold"
        ms = int(a[3]) if a[1] == "hold" and len(a) >= 4 else HOLD_MS
        try:
            code, o = call("POST", base + (f"?ms={ms}" if a[1] == "hold" else "?off=1"), b"")
            rcode, ro = call("GET", base)
        except (ValueError, OSError) as e:
            code, o, rcode, ro = 0, {"error": str(e)[:200]}, 0, {}
        if code == 403:
            print("cron hold: the site refused the token (403). Nothing was changed. Check SPIKE_TOKEN (or NAME).", file=sys.stderr)
            sys.exit(1)
        if code == 200 and o.get("cron") == "off":
            print("cron hold: this site's cron is off (A_CRON off), nothing to hold")
            return
        want = a[1] == "hold"
        if code == 200 and o.get("ok") and rcode == 200 and ro.get("held") is want:
            if want and not wait_leg(base, ro):
                sys.exit(1)
            if want:
                import datetime
                until = datetime.datetime.fromtimestamp(ro["until"] / 1000, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                print(f"cron hold: the site's cron is held until {until} (read back). A load that stops keeps it held until then; POST /_hold?off=1 ends it")
            else:
                print("cron hold: ended and read back (held false)")
            return
        what = "NOT held" if want else "hold NOT ended"
        seen = f"/_hold answered {code}, read back {rcode} {json.dumps(ro)[:160]}"
        if not want:
            print(f"WARNING cron hold: {what}: {seen}. The hold ends by itself at its time.", file=sys.stderr)
            return
        if code == 404:
            # Only a build before #2594 answers 404 (WordPress's own page): warn and go on, the row check stays the gate.
            print(f"WARNING cron hold: {what}: {seen}. A build before #2594 has no /_hold on approach A: the site's cron can "
                  "write during the load, and the row check then stops it (ROWS DIFFER). Deploy again from this clone to get the hold.",
                  file=sys.stderr)
            return
        # ernst N1 on #2595: a transport error, a 5xx or a hold that does not read back is not an old build. Stop before the
        # first change, because a cron write can pass the row check (an UPDATE moves no count). HOLD_OPTIONAL=1 goes on anyway.
        if os.environ.get("HOLD_OPTIONAL") == "1":
            print(f"WARNING cron hold: {what}: {seen}. HOLD_OPTIONAL=1: the load goes on without the hold; the row check is the only gate.", file=sys.stderr)
            return
        print(f"CRON NOT HELD: {seen}. Nothing was changed. Fix the site (or the network) and run the import again, "
              "or set HOLD_OPTIONAL=1 to load without the hold.", file=sys.stderr)
        sys.exit(1)
    sys.exit(__doc__)


if __name__ == "__main__":
    main(sys.argv)
