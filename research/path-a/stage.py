"""Render throwaway Path A probes outside the checkout. Never calls a provider."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[2]
REGIONS = ("none", "aws:us-east-1", "azure:eastus", "azure:eastus2")
PREFETCH = ("base", "cold", "warm")
PLACEMENT = ("base", "placed")


def instrument(source):
    start = "if (booted && workerState.dbHandler && typeof workerState.dbHandler.prefetchStart"
    anchor = "out.set('x-perf-worker',"
    stats = "const pf0 = workerState.dbHandler"
    if any(source.count(s) != 1 for s in (start, anchor, stats)) or not (
            source.index(start) < source.index(stats) < source.index(anchor)):
        raise ValueError("runtime telemetry hooks changed")
    return source.replace(start, start.replace("booted", "(booted || env.TRIAL_WARM === 'on')")).replace(
        anchor, """const pf = workerState.dbHandler?.prefetchStats?.();
                if (pf && pf0) {
                    // Stage times in ms. The clock of a Worker moves only at I/O.
                    const conn = dbConnStats(workerState.dbHandler);
                    out.set('x-trial', JSON.stringify({boot:+booted, served:pf.served-pf0.served, n:d.calls,
                        lockMs:workerState.runLockWaitMs, bootMs:bootWaitMs, phpMs:phpOnlyMs, dbMs:d.ms,
                        dbConnMs:conn && conn0 ? conn.ms-conn0.ms : null,
                        dbWaitMax:workerState.dbClockCur ? workerState.dbClockCur.summary().waitMax : null,
                        wallMs:Date.now()-tBoot, iso:ISOLATE_ID}));
                }
                """ + anchor)


def instrument_queue(source):
    """Add the queue depth at arrival, known only where the PHP lock is taken, to x-trial."""
    before = "const lockT0 = Date.now();"
    after = "return tagCallId(workerRun === PHP_SHED ? phpShedResponse() : workerRun, callId);"
    if any(source.count(s) != 1 for s in (before, after)) or source.index(before) > source.index(after):
        raise ValueError("runtime queue hooks changed")
    return source.replace(before, before + """
        const trialDepth = phpLock.waiting + phpLock.running;""").replace(after, """const trial = workerRun === PHP_SHED ? null : workerRun.headers.get('x-trial');
        if (trial) workerRun.headers.set('x-trial', JSON.stringify({...JSON.parse(trial), depth:trialDepth}));
        """ + after)


# The files under deploy/provision that the runtime imports.
DEPLOY_FILES = ("engine-tables.mjs", "mysql-endpoint.mjs", "provider-caps.mjs", "hyperdrive-sql-modes.json")


def check_throwaway(name):
    subprocess.run(["bash", "-c", '. ./deploy/boot-sql-prefetch.sh && boot_sql_prefetch_check a "$1"',
                    "stage", name], check=True, cwd=ROOT,
                   env={"PATH": "/usr/bin:/bin", "THROWAWAY": "1", "BOOT_SQL_PREFETCH": "on"})


def configs(prefix, hd, sub, profile, region, control):
    if os.environ.get("THROWAWAY") != "1":
        raise ValueError("THROWAWAY=1 required")
    if not re.fullmatch(r"pf-s4-[a-z0-9][a-z0-9-]{2,35}[a-z0-9]", prefix):
        raise ValueError("expected unique pf-s4- prefix")
    if not re.fullmatch(r"[a-f0-9]{32}", hd) or not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", sub):
        raise ValueError("invalid binding or subdomain")
    if profile not in ("placement", "prefetch") or region not in REGIONS or control not in REGIONS:
        raise ValueError("unknown comparison")
    if (profile == "placement" and control == region) or (profile == "prefetch" and control != "none"):
        raise ValueError("invalid placement comparison")
    arms = {}
    for arm in (PREFETCH if profile == "prefetch" else PLACEMENT):
        name = prefix + "-" + arm
        check_throwaway(name)
        origin = f"https://{name}.{sub}.workers.dev"
        variables = dict(PHP_ENV='{"USE_ZEND_ALLOC":"0"}', OBJECT_CACHE="off", PAGE_CACHE_TTL="0",
                         SITE_ORIGIN="https://site.invalid", THROWAWAY="1", TRIAL_ORIGIN=origin,
                         HYPERDRIVE_SQL_MODE="ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION",
                         TRIAL_WARM="on" if arm == "warm" else "off", DB_CLOCK_TICK="on")
        if arm == "base":
            variables["TRIAL_INSTALL"] = "on"
        if arm in ("cold", "warm"):
            variables["BOOT_SQL_PREFETCH"] = "on"
        cfg = dict(name=name, main="harness.mjs", compatibility_date="2026-07-01",
                   compatibility_flags=["nodejs_compat", "enable_request_signal"], workers_dev=True,
                   preview_urls=False, hyperdrive=[dict(binding="HYPERDRIVE", id=hd)],
                   rules=[dict(type="Data", globs=["**/*.zip"], fallthrough=False)],
                   limits=dict(cpu_ms=30000), vars=variables,
                   observability=dict(enabled=True, head_sampling_rate=1))
        where = control if profile == "placement" and arm == "base" else region
        if where != "none":
            cfg["placement"] = {"region": where}
        arms[arm] = cfg
    return arms


def site_files(data):
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if any(n.startswith("wordpress/wp-content/plugins/woocommerce/") for n in archive.namelist()):
            raise ValueError("requires WOO=0")
        return [archive.read(info) for info in archive.infolist()
                if info.filename == "wordpress/wp-content/db.php"]


def read_index(path):
    return json.loads(path.read_text().strip().removeprefix("export default ").removesuffix(";"))


def packs(build):
    label = read_index(build / "build-id.js")
    if not re.fullmatch(r"[a-zA-Z0-9_-]{1,80}", label):
        raise ValueError("invalid pack id")
    files, db = {}, []
    for kind, pattern in (("site", r"(?:st-[0-9]+|site-hot)\.zip"), ("opcache", r"oc(?:old)?-[0-9]+\.zip")):
        index = read_index(build / (kind + "-remote-index.js"))
        if not index or index["id"] != label or not index["packs"]:
            raise ValueError("missing or stale index")
        entries = index["packs"] + ([index["hot"]] if index.get("hot") else [])
        for item in entries:
            name = item["name"]
            path = build / "public/_pf" / label / name
            if not re.fullmatch(pattern, name) or path.resolve() != path or path in files:
                raise ValueError("invalid pack path")
            data = path.read_bytes()
            if len(data) != item["bytes"] or hashlib.sha256(data).hexdigest() != item["sha256"]:
                raise ValueError("pack digest mismatch")
            files[path] = data
            if kind == "site":
                db.extend(site_files(data))
    return files, db


def packed_config(cfg):
    lines = [f"{key} = {json.dumps(cfg[key])}" for key in (
        "name", "main", "compatibility_date", "compatibility_flags", "workers_dev", "preview_urls")]
    lines.extend(['[assets]', 'directory = "runtime/build/public"', 'binding = "ASSETS"',
                  'not_found_handling = "none"', 'run_worker_first = ["/_pf/*"]'])
    for key in ("rules", "hyperdrive", "limits", "placement", "observability", "vars"):
        if key not in cfg:
            continue
        array = isinstance(cfg[key], list)
        for table in cfg[key] if array else [cfg[key]]:
            lines.append(f"[[{key}]]" if array else f"[{key}]")
            lines.extend(f"{k} = {json.dumps(v)}" for k, v in table.items())
    return "\n".join(lines + ['SITE_REMOTE = "on"', 'OPCACHE_REMOTE = "on"', ''])


def stage(dest, configs, runtime, remote=False):
    dest, runtime = dest.resolve(), runtime.resolve()
    if dest == ROOT or ROOT in dest.parents or runtime.parent in dest.parents:
        raise ValueError("stage outside checkout")
    assets = {}
    if remote:
        def revision(path):
            return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=path)
        if revision(runtime) != revision(ROOT) or any(
                (runtime / name).read_bytes() != (ROOT / "runtime" / name).read_bytes()
                for name in ("engine.lock", "package-lock.json")):
            raise ValueError("packed runtime must use the same revision and pins")
        assets, db = packs(runtime / "build")
    else:
        db = site_files((runtime / "build/site.zip").read_bytes())
    if db != [(ROOT / "runtime/php/hyperdrive-db.php").read_bytes()]:
        raise ValueError("requires ENGINE=a")
    modified = instrument((runtime / "index/php-request.mjs").read_text())
    queued = instrument_queue((runtime / "index.js").read_text())
    if "export const PHP_ENGINE = 'lean';" not in (runtime / "vendor/engine.mjs").read_text():
        raise ValueError("requires lean engine")
    tracked = subprocess.check_output(
        ["git", "ls-files", "-z", "runtime"], cwd=ROOT).decode().split("\0")
    files = [runtime / name.removeprefix("runtime/") for name in tracked
             if re.fullmatch(r"runtime/(index/)?[^/]+\.(m?js)", name)]
    files.append(runtime / "package.json")
    files.extend(runtime / "build" / name for name in (
        "site.zip", "opcache.zip", "build-id.js", "opcache-boot-index.js",
        "opcache-remote-index.js", "site-remote-index.js"))
    files.extend(runtime / "vendor" / name for name in ("engine.mjs", "php_8_3.wasm", "php_8_3.js"))
    if any(not f.is_file() or f.is_symlink() for f in files) or not (runtime / "node_modules").is_dir():
        raise ValueError("need prepared runtime and dependencies")
    dest.mkdir(mode=0o700)
    for path, data in assets.items():
        output = dest / "runtime" / path.relative_to(runtime)
        output.parent.mkdir(exist_ok=True, parents=True)
        output.write_bytes(data)
    for f in files:
        output = dest / "runtime" / f.relative_to(runtime)
        output.parent.mkdir(exist_ok=True, parents=True)
        shutil.copyfile(f, output)
    (dest / "runtime/index/php-request.mjs").write_text(modified)
    (dest / "runtime/index.js").write_text(queued)
    (dest / "runtime/node_modules").symlink_to(runtime / "node_modules", target_is_directory=True)
    (dest / "deploy/provision").mkdir(parents=True)
    for name in DEPLOY_FILES:
        shutil.copyfile(ROOT / "deploy/provision" / name, dest / "deploy/provision" / name)
    shutil.copyfile(ROOT / "research/path-a/harness.mjs", dest / "harness.mjs")
    client = {"marker": "Hello world!"}
    for arm, cfg in configs.items():
        client[arm] = cfg["vars"]["TRIAL_ORIGIN"]
        if remote:
            conf = dest / (arm + ".toml")
            conf.write_text(packed_config(cfg))
            subprocess.run([sys.executable, "-I", ROOT / "deploy/wfp/remote_assets_check.py",
                            conf, dest / "runtime"], check=True)
        else:
            (dest / (arm + ".jsonc")).write_text(json.dumps(cfg, indent=2) + "\n")
    (dest / "setup-origin").write_text(client["base"] + "\n")
    (dest / "client.json").write_text(json.dumps(client, indent=2) + "\n")


def main(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("dest", type=Path)
    parser.add_argument("prefix")
    parser.add_argument("hyperdrive")
    parser.add_argument("--sub", required=True)
    parser.add_argument("--profile", choices=("prefetch", "placement"), default="prefetch")
    parser.add_argument("--region", choices=REGIONS, required=True)
    parser.add_argument("--control-region", choices=REGIONS, default="none")
    parser.add_argument("--packed-runtime", type=Path)
    opts = parser.parse_args(argv)
    cfg = configs(opts.prefix, opts.hyperdrive, opts.sub, opts.profile, opts.region, opts.control_region)
    stage(opts.dest, cfg, opts.packed_runtime or ROOT / "runtime", opts.packed_runtime is not None)


if __name__ == "__main__":
    try:
        main(sys.argv[1:])
    except (ValueError, KeyError, OSError, zipfile.BadZipFile, subprocess.CalledProcessError):
        sys.exit("Stage refused. Check throwaway flags, output directory, clean build and registry.")
