"""Apply the reviewed direct-only plan and close its public rule on exit."""
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

from render import verify_server

NAME = "lat1221-direct"
GROUP = "rg-" + NAME
RULE = "azurerm_mysql_flexible_server_firewall_rule.this"
AZ = ["az", "mysql", "flexible-server", "firewall-rule"]
TARGET = ["-g", GROUP, "-n", NAME]
GATE = "terraform_data.firewall_order"
LIMIT = 12 * 60


def check_gate(plan, actions):
    """Only add or replace, and no provisioner: one would run on this machine under the exemption."""
    declared = [r for r in plan.get("configuration", {}).get("root_module", {}).get("resources", [])
                if r.get("address") == GATE]
    if (actions not in (["no-op"], ["create"], ["delete", "create"], ["create", "delete"])
            or len(declared) != 1 or declared[0].get("provisioners")):
        raise ValueError("unexpected order gate change in direct firewall plan")


def check_plan(plan, subscription):
    server_id = (f"/subscriptions/{subscription}/resourceGroups/{GROUP}"
                 f"/providers/Microsoft.DBforMySQL/flexibleServers/{NAME}")
    found = opened = False
    for change in plan["resource_changes"]:
        addr = change["address"]
        diff = change["change"]
        actions = diff["actions"]
        if addr == "azurerm_mysql_flexible_server.this":
            found = (actions == ["no-op"] and
                     diff["before"]["id"].lower() == server_id.lower())
        # The order gate of deploy/azure-mysql (#4717) holds a hash of the rule names and changes no access.
        if addr == GATE:
            check_gate(plan, actions)
            continue
        if actions == ["no-op"]:
            continue
        if actions == ["create"] and addr == RULE + '["allow-all"]':
            rule = diff["after"]
            opened = (rule["name"] == "allow-all" and rule["start_ip_address"] == "0.0.0.0"
                      and rule["end_ip_address"] == "255.255.255.255")
        elif actions == ["delete"] and addr.startswith(RULE + '["additional-'):
            rule = diff["before"]
        else:
            raise ValueError("unexpected change in direct firewall plan")
        if rule["server_name"] != NAME or rule["resource_group_name"] != GROUP:
            raise ValueError("wrong firewall target")
    if not (found and opened):
        raise ValueError("expected the existing direct server and one public rule")


def rules(target):
    rows = json.loads(subprocess.check_output(AZ + ["list", *target, "-o", "json"], timeout=30))
    if not isinstance(rows, list):
        raise ValueError("invalid firewall read")
    return rows


def close(target):
    # A lost response can follow a successful delete. The list is authoritative.
    for attempt in range(3):
        try:
            subprocess.run(AZ + ["delete", *target, "-r", "allow-all", "--yes"],
                           timeout=30, check=False)
        except (subprocess.TimeoutExpired, OSError):
            pass
        try:
            if rules(target) == []:
                print("Verified direct firewall closure: []", file=sys.stderr)
                return
        except (subprocess.SubprocessError, OSError, ValueError):
            pass
        if attempt < 2:
            time.sleep(2)
    raise RuntimeError("UNVERIFIED direct firewall closure: check Azure immediately")


def run(tf_dir, plan, command):
    sub = os.environ["ARM_SUBSCRIPTION_ID"]
    if not sub or not command:
        raise ValueError("subscription and foreground test command required")
    target = [*TARGET, "--subscription", sub]
    verify_server(tf_dir, subscription=sub)
    check_plan(json.loads(subprocess.check_output(
        ["terraform", "show", "-json", plan], cwd=tf_dir)), sub)
    before = rules(target)
    if not before or any(not row["name"].startswith("additional-") or
                         row["startIpAddress"] != row["endIpAddress"] for row in before):
        raise ValueError("expected only restricted setup addresses")

    # Record interruptions during apply. Let Terraform settle before deleting
    # so it cannot finish creating the rule after the closure read.
    stop = None

    def interrupted(signum, frame):
        nonlocal stop
        stop = 128 + signum

    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, interrupted)
    deadline = time.monotonic() + LIMIT
    try:
        if stop:
            return stop
        subprocess.run(["terraform", "apply", "-input=false", plan], cwd=tf_dir,
                       check=True, timeout=180, start_new_session=True)
        if stop:
            return stop
        active = rules(target)
        if len(active) != 1 or active[0]["name"] != "allow-all":
            raise RuntimeError("unexpected direct firewall after apply")
        if stop:
            return stop
        # The load command does not need Terraform's database or backend secrets.
        env = {k: v for k, v in os.environ.items()
               if not k.startswith(("TF_", "ARM_", "AWS_"))}
        with subprocess.Popen(command, env=env, start_new_session=True) as child:
            try:
                while not stop and time.monotonic() < deadline:
                    try:
                        return child.wait(timeout=0.25)
                    except subprocess.TimeoutExpired:
                        pass
                return stop or 124
            finally:
                if child.poll() is None:
                    child.terminate()
                    try:
                        child.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        child.kill()
    finally:
        close(target)


if __name__ == "__main__":
    if len(sys.argv) < 5 or sys.argv[3] != "--":
        sys.exit("usage: window.py DIRECT_TF_DIR REVIEWED_PLAN -- COMMAND [ARG ...]")
    sys.exit(run(Path(sys.argv[1]), str(Path(sys.argv[2]).resolve(strict=True)), sys.argv[4:]))
