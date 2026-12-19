#!/usr/bin/env python3
"""The recorded build inputs of a deploy/wfp site (#379).

A site's build inputs (PLUGINS, THEMES, IMPORT_CONTENT with IMPORT_THEMES, IMPORT_PLUGINS and
IMPORT_MU_PLUGINS, WOO_ACTIVE, and the pin lists SUITE and THEME_SUITE) used to live only in the
environment of the run that built it.
On 2026-11-12 an update without them shipped the live ggc.sh without its plugins and
mu-plugins. Now a successful `site update` records them in the site's own media bucket, which
is private outside uploads/ (the Worker serves only /wp-content/uploads/ from R2), like
_snapshots/:

    _build/inputs.json          the record: the input values, the content id, the tree key
    _build/<content id>.tar.gz  the wp-content subset the build copies (themes, plugins,
                                mu-plugins named in the inputs)

`site remove` empties the bucket, so both go with the site. The S3 calls are snapshot.py's
(the key in a curl config on stdin, never in argv).

    build_inputs.py env-json <content id> <tree key> <build>    the record of this run (stdout)
    build_inputs.py get <bucket> <out.json>                    exit 0 with the record, 3 when none
    build_inputs.py put <bucket> <record.json>                 write and read back
    build_inputs.py compare <record.json>                      exit 0 when this run's inputs
                                                               equal the record, 4 when not
    build_inputs.py pack <IMPORT_CONTENT dir> <out.tar.gz>     the subset, from the run's inputs
    build_inputs.py tree-put <bucket> <key> <tar.gz>           write and read back (size)
    build_inputs.py tree-get <bucket> <key> <out dir>          into <out dir>/wp-content
    build_inputs.py exports <record.json> <wp-content dir>     the shell lines that set the inputs
    build_inputs.py manifest-read <record.json> <settings.json> <site> <database-ref>
                                                              read and verify an enrolled inventory
    build_inputs.py manifest-attach <record.json> <manifest.json>
                                                              print a record with the inventory attached
    build_inputs.py engine-check <record.json>                exit 0 when this run builds the recorded
                                                               engine, 4 when not (#642)

The engine (#642): a build with PF_ENGINE_JS and PF_ENGINE_WASM (the lean engine, #592) records
"engine": "<wasm sha256>:<js sha256>", never a path; npm (both unset) records "". A record from
before #642 has no engine key and reads as npm. The engine is not an exported input: it is a file,
so an update cannot bring it back from the record, only refuse a different one.
"""
import hashlib
import io
import json
import os
import shlex
import sys
import tarfile
import time

# No __pycache__ next to snapshot.py: an untracked file there makes the tree dirty, and
# site update refuses a dirty tree (#377 tree_clean_check).
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import snapshot  # noqa: E402

RECORD = "_build/inputs.json"
LISTS = ("PLUGINS", "THEMES", "IMPORT_THEMES", "IMPORT_PLUGINS", "IMPORT_MU_PLUGINS")
# The pin lists fetch.sh reads (#457). Without them a later update read the default list, and a slug
# pinned only in another list was skipped. Empty means the default list.
SCALARS = ("WOO_ACTIVE", "SUITE", "THEME_SUITE")
KEEP = "sqlite-database-integration"  # deploy/import/content.sh: the build copy stays


def norm(v):
    return " ".join(sorted(str(v or "").split()))


def env_inputs(env=os.environ):
    d = {k: norm(env.get(k)) for k in LISTS}
    for k in SCALARS:
        d[k] = str(env.get(k, "") or "")
    return d


def engine_id(env=os.environ):
    """#642: "<wasm sha256>:<js sha256>" of PF_ENGINE_WASM and PF_ENGINE_JS, "" for npm (both unset)."""
    js, wasm = env.get("PF_ENGINE_JS") or "", env.get("PF_ENGINE_WASM") or ""
    if not js and not wasm:
        return ""
    if not (js and wasm):
        raise SystemExit("PF_ENGINE_JS and PF_ENGINE_WASM: set both or neither")
    sha = lambda p: hashlib.sha256(open(p, "rb").read()).hexdigest()
    try:
        return "%s:%s" % (sha(wasm), sha(js))
    except OSError as e:
        raise SystemExit("an engine file cannot be read: %s" % e)


