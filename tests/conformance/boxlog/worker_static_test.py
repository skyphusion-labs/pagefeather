#!/usr/bin/env python3
"""Static rules of the pf-box-log Worker (pagefeather #3322, ernst TM-BS1219 N1, N2, N5, N7). python3 -I tests/conformance/boxlog/worker_static_test.py

Reads wrangler.toml, src/env.d.ts, src/index.js and README.md. Each rule is also run against a MUTATED copy, to prove the rule can go red.
"""
import json
import os
import re
import sys
import tomllib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.dont_write_bytecode = True
import contract as C  # noqa: E402

W = os.path.join(HERE, "worker")
PROD_ACCOUNT_PREFIX = "fabcb25d"
ALLOWED_TOP = {"name", "main", "compatibility_date", "account_id", "workers_dev", "preview_urls", "upload_source_maps", "tail_consumers", "streaming_tail_consumers", "logpush", "observability", "kv_namespaces", "ratelimits"}
FAILS = []


def read(*p):
    with open(os.path.join(W, *p), encoding="utf-8") as fh:
        return fh.read()


def check(label, cond):
    print(("ok   " if cond else "FAIL ") + label)
    if not cond:
        FAILS.append(label)


def toml_problems(text):
    """N1, N2, N5 on the text of wrangler.toml: a list of violated rule names."""
    bad = []
    try:
        t = tomllib.loads(text)
    except tomllib.TOMLDecodeError:
        return ["toml-unreadable"]
    if t.get("account_id") != C.ACCOUNT:
        bad.append("account-id-not-the-conformance-account")
    if PROD_ACCOUNT_PREFIX in text:
        bad.append("production-account-named")
    for k in ("routes", "route", "zone_id", "custom_domain", "services", "vars", "define", "triggers", "env"):
        if k in t:
            bad.append("forbidden-key-" + k)
    if set(t) - ALLOWED_TOP:
        bad.append("key-outside-the-allowed-set")
    if t.get("name") != C.SCRIPT:
        bad.append("script-name")
    if t.get("tail_consumers") != [] or t.get("streaming_tail_consumers") != [] or t.get("logpush") is not False:
        bad.append("tail-or-logpush-not-explicitly-off")
    if t.get("workers_dev") is not True:
        bad.append("workers-dev-not-true")
    if t.get("preview_urls") is not False:
        bad.append("preview-urls-not-false")
    if t.get("upload_source_maps") is not False:   # a second module part fails the read-back of deploy.py
        bad.append("upload-source-maps-not-false")
    kv = t.get("kv_namespaces", [])
    if len(kv) != 1 or kv[0].get("binding") != "BOXLOG_LIVE" or kv[0].get("id") != C.KV_NAMESPACE_ID or set(kv[0]) != {"binding", "id"}:
        bad.append("kv-binding")
    rl = t.get("ratelimits", [])
    if len(rl) != 1 or rl[0].get("name") != "BOXLOG_RATE" or rl[0].get("simple") != {"limit": C.RATE_LIMIT, "period": C.RATE_PERIOD} or rl[0].get("namespace_id") != "3322":
        bad.append("ratelimit-binding")
    obs = t.get("observability", {})
    if obs.get("enabled") is not True or obs.get("logs", {}).get("invocation_logs") is not False or obs.get("logs", {}).get("enabled") is not True:
        bad.append("invocation-logs-not-false")
    if set(obs) - {"enabled", "head_sampling_rate", "logs", "traces"} or obs.get("traces") != {"enabled": False} or set(obs.get("logs", {})) - {"enabled", "head_sampling_rate", "invocation_logs", "persist"}:
        bad.append("observability-extra-key (a destination or export)")
    if re.search(r"^\s*\[\[?(?!kv_namespaces|ratelimits|observability)[a-z_.]+\]\]?", text, re.M):
        bad.append("table-outside-the-allowed-set")
    return sorted(set(bad))


def env_problems(env_text, toml_text):
    t = tomllib.loads(toml_text)
    bindings = {k["binding"] for k in t.get("kv_namespaces", [])} | {r["name"] for r in t.get("ratelimits", [])}
    declared = set(re.findall(r"^\s+([A-Z][A-Z0-9_]+): ", env_text, re.M))
    return [] if declared == bindings else ["env-d-ts-differs-from-wrangler-toml"]


def source_problems(src):
    src = re.sub(r"(?m)^\s*//.*$|\s//.*$", "", src)   # comments are not code
    bad = []
    consts = {"MAX_LINES": C.MAX_LINES, "MAX_LINE": C.MAX_LINE, "MAX_BODY": C.MAX_BODY, "SEQ_MAX": C.SEQ_MAX, "RUN_CLAUSE": C.RUN_CLAUSE}
    for name, val in consts.items():
        m = re.search(r"^const %s = (\d+);" % name, src, re.M)
        if not m or int(m.group(1)) != val:
            bad.append("constant-differs-from-contract-" + name)
    if C.PATH_PREFIX not in src:
        bad.append("path-prefix")
    if len(re.findall(r"\bconsole\.", src)) != 1 or "console.log({ k: \"boxline\", stem, run: rec.run, seq: batch.seq0 + i, line: batch.lines[i] })" not in src:
        bad.append("console-other-than-the-one-boxline-call")
    if re.search(r"\bfetch\(|\bcaches\b|\benv\.[A-Z_]+\.(put|delete)\b|waitUntil", src.replace("async fetch(", "")):
        bad.append("worker-calls-out-or-writes")
    return sorted(set(bad))


