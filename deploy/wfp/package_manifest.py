#!/usr/bin/env python3
"""Versioned package inventory and pure change planning for recorded site inputs.

The caller supplies the existing build-input and settings records. This module
never reads credentials, fetches packages or changes a deployment.
"""
import copy
import hashlib
import json
import re


def digest(value):
    """Stable revision of a JSON value."""
    encoded = json.dumps(value, sort_keys=True, separators=(",", ":"),
                         ensure_ascii=True, allow_nan=False).encode()
    return hashlib.sha256(encoded).hexdigest()


def validate(manifest):
    if not isinstance(manifest, dict) or manifest.get("version") != 1:
        raise ValueError("unsupported manifest version")
    for field in ("site", "base_release", "engine", "wordpress"):
        if not isinstance(manifest.get(field), str) or not manifest[field]:
            raise ValueError("missing " + field)
    for field in ("build_inputs", "settings", "database"):
        if not isinstance(manifest.get(field), dict):
            raise ValueError("missing " + field)
    if not isinstance(manifest.get("packages"), list):
        raise ValueError("missing packages")
    seen = set()
    for package in manifest["packages"]:
        if not isinstance(package, dict):
            raise ValueError("invalid package")
        kind, slug = package.get("kind"), package.get("slug")
        if kind not in ("plugin", "theme") or not isinstance(slug, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", slug):
            raise ValueError("invalid package identity")
        if (kind, slug) in seen:
            raise ValueError("duplicate package")
        seen.add((kind, slug))
        for field in ("version", "source"):
            if not isinstance(package.get(field), str) or not package[field]:
                raise ValueError("missing package " + field)
        if not isinstance(package.get("sha256"), str) or not re.fullmatch(r"[0-9a-f]{64}", package["sha256"]):
            raise ValueError("invalid package sha256")
        if "parent" in package and (kind != "theme" or not isinstance(package["parent"], str) or not package["parent"]):
            raise ValueError("invalid theme parent")
    for package in manifest["packages"]:
        if "parent" in package and ("theme", package["parent"]) not in seen:
            raise ValueError("missing parent theme")
    return manifest


def plan(manifest, revision, changes):
    """Apply explicit package replacements or removals to a copy of the base."""
    validate(manifest)
    if digest(manifest) != revision:
        raise ValueError("stale manifest revision")
    packages = {(p["kind"], p["slug"]): copy.deepcopy(p) for p in manifest["packages"]}
    touched = set()
    for change in changes:
        if not isinstance(change, dict):
            raise ValueError("invalid change")
        key = (change.get("kind"), change.get("slug"))
        if not all(isinstance(v, str) for v in key) or key in touched:
            raise ValueError("invalid or repeated change")
        touched.add(key)
        if change.get("remove") is True:
            if key not in packages:
                raise ValueError("package to remove is missing")
            del packages[key]
        else:
            packages[key] = copy.deepcopy(change)
    candidate = copy.deepcopy(manifest)
    candidate["packages"] = [packages[k] for k in sorted(packages)]
    validate(candidate)
    before = {(p["kind"], p["slug"]): p for p in manifest["packages"]}
    diff = [{"kind": k[0], "slug": k[1], "action": (
        "add" if k not in before else "remove" if k not in packages else "update")}
        for k in sorted(touched) if before.get(k) != packages.get(k)]
    if not diff:
        candidate = copy.deepcopy(manifest)
    return {"base_revision": revision, "revision": digest(candidate), "manifest": candidate, "changes": diff}
