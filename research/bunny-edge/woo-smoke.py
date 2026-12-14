"""Smoke-test classic and Store API checkout on one disposable Bunny Edge site."""
import argparse
import base64
import http.cookiejar
import json
import re
import secrets
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path


class SameOriginRedirect(urllib.request.HTTPRedirectHandler):
    def __init__(self, origin):
        self.origin = urllib.parse.urlsplit(origin).netloc

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urllib.parse.urlsplit(newurl)
        if target.scheme == 'https' and target.netloc == self.origin:
            return super().redirect_request(req, fp, code, msg, headers, newurl)
        return None


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('origin')
    parser.add_argument('--fixture', type=Path, required=True)
    parser.add_argument('--token-file', type=Path, required=True)
    parser.add_argument('--path', choices=('classic', 'store-api'), required=True)
    parser.add_argument('--observe-retry', action='store_true',
                        help='For a disposable Store API case, retry the same cart after a timeout and count saved orders')
    args = parser.parse_args()
    origin = args.origin.removesuffix('/')
    if not re.fullmatch(r'https://[a-z0-9-]+\.bunny\.run', origin):
        parser.error('Use the disposable Bunny Edge system URL')
    if args.observe_retry and args.path != 'store-api':
        parser.error('--observe-retry requires --path store-api')
    product = json.loads((args.fixture / 'product.json').read_text())
    token = args.token_file.read_text().strip()
    app_password = (args.fixture / 'wp-password').read_text().strip()
    auth = 'Basic ' + base64.b64encode(('admin:' + app_password).encode()).decode()
    email = 'pf-bunny-' + secrets.token_hex(8) + '@example.com'
    address = {
        'first_name': 'Edge', 'last_name': 'Probe', 'address_1': '100 Example Street',
        'city': 'Detroit', 'state': 'MI', 'postcode': '48201', 'country': 'US',
    }
    jar = http.cookiejar.CookieJar()
    client = urllib.request.build_opener(SameOriginRedirect(origin), urllib.request.HTTPCookieProcessor(jar))

    def call(label, path, *, body=None, headers=None):
        outgoing = {'X-Pagefeather-Probe': token, 'Cache-Control': 'no-cache', **(headers or {})}
        req = urllib.request.Request(origin + path, data=body, headers=outgoing)
        start = time.monotonic()
        try:
            reply = client.open(req, timeout=125)
        except urllib.error.HTTPError as error:
            reply = error
        except TimeoutError:
            print(label, 'client timeout', round(1000 * (time.monotonic() - start)), 'ms', flush=True)
            return 0, b'', {}
        with reply:
            payload = reply.read()
            print(label, 'HTTP', reply.status, round(1000 * (time.monotonic() - start)), 'ms',
                  'SQL', reply.headers.get('X-Pagefeather-Sql-Requests', '-'), flush=True)
            return reply.status, payload, reply.headers

    def expect(result, status):
        actual, payload, headers = result
        require(actual == status, f'Expected HTTP {status}, received {actual}')
        return payload, headers

    def store(label, route, cart_token=None, data=None):
        headers = {'Cart-Token': cart_token} if cart_token else {}
        if data is not None:
            headers['Content-Type'] = 'application/json'
        return call(label, '/?rest_route=/wc/store/v1/' + route, headers=headers,
                    body=json.dumps(data).encode() if data is not None else None)

    def saved_orders():
        body, _ = expect(call('Order reconciliation', '/?rest_route=/wc/v3/orders&per_page=30',
                              headers={'Authorization': auth}), 200)
        orders = [order for order in json.loads(body) if order['billing']['email'] == email]
        print('Saved orders for this attempt', [(order['id'], order['status']) for order in orders], flush=True)
        return orders

    def observe(cart):
        saved_orders()
        body, _ = expect(call('Stock reconciliation', f'/?rest_route=/wc/v3/products/{product["id"]}',
                              headers={'Authorization': auth}), 200)
        print('Stock after checkout', json.loads(body).get('stock_quantity'), flush=True)
        result = store('Cart reconciliation', 'cart', cart)
        if result[0] == 200:
            print('Cart items after checkout', json.loads(result[1]).get('items_count'), flush=True)

    def verify(order_id):
        body, _ = expect(call('Saved order', f'/?rest_route=/wc/v3/orders/{order_id}',
                              headers={'Authorization': auth}), 200)
        order = json.loads(body)
        require(order['id'] == order_id and order['status'] == 'on-hold' and
                order['billing']['email'] == email and order['payment_method'] == 'bacs' and
                any(item['product_id'] == product['id'] and item['quantity'] == 1
                    for item in order['line_items']), 'The stored WooCommerce order differs from checkout')
        print('Verified saved order', order_id, flush=True)

    if args.path == 'store-api':
        body, _ = expect(store('Product', 'products/' + str(product['id'])), 200)
        require(json.loads(body)['prices']['price'] == '1200', 'Fixture product price differs from $12.00')
        _, headers = expect(store('Empty cart', 'cart'), 200)
        cart = headers.get('Cart-Token')
        require(cart, 'WooCommerce did not return a cart token')
        added, _ = expect(store('Add to cart', 'cart/add-item', cart, {'id': product['id'], 'quantity': 1}), 201)
        require(json.loads(added)['items_count'] == 1, 'WooCommerce did not add the product')
        body, _ = expect(store('Cart readback', 'cart', cart), 200)
        require(any(item['id'] == product['id'] and item['quantity'] == 1 for item in json.loads(body)['items']),
                'The cart did not retain the product')
        checkout = {'billing_address': {**address, 'email': email, 'phone': '3135550137'},
                    'shipping_address': address, 'payment_method': 'bacs', 'payment_data': []}
        result = store('Store API checkout', 'checkout', cart, checkout)
        if result[0] in (0, 502, 504):
            if args.observe_retry:
                observe(cart)
                store('Store API checkout retry', 'checkout', cart, checkout)
                observe(cart)
            else:
                saved_orders()
        body, _ = expect(result, 200)
        order = json.loads(body)
        require(order['payment_result']['payment_status'] == 'success', 'WooCommerce checkout did not confirm payment')
        verify(order['order_id'])
        return

    expect(call('Classic add to cart', '/?add-to-cart=' + str(product['id'])), 200)
    require(any(cookie.name.startswith('wp_woocommerce_session_') for cookie in jar), 'WooCommerce session cookie missing')
    body, _ = expect(call('Classic checkout form', '/?page_id=' + str(product['checkout_page'])), 200)
    nonce = re.search(rb'name="woocommerce-process-checkout-nonce"[^>]*value="([^"]+)"', body)
    require(nonce, 'Classic checkout nonce missing')
    form = {**{'billing_' + name: value for name, value in address.items()},
            'billing_phone': '3135550137', 'billing_email': email, 'payment_method': 'bacs',
            'terms': 'on', 'woocommerce-process-checkout-nonce': nonce.group(1).decode()}
    body, _ = expect(call('Classic checkout', '/?wc-ajax=checkout', body=urllib.parse.urlencode(form).encode(),
                          headers={'Content-Type': 'application/x-www-form-urlencoded'}), 200)
    checkout = json.loads(body)
    require(checkout.get('result') == 'success', 'Classic checkout did not confirm the order')
    redirect = urllib.parse.urlsplit(checkout['redirect'])
    match = re.search(r'/order-received/(\d+)', redirect.path)
    order_id = match.group(1) if match else urllib.parse.parse_qs(redirect.query).get('order-received', [None])[0]
    require(order_id, 'Classic checkout did not return an order ID')
    verify(int(order_id))


if __name__ == '__main__':
    main()
