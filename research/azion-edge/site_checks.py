"""Build the scoped Azion source and run the WordPress and WooCommerce checks."""

import hashlib
import json
import time
from urllib.error import URLError

from probe import poll, request


def configure_source(template, token, woo, mysql=None, relay_url="", database_id="", staging="", services="", media=False):
    values = {
        "PROBE_MYSQL_DATABASE": mysql["database"] if mysql else "",
        "PROBE_MYSQL_RELAY": mysql["relayUrl"] if mysql else "",
        "PROBE_SQL_DATABASE": database_id,
        "PROBE_SQL_RELAY": relay_url,
        "PROBE_WOO_MODE": "1" if woo else "0",
        "PROBE_STAGE_BASE": staging,
        "PROBE_STAGE_SERVICES": services,
        "PROBE_STAGE_MEDIA": "1" if media else "0",
    }
    for placeholder, value in values.items():
        template = template.replace(placeholder, value)
    revision = hashlib.sha256(template.encode()).hexdigest()[:16]
    digest = hashlib.sha256(token.encode()).hexdigest()
    return template.replace("PROBE_AUTH_DIGEST", digest).replace("PROBE_REVISION", revision), revision


def available_read(label, read):
    attempts = 0

    def available():
        nonlocal attempts
        attempts += 1
        try:
            response = read()
        except (TimeoutError, URLError):
            return False
        return response if response[0] not in (502, 503, 504) else False

    response = poll(label, available, seconds=45, interval=3)
    if attempts > 1:
        print(json.dumps({"step": label, "read_attempts": attempts}), flush=True)
    return response


def run_site(domain, token, revision, woo, mysql_mode=False, access_header="x-probe-token"):
    root = "https://" + domain
    base_headers = {access_header: token, "user-agent": "Pagefeather staging/1.0"}

    def send(path, method="GET", payload=None, headers=None):
        return request(root + path, method=method, timeout=90, headers={
            **base_headers, **(headers or {}),
            **({"content-type": "application/json"} if payload is not None else {}),
        }, payload=payload)

    def expect(label, path, method="GET", payload=None, headers=None, statuses=(200,)):
        if mysql_mode:
            time.sleep(1.5)  # The serialized local runner reconnects after each request.
        if method == "GET":
            status, outgoing, raw = available_read(label, lambda: send(path, method, payload, headers))
        else:
            status, outgoing, raw = send(path, method, payload, headers)
        if status not in statuses or outgoing.get("x-pagefeather-probe") != revision:
            phase = None
            try:
                info = json.loads(raw)
                phase = " / ".join(str(info[k]) for k in ("phase", "code", "error") if k in info)
            except ValueError:
                if b"execution terminated" in raw.lower():
                    phase = "execution terminated"
            raise RuntimeError(f"{label} returned HTTP {status}, phase {phase}")
        print(json.dumps({"step": label, "status": status}), flush=True)
        return outgoing, raw

    def ready():
        try:
            status, headers, _ = send("/_proof/ready")
        except URLError:
            return False
        return status == 200 and headers.get("x-pagefeather-probe") == revision

    poll("site propagation", ready, seconds=720, interval=15)
    _, raw = expect("WordPress homepage", "/")
    if b"Pagefeather Azion fixture" not in raw:
        raise RuntimeError("The WordPress homepage did not contain the fixture title")
    _, raw = expect("WordPress publish", "/_proof/publish", "POST")
    post_id = int(json.loads(raw)["post"])
    _, raw = expect("WordPress durable post readback", f"/?rest_route=/wp/v2/posts/{post_id}")
    if b"Azion persistent WordPress probe" not in raw:
        raise RuntimeError("The published post was absent from a separate request")
    if not woo:
        return

    _, raw = expect("WooCommerce product fixture", "/_proof/woo")
    product = int(json.loads(raw)["id"])
    store = "/?rest_route=/wc/store/v1/"
    outgoing, raw = expect("WooCommerce cart token", store + "cart")
    cart = {"cart-token": outgoing["cart-token"]}
    expect("WooCommerce add item", store + "cart/add-item", "POST", {"id": product, "quantity": 1}, cart, (200, 201))
    _, raw = expect("WooCommerce cart readback", store + "cart", headers=cart)
    if json.loads(raw).get("items_count") != 1:
        raise RuntimeError("The cart lost the fixture product")
    address = {"first_name": "Edge", "last_name": "Probe", "address_1": "100 Example Street",
               "city": "Detroit", "state": "MI", "postcode": "48201", "country": "US"}
    body = {"billing_address": {**address, "email": "probe@example.com", "phone": "3135550137"},
            "shipping_address": address, "payment_method": "bacs", "payment_data": []}
    _, raw = expect("WooCommerce offline checkout", store + "checkout", "POST", body, cart, (200, 201))
    checkout = json.loads(raw)
    order = int(checkout["order_id"])
    if checkout.get("payment_result", {}).get("payment_status") != "success":
        raise RuntimeError("The checkout did not confirm payment")
    _, raw = expect("WooCommerce persistent order readback", f"/_proof/order/{order}")
    result = json.loads(raw)
    if int(result["id"]) != order or product not in result["products"] or result["payment_method"] != "bacs":
        raise RuntimeError("The persisted order differs from checkout")
