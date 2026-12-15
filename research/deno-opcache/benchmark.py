"""Compare the same disposable WordPress home page in fresh Deno processes."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
from statistics import median
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
RUNTIME = ROOT / "runtime"
PROBE = Path(__file__).with_name("probe.mjs").resolve()
DENO = os.environ.get("DENO", "deno")
MIB = 1024 * 1024


def run(args, environment=None, capture=False):
    result = subprocess.run(
        [DENO, "run", "--no-prompt", "--node-modules-dir=manual", *args],
        cwd=RUNTIME, env=environment, text=True, stdout=subprocess.PIPE if capture else None, check=True,
    )
    return json.loads(result.stdout) if capture else None


def input_hashes():
    files = ("vendor/php_8_3.mjs", "vendor/php_8_3.wasm", "build/site.zip")
    return {name: hashlib.sha256((RUNTIME / name).read_bytes()).hexdigest() for name in files}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--samples", type=int, default=5)
    parser.add_argument("--shared-mib", type=int, nargs="+", help="Compare these shared cache sizes with the default")
    parser.add_argument("--mixed-routes", action="store_true", help="Add login and REST reads before checking cache occupancy")
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("--samples must be at least one")
    if args.shared_mib and any(not 8 <= size <= 48 for size in args.shared_mib):
        parser.error("--shared-mib sizes must be from 8 through 48")
    inputs = input_hashes()
    with tempfile.TemporaryDirectory(prefix="pagefeather-opcache-") as tmp:
        scratch = Path(tmp).resolve()
        template = scratch / "template"
        template.mkdir(mode=0o700)
        run([
            f"--allow-read=.,{template}", f"--allow-write={template}",
            "--allow-env=NODE_ENV,PAGEFEATHER_ADMIN_PASSWORD,PAGEFEATHER_ADMIN_EMAIL,PAGEFEATHER_SITE_TITLE",
            "deno/serve.mjs", "install", str(template),
        ], environment={**os.environ, "PAGEFEATHER_ADMIN_PASSWORD": secrets.token_hex(24)})
        archive = scratch / "opcache.zip"
        stored_archive = scratch / "opcache.zip.stored"

        def probe(label, mode, memory, sample):
            data = scratch / f"{label}-{sample}"
            shutil.copytree(template, data)
            cache = stored_archive if mode == "stored" else archive
            read = f".,{data},{cache}" if mode in ("load", "stored") else f".,{data}"
            write = f"{data},{archive},{stored_archive}" if mode == "prime" else str(data)
            return run([
                "--allow-env=NODE_ENV", f"--allow-read={read}", f"--allow-write={write}",
                str(PROBE), mode, str(data), str(cache), str(memory), "mixed" if args.mixed_routes else "home",
            ], capture=True)

        if args.shared_mib:
            modes = [("default", "default", 48), *(
                (f"shared-{size}", "shared", size) for size in dict.fromkeys(args.shared_mib)
            )]
            reference = None
        else:
            modes = [(mode, mode, 48) for mode in ("default", "shared", "empty", "load", "stored")]
            primed = probe("prime", "prime", 48, 0)
            reference = primed["digest"]
            print(f"Archive: {primed['cacheFiles']} files, {archive.stat().st_size / MIB:.2f} MiB compressed, "
                  f"{stored_archive.stat().st_size / MIB:.2f} MiB stored", flush=True)
        results = {label: [] for label, _, _ in modes}
        for index in range(args.samples):
            start = index % len(modes)
            for label, mode, memory in modes[start:] + modes[:start]:
                result = probe(label, mode, memory, index)
                if reference is None:
                    reference = result["digest"]
                if result["digest"] != reference:
                    raise RuntimeError(f"The {label} home page differs from the reference response")
                results[label].append(result)
                print(f"{label} {index + 1}: boot {result['bootMs']:.0f} ms, home {result['requestMs']:.0f} ms, "
                      f"warm {result['warmMs']:.0f} ms, "
                      f"RSS {result['bootRss'] / MIB:.1f}/{result['pageRss'] / MIB:.1f} MiB, "
                      f"Wasm {result['wasmBytes'] / MIB:.1f} MiB, cache reads {result['cacheReads']}", flush=True)
        if input_hashes() != inputs:
            raise RuntimeError("The engine or site bundle changed during the comparison")
        for mode, samples in results.items():
            boot = median(sample["bootMs"] for sample in samples)
            home = median(sample["requestMs"] for sample in samples)
            total = median(sample["bootMs"] + sample["requestMs"] for sample in samples)
            warm = median(sample["warmMs"] for sample in samples)
            rss = median(sample["pageRss"] / MIB for sample in samples)
            wasm = median(sample["wasmBytes"] / MIB for sample in samples)
            states = [sample["status"] for sample in samples if sample["status"] is not None]
            cached = median(state["cached"] for state in states) if states else 0
            full = sum(state["full"] for state in states)
            final_wasm = median(sample["finalWasmBytes"] / MIB for sample in samples)
            print(f"{mode} median: boot {boot:.0f} ms, home {home:.0f} ms, total {total:.0f} ms, "
                  f"warm {warm:.0f} ms, RSS {rss:.1f} MiB, Wasm {wasm:.1f} MiB, cached {cached:g}, "
                  f"full in {full}/{len(samples)} samples, final Wasm {final_wasm:.1f} MiB")


if __name__ == "__main__":
    main()