def n7_problems(readme):
    envelope = len(json.dumps({"k": "boxline", "stem": "cq0000p-b01", "run": "run000000000000", "seq": C.SEQ_MAX, "line": ""}, separators=(",", ":")))
    per_day = C.RATE_LIMIT * (86400 // C.RATE_PERIOD) * C.MAX_LINES * (C.MAX_LINE + envelope)
    m = re.search(r"^\s+BYTE_CEILING_24H = (\d+)$", readme, re.M)
    return [] if m and int(m.group(1)) == per_day else ["byte-ceiling-differs-from-the-constants (computed %d)" % per_day]


def tree_problems():
    """N1: the production account id prefix is in no file of the Worker directory (node_modules aside)."""
    bad = []
    for root, dirs, files in os.walk(W):
        dirs[:] = [d for d in dirs if d != "node_modules"]
        for f in files:
            if f == "package-lock.json":
                continue
            with open(os.path.join(root, f), encoding="utf-8", errors="replace") as fh:
                if PROD_ACCOUNT_PREFIX in fh.read():
                    bad.append("production-account-in-" + f)
    return bad


toml, env_t, src, readme = read("wrangler.toml"), read("src", "env.d.ts"), read("src", "index.js"), read("README.md")
for label, got in (("wrangler.toml breaks no rule (N1, N2, N5)", toml_problems(toml)), ("env.d.ts mirrors every binding (N2)", env_problems(env_t, toml)),
                   ("index.js constants equal contract.py and it logs one shape only (N5, N6)", source_problems(src)),
                   ("the written byte ceiling equals the computed one (N7)", n7_problems(readme)), ("the production account is in no Worker file (N1)", tree_problems())):
    check(label + (": " + ", ".join(got) if got else ""), not got)

mutations = {
    "account-id-not-the-conformance-account": ('account_id = "%s"' % C.ACCOUNT, 'account_id = "%s0000000000000000000000000000"' % PROD_ACCOUNT_PREFIX),
    "forbidden-key-routes": ("workers_dev = true", 'workers_dev = true\nroutes = ["x.example.com/*"]'),
    "forbidden-key-route": ("workers_dev = true", 'workers_dev = true\nroute = "x.example.com/*"'),
    "forbidden-key-services": ("[observability]", '[[services]]\nbinding = "X"\nservice = "y"\n\n[observability]'),
    "tail-or-logpush-not-explicitly-off": ("tail_consumers = []", 'tail_consumers = [{service = "x"}]'),
    "forbidden-key-vars": ("workers_dev = true", "workers_dev = true\nvars = { A = \"b\" }"),
    "key-outside-the-allowed-set": ("[observability]", '[[d1_databases]]\nbinding = "DB"\ndatabase_id = "x"\n\n[observability]'),
    "tail-or-logpush-not-explicitly-off|streaming": ("streaming_tail_consumers = []", 'streaming_tail_consumers = [{service = "x"}]'),
    "tail-or-logpush-not-explicitly-off|logpush on": ("logpush = false", "logpush = true"),
    "tail-or-logpush-not-explicitly-off|logpush absent": ("logpush = false\n", ""),
    "observability-extra-key (a destination or export)|traces on": ("[observability.traces]\nenabled = false", "[observability.traces]\nenabled = true"),
    "invocation-logs-not-false": ("invocation_logs = false", "invocation_logs = true"),
    "kv-binding": ("567fbbdcfcb641fcaa5c2d5cd7699356", "0" * 32),
    "ratelimit-binding": ("limit = 12", "limit = 120"),
    "ratelimit-binding|namespace": ('namespace_id = "3322"', 'namespace_id = "3323"'),
    "workers-dev-not-true": ("workers_dev = true", "workers_dev = false"),
    "preview-urls-not-false": ("preview_urls = false", "preview_urls = true"),
    "preview-urls-not-false|absent": ("preview_urls = false\n", ""),
    "upload-source-maps-not-false": ("upload_source_maps = false", "upload_source_maps = true"),
    "upload-source-maps-not-false|absent": ("upload_source_maps = false\n", ""),
    "observability-extra-key (a destination or export)": ("persist = true", 'persist = true\ndestinations = ["x"]'),
    "production-account-named": ("# Account:", "# Account fabcb25d:"),
}
for rule, (a, b) in mutations.items():
    ok = a in toml
    check("mutation %s: the needle exists" % rule, ok)
    if ok:
        check("mutation %s: the rule goes red" % rule, rule.split("|")[0] in toml_problems(toml.replace(a, b, 1)))
check("mutation: an extra binding in wrangler.toml with no Env entry goes red", env_problems(env_t, toml + '\n[[kv_namespaces]]\nbinding = "EXTRA"\nid = "x"\n') != [])
check("mutation: a second console call goes red", source_problems(src.replace("return answer(500", "console.error(1); return answer(500", 1)) != [])
check("mutation: a changed constant goes red", source_problems(src.replace("const MAX_LINES = 50;", "const MAX_LINES = 51;")) != [])
check("mutation: a changed byte ceiling goes red", n7_problems(readme.replace("279072000", "279072001")) != [])
check("mutation: a grown constant (rate 13) changes the computed ceiling", C.RATE_LIMIT * 2 != C.RATE_LIMIT and n7_problems(readme.replace("279072000", str(13 * 1440 * 50 * 323))) != [])
print("\n%s: %d failed" % ("FAILED" if FAILS else "all passed", len(FAILS)))
sys.exit(1 if FAILS else 0)
