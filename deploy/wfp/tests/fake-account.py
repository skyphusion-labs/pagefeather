#!/usr/bin/env python3
"""A stand-in for the account (the API, R2's S3 API and the sites), for
snapshot-test.sh (issue #35, slice 3).

  fake-account.py <port-file> <state.json>

It reads <state.json> on every request, so a test changes the state between
calls. The state: {"sites": {"<name>": {"dispatcher": {"etag", "modified_on"} | null,
"script": {"etag", "modified_on"} | null, "entry": "<value>" | null,
"bucket": [[key, etag, size], ...] | null, "title": "..."}},
"ns_list_shape": "top" | "nested" | "bare", "ns_list_status": 200,
"s3_status": 200}. A null part is absent (404).
Paths: /workers/scripts (list), /workers/scripts/<name>,
/workers/dispatch/namespaces/wp-wfp/scripts (list), /<name> and /<name>/bindings (state "bindings"),
/storage/kv/namespaces/kv1/values/<host>, /r2/buckets/<b>, /s3/<b>?list-type=2,
/site/<dispatcher>/ (the page).
#1319: /hyperdrive/configs (list, one page) and /storage/kv/namespaces (list): a site's "hyperdrive" (a config id) and
"ockv" (a namespace id) state keys, absent by default, so a site with neither answers "none" for both, as a b-dosql
site does live.
"""
import http.server, json, sys, urllib.parse

port_file, state_file = sys.argv[1], sys.argv[2]


