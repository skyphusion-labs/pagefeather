"""Exercise the Wasmer guest cache header policy through PHP's HTTP SAPI."""

import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
from urllib.error import URLError
from urllib.request import Request, urlopen


def main():
    plugin = Path(__file__).resolve().parents[2] / 'research/wasmer-edge/wordpress/guest-cache.php'
    with tempfile.TemporaryDirectory(prefix='pf-wasmer-cache-') as scratch:
        root = Path(scratch)
        router = root / 'router.php'
        router.write_text("""<?php
header('Content-Type: text/html');
function is_user_logged_in() { return false; }
function is_preview() { return false; }
function is_search() { return false; }
function is_404() { return false; }
function is_front_page() { return true; }
function is_home() { return false; }
function is_singular($types) { return false; }
function post_password_required() { return false; }
function is_cart() { return $_SERVER['REQUEST_URI'] === '/cart/'; }
function is_checkout() { return $_SERVER['REQUEST_URI'] === '/pay/'; }
function is_account_page() { return $_SERVER['REQUEST_URI'] === '/members/'; }
function is_wc_endpoint_url() { return false; }
function add_action($hook, $callback, $priority) { $callback(); }
require getenv('TEST_CACHE_PLUGIN');
if ($_SERVER['REQUEST_URI'] === '/cookie-response/') {
    setcookie('sample', 'private');
}
if ($_SERVER['REQUEST_URI'] === '/unlisted-public/') {
    header('Expires: Wed, 01 Jan 2031 00:00:00 GMT');
    header('Cache-Control: public, max-age=3600');
}
if ($_SERVER['REQUEST_URI'] === '/private-response/') {
    header('Cache-Control: private, no-store');
}
echo 'guest fixture';
""")
        with socket.socket() as listener:
            listener.bind(('127.0.0.1', 0))
            port = listener.getsockname()[1]
        host = f'127.0.0.1:{port}'
        env = {**os.environ, 'PF_PUBLIC_SITE': '1', 'TEST_CACHE_PLUGIN': str(plugin),
               'PF_CACHE_PATHS': '/,/cart/,/pay/,/members/,/cookie-response/,/private-response/'}
        with subprocess.Popen(['php', '-n', '-S', host, str(router)], env=env,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as process:
            try:
                def check(path, headers=None):
                    with urlopen(Request(f'http://{host}' + path, headers=headers or {}), timeout=5) as response:
                        return response.headers, response.read()

                for _ in range(30):
                    try:
                        headers, body = check('/')
                        break
                    except URLError:
                        time.sleep(.1)
                else:
                    raise RuntimeError('Local PHP cache fixture did not start')
                assert headers['Cache-Control'] == 'public, max-age=0, s-maxage=30, must-revalidate'
                assert headers['Content-Length'] == str(len(body))
                assert {'Cookie', 'Authorization', 'X-Pagefeather-Probe'} <= {
                    value.strip() for value in headers['Vary'].split(',')
                }
                for path, request_headers in [
                    ('/', {'Cookie': 'woocommerce_items_in_cart=1'}),
                    ('/', {'Authorization': 'Basic test'}),
                    ('/', {'X-Pagefeather-Probe': 'fixture'}),
                    ('/?add-to-cart=1', {}), ('/cart/', {}), ('/pay/', {}), ('/members/', {}),
                    ('/cookie-response/', {}), ('/private-response/', {}), ('/unlisted-public/', {}),
                ]:
                    headers, _ = check(path, request_headers)
                    assert headers['Cache-Control'] == 'private, no-store' and not headers.get('Expires'), (path, headers)
            finally:
                process.terminate()
                process.wait(timeout=5)
    print('Guest HTML cache header and ten bypass checks passed.')


if __name__ == '__main__':
    if not __debug__:
        raise SystemExit('Run with Python assertions enabled')
    main()
