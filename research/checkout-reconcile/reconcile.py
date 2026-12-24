"""Offline reconciliation of a single finite-stock SKU after the run drains (#3828)."""
import json
import sys
from collections import Counter


def require(condition, message):
    if not condition:
        raise ValueError(message)


def count(value, floor=0):
    require(type(value) is int and value >= floor, "invalid count or identifier")
    return value


def reconcile(run):
    sku = count(run["sku"], 1)
    start = count(run["initial"])
    end = count(run["final"])
    expected = count(run["expected_orders"], 1)
    require(count(run["drain_ms"]) <= count(run["budget_ms"], 1), "drain exceeded budget")
    require(count(run["pending"]) == 0, "unfinished actions")
    plans = {}
    for item in run["intents"]:
        key = count(item["intent"], 1)
        require(key not in plans, "duplicate intent")
        plans[key] = count(item["quantity"], 1)
    require(len(plans) == count(run["clients"], 1), "incomplete cohort")
    seen, lost, accepted = set(), set(), {}
    for attempt in run["attempts"]:
        key = count(attempt["intent"], 1)
        require(key in plans, "unknown attempt")
        seen.add(key)
        outcome = attempt["outcome"]
        if outcome == "accepted":
            oid = count(attempt["order"], 1)
            require(accepted.setdefault(key, oid) == oid, "retry returned a different order")
        else:
            require(outcome in ("lost", "refused") and "order" not in attempt, "invalid attempt")
            if outcome == "lost":
                lost.add(key)
    require(seen == plans.keys(), "missing attempt")
    orders, ids, units = {}, set(), 0
    for row in run["orders"]:
        key = count(row["intent"], 1)
        oid = count(row["order"], 1)
        require(key in plans and key not in orders and oid not in ids, "extra or duplicate order")
        require(count(row["sku"], 1) == sku and count(row["quantity"], 1) == plans[key], "line mismatch")
        require(key in accepted or key in lost, "refused purchase committed")
        orders[key] = oid
        ids.add(oid)
        units += plans[key]
    require(all(orders.get(k) == v for k, v in accepted.items()), "accepted order missing or changed")
    require(len(orders) == expected, "unexpected number of committed orders")
    require(start - units == end, "stock mismatch")
    for effect in ("payment_events", "notification_events"):
        require(Counter(count(i, 1) for i in run[effect]) == Counter(ids), effect + " mismatch")
    return {"orders": len(ids), "units": units, "lost_with_order": len((lost - accepted.keys()) & orders.keys()),
            "lost_without_order": len(lost - orders.keys())}


if __name__ == "__main__":
    print(json.dumps(reconcile(json.load(sys.stdin)), sort_keys=True))
