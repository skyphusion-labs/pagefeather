#!/usr/bin/env python3
"""Refuse a Durable Object migration that can destroy a b-dosql site's database (#1812).

On b-dosql the PhpRuntime object IS the WordPress database. A `deleted_classes`,
`renamed_classes` or `transferred_classes` step naming PhpRuntime destroys or moves
it for every site that updates. This check reads every wrangler*.toml under the
engine directory and deploy/ (every [env.*] table too) and every renderer that writes a
migration block, and fails by name on:
  1. any step that deletes, renames or transfers PhpRuntime (as a class or a target);
  2. in a renderer: any migration word other than the one v1 new_sqlite_classes
     step (a renderer never deletes, renames or transfers a class).

  python3 -I tests/ci/do-migrations.py [ROOT]     (ROOT defaults to the repo root)
Prints how many toml files, migration steps and renderers it read; exits 1 on any
hit, and also when it read zero files (a path that moved must not read as green).
"""
import pathlib
import re
import sys
import tomllib

PROTECTED = "PhpRuntime"
ENGINE = "spikes/b2-wordpress"
RENDERERS = [
    "deploy/render-conf.sh",
    "deploy/a-settings.sh",
    "deploy/a-cron.mjs",
    "deploy/provision/wrangler-toml.mjs",
    "deploy/provision/provision.mjs",
]
DESTRUCTIVE = ("deleted_classes", "renamed_classes", "transferred_classes")


def steps_of(doc):
    """Yield (where, step) for the top-level and every [env.*] migrations list."""
    for i, s in enumerate(doc.get("migrations", [])):
        yield f"migrations[{i}]", s
    for env, body in doc.get("env", {}).items():
        for i, s in enumerate(body.get("migrations", [])):
            yield f"env.{env}.migrations[{i}]", s


def names_protected(value):
    if isinstance(value, str):
        return value == PROTECTED
    if isinstance(value, dict):
        return any(names_protected(v) for v in value.values())
    if isinstance(value, (list, tuple)):
        return any(names_protected(v) for v in value)
    return False


def check(root):
    fails = []
    tomls = sorted(pathlib.Path(root, ENGINE).glob("wrangler*.toml"))
    templates = sorted(t for t in pathlib.Path(root, "deploy").rglob("wrangler*.toml") if "node_modules" not in t.parts)
    nsteps = 0
    for p in tomls:
        doc = tomllib.loads(p.read_text())
        for where, step in steps_of(doc):
            nsteps += 1
            for key in DESTRUCTIVE:
                if key in step and names_protected(step[key]):
                    fails.append(f"{p.relative_to(root)} {where} tag={step.get('tag')}: {key} names {PROTECTED}")
    # deploy/ templates hold placeholders (not parseable TOML): read them as text, like a renderer.
    nrend = 0
    for t in templates:
        for n, line in enumerate(t.read_text().splitlines(), 1):
            if re.search(r"deleted_classes|renamed_classes|transferred_classes|renamed_to", line):
                fails.append(f"{t.relative_to(root)}:{n}: a deploy template must not delete, rename or transfer a class: {line.strip()[:120]}")
    for r in RENDERERS:
        p = pathlib.Path(root, r)
        if not p.is_file():
            fails.append(f"{r}: renderer not found (moved? update RENDERERS)")
            continue
        nrend += 1
        text = p.read_text()
        for n, line in enumerate(text.splitlines(), 1):
            if re.search(r"deleted_classes|renamed_classes|transferred_classes|renamed_to|deleted_class|new_classes\b", line):
                fails.append(f"{r}:{n}: a renderer must write only the v1 new_sqlite_classes step: {line.strip()[:120]}")
    print(f"do-migrations: read {len(tomls)} wrangler toml file(s), {nsteps} migration step(s), {nrend} renderer(s), {len(templates)} deploy template(s)")
    if not tomls or not nsteps or nrend != len(RENDERERS):
        fails.append("read nothing, or a renderer is missing: the check could not measure")
    return fails


if __name__ == "__main__":
    root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else pathlib.Path(__file__).resolve().parents[2])
    bad = check(root)
    for f in bad:
        print("FAIL " + f)
    print("do-migrations: FAIL" if bad else "do-migrations: ok")
    sys.exit(1 if bad else 0)
