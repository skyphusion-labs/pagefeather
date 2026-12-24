# The direct MySQL proof against bad certificates (#4368)

A direct MySQL site checks the server certificate before it sends a login. Stub tests cannot show that the real socket
does this, so this folder deploys a test Worker to a throwaway account and points it at an endpoint that shows a wrong
certificate on purpose. The endpoint is not a database. It records, per connection, how many bytes arrived before TLS,
whether TLS completed, how many bytes arrived inside TLS, the server name asked for and how many connections were open.
It records no payload and no peer address.

Nothing here runs on a deploy path or ships in the package. The live parts create cloud resources; they need an approved
change request first.

## Parts

| File | What it does |
|---|---|
| `build.mjs` | Two builds from one clean checkout of merged main: P as merged, T with one added host row for the test sub-zone. Fails if the trees or the bundles differ in anything else. |
| `listener.py` | The endpoint. Cases: G good certificate (answers error 1045), N another name, U untrusted chain, E expired, S no TLS offered (by mode file). |
| `box.sh`, `box-start.sh` | A small throwaway box for the endpoint with one inbound port (tcp 3306), and its teardown with a read-back. |
| `egress.py` | Makes the firewall list and its record (time, sha256, counts) from `deploy/lib/edge_egress.py`. |
| `dns.mjs` | The unproxied records `g n u s e` under the test sub-zone, each with the run mark, and the removal of the marked ones. |
| `worker.mjs` | Deploys P or T on workers.dev only, reads the deployed modules back, sends three requests, records the failure reasons and how many of the requests the log tail delivered. |
| `report.mjs` | Joins the requests with the endpoint record and applies the pass rules. |

## What the scripts may touch

The change request names the Worker account by its full id (`PF_L3_ACCOUNT`), and the zone and its account
(`PF_L3_ZONE_ID`, `PF_L3_ZONE_ACCOUNT`). The scripts ask the API what the token really reaches and stop on anything
else. Production and the conformance accounts never get the test Worker.

Port 3306 is open to Cloudflare's published IPv4 ranges only, the standard list and the Worker TCP list, the same as a
direct site ([deploy/azure-mysql](../../deploy/azure-mysql/README.md)). The box has no IPv6 address. Never widen the
rule to make a case pass.

## Pass rules

- Every run is there: T `g n u s e`, P `g n u s e nx` (`--e later` leaves out E until its certificate has run out).
- Each run used the recorded bundle, and the log tail delivered its three requests.
- A T case G passes before and after the P runs, which shows that the endpoint was up. A T case G with nothing at the
  endpoint means the firewall list or the endpoint, not the driver.
- Three answers of 503 in every run.
- P never connects to the endpoint.
- T, case G: reason `auth_refused`, errno 1045, and a login arrives inside TLS.
- T, other cases: every connection has 0 bytes inside TLS. Before TLS it has at most the 36 byte TLS request (0 in case S).

The report also gives `maxOpen` (most connections open at once) and `logins` per run.

## Offline tests

```
node --import ./runtime/tests/fixtures/lean/register.mjs --test tools/mysql-l3/tests/l3.test.mjs
```
