"""Run the verifier against independent synthetic controls. No store access."""
from copy import deepcopy
from reconcile import reconcile

sample = dict(sku=23, initial=3, final=0, clients=4, expected_orders=2,
              drain_ms=500, budget_ms=1000, pending=0,
              intents=[dict(intent=i, quantity=2 if i == 1 else 1) for i in range(1, 5)],
              attempts=[dict(intent=1, outcome="accepted", order=44),
                        dict(intent=1, outcome="accepted", order=44),
                        dict(intent=2, outcome="lost"), dict(intent=3, outcome="refused"),
                        dict(intent=4, outcome="lost")],
              orders=[dict(intent=1, order=44, sku=23, quantity=2),
                      dict(intent=2, order=45, sku=23, quantity=1)],
              payment_events=[44, 45], notification_events=[45, 44])
if reconcile(sample) != dict(orders=2, units=3, lost_with_order=1, lost_without_order=1):
    raise AssertionError("unexpected ledger")
bad = [
    dict(final=1), dict(initial=2), dict(orders=[]), dict(pending=1), dict(drain_ms=1001),
    dict(notification_events=[44, 44]), dict(payment_events=[44, 45, 45]),
    dict(attempts=sample["attempts"][:-1]), dict(initial=True),
    dict(orders=sample["orders"] + [dict(intent=2, order=46, sku=23, quantity=1)]),
    dict(attempts=sample["attempts"] + [dict(intent=1, outcome="accepted", order=46)]),
]
for field, value in (("sku", 24), ("quantity", 2), ("order", 44), ("intent", 3)):
    rows = deepcopy(sample["orders"])
    rows[1][field] = value
    bad.append(dict(orders=rows))
for change in bad:
    try:
        reconcile({**sample, **change})
    except ValueError:
        continue
    raise AssertionError(change)
print("valid ledger passed and", len(bad), "invalid ledgers rejected")

for clients in (1, 10, 50, 100):
    for stock in (clients, max(1, clients // 2)):
        keys = range(1, clients + 1)
        paid = range(1, stock + 1)
        result = reconcile(dict(
            sku=23, initial=stock, final=0, clients=clients, expected_orders=stock,
            drain_ms=1000, budget_ms=1000, pending=0,
            intents=[dict(intent=i, quantity=1) for i in keys],
            attempts=[dict(intent=i, outcome="accepted", order=i) if i <= stock
                      else dict(intent=i, outcome="refused") for i in keys],
            orders=[dict(intent=i, order=i, quantity=1, sku=23) for i in paid],
            payment_events=list(paid), notification_events=list(paid)))
        if result["units"] != stock:
            raise AssertionError(result)
print("eight synthetic cohorts passed")