def env_json(content_id, key, build):
    return {"v": 1, "inputs": env_inputs(), "engine": engine_id(), "content_id": content_id or "", "tree": key or "",
            "build": build or "", "written": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}


def compare(record, env=os.environ):
    """The differences between this run's inputs and the record, as (name, recorded, now)."""
    have = env_inputs(env); rec = record.get("inputs") or {}
    return [(k, rec.get(k, ""), have[k]) for k in sorted(have) if norm(rec.get(k, "")) != norm(have[k])]


def subset(src, env=os.environ):
    """The (archive name, path) pairs of the subset content.sh copies, in a stable order."""
    out = []
    for kind, var in (("themes", "IMPORT_THEMES"), ("plugins", "IMPORT_PLUGINS"), ("mu-plugins", "IMPORT_MU_PLUGINS")):
        for name in str(env.get(var) or "").split():
            if kind == "plugins" and name == KEEP:
                continue
            if "/" in name or name in (".", ".."):
                raise SystemExit("bad %s name: %r" % (kind, name))
            p = os.path.join(src, kind, name)
            if not os.path.exists(p):
                raise SystemExit("%s %s is not in %s" % (kind, name, os.path.join(src, kind)))
            out.append(("wp-content/%s/%s" % (kind, name), p))
    return out


def pack(src, outp, env=os.environ):
    parts = subset(src, env)
    if not parts:
        raise SystemExit("nothing to pack: IMPORT_THEMES, IMPORT_PLUGINS and IMPORT_MU_PLUGINS are empty")
    for _, p in parts:
        for d, dirs, files in os.walk(p):
            for n in dirs + files:
                if os.path.islink(os.path.join(d, n)):
                    raise SystemExit("a symbolic link in the content (%s); refused, as content.sh refuses it" % os.path.join(d, n))
        if os.path.islink(p):
            raise SystemExit("a symbolic link in the content (%s); refused" % p)
    with tarfile.open(outp, "w:gz") as t:
        for arc, p in parts:
            t.add(p, arcname=arc)
    return len(parts)


def safe_extract(blob, outdir):
    """Extract only regular files and directories under wp-content/, never a link or a path out."""
    with tarfile.open(fileobj=io.BytesIO(blob), mode="r:gz") as t:
        members = t.getmembers()
        for m in members:
            n = m.name
            if not (m.isfile() or m.isdir()):
                raise SystemExit("the tree holds %s, which is not a file or a directory; refused" % n)
            if n.startswith("/") or ".." in n.split("/") or not (n == "wp-content" or n.startswith("wp-content/")):
                raise SystemExit("the tree holds a path outside wp-content/: %s; refused" % n)
        for m in members:
            t.extract(m, outdir)
    return len(members)


