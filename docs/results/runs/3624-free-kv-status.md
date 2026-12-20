## Workers Free status after a SQLite install with KV enabled (#3624)

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3624 B-site-add-f4-oc-kv | Workers Free | 2026-12-20 | n/a (published CLI) | `OBJECT_CACHE_L2=on npx -y pagefeather@0.7.1 site add ls1220-kv3624 --edge cloudflare --db sqlite --json`, then `site status ls1220-kv3624` | Add exited 0 in 176.316 s. Immediate status exited 0 with a healthy homepage (HTTP 200) and empty stderr. |

This repeats the [original Free case](3469-ls1220-cli-matrix.md) on the same dedicated Free account with a new disposable site under #3649. The lead laptop ran the published npm package through the [matrix driver at 93a9f44a03d3](https://github.com/skyphusion-labs/pagefeather/blob/93a9f44a03d3/tests/live/cli_matrix.py) from #3651. The driver checked the tarball against the SHA-256 in #3469. No command or API overrides were used.

The add started at 20:52:40 UTC. Its JSON envelope passed. The immediate plain-text status reported `state: present`, `health.check: public-homepage`, `health.state: healthy` and `health.httpStatus: 200`. The driver recorded `readback_exit: 0`, no driver error and zero bytes in the read-back error log. At 20:55:50 UTC a separate `site status ls1220-kv3624 --json` exited 0 with a valid envelope and HTTP 200. An unauthenticated GET of the public homepage also returned 200.

The active Worker version at 100% traffic had `OBJECT_CACHE_L2=on` and an `OC_KV` binding to the new namespace. The separate `OBJECT_CACHE` switch stayed off. This run tested the original environment setting. It does not establish cache hits or explain the earlier failure. The original row lacks the exit code and error log.

### Cleanup

At 20:56:00 UTC, `site remove ls1220-kv3624 --edge cloudflare --delete-data --confirm ls1220-kv3624 --json` exited 3. It removed the Worker and database. The token lacked Pages Read, so the CLI could not rule out shared bindings and kept the bucket and KV namespace (#3214).

A separate read-only check found no Workers or Pages projects and confirmed the account had no dispatch namespaces entitlement. After checking the exact resource names against the empty baseline and the removal report, the run owner removed the bucket and namespace with the provisioning helpers. The final Worker, Durable Object namespace, KV and R2 inventories matched the empty baseline. Both temporary account tokens were revoked and verified absent.
