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


def identifier(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9._:-]{1,256}", value) is not None


def validate(manifest):
    fields = {"version", "site", "base_release", "engine", "wordpress",
              "build_inputs", "settings", "database", "packages"}
    if not isinstance(manifest, dict) or set(manifest) != fields or manifest.get("version") != 1:
        raise ValueError("unsupported manifest shape or version")
    for field in ("site", "base_release", "engine", "wordpress"):
        if not identifier(manifest[field]):
            raise ValueError("invalid " + field)
    for field in ("build_inputs", "settings", "database"):
        if not isinstance(manifest[field], dict):
            raise ValueError("missing " + field)
    if set(manifest["database"]) != {"ref"} or not identifier(manifest["database"]["ref"]):
        raise ValueError("invalid database reference")
    if not isinstance(manifest["packages"], list):
        raise ValueError("missing packages")
    seen = set()
    for package in manifest["packages"]:
        if (not isinstance(package, dict)
                or set(package) - {"kind", "slug", "version", "source", "sha256", "parent"}):
            raise ValueError("invalid package")
        if not identifier(package.get("version")):
            raise ValueError("invalid package version")
        kind, slug = package.get("kind"), package.get("slug")
        if kind not in ("plugin", "theme", "mu-plugin") or not isinstance(slug, str) or not re.fullmatch(r"[a-z0-9][a-z0-9_-]*(?:\.php)?", slug):
            raise ValueError("invalid package identity")
        if (kind, slug) in seen:
            raise ValueError("duplicate package")
        seen.add((kind, slug))
        for field in ("version", "source"):
            if not isinstance(package.get(field), str) or not package[field]:
                raise ValueError("missing package " + field)
        source = package["source"]
        # Accept only stable opaque IDs or plain HTTPS paths. Never echo the
        # supplied source in errors, since a rejected value may contain a secret.
        opaque = re.fullmatch(r"(?:private|local):[a-z0-9][a-z0-9_-]*(?:\.php)?", source)
        https = re.fullmatch(r"https://([A-Za-z0-9.-]+)/([A-Za-z0-9._~/-]+)", source)
        if https:
            host, path = https.groups()
            labels = host.split(".")
            https = (all(re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", label)
                         for label in labels)
                     and all(part not in ("", ".", "..") for part in path.split("/")))
        if not opaque and not https:
            raise ValueError("invalid package source reference")
        if not isinstance(package.get("sha256"), str) or not re.fullmatch(r"[0-9a-f]{64}", package["sha256"]):
            raise ValueError("invalid package sha256")
        if "parent" in package and (kind != "theme" or not isinstance(package["parent"], str) or not package["parent"]):
            raise ValueError("invalid theme parent")
    for package in manifest["packages"]:
        if "parent" in package and ("theme", package["parent"]) not in seen:
            raise ValueError("missing parent theme")
    parents = {p["slug"]: p["parent"] for p in manifest["packages"] if "parent" in p}
    for slug in parents:
        visited = set()
        while slug in parents:
            if slug in visited:
                raise ValueError("cyclic theme parent")
            visited.add(slug)
            slug = parents[slug]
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
            fields = ("kind", "slug", "version", "source", "sha256", "parent")
            packages[key] = {field: copy.deepcopy(change[field]) for field in fields if field in change}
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


def enroll(site, build_record, settings_record, database_ref, base_release, wordpress, packages):
    """Construct an inventory from supplied original records and verified package metadata.

    Old records contain names, not package digests. The caller must supply the
    original package inventory. Missing inputs require operator enrollment.
    """
    if not isinstance(build_record, dict) or build_record.get("v") != 1:
        raise ValueError("original build record required")
    inputs = build_record.get("inputs")
    if not isinstance(inputs, dict) or not all(k in inputs for k in (
            "PLUGINS", "THEMES", "IMPORT_PLUGINS", "IMPORT_THEMES",
            "IMPORT_MU_PLUGINS", "WOO_ACTIVE", "SUITE", "THEME_SUITE")):
        raise ValueError("complete original build inputs required")
    if not all(isinstance(value, str) for value in inputs.values()):
        raise ValueError("invalid original build inputs")
    if not isinstance(settings_record, dict) or settings_record.get("v") != 1 or not isinstance(settings_record.get("settings"), dict):
        raise ValueError("original settings record required")
    if not isinstance(database_ref, str) or not database_ref:
        raise ValueError("database reference required")
    manifest = dict(version=1, site=site, base_release=base_release,
                    engine=build_record.get("engine") or "npm", wordpress=wordpress,
                    build_inputs=copy.deepcopy(build_record),
                    settings=copy.deepcopy(settings_record),
                    database={"ref": database_ref}, packages=copy.deepcopy(packages))
    validate(manifest)
    available = {(p["kind"], p["slug"]) for p in packages}
    for kind, keys in (("plugin", ("PLUGINS", "IMPORT_PLUGINS")),
                       ("theme", ("THEMES", "IMPORT_THEMES")),
                       ("mu-plugin", ("IMPORT_MU_PLUGINS",))):
        for key in keys:
            for slug in inputs[key].split():
                if slug == "sqlite-database-integration" and key == "IMPORT_PLUGINS":
                    continue
                if (kind, slug) not in available:
                    raise ValueError("original package metadata required: " + slug)
    return manifest


def attach(build_record, manifest):
    """Add the inventory to a copy of the existing build record for persistence."""
    validate(manifest)
    original = copy.deepcopy(build_record)
    original.pop("package_manifest", None)
    if original != manifest["build_inputs"]:
        raise ValueError("build record changed")
    original["package_manifest"] = {"revision": digest(manifest), "manifest": copy.deepcopy(manifest)}
    return original


