#!/usr/bin/env python3
"""A stand-in for a kind a site's /_sqlimport, /_ocversions and /_pcversions, for sample-store-mysql-client-test.sh.

  fake-site.py <log-file>   prints the port, serves until killed, appends "METHOD path-and-query token-seen" per request.

It keeps a small state per versions route (table, trigger count) and writes it to <log-file>.state after each request
(a JSON object keyed by route; the old two keys "table" and "triggers" are the /_ocversions state).
The scenario is read from <log-file>.scenario on every request (default "ok"). A plain name acts on /_ocversions only;
the same name with a "pc-" prefix (pc-remove-leaves-table, ...) acts on /_pcversions only (skyphusion-labs/pagefeather#1736):
  ok                    remove drops the table and triggers; install makes both; counts match
  install-unversioned   install answers versioned false, removed false and leaves table true, triggers 0 (ernst on #1537)
  status-incomplete     install answers versioned true but status reads complete false
  remove-leaves-table   remove answers ok but the status still reads table true
  remove-leaves-triggers remove answers ok, status reads table false but three triggers (the table-only read-back misses it)
  counts-differ         counts read a different row count than the dump
"""
import http.server
import json
import os
import sys

log = sys.argv[1]
ROUTES = ("/_ocversions", "/_pcversions")
TRIG = {"/_ocversions": 15, "/_pcversions": 21}
states = {r: {"table": True, "triggers": TRIG[r]} for r in ROUTES}  # a site that was versioned before the load
hold = {"until": None}  # #2594: the cron object's move hold, as a site with the route answers it (no cron leg running)


def scenario(route="/_ocversions"):
    try:
        sc = open(log + ".scenario").read().strip() or "ok"
    except OSError:
        sc = "ok"
    if sc in ("counts-differ",):
        return sc
    if route == "/_pcversions":
        return sc[3:] if sc.startswith("pc-") else "ok"
    return "ok" if sc.startswith("pc-") else sc


def route_of(path):
    return next((r for r in ROUTES if r in path), None)


def save():
    with open(log + ".state", "w") as f:
        json.dump({**states["/_ocversions"], "pc": states["/_pcversions"]}, f)


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, o, code=200):
        b = json.dumps(o).encode()
        self.send_response(code)
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def note(self):
        n = int(self.headers.get("content-length") or 0)
        self.rfile.read(n)
        with open(log, "a") as f:
            f.write(f"{self.command} {self.path} token={'yes' if self.headers.get('x-spike-token') else 'no'}\n")

    def status(self, route):
        state = states[route]
        t = [f"wp_skyph_v_{i}" for i in range(state["triggers"])]
        out = {"ok": True, "table": state["table"], "triggers": t, "versions": {"options": 7} if state["table"] else None,
               "complete": state["table"] and state["triggers"] == TRIG[route]}
        if scenario(route) == "install-inert" and state["table"] and not state["triggers"]:
            out["inert"] = True
        if scenario(route) == "status-incomplete":
            out["complete"] = False
        return out

    def hold_answer(self):
        held = hold["until"] is not None
        self.reply({"ok": True, "held": held, "until": hold["until"], "legRunning": False})

    def do_GET(self):
        self.note()
        if self.path == "/_hold":
            self.hold_answer()
        elif "counts=1" in self.path:
            sc = scenario()
            tables = {"wp_a": {"rows": 2 if sc in ("counts-differ", "fixture-other-growth") else 1}}
            if sc in ("fixture-cron-growth", "fixture-short", "fixture-other-growth"):
                tables["wp_options"] = {"rows": 0 if sc == "fixture-short" else 2}
            self.reply({"ok": True, "tables": tables})
        elif route_of(self.path) and "op=status" in self.path:
            self.reply(self.status(route_of(self.path)))
        else:
            self.reply({"ok": False}, 404)

    def do_POST(self):
        self.note()
        route = route_of(self.path)
        sc = scenario(route or "/_ocversions")
        state = states.get(route)
        if self.path.startswith("/_hold?"):
            hold["until"] = None if "off=1" in self.path else 1_700_003_600_000
            self.hold_answer()
        elif route and "op=remove" in self.path:
            if sc == "remove-leaves-triggers":
                state.update(table=False, triggers=3)
            elif sc != "remove-leaves-table":
                state.update(table=False, triggers=0)
            save()
            self.reply({"ok": True, "errors": []})
        elif route and "op=install" in self.path:
            if sc in ("install-unversioned", "install-inert"):
                state.update(table=True, triggers=0)
                save()
                self.reply({"ok": True, "versioned": False, "removed": False, "reason": "the trigger x: no"})
            else:
                state.update(table=True, triggers=TRIG[route])
                save()
                self.reply({"ok": True, "versioned": True})
        else:
            # any other POST (a bulk load, replace=1) is what the kind a client path must NOT send
            self.reply({"ok": False, "error": "unexpected"}, 400)


save()
s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
print(s.server_address[1], flush=True)
s.serve_forever()
