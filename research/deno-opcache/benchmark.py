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
    args = parser.parse_args()
    if args.samples < 1:
        parser.error("--samples must be at least one")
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

        def probe(mode, sample):
            data = scratch / f"{mode}-{sample}"
            shutil.copytree(template, data)
            cache = stored_archive if mode == "stored" else archive
            read = f".,{data},{cache}" if mode in ("load", "stored") else f".,{data}"
            write = f"{data},{archive},{stored_archive}" if mode == "prime" else str(data)
            return run([
                "--allow-env=NODE_ENV", f"--allow-read={read}", f"--allow-write={write}",
                str(PROBE), mode, str(data), str(cache),
            ], capture=True)

        primed = probe("prime", 0)
        modes = ["default", "shared", "empty", "load", "stored"]
        results = {mode: [] for mode in modes}
        print(f"Archive: {primed['cacheFiles']} files, {archive.stat().st_size / MIB:.2f} MiB compressed, "
              f"{stored_archive.stat().st_size / MIB:.2f} MiB stored", flush=True)
        for index in range(args.samples):
            start = index % len(modes)
            for mode in modes[start:] + modes[:start]:
                result = probe(mode, index)
                if result["digest"] != primed["digest"]:
                    raise RuntimeError(f"The {mode} home page differs from the priming response")
                results[mode].append(result)
                print(f"{mode} {index + 1}: boot {result['bootMs']:.0f} ms, home {result['requestMs']:.0f} ms, "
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
            print(f"{mode} median: boot {boot:.0f} ms, home {home:.0f} ms, total {total:.0f} ms, "
                  f"warm {warm:.0f} ms, RSS {rss:.1f} MiB, Wasm {wasm:.1f} MiB")


if __name__ == "__main__":
    main()
