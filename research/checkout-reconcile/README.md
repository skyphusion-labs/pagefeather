# Can every checkout be reconciled after a lost response?

This offline check for #3828 consumes one isolated cohort for one product without backorders. It makes no network calls. Run the synthetic controls with `python3 -B research/checkout-reconcile/checks.py`. Feed a normalized JSON record to `python3 research/checkout-reconcile/reconcile.py < run.json`. A nonzero exit rejects the run.

Use the sample in checks.py as the record layout. Before submitting, pin the product ID (sku), starting quantity, one numeric intent per client, requested units, expected order count and maximum drain time in milliseconds. Use the same intent across retries. Record each attempt as accepted with its order ID, refused or lost. Never infer rollback from a missing reply.

After all writers settle and scheduled work drains, independently list **all** committed orders for this fixture, including orders with no response. Join by the recorded intent. Obtain final stock and pending action count from authoritative state. Record the order ID once per simulated payment effect and once per expected test notification at a private sink. This fixture assumes exactly one of each per completed purchase. Exclude draft orders from committed orders and measure draft cleanup separately. Keep customer data out of these records.

This checks final effects only. The collector must establish complete pagination, isolation, action history and finality. A lost response without a matching order remains a separate count. A passing ledger alone cannot prove that requests succeeded, jobs executed once or a deployment passed conformance.
