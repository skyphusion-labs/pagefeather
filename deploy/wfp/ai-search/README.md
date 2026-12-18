# deploy/wfp/ai-search

The AI Search instance `shopdemo`, for the demo WooCommerce store of sprint sm1218. It exists to measure `skyphusion-ai` search on a real catalog (skyphusion-labs/skyphusion-ai#258 and #259). Change request: skyphusion-labs/fleet-chezmoi#2879. Threat model: skyphusion-labs/skyphusion-ai#272.

| File | What it is |
| --- | --- |
| `shopdemo.ai-search.json` | The whole instance contract. The public endpoint is `enabled: false` in the file. Chat and MCP are disabled, cache is off. |
| `shopdemo-ai-search.sh` | `apply`, `window-open`, `window-close`, `status`. |
| `../tests/shopdemo-ai-search-test.sh` | Offline test, a fake curl, no credential. Run by CI. |

## What the instance is

- Test account `32ce15b8adb82f5a85b67d6c46b28177` only, AI Search namespace `default`, instance id `shopdemo`, source `https://shopdemo-sm1218.pftest-75dlo.site`. These are constants in the script.
- It is not `ggc-sh`. The script stops before any API call if the JSON id or source differs, if `CLOUDFLARE_ACCOUNT_ID` is set to another account, or if the JSON turns on chat, MCP, the endpoint or the cache, or authorizes another host (N6, N2). A copy of the ggc contract that kept `"id": "ggc-sh"` would re-point the live store index through the full PUT.
- Every answer must be HTTP 200 with `success` true, or the script exits 1 (SM-13). The one exception is the 404 on the first GET of `apply`, which means "create it". A create answered with anything but 200 stops loud; run `apply` again and it takes the update path.
- PUT replaces `public_endpoint_params` and `source_params` as a whole, so every write sends the whole contract.
- No token, application password or admin name is in this directory. The token is one made for this script, scoped to the test account (SM-04), and is read from `SHOPDEMO_AI_SEARCH_TOKEN`. Keep it in `~/credentials/`, never in an issue, PR or log.

Field names were checked on 2026-12-18 against the Cloudflare AI Search API reference (create and update methods), the custom metadata page (`data_type`: `text`, `number`, `boolean`, `datetime`; at most 5 fields) and the path filtering page. Two limits shaped the file: `exclude_items` takes at most 10 patterns, so the ggc `/oauth/**` rule is dropped (the demo store has no OAuth route) to make room for `?s=*` and `add-to-cart=*`; and path patterns are documented against the full URL, so they start with `**/`. Whether a pattern sees the query string is not documented. The first crawl's Jobs tab shows what was skipped; check that `?s=` and `add-to-cart=` URLs are absent.

## Commands

```sh
export SHOPDEMO_AI_SEARCH_TOKEN=...      # from ~/credentials/, never echoed
deploy/wfp/ai-search/shopdemo-ai-search.sh apply          # create or update from the JSON, endpoint as the file says (off)
deploy/wfp/ai-search/shopdemo-ai-search.sh status         # enabled, search, chat, mcp, rate limit, modified_at
deploy/wfp/ai-search/shopdemo-ai-search.sh window-open    # endpoint on, then a GET read-back
deploy/wfp/ai-search/shopdemo-ai-search.sh window-close   # endpoint off, then a GET read-back
```

Each command prints `search`, `chat` and `mcp` as `on` or `off`. It exits 1 if chat or MCP is not off, or if `enabled` in the read-back is not what the window command asked for.

## The measurement window

The endpoint is on only inside a window: at most 2 hours, at most 4 windows in the sprint. The ruling on the spend (Conrad, 2026-12-18, on the change request) is up to $21.60 of AI Search metered spend, which holds if the rate limit is per instance. If the first window shows it is per address, windows drop to 30 minutes and a revised number goes to Conrad before the next.

1. Before the first window: the account's month-to-date AI Search query count and a usage billing notification with its setting read back (owed by the change request).
2. `window-open`, then note the time. Read back `enabled: True`, `search: on`, `chat: off`, `mcp: off`.
3. Run the measurement. Search only.
4. `window-close` at the end of the window or at 2 hours, whichever is first. Read back `enabled: False`.
5. A stranger POST to `/search` must not return 200 after the close.

## Teardown, in this order (CR section Rollback and teardown)

1. `window-close`: endpoint off.
2. Delete the instance `shopdemo` (and its vector index with it). Read back: the instance GET returns 404, and a stranger request to the old `/search` URL does not return 200.
3. Remove the site and its namespace parts: `deploy/provision/cli.mjs remove <name> --delete-data`, or the `deploy/wfp/site` teardown. That takes the namespace script, the site map key, site data, any media bucket, the custom hostname and DNS record, and the marker files; read each back absent. Remove the admin credential file.
4. Revoke the script token. Remove the usage notification.

Keep or remove is decided 7 days after the #259 results comment; owner the sm1218 lead, recorded on skyphusion-labs/skyphusion-ai#272.