def main(argv):
    cmd = argv[1] if len(argv) > 1 else ""
    if cmd in ("manifest-retain", "manifest-carry"):
        if cmd == "manifest-carry" and len(argv) != 7:
            print("build inputs: manifest-carry requires site and database reference", file=sys.stderr)
            return 2
        import package_manifest
        try:
            with open(argv[2]) as f:
                previous = json.load(f)
            with open(argv[3]) as f:
                current = json.load(f)
            if cmd == "manifest-retain":
                if "package_manifest" in previous:
                    current["package_manifest"] = previous["package_manifest"]
            else:
                with open(argv[4]) as f:
                    settings = json.load(f)
                current = package_manifest.carry_forward(previous, current, settings, argv[5], argv[6])
            print(json.dumps(current, sort_keys=True))
            return 0
        except (OSError, TypeError, AttributeError, RecursionError, IndexError):
            print("build inputs: invalid or unreadable manifest record", file=sys.stderr)
            return 2
        except ValueError as e:
            print("build inputs: " + str(e), file=sys.stderr)
            return 2
    if cmd in ("manifest-read", "manifest-attach"):
        if len(argv) != (6 if cmd == "manifest-read" else 4):
            print("build inputs: invalid manifest command arguments", file=sys.stderr)
            return 2
        # The script also runs with python3 -I, so use the explicit module path.
        import package_manifest
        try:
            with open(argv[2]) as f:
                record = json.load(f)
            with open(argv[3]) as f:
                other = json.load(f)
            result = (package_manifest.restore(record, other, argv[4], argv[5]) if cmd == "manifest-read"
                      else package_manifest.attach(record, other))
            print(json.dumps(result, sort_keys=True))
            return 0
        except (OSError, TypeError, AttributeError, RecursionError, IndexError):
            print("build inputs: invalid or unreadable manifest record", file=sys.stderr)
            return 2
        except ValueError as e:
            print("build inputs: " + str(e), file=sys.stderr)
            return 2
    if cmd == "env-json":
        print(json.dumps(env_json(argv[2], argv[3], argv[4]), sort_keys=True)); return 0
    if cmd == "get":
        st, body = snapshot.s3("GET", "/%s/%s" % (argv[2], RECORD))
        if st == 404:
            return 3
        if st != 200:
            print("build inputs: GET %s/%s answered %s" % (argv[2], RECORD, st), file=sys.stderr); return 1
        rec = json.loads(body)
        if rec.get("v") != 1:
            print("build inputs: unknown record version %r" % rec.get("v"), file=sys.stderr); return 1
        with open(os.open(argv[3], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as fh:
            json.dump(rec, fh, sort_keys=True)
        return 0
    if cmd == "put":
        body = open(argv[3], "rb").read(); json.loads(body)
        st, _ = snapshot.s3("PUT", "/%s/%s" % (argv[2], RECORD), body)
        gst, gb = snapshot.s3("GET", "/%s/%s" % (argv[2], RECORD))
        if st not in (200, 201) or gst != 200 or gb != body:
            print("build inputs: the record did not store (PUT %s, read back %s)" % (st, gst), file=sys.stderr); return 1
        return 0
    if cmd == "compare":
        diffs = compare(json.load(open(argv[2])))
        for k, a, b in diffs:
            print("  %s: recorded '%s', this run '%s'" % (k, a, b))
        return 4 if diffs else 0
    if cmd == "engine-check":
        rec = json.load(open(argv[2])).get("engine", "") or ""
        now = engine_id()
        if rec == now:
            return 0
        name = lambda e: ("npm" if not e else "wasm %s js %s" % (e.split(":")[0][:12], e.split(":")[-1][:12]))
        print("  engine: recorded %s, this run %s" % (name(rec), name(now)))
        return 4
    if cmd == "pack":
        n = pack(argv[2], argv[3]); print("packed %d part(s), %d bytes" % (n, os.path.getsize(argv[3]))); return 0
    if cmd == "tree-put":
        body = open(argv[4], "rb").read()
        st, _ = snapshot.s3("PUT", "/%s/%s" % (argv[2], argv[3]), body)
        gst, gb = snapshot.s3("GET", "/%s/%s" % (argv[2], argv[3]))
        if st not in (200, 201) or gst != 200 or len(gb) != len(body):
            print("build inputs: the tree did not store (PUT %s, read back %s, %d of %d bytes)" % (st, gst, len(gb), len(body)), file=sys.stderr); return 1
        return 0
    if cmd == "tree-get":
        st, body = snapshot.s3("GET", "/%s/%s" % (argv[2], argv[3]))
        if st != 200:
            print("build inputs: GET %s/%s answered %s" % (argv[2], argv[3], st), file=sys.stderr); return 1
        n = safe_extract(body, argv[4]); print("extracted %d entries" % n); return 0
    if cmd == "exports":
        rec = json.load(open(argv[2])); i = rec.get("inputs") or {}
        lines = ["%s=%s" % (k, shlex.quote(i.get(k, ""))) for k in LISTS + SCALARS]
        if rec.get("tree"):
            lines.append("IMPORT_CONTENT=%s" % shlex.quote(argv[3]))
        print("\n".join(lines)); return 0
    print(__doc__, file=sys.stderr); return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
