#!/usr/bin/env python3
"""Plan, apply, or remove a disposable FastEdge deployment."""

import argparse
import hashlib
from importlib import import_module
import json
import os
from pathlib import Path
import re
import subprocess


RESOURCES = {"terraform_data.artifact", "gcore_fastedge_app.site", "gcore_fastedge_binary.runtime"}


def terraform(directory, *arguments, capture=False):
    return subprocess.run(
        ["terraform", *arguments], cwd=directory, capture_output=capture, text=True, check=True,
    ).stdout


def inspect(document, operation):
    name = document["variables"]["name"]["value"]
    if not re.fullmatch(r"pagefeather-wasi-[a-f0-9]{12}", name):
        raise ValueError("The plan does not target a disposable FastEdge app")
    actions = {change["address"]: change["change"]["actions"]
               for change in document.get("resource_changes", [])
               if change["change"]["actions"] != ["no-op"]}
    if not actions.keys() <= RESOURCES:
        raise ValueError("The plan contains resources outside the disposable FastEdge module")
    if operation == "destroy":
        if any(item != ["delete"] for item in actions.values()):
            raise ValueError("The destroy plan contains a non-delete action")
    else:
        if actions.get("gcore_fastedge_app.site", ["no-op"]) not in (
            ["no-op"], ["create"], ["update"],
        ):
            raise ValueError("The FastEdge app must retain its identity during a rollout")
        if any(item not in (["create"], ["update"], ["create", "delete"])
               for item in actions.values()):
            raise ValueError("The rollout plan contains an unexpected resource action")
    return name, actions


def read_plan(directory, plan):
    return json.loads(terraform(directory, "show", "-json", str(plan), capture=True))


def verify_artifact(directory, document):
    artifact = directory / document["variables"]["artifact"]["value"]
    planned = document["planned_values"]["outputs"]["artifact_sha256"]["value"]
    with artifact.open("rb") as stream:
        actual = hashlib.file_digest(stream, "sha256").hexdigest()
    if planned != actual:
        raise ValueError("The artifact changed after the rollout plan was saved")
    return artifact


def active(directory, api, name):
    raw = terraform(directory, "output", "-json", capture=True)
    outputs = {key: entry["value"] for key, entry in json.loads(raw).items()}
    if not outputs:
        return {}
    app = api.call(f'/apps/{outputs["app_id"]}')
    if not re.fullmatch(fr"{name}(?:-[0-9]+)?", app["name"]) or (
        int(app["binary"]) != int(outputs["binary_id"])
    ):
        raise ValueError("FastEdge returned an app that differs from the disposable Terraform state")
    return outputs


def inventory(api, collection):
    if collection == "binaries":
        # The API returns the full binary list. Only the apps endpoint is paginated.
        return {int(row["id"]): row for row in api.call("/binaries")["binaries"]}
    rows = {}
    for offset in range(0, 10000, 100):
        page = api.call(f"/apps?limit=100&offset={offset}&ordering=id")
        for row in page["apps"]:
            resource = int(row["id"])
            if resource in rows:
                raise ValueError("Cannot verify complete FastEdge app inventory")
            rows[resource] = row
        if len(rows) == int(page["count"]):
            return rows
    raise ValueError("Cannot verify complete FastEdge app inventory")


def verify_binary_ownership(api, receipt, previous, actions, artifact):
    binary_action = actions.get("gcore_fastedge_binary.runtime", [])
    if previous:
        expected = {key: int(previous[key]) for key in ("app_id", "binary_id")}
        if not receipt.is_file() or json.loads(receipt.read_text()) != expected:
            raise ValueError("This run has no ownership receipt for its current FastEdge binary")
        if "delete" in binary_action:
            for app_id, app in inventory(api, "apps").items():
                if app_id != expected["app_id"] and app.get("binary") == expected["binary_id"]:
                    raise ValueError("The FastEdge binary is in use by another app")
    if "create" not in binary_action:
        return None
    initial = inventory(api, "binaries")
    with artifact.open("rb") as stream:
        checksum = hashlib.file_digest(stream, lambda: hashlib.md5(usedforsecurity=False)).hexdigest()
    if any(api.call(f"/binaries/{binary}")["checksum"].lower() == checksum for binary in initial):
        raise ValueError("The artifact matches an existing FastEdge binary. Build with a new WASI_BUILD_ID.")
    return initial


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("plan", "plan-destroy", "apply", "destroy"))
    parser.add_argument("--tf-dir", type=Path, required=True)
    parser.add_argument("--plan", type=Path, required=True)
    parser.add_argument("--token-file", type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    api = import_module("fastedge-live").FastEdge(args.token_file)
    os.environ["GCORE_PERMANENT_TOKEN"] = args.token_file.read_text().strip()
    directory, plan = args.tf_dir.resolve(), args.plan.resolve()
    destroy = args.action in ("plan-destroy", "destroy")
    operation = "destroy" if destroy else "rollout"
    if args.action.startswith("plan"):
        if plan.exists():
            raise ValueError("Choose a new plan path")
        terraform(directory, "plan", "-input=false", f"-out={plan}", *(["-destroy"] if destroy else []))
        name, actions = inspect(read_plan(directory, plan), operation)
        print(json.dumps({"name": name, "actions": actions}))
        return

    document = read_plan(directory, plan)
    name, actions = inspect(document, operation)
    artifact = None
    if not destroy:
        artifact = verify_artifact(directory, document)
    previous = active(directory, api, name)
    if destroy and not previous:
        raise ValueError("No disposable deployment is present in Terraform state")
    receipt = directory / "fastedge-binary-ownership.json"
    initial = verify_binary_ownership(api, receipt, previous, actions, artifact)
    terraform(directory, "apply", "-input=false", str(plan))
    if destroy:
        if terraform(directory, "state", "list", capture=True).strip():
            raise ValueError("Terraform still records resources after destroy")
        checks = {"app_absent": api.call(f'/apps/{previous["app_id"]}', absent=True) is None,
                  "binary_absent": api.call(f'/binaries/{previous["binary_id"]}', absent=True) is None}
        print(json.dumps(checks))
        if not all(checks.values()):
            raise ValueError("FastEdge still reports a destroyed resource")
        receipt.unlink()
        return

    check = import_module("terraform-check")
    _, deployment = check.read_live_deployment(directory, artifact, api)
    if previous and int(previous["app_id"]) != deployment["app_id"]:
        raise ValueError("The deployment did not preserve the FastEdge app identity")
    if initial is not None and deployment["binary_id"] in initial:
        raise ValueError("FastEdge reused an existing binary. Terraform cleanup remains disabled for this state.")
    temporary = receipt.with_suffix(".tmp")
    with temporary.open("x") as stream:
        json.dump({key: deployment[key] for key in ("app_id", "binary_id")}, stream)
    temporary.replace(receipt)
    print(json.dumps(deployment))


if __name__ == "__main__":
    main()
