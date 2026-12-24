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
| `box.sh`, `box-start.sh` | A small throwaway box for the endpoint with one inbound rule (tcp 3306), and its teardown with a read-back. |
| `dns.mjs` | The unproxied records `g n u s e` under the test sub-zone, and their removal. |
| `worker.mjs` | Deploys P or T on workers.dev only, reads the deployed modules back, sends three requests, records the failure reasons from the log. |
| `report.mjs` | Joins the requests with the endpoint record and applies the pass rules. |

## Pass rules

- Three answers of 503 in every run.
- P never connects to the endpoint.
- T, case G: reason `auth_refused`, errno 1045, and a login arrives inside TLS.
- T, other cases: every connection has 0 bytes inside TLS. Before TLS it has at most the 36 byte TLS request (0 in case S).

The report also gives `maxOpen` (most connections open at once) and `logins` per run.

## Offline tests

```
node --import ./runtime/tests/fixtures/lean/register.mjs --test tools/mysql-l3/tests/l3.test.mjs
```
