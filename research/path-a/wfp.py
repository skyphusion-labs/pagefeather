"""Render private packed Path A prefetch arms for a fresh dispatch namespace."""
import argparse
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parent))
import stage


def configs(prefix, hd, sub, namespace, kv):
    if not re.fullmatch(r"pf-s4-[a-z0-9][a-z0-9-]{2,35}[a-z0-9]", namespace):
        raise ValueError("expected disposable namespace")
    if not re.fullmatch(r"[a-f0-9]{32}", kv) or kv == hd:
        raise ValueError("expected separate private site map")
    arms = stage.configs(prefix, hd, sub, "prefetch", "none", "none")
    dispatchers, mapping = {}, []
    for arm, guest in arms.items():
        # Keep the original public origin for both the request gate and the client.
        # The guest is reachable only through the dispatcher in this namespace.
        script = "site-" + arm
        stage.check_throwaway(arm)
        stage.check_throwaway(script)
        dispatchers[arm] = dict(name=guest["name"], main="dispatcher.mjs", workers_dev=True,
                                preview_urls=False, compatibility_date=guest["compatibility_date"],
                                kv_namespaces=[dict(binding="SITES", id=kv)],
                                dispatch_namespaces=[dict(binding="DISPATCHER", namespace=namespace)])
        guest.update(name=script, workers_dev=False)
        host = guest["vars"]["TRIAL_ORIGIN"].removeprefix("https://")
        mapping.append(dict(key=host, value=json.dumps(dict(script=script, outbound=False))))
    return arms, dispatchers, mapping


def render(dest, runtime, prefix, hd, sub, namespace, kv):
    arms, dispatchers, mapping = configs(prefix, hd, sub, namespace, kv)
    stage.stage(dest, arms, runtime, remote=True)
    shutil.copyfile(stage.ROOT / "deploy/wfp/dispatcher/worker.js", dest / "dispatcher.mjs")
    for arm, cfg in dispatchers.items():
        (dest / (arm + "-dispatcher.jsonc")).write_text(json.dumps(cfg, indent=2) + "\n")
    (dest / "site-map.json").write_text(json.dumps(mapping, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dest", type=Path)
    parser.add_argument("prefix")
    parser.add_argument("hyperdrive")
    parser.add_argument("--sub", required=True)
    parser.add_argument("--namespace", required=True)
    parser.add_argument("--kv", required=True)
    parser.add_argument("--packed-runtime", type=Path, required=True)
    args = parser.parse_args()
    render(args.dest, args.packed_runtime, args.prefix, args.hyperdrive, args.sub, args.namespace, args.kv)


if __name__ == "__main__":
    try:
        main()
    except (ValueError, KeyError, OSError, zipfile.BadZipFile, subprocess.CalledProcessError):
        sys.exit("WfP staging refused. Check private bindings, disposable names and packed build.")
