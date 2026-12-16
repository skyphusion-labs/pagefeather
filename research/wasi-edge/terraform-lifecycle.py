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
    name, _ = inspect(document, operation)
    if not destroy:
        artifact = verify_artifact(directory, document)
    previous = active(directory, api, name)
    if destroy and not previous:
        raise ValueError("No disposable deployment is present in Terraform state")
    terraform(directory, "apply", "-input=false", str(plan))
    if destroy:
        if terraform(directory, "state", "list", capture=True).strip():
            raise ValueError("Terraform still records resources after destroy")
        checks = {"app_absent": api.call(f'/apps/{previous["app_id"]}', absent=True) is None,
                  "binary_absent": api.call(f'/binaries/{previous["binary_id"]}', absent=True) is None}
        print(json.dumps(checks))
        if not all(checks.values()):
            raise ValueError("FastEdge still reports a destroyed resource")
        return

    check = import_module("terraform-check")
    _, deployment = check.read_live_deployment(directory, artifact, api)
    if previous and int(previous["app_id"]) != deployment["app_id"]:
        raise ValueError("The deployment did not preserve the FastEdge app identity")
    print(json.dumps(deployment))


if __name__ == "__main__":
    main()
