"""Exercise the same WASI HTTP component in FastEdge or Spin."""

import argparse
import json
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError, URLError
from urllib.request import Request, urlopen

sys.dont_write_bytecode = True
from wordpress import runtime_pin



def checked_request(url, probe=None):
    try:
        headers = {'X-Pagefeather-Probe': probe} if probe else {}
        return urlopen(Request(url, headers=headers), timeout=10)
    except HTTPError as error:
        with error:
            raise RuntimeError(f'{url} returned HTTP {error.code}: {error.read(180)!r}') from None

def verify(origin, have_wordpress, woocommerce=False, *, probe=None):
    for _ in range(80):
        try:
            reply = urlopen(origin + '/', timeout=30)
            break
        except URLError as error:
            if isinstance(error, HTTPError):
                raise
            time.sleep(0.1)
    else:
        raise RuntimeError('The local WASI host did not start')

    wp = runtime_pin('WP_VERSION')
    expected = {'php': '8.5.9', 'wordpress': wp, 'sqlite_result': 323, 'wordpress_filter_result': 324}

    def check(response):
        with response:
            raw = response.read()
            try:
                data = json.loads(raw)
            except ValueError as error:
                raise RuntimeError(f'Invalid PHP JSON: {raw[:1024]!r}') from error
            if response.status != 200 or response.headers.get_content_type() != 'application/json' or data != expected:
                raise RuntimeError(f'Unexpected PHP or WordPress response: {data}')

    check(reply)
    check(urlopen(origin + '/', timeout=5))
    for path, method in (('/missing', 'GET'), ('/', 'POST'), ('/wordpress/proof', 'GET'), ('/wordpress/outbound', 'GET')):
        try:
            with urlopen(Request(origin + path, method=method), timeout=5) as response:
                raise RuntimeError(f'{method} {path} unexpectedly returned HTTP {response.status}')
        except HTTPError as error:
            with error:
                if error.code != 404 or error.read() != b'Not found\n':
                    raise
    print(json.dumps(expected))

    if not have_wordpress:
        try:
            with urlopen(origin + '/wordpress', timeout=5) as response:
                raise RuntimeError(f'An unmounted WordPress request returned HTTP {response.status}')
        except HTTPError as error:
            with error:
                if error.code != 503 or error.read() != b'WordPress fixture volume unavailable\n':
                    raise
        return

    with checked_request(origin + '/wordpress/proof', probe=probe) as response:
        proof = json.load(response)
        expected_wordpress = {
            'wordpress': wp, 'title': 'Pagefeather WASI fixture', 'post_count': 1,
            'first_post': 'Hello world!', 'init_count': 1, 'database': ':memory:',
            'rest_status': 200, 'rest_post_title': 'Hello world!',
        }
        if woocommerce:
            expected_wordpress['woocommerce'] = {
                'version': runtime_pin('WOO_VERSION'), 'store_status': 200,
                'store_product': 'WASI fixture product', 'cart_status': 201, 'cart_items': 1,
                'checkout_status': 200, 'order_total': '12.00',
                'order_status': 'on-hold', 'payment_method': 'bacs',
            }
        if response.status != 200 or proof != expected_wordpress:
            raise RuntimeError(f'Unexpected WordPress installation or REST result: {proof}')
    with checked_request(origin + '/wordpress') as response:
        html = response.read()
        if (response.status != 200 or response.headers.get_content_type() != 'text/html'
                or len(html) <= 4096 or not html.startswith(b'<!doctype html>')
                or b'<title>Pagefeather WASI fixture</title>' not in html
                or b'<h1>Hello world!</h1>' not in html or not html.rstrip().endswith(b'</html>')):
            raise RuntimeError(f'Unexpected WordPress page ({len(html)} bytes): {html[:512]!r}')
    report = {**proof, 'homepage_bytes': len(html)}
    print(json.dumps(report))
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('host', choices=('fastedge', 'spin'))
    parser.add_argument('artifact', type=Path)
    parser.add_argument('--runner', type=Path, required=True)
    filesystem = parser.add_mutually_exclusive_group()
    filesystem.add_argument('--site', type=Path, help='Private WordPress fixture directory mounted in Spin')
    filesystem.add_argument('--embedded-site', action='store_true', help='The component contains the fixture filesystem')
    parser.add_argument('--woocommerce', action='store_true', help='Verify the seeded WooCommerce fixture')
    parser.add_argument('--system-allocator', action='store_true', help='Use the system allocator for the FastEdge WooCommerce fixture')
    args = parser.parse_args()
    if args.system_allocator and (args.host != 'fastedge' or not args.woocommerce):
        parser.error('--system-allocator requires the FastEdge WooCommerce fixture')
    if args.site and args.host != 'spin':
        parser.error('--site requires the Spin local host')
    artifact = args.artifact.resolve(strict=True)
    runner = args.runner.resolve(strict=True)
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    address = f'127.0.0.1:{port}'

    probe = secrets.token_hex(32)
    with tempfile.TemporaryDirectory(prefix='pf-wasi-smoke-') as directory:
        work = Path(directory)
        if args.host == 'fastedge':
            command = [str(runner), 'http', '--port', str(port), '--wasm', str(artifact),
                       '--wasi-http', 'true', '--max-duration', '1000', '-m', str(128 * 1024 * 1024)]
            command.extend(['--env', 'PF_PROBE_SECRET=' + probe])
            if args.system_allocator:
                command.extend(['--env', 'USE_ZEND_ALLOC=0'])
        else:
            shutil.copyfile(artifact, work / 'site.wasm')
            manifest = '''spin_manifest_version = 2
[application]
name = "pagefeather-wasi"
version = "0.1.0"
[[trigger.http]]
route = "/..."
component = "site"
[component.site]
source = "site.wasm"
'''
            if args.site:
                shutil.copytree(args.site.resolve(strict=True), work / 'wordpress-site')
                manifest += 'files = [{ source = "wordpress-site", destination = "/pf-site" }]\n'
            manifest += f'environment = {{ PF_PROBE_SECRET = "{probe}" }}\n'
            (work / 'spin.toml').write_text(manifest)
            command = [str(runner), 'up', '--listen', address]

        with (work / 'host.log').open('w+') as log, subprocess.Popen(
                command, cwd=work, stdout=log, stderr=log) as server:
            try:
                verify('http://' + address, bool(args.site or args.embedded_site), args.woocommerce, probe=probe)
            except (OSError, RuntimeError, ValueError):
                log.seek(0)
                print(log.read()[-4000:])
                raise
            finally:
                if server.poll() is None:
                    server.terminate()
                    try:
                        server.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        server.kill()
                        server.wait(timeout=5)


if __name__ == '__main__':
    main()
