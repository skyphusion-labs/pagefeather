"""Prime the file-only cache by running WordPress or the protected WooCommerce smoke locally."""

import argparse
from importlib import import_module
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import time
import urllib.request


class LocalHTTP:
    def __init__(self, client):
        self._client = client

    def open(self, request, timeout):
        request.add_unredirected_header("Host", "pagefeather.example.invalid")
        return self._client.open(request, timeout=max(timeout, 45))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--wasmtime", type=Path, required=True)
    parser.add_argument("--artifact", type=Path, required=True)
    parser.add_argument("--sdk", type=Path, required=True)
    parser.add_argument("--fixture", type=Path, required=True)
    parser.add_argument("--cache", type=Path, required=True)
    parser.add_argument("--wp", action="store_true", help="Prime a WordPress-only build via /wordpress")
    args = parser.parse_args()
    args.cache.mkdir(mode=0o700)
    live = import_module("fastedge-live")
    live.HTTP = LocalHTTP(live.HTTP)
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    key = secrets.token_hex(32)
    config = {
        "PF_PROBE_SECRET": key,
        "PF_WASI_WOO_SNAPSHOT_SECRET": secrets.token_hex(32),
        "PF_WASI_WOO_STAGES": "1",
        "PF_WASI_BINARY_SEED": "1",
        "PF_WASI_WOO_BINARY_STATE": "1",
        "PF_WASI_WOO_STEP_LOG": "off",
        "PF_WASI_WOO_DEFER_EMAILS": "1",
        "USE_ZEND_ALLOC": "0",
    }
    command = [str(args.wasmtime.resolve()), "serve", "-S", "cli=y", "-W", "exceptions=y",
               "--addr", f"127.0.0.1:{port}", "--dir", f"{args.cache.resolve()}::/pf-cache"]
    for name, value in config.items():
        command += ["--env", f"{name}={value}"]
    command.append(str(args.artifact.resolve()))
    log = args.cache.with_name(args.cache.name + ".log")
    with log.open("x") as output, subprocess.Popen(command, stdout=output, stderr=output) as process:
        try:
            deadline = time.monotonic() + 60
            while time.monotonic() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=0.1):
                        break
                except OSError:
                    if process.poll() is not None:
                        raise RuntimeError(f"Wasmtime exited during startup. See {log}")
                    time.sleep(0.1)
            else:
                raise RuntimeError(f"Wasmtime startup timed out. See {log}")
            if args.wp:
                opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
                with opener.open(f"http://127.0.0.1:{port}/wordpress", timeout=45) as response:
                    if response.status != 200 or not response.read():
                        raise RuntimeError("WordPress did not boot during cache priming")
            else:
                live.verify_woo_stages(f"http://127.0.0.1:{port}", key, {}, True, deferred_mail=True)
        finally:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=10)
    cache_tool = Path(__file__).resolve().with_name("opcache-cache.py")
    subprocess.run([sys.executable, str(cache_tool), "seal", str(args.sdk), str(args.fixture), str(args.cache)], check=True)


if __name__ == "__main__":
    main()
