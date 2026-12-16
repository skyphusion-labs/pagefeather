"""Exercise uploads and a WooCommerce checkout on a disposable Wasmer drill app."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from http.cookiejar import CookieJar
import json
import math
from pathlib import Path
import secrets
import statistics
import struct
import sys
import time
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPCookieProcessor, HTTPRedirectHandler, Request, build_opener
import zlib

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'research/wasmer-edge'))
from bundle import private_json


class SameOrigin(HTTPRedirectHandler):
    def __init__(self, origin):
        self.origin = urlsplit(origin).netloc

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        url = urlsplit(newurl)
        if url.scheme == 'https' and url.netloc == self.origin:
            return super().redirect_request(req, fp, code, msg, headers, newurl)
        return None


class Site:
    def __init__(self, run):
        config = private_json(run / 'deployment.json')
        if not config['name'].startswith('pf-wasmer-drill-'):
            raise ValueError('Use a disposable pf-wasmer-drill-* deployment')
        state = private_json(run / 'progress.json')
        self.origin = state['origin']
        if self.origin != f"https://{config['name']}.wasmer.app":
            raise ValueError('Unexpected disposable Wasmer hostname')
        self.credentials = private_json(run / 'credentials.json')
        self.jar = CookieJar()
        self.admin = build_opener(SameOrigin(self.origin), HTTPCookieProcessor(self.jar))
        self.nonce = None

    def request(self, path, *, admin=False, json_body=None, headers=None, data=None, method=None):
        options = {'X-Pagefeather-Probe': self.credentials['PF_PROBE_TOKEN'], **(headers or {})}
        if json_body is not None:
            data = json.dumps(json_body).encode()
            options['Content-Type'] = 'application/json'
        if admin and self.nonce:
            options['X-WP-Nonce'] = self.nonce
        opener = self.admin if admin else build_opener(SameOrigin(self.origin))
        request = Request(self.origin + path, data=data, headers=options, method=method)
        try:
            with opener.open(request, timeout=45) as response:
                return response.read(), response.headers
        except HTTPError as error:
            raise RuntimeError(f'{path} returned HTTP {error.code}') from None

    def login(self, password):
        self.request('/wp-login.php', admin=True)
        body = urlencode({'log': self.credentials['PF_ADMIN_USER'], 'pwd': password, 'testcookie': '1',
                          'wp-submit': 'Log In', 'redirect_to': self.origin + '/wp-admin/'}).encode()
        self.request('/wp-login.php', admin=True, data=body, headers={
            'Content-Type': 'application/x-www-form-urlencoded',
        })
        if not any(cookie.name.startswith('wordpress_logged_in_') for cookie in self.jar):
            raise RuntimeError('WordPress did not issue an administrator cookie')
        nonce, _ = self.request('/wp-admin/admin-ajax.php?action=rest-nonce', admin=True)
        self.nonce = nonce.decode().strip()

    def rest(self, route, **kwargs):
        body, headers = self.request('/?rest_route=' + route, **kwargs)
        return json.loads(body), headers

    def asset(self, path):
        body, _ = self.request(path)
        return {'path': path, 'bytes': len(body), 'sha256': sha256(body).hexdigest()}


def png():
    def chunk(kind, body):
        return struct.pack('>I', len(body)) + kind + body + struct.pack('>I', zlib.crc32(kind + body))
    width, height = 640, 480
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', width, height, 8, 2, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress((b'\x00' + b'\x32\xff\x77' * width) * height)) + chunk(b'IEND', b''))


def seed(site, font):
    gateway, _ = site.rest('/wc/v3/payment_gateways/bacs', admin=True, method='PUT', json_body={'enabled': True})
    assert gateway['enabled'], 'Bank transfer was not enabled'
    product, _ = site.rest('/wc/v3/products', admin=True, json_body={
        'name': 'WASIX recovery drill', 'type': 'simple', 'regular_price': '12.00', 'virtual': True, 'status': 'publish',
    })
    media, _ = site.rest('/wp/v2/media', admin=True, data=png(), headers={
        'Content-Type': 'image/png',
        'Content-Disposition': 'attachment; filename="wasix-recovery.png"',
    })
    image = urlsplit(media['source_url']).path
    thumb = urlsplit(media['media_details']['sizes']['thumbnail']['source_url']).path
    assert image != thumb, 'WordPress did not generate a native GD thumbnail'
    _, headers = site.rest('/wc/store/v1/cart')
    cart = {'Cart-Token': headers['Cart-Token']}
    site.rest('/wc/store/v1/cart/add-item', headers=cart, json_body={'id': product['id'], 'quantity': 1})
    address = {'first_name': 'Edge', 'last_name': 'Drill', 'address_1': '100 Example Street',
               'city': 'Detroit', 'state': 'MI', 'postcode': '48201', 'country': 'US'}
    order, _ = site.rest('/wc/store/v1/checkout', headers=cart, json_body={
        'billing_address': {**address, 'email': 'customer@example.com', 'phone': '3135550137'},
        'shipping_address': address, 'payment_method': 'bacs', 'payment_data': [],
    })
    assert order['payment_result']['payment_status'] == 'success', 'Checkout payment did not complete'
    return {'order': order['order_id'], 'product': product['id'], 'media': media['id'],
            'assets': [site.asset(path) for path in (image, thumb, font)]}


def verify(site, proof):
    order, _ = site.rest(f"/wc/v3/orders/{proof['order']}", admin=True)
    assert order['status'] == 'on-hold' and order['total'] == '12.00'
    assert [(line['product_id'], line['quantity']) for line in order['line_items']] == [(proof['product'], 1)]
    media, _ = site.rest(f"/wp/v2/media/{proof['media']}", admin=True)
    assert media['source_url'].startswith(site.origin + '/wp-content/uploads/')
    assert [site.asset(item['path']) for item in proof['assets']] == proof['assets']


def timings(site, requests):
    def sample(_):
        started = time.monotonic()
        payload, _ = site.request('/?drill=' + secrets.token_hex(6))
        assert b'Pagefeather' in payload
        return round((time.monotonic() - started) * 1000, 1)

    with ThreadPoolExecutor(max_workers=4) as pool:
        values = list(pool.map(sample, range(requests)))
    return {'requests': requests, 'clients': 4, 'median_ms': statistics.median(values),
            'p95_ms': sorted(values)[math.ceil(.95 * len(values)) - 1], 'worst_ms': max(values)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=('seed', 'verify'))
    parser.add_argument('run', type=Path)
    parser.add_argument('proof', type=Path)
    parser.add_argument('--admin-from', type=Path, help='Private credentials file of the original site after restore')
    parser.add_argument('--font', default='/wp-content/uploads/fonts/proof.woff2')
    args = parser.parse_args()
    if not __debug__:
        parser.error('Run with Python assertions enabled')
    site = Site(args.run)
    credentials = private_json(args.admin_from) if args.admin_from else site.credentials
    site.login(credentials['PF_ADMIN_PASSWORD'])
    if args.phase == 'seed':
        proof = seed(site, args.font)
        with args.proof.open('x') as output:
            json.dump(proof, output, indent=2)
    else:
        proof = json.loads(args.proof.read_text())
    verify(site, proof)
    print(json.dumps({'checkout_and_media': 'passed', **timings(site, 12)}, indent=2))


if __name__ == '__main__':
    main()