def restore(build_record, settings_record, expected_site, expected_database_ref):
    """Read an attached inventory and reject stale surrounding records."""
    if not isinstance(build_record, dict):
        raise ValueError("invalid build record")
    if not identifier(expected_site) or not identifier(expected_database_ref):
        raise ValueError("expected site and database reference required")
    original = copy.deepcopy(build_record)
    entry = original.pop("package_manifest", None)
    if not isinstance(entry, dict) or set(entry) != {"manifest", "revision"}:
        raise ValueError("site requires enrollment")
    manifest = validate(entry["manifest"])
    if manifest["site"] != expected_site or manifest["database"]["ref"] != expected_database_ref:
        raise ValueError("site or database reference changed")
    if digest(manifest) != entry.get("revision"):
        raise ValueError("manifest revision mismatch")
    if manifest["build_inputs"] != original or manifest["settings"] != settings_record:
        raise ValueError("site records changed")
    # A matching hash does not establish that the saved record is complete.
    # Reuse the original-input checks before allowing a recovered preview.
    if not isinstance(original.get("build"), str) or not original["build"]:
        raise ValueError("recorded build release required")
    if manifest["base_release"] != original.get("build"):
        raise ValueError("recorded release changed")
    if manifest["engine"] != (original.get("engine") or "npm"):
        raise ValueError("recorded engine changed")
    enroll(manifest["site"], original, settings_record, manifest["database"].get("ref"),
           manifest["base_release"], manifest["wordpress"], manifest["packages"])
    return copy.deepcopy(manifest)


def carry_forward(previous, current, settings_record, expected_site, expected_database_ref):
    """Carry an inventory to a new build only when its recorded inputs match.

    A changed build needs a newly verified inventory. The caller retains the
    previous record for recovery and decides when to persist the result.
    """
    manifest = restore(previous, settings_record, expected_site, expected_database_ref)
    original = copy.deepcopy(previous)
    original.pop("package_manifest", None)
    if not isinstance(current, dict) or current.get("v") != 1:
        raise ValueError("invalid current build record")
    current = copy.deepcopy(current)
    current.pop("package_manifest", None)
    # These fields describe the build event, not its inputs.
    event_fields = {"written", "build"}
    if ({k: v for k, v in original.items() if k not in event_fields}
            != {k: v for k, v in current.items() if k not in event_fields}):
        raise ValueError("build inputs changed; new inventory required")
    if not isinstance(current.get("build"), str) or not current["build"]:
        raise ValueError("missing current build")
    manifest["build_inputs"] = copy.deepcopy(current)
    manifest["base_release"] = current["build"]
    return attach(current, manifest)


def verify_release(site_zip, packages, archives):
    """Compare a trusted site ZIP with the original package ZIPs.

    archives maps (kind, slug) to local original ZIP paths. MU packages use
    a single named PHP file or a directory. No archive is extracted or run.
    """
    import zipfile

    def file_hash(stream):
        h = hashlib.sha256()
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
        return h.hexdigest()

    roots = {"plugin": "plugins", "theme": "themes", "mu-plugin": "mu-plugins"}
    expected = set()
    with zipfile.ZipFile(site_zip) as site:
        files = {}
        for info in site.infolist():
            if info.is_dir():
                continue
            if info.filename in files:
                raise ValueError("duplicate release entry")
            files[info.filename] = info
        for package in packages:
            kind, slug = package["kind"], package["slug"]
            key = (kind, slug)
            if key in expected:
                raise ValueError("duplicate package")
            expected.add(key)
            if key not in archives:
                raise ValueError("original archive required: " + slug)
            try:
                # Hash and compare the same open file. Do not reopen its path.
                with open(archives[key], "rb") as original_file:
                    if file_hash(original_file) != package["sha256"]:
                        raise ValueError("archive digest mismatch: " + slug)
                    original_file.seek(0)
                    prefix = "wordpress/wp-content/" + roots[kind] + "/" + slug
                    actual = {n[len(prefix):]: info for n, info in files.items()
                              if n == prefix or n.startswith(prefix + "/")}
                    with zipfile.ZipFile(original_file) as archive:
                        original = {}
                        for info in archive.infolist():
                            if info.is_dir():
                                continue
                            n = info.filename
                            if n != slug and not n.startswith(slug + "/"):
                                raise ValueError("unexpected package root: " + slug)
                            relative = n[len(slug):]
                            if relative in original:
                                raise ValueError("duplicate package entry: " + slug)
                            original[relative] = info
                        if not original or set(original) != set(actual):
                            raise ValueError("release files differ: " + slug)
                        for relative, info in original.items():
                            with archive.open(info) as a, site.open(actual[relative]) as b:
                                if file_hash(a) != file_hash(b):
                                    raise ValueError("release content differs: " + slug)
            except OSError:
                raise ValueError("original archive required or unreadable: " + slug) from None
            except zipfile.BadZipFile:
                raise ValueError("invalid original archive: " + slug) from None
        found = set()
        for name in files:
            for kind, folder in roots.items():
                prefix = "wordpress/wp-content/" + folder + "/"
                if name == prefix + "index.php" and kind in ("plugin", "theme"):
                    continue  # WordPress directory guard, not a package.
                if name.startswith(prefix):
                    found.add((kind, name[len(prefix):].split("/", 1)[0]))
        if found != expected:
            raise ValueError("release inventory differs")
    return True


def enroll_verified(site, build_record, settings_record, database_ref, base_release,
                    wordpress, packages, site_zip, archives):
    """Enroll only after the supplied originals match the recorded site artifact."""
    manifest = enroll(site, build_record, settings_record, database_ref, base_release,
                      wordpress, packages)
    verify_release(site_zip, manifest["packages"], archives)
    return manifest
