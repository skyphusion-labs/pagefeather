import concurrent.futures
import json
import math
import os
import statistics
import sys
import time
import urllib.parse
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(os.environ["BENCH_CHECKOUT"]) / "tests/load"))
import load

ARM = sys.argv[1]
SPIKE = {"x-spike-token": os.environ["SPIKE_TOKEN"]}
address = {
    "first_name": "Pagefeather", "last_name": "Test", "address_1": "1 Edge Way",
    "city": "Detroit", "state": "MI", "postcode": "48201", "country": "US",
    "email": "synthetic@example.invalid", "phone": "5555550100",
}


def call(client, path, expected, data=None, headers=None, method=None):
    t = time.perf_counter()
    result = load.req(client, path, data, headers, method)
    result["elapsed_ms"] = round((time.perf_counter() - t) * 1000, 2)
    if result["code"] not in expected:
        try:
            error = json.loads(result["body"]).get("code")
        except (ValueError, AttributeError):
            error = None
        raise RuntimeError(f"HTTP {result['code']} at {path.split('?')[0]} ({error or 'no API code'})")
    return result


def summarize(values):
    ordered = sorted(values)
    p = lambda fraction: ordered[math.ceil(fraction * len(ordered)) - 1]
    return {"n": len(values), "median": statistics.median(values), "p95": p(.95), "p99": p(.99), "max": max(values)}


def emit(phase, **values):
    print(json.dumps({"arm": ARM, "phase": phase, **values}), flush=True)


admin = load.admin_login()
assert admin is not None, "admin login / REST nonce failed"


def admin_rest(route, expected, data=None, method=None):
    return call(admin, "/?rest_route=" + route, expected, data, {"X-WP-Nonce": admin.nonce}, method)


if ARM == "kv" and os.environ.get("BENCH_SETUP", "1") == "1" and not Path("fixture.json").is_file():
    admin_rest("/wc/v3/payment_gateways/cod", {200}, {"enabled": True}, "PUT")
    admin_rest("/wc-admin/options", {200}, {"woocommerce_coming_soon": "no"})
    items = []
    for index in range(5):
        product = json.loads(admin_rest("/wc/v3/products", {201}, {
            "name": f"Pagefeather Test Mug {index}", "type": "simple", "regular_price": "12.50",
            "status": "publish", "manage_stock": False, "virtual": True,
        })["body"])
        items.append({k: product[k] for k in ("id", "name", "permalink")})
    Path("fixture.json").write_text(json.dumps(items))
    emit("seed", products=len(items))

if os.environ.get("BENCH_SEED_ONLY") == "1":
    sys.exit(0)

fixtures = json.loads(Path("fixture.json").read_text())
product = fixtures[0]
url = urllib.parse.urlsplit(product["permalink"])
assert url.netloc == urllib.parse.urlsplit(load.B).netloc
paths = {
    "home": "/",
    "product": url.path + (("?" + url.query) if url.query else ""),
}


def browse(path, clear=False):
    client = load.opener()
    headers = dict(SPIKE)
    if clear:
        headers["x-pf-test-clear-local-cache"] = "1"
    for attempt in range(7):
        result = call(client, load.nc(path), {200}, headers=headers)
        cache = json.loads(result["h"]["x-pf-test-cache"])
        if cache["backend"] == ARM:
            break
        time.sleep(2)
    else:
        raise RuntimeError(f"Unexpected cache arm after rollout: {cache['backend']}")
    assert len(result["body"]) > 2500 and b"wp-content" in result["body"], "unexpected page HTML"
    if path == paths["product"]:
        assert product["name"].encode() in result["body"], "product absent from product page"
    assert not cache.get("error"), cache.get("error")
    assert result["h"]["x-d1-failures"] == "0", "page reported SQL failures"
    return {
        "ms": result["elapsed_ms"], "db_calls": int(result["h"]["x-d1-calls"]),
        "db_ms": float(result["h"]["x-d1-ms"]), "boot": result["h"]["x-boot"] == "1",
        "cache": cache,
    }


