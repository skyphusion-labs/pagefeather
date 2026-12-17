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
CHECKOUT_ONLY = os.environ.get("BENCH_CHECKOUT_ONLY") == "1"
if ARM not in {"kv", "redis"}:
    sys.exit("Expected kv or redis")
BLOCK = int(os.environ.get("BENCH_BLOCK", "0"))
MODE = os.environ.get("BENCH_CHECKOUT_MODE", "serial")
SAMPLES = int(os.environ.get("BENCH_CHECKOUT_SAMPLES", "20"))
WARMUPS = int(os.environ.get("BENCH_CHECKOUT_WARMUPS", "4"))
if MODE not in {"serial", "concurrent"} or not 1 <= SAMPLES <= 100 or not 0 <= WARMUPS <= 20:
    sys.exit("Use serial or concurrent, 1 to 100 samples, and 0 to 20 warm-up checkouts")
CONCURRENCY = 1 if MODE == "serial" else 4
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


if not CHECKOUT_ONLY:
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


def checkout(_):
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
    row = {
        "total_ms": elapsed, "submit_ms": result["elapsed_ms"],
        "cart_ms": cart["elapsed_ms"], "add_ms": add["elapsed_ms"],
        "db_calls": int(result["h"]["x-d1-calls"]), "db_ms": float(result["h"]["x-d1-ms"]),
    }
    if CHECKOUT_ONLY:
        row["requests"] = {
            name: request_metrics(request)
            for name, request in (("cart", cart), ("add", add), ("submit", result))
        }
    assert result["h"].get("x-d1-failures") == "0", "checkout reported SQL failures"
    return int(order["order_id"]), row


def request_metrics(result):
    headers = result["h"]
    cache = json.loads(headers["x-pf-test-cache"])
    if cache["backend"] != ARM:
        observed = cache["backend"] if cache["backend"] in {"kv", "redis", "off"} else "unknown"
        raise RuntimeError(f"Checkout request reported cache backend {observed}, expected {ARM}")
    if cache.get("error"):
        raise RuntimeError("Checkout request reported a persistent cache error")
    if headers.get("x-d1-failures") != "0":
        raise RuntimeError("Checkout request reported SQL failures")
    return {
        "reads": cache["reads"], "hits": cache["hits"], "l2_ms": cache["ms"],
        "colo": cache.get("colo"), "boot": headers.get("x-boot") == "1",
        "db_calls": int(headers["x-d1-calls"]),
    }


def verify_order(order_id):
    persisted = json.loads(admin_rest(f"/wc/v3/orders/{order_id}", {200})["body"])
    assert persisted["status"] in {"processing", "on-hold", "completed"}, persisted["status"]
    assert persisted["payment_method"] == "cod"
    assert persisted["line_items"][0]["product_id"] == product["id"]
    assert persisted["line_items"][0]["quantity"] == 1
    assert int(persisted["id"]) == order_id
    return persisted["status"]


def cohort(count):
    with concurrent.futures.ThreadPoolExecutor(max_workers=CONCURRENCY) as pool:
        return list(pool.map(checkout, range(count)))


if CHECKOUT_ONLY:
    # Confirm the backend with a read-only request before writing checkouts.
    # Keep order verification outside the timed cohort so it does not add load.
    browse(paths["product"])
    warmup = cohort(WARMUPS)
    checkouts = cohort(SAMPLES)
    assert len({order_id for order_id, _ in warmup + checkouts}) == WARMUPS + SAMPLES
    for order_id, _ in warmup:
        verify_order(order_id)
    for number, (order_id, row) in enumerate(checkouts, 1):
        emit("checkout", block=BLOCK, mode=MODE, sample=number, **row, order_status=verify_order(order_id))
    emit("checkout_summary", block=BLOCK, mode=MODE, concurrency=CONCURRENCY, warmups=WARMUPS,
         elapsed_ms=summarize([r["total_ms"] for _, r in checkouts]),
         cart_ms=summarize([r["cart_ms"] for _, r in checkouts]),
         add_ms=summarize([r["add_ms"] for _, r in checkouts]),
         submit_ms=summarize([r["submit_ms"] for _, r in checkouts]),
         db_calls=summarize([r["db_calls"] for _, r in checkouts]))
else:
    checkouts = []
    for i in range(4):
        order_id, row = checkout(i)
        row.pop("cart_ms")
        row.pop("add_ms")
        row.update(order_id=order_id, order_status=verify_order(order_id))
        checkouts.append(row)
        emit("checkout", **row)
    assert len({row["order_id"] for row in checkouts}) == 4
    emit("checkout_summary", elapsed_ms=summarize([row["total_ms"] for row in checkouts]),
         submit_ms=summarize([row["submit_ms"] for row in checkouts]),
         db_calls=summarize([row["db_calls"] for row in checkouts]))