def st():
    return json.load(open(state_file))


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def send(self, code, body, ctype="application/json"):
        b = body if isinstance(body, bytes) else (json.dumps(body) if not isinstance(body, str) else body).encode()
        self.send_response(code)
        self.send_header("content-type", ctype)
        self.send_header("content-length", str(len(b)))
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        s = st()
        sites = s["sites"]
        u = urllib.parse.urlsplit(self.path)
        p = u.path
        if p == "/workers/subdomain":
            return self.send(200, {"success": True, "result": {"subdomain": "sub"}})
        if p == "/workers/scripts":
            return self.send(200, {"success": True, "result": [{"id": "wp-" + n, **v["dispatcher"]} for n, v in sites.items() if v.get("dispatcher")]})
        if p.startswith("/workers/scripts/"):
            n = p.rsplit("/", 1)[1][3:]
            return self.send(200 if sites.get(n, {}).get("dispatcher") else 404, {"success": True})
        if p == "/workers/dispatch/namespaces/wp-wfp/scripts":
            if s.get("ns_list_status", 200) != 200:
                return self.send(s["ns_list_status"], {"success": False})
            shape = s.get("ns_list_shape", "top")
            items = []
            for n, v in sites.items():
                if v.get("script"):
                    sc = v["script"]
                    items.append({"script": {"id": "site-" + n, **sc}} if shape == "nested" else {"id": "site-" + n} if shape == "bare" else {"id": "site-" + n, **sc})
            return self.send(200, {"success": True, "result": items})
        if p.startswith("/workers/dispatch/namespaces/wp-wfp/scripts/") and p.endswith("/bindings"):
            # #558: the live bindings of the user Worker (state "bindings", default none).
            n = p.split("/")[-2][5:]
            # #5291: "bindings_status" with "bindings_error" (the API code), "bindings_success" and "bindings_raw" force an answer.
            code = s.get("bindings_status", 200)
            if "bindings_raw" in s:
                return self.send(code, s["bindings_raw"], "text/plain")
            if code != 200:
                return self.send(code, {"success": False, "errors": [{"code": s.get("bindings_error", 10007)}]})
            return self.send(code, {"success": s.get("bindings_success", True), "result": sites.get(n, {}).get("bindings", [])})
        if p.startswith("/workers/dispatch/namespaces/wp-wfp/scripts/"):
            n = p.rsplit("/", 1)[1][5:]
            if sites.get(n, {}).get("script"):
                return self.send(200, {"success": True, "result": {"script": {"id": "site-" + n}}})
            return self.send(404, {"success": False})
        if p == "/hyperdrive/configs":
            if s.get("hd_list_status", 200) != 200:   # mr1214: a token with no Hyperdrive Read answers the list 403
                return self.send(s["hd_list_status"], {"success": False})
            r = [{"id": v["hyperdrive"], "name": "wp-wfp-" + n} for n, v in sites.items() if v.get("hyperdrive")]
            return self.send(200, {"success": True, "result": r, "result_info": {"page": 1, "per_page": 100, "count": len(r), "total_count": len(r), "total_pages": 1}})
        if p.startswith("/hyperdrive/configs/"):
            # #1749: one config with its origin (no password), from a site's "hyperdrive" id and "hd_origin"; "hd_status" forces an answer.
            cid = p.rsplit("/", 1)[1]
            for n, v in sites.items():
                if v.get("hyperdrive") == cid:
                    if v.get("hd_status"):
                        return self.send(v["hd_status"], {"success": False})
                    return self.send(200, {"success": True, "result": {"id": cid, "name": "wp-wfp-" + n, "caching": {"disabled": True},
                                                                          "origin": dict({"scheme": "mysql", "port": 3306}, **v.get("hd_origin", {}))}})
            return self.send(404, {"success": False})
        if p == "/storage/kv/namespaces":
            r = [{"id": v["ockv"], "title": "wp-wfp-%s-oc" % n} for n, v in sites.items() if v.get("ockv")]
            return self.send(200, {"success": True, "result": r})
        if p.startswith("/storage/kv/namespaces/kv1/values/"):
            n = p.rsplit("/", 1)[1].split(".", 1)[0][3:]
            if sites.get(n, {}).get("entry_status"):
                return self.send(sites[n]["entry_status"], {"success": False})  # #1785: an unreadable part
            e = sites.get(n, {}).get("entry")
            return self.send(200, e, "text/plain") if e is not None else self.send(404, {"success": False})
        if p.startswith("/vectorize/v2/indexes/"):
            n = p.rsplit("/", 1)[1][7:-7]
            if sites.get(n, {}).get("search_status"):
                return self.send(sites[n]["search_status"], {"success": False, "errors": [{"code": 10000}]})  # #1785
            return self.send(200 if sites.get(n, {}).get("search") else 404, {"success": True})
        if p.startswith("/r2/buckets/"):
            n = p.rsplit("/", 1)[1][7:-6]
            return self.send(200 if sites.get(n, {}).get("bucket") is not None else 404, {"success": True})
        if p.startswith("/s3/"):
            if not self.headers.get("authorization", "").startswith("AWS4-HMAC-SHA256"):
                return self.send(403, "<Error/>", "application/xml")
            if s.get("s3_status", 200) != 200:
                return self.send(s["s3_status"], "<Error/>", "application/xml")
            n = p.split("/")[2][7:-6]
            objs = sites.get(n, {}).get("bucket") or []
            x = "".join("<Contents><Key>%s</Key><ETag>%s</ETag><Size>%s</Size></Contents>" % tuple(o) for o in objs)
            return self.send(200, '<?xml version="1.0"?><ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">%s</ListBucketResult>' % x, "application/xml")
        if p.startswith("/site/"):
            n = p.split("/")[2][3:]
            site = sites.get(n, {})
            t = site.get("title")
            if not t:
                return self.send(404, "no")
            return self.send(site.get("page_status", 200), "<html><title>%s</title></html>" % t, "text/html")
        return self.send(404, {"success": False})


    # Any write is logged (site-cmd-test.sh: a refused command must send none) and refused.
    def write(self):
        with open(state_file + ".writes", "a") as f:
            f.write("%s %s\n" % (self.command, self.path))
        self.send(405, {"success": False})

    # #5244: a state with "kv_probe": true takes the write and the delete of the probe key of kv_wait_writable (site.sh up).
    def probe(self):
        if st().get("kv_probe") and urllib.parse.urlsplit(self.path).path == "/storage/kv/namespaces/kv1/values/wfp-ready-probe":
            self.rfile.read(int(self.headers.get("content-length") or 0))
            self.send(200, {"success": True})
            return True
        return False

    # #1547: a state with "kv_delete": true takes the delete of a site map entry (the one write a test of
    # "site remove" of a site with no workspace needs); it is logged like any write and answers 200.
    def do_DELETE(self):
        if self.probe():
            return None
        s = st()
        p = urllib.parse.urlsplit(self.path).path
        if s.get("kv_delete") and p.startswith("/storage/kv/namespaces/kv1/values/"):
            with open(state_file + ".writes", "a") as f:
                f.write("%s %s\n" % (self.command, self.path))
            n = p.rsplit("/", 1)[1].split(".", 1)[0][3:]
            if n in s["sites"]:
                s["sites"][n]["entry"] = None
                json.dump(s, open(state_file, "w"))
            return self.send(200, {"success": True})
        return self.write()

    def do_PUT(self):
        if not self.probe():
            self.write()

    do_POST = do_PATCH = write


s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), H)
open(port_file, "w").write(str(s.server_port))
s.serve_forever()