for kind, path in paths.items():
    first = browse(path)
    emit("first_render", route=kind, **first)
    for mode, clear, count in (("warm", False, 10), ("empty_local_cache", True, 5)):
        rows = [browse(path, clear) for _ in range(count)]
        emit(mode, route=kind, elapsed_ms=summarize([r["ms"] for r in rows]),
             db_calls=summarize([r["db_calls"] for r in rows]),
             l2_reads=sum(r["cache"]["reads"] for r in rows),
             l2_hits=sum(r["cache"]["hits"] for r in rows),
             l2_ms=sum(r["cache"]["ms"] for r in rows),
             boots=sum(r["boot"] for r in rows),
             warm_php_ms=summarize([r["ms"] for r in rows if not r["boot"]]) if any(not r["boot"] for r in rows) else None,
             colos=sorted({r["cache"]["colo"] for r in rows if r["cache"]["colo"]}),
             isolates=len({r["cache"]["iso"] for r in rows}))

with concurrent.futures.ThreadPoolExecutor(max_workers=3) as pool:
    rows = list(pool.map(browse, [paths["product"]] * 6))
emit("concurrent_product", concurrency=3, elapsed_ms=summarize([r["ms"] for r in rows]),
     db_calls=summarize([r["db_calls"] for r in rows]),
     l2_reads=sum(r["cache"]["reads"] for r in rows), l2_hits=sum(r["cache"]["hits"] for r in rows))

for i in range(3):
    result = call(load.opener(), "/_d1ping?n=50&nocache=" + uuid.uuid4().hex, {200}, headers=SPIKE)
    query = json.loads(result["body"])
    assert query["n"] == 49 and query["max"] >= query["median"] >= query["min"]
    emit("query_sample", **query)

checkouts = []
for i in range(4):
    start = time.perf_counter()
    shopper = load.opener()
    base = "/?rest_route=/wc/store/v1"
    cart = call(shopper, base + "/cart", {200}, headers=SPIKE)
    auth = {**SPIKE, "Nonce": cart["h"]["Nonce"], "Cart-Token": cart["h"]["Cart-Token"]}
    assert auth["Nonce"] and auth["Cart-Token"], "missing cart credentials"
    add = call(shopper, base + "/cart/add-item", {200, 201}, {"id": product["id"], "quantity": 1}, auth)
    assert any(x["id"] == product["id"] and x["quantity"] == 1 for x in json.loads(add["body"])["items"])
    auth["Nonce"] = add["h"].get("Nonce") or auth["Nonce"]
    auth["Cart-Token"] = add["h"].get("Cart-Token") or auth["Cart-Token"]
    result = call(shopper, base + "/checkout", {200, 201}, {
        "billing_address": address,
        "shipping_address": {k: v for k, v in address.items() if k not in {"email", "phone"}},
        "payment_method": "cod",
    }, auth)
    order = json.loads(result["body"])
    elapsed = round((time.perf_counter() - start) * 1000, 2)
    persisted = json.loads(admin_rest(f"/wc/v3/orders/{int(order['order_id'])}", {200})["body"])
    assert persisted["status"] in {"processing", "on-hold", "completed"}, persisted["status"]
    assert persisted["payment_method"] == "cod"
    assert persisted["line_items"][0]["product_id"] == product["id"]
    assert persisted["line_items"][0]["quantity"] == 1
    assert int(persisted["id"]) == int(order["order_id"])
    assert result["h"].get("x-d1-failures") == "0", "checkout reported SQL failures"
    row = {"total_ms": elapsed, "submit_ms": result["elapsed_ms"], "db_calls": int(result["h"]["x-d1-calls"]),
           "db_ms": float(result["h"]["x-d1-ms"]), "order_id": int(order["order_id"]), "order_status": persisted["status"]}
    checkouts.append(row)
    emit("checkout", **row)

assert len({r["order_id"] for r in checkouts}) == 4
emit("checkout_summary", elapsed_ms=summarize([r["total_ms"] for r in checkouts]),
     submit_ms=summarize([r["submit_ms"] for r in checkouts]),
     db_calls=summarize([r["db_calls"] for r in checkouts]))
