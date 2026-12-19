# deploy/ai-search

The AI Search instance `shopdemo`, for the demo WooCommerce store of sprint sm1218. It exists to measure `skyphusion-ai` search on a real catalog (skyphusion-labs/skyphusion-ai#258 and #259). Change request: skyphusion-labs/fleet-chezmoi#2879. Threat model: skyphusion-labs/skyphusion-ai#272.

| File | What it is |
| --- | --- |
| `shopdemo.ai-search.json` | The whole instance contract. The public endpoint is `enabled: false` in the file. Chat and MCP are disabled, cache is off. It pins `ai_search_model` and `ai_gateway_id` (N10). |
| `shopdemo-ai-search.sh` | `apply`, `window-open`, `window-open-chat`, `window-close`, `status`. |
| `shopdemo-ai-gateway.sh` | The AI Gateway and its one policy: `gateways`, `apply`, `status`, `teardown` (N8 path G). |
| `../wfp/tests/shopdemo-ai-search-test.sh`, `../wfp/tests/shopdemo-ai-gateway-test.sh` | Offline tests, a fake curl, no credential. Run by CI. |
| `../wfp/tests/shopdemo-ai-search-mutations.sh` | One mutant per guard of both scripts, each must turn its test red. Run by CI only, as two lines (`main`, `close`) so each stays inside the 900 s limit of `par_run`. |

## What the instance is

- Production account `fabcb25d9c7eb087110ec474a03e50d2` only, AI Search namespace `default`, instance id `shopdemo`, source `https://shopdemo.ggc.sh` (site name `shopdemo`, namespace `wp-wfp`). These are constants in the script.
- **Why this account (Conrad's ruling, 2026-12-18):** the demo store moved from the test account `32ce15b8` (being wiped by the ca1216 conformance work) to the production account, next to ggc.sh. It is a demo store and stays small. Demo and marketing sites (pagefeather.dev, wispress.dev, ggc.sh and the shopdemo) are on the production account, never on test accounts (Conrad's rule); the marker `deploy/wfp/demo-sites/shopdemo` makes the site render `DEMO_LOCK=on`. The account also holds the AI Search instance `ggc-sh` and eight AI Gateways (`skyphusion-llm`, `default`, `vivijure-hosted`, `vivijure-dev`, `prism-proxy`, `mt5-risk-bot`, `ggc-sh`, `poly-styrene`), so the id pins matter more: both scripts touch only the instance `shopdemo` and the gateway `shopdemo-sm1218`, and a JSON or an answer naming `ggc-sh`, `https://ggc.sh` or any other gateway id is refused (0 calls for a JSON; tests for every subcommand). The gateway script's teardown deletes only the policies of, and then, `shopdemo-sm1218`; no argument can name another gateway.
- **Search only, except one chat window (N2, amended by TM-SM1218 A1).** In the `shopdemo` contract file, `chat_completions_endpoint.disabled` is true and `mcp.disabled` is true, always. The script refuses a file that says other, with zero API calls. Chat is on only between one `window-open-chat` and the next `window-close`. MCP is never on. The amendment clears ONE chat window; a second one needs a new line on the change request.
- It is not `ggc-sh`. The script stops before any API call if the JSON id or source differs, if the JSON pins another model or gateway id, if `CLOUDFLARE_ACCOUNT_ID` is set to another account, or if the JSON turns on chat, MCP, the endpoint or the cache, or authorizes another host (N6, N2). A copy of the ggc contract that kept `"id": "ggc-sh"` would re-point the live store index through the full PUT.
- Every answer must be HTTP 200 with `success` true, or the script exits 1 (SM-13). The one exception is the 404 on the first GET of `apply`, which means "create it". A create answered with anything but 200 stops loud; run `apply` again and it takes the update path.
- PUT replaces `public_endpoint_params` and `source_params` as a whole, so every write sends the whole contract.
- No token, application password or admin name is in this directory. The token is one made for this script, scoped to the production account and to AI Search only (SM-04), and is read from `SHOPDEMO_AI_SEARCH_TOKEN`. Keep it in `~/credentials/`, never in an issue, PR or log.

Field names were checked on 2026-12-18 against the Cloudflare AI Search API reference (create and update methods), the custom metadata page (`data_type`: `text`, `number`, `boolean`, `datetime`; at most 5 fields) and the path filtering page. Two limits shaped the file: `exclude_items` takes at most 10 patterns, so the ggc `/oauth/**` rule is dropped (the demo store has no OAuth route) to make room for `?s=*` and `add-to-cart=*`; and path patterns are documented against the full URL, so they start with `**/`. Whether a pattern sees the query string is not documented. The first crawl's Jobs tab shows what was skipped; check that `?s=` and `add-to-cart=` URLs are absent.

## Commands

```sh
export SHOPDEMO_AI_SEARCH_TOKEN=...      # from ~/credentials/, never echoed
deploy/ai-search/shopdemo-ai-search.sh apply          # create or update from the JSON, endpoint as the file says (off)
deploy/ai-search/shopdemo-ai-search.sh status         # enabled, search, chat, mcp, rate limit, modified_at
deploy/ai-search/shopdemo-ai-search.sh window-open    # endpoint on (search only), then a GET read-back
deploy/ai-search/shopdemo-ai-search.sh window-open-chat   # the chat window, see below
deploy/ai-search/shopdemo-ai-search.sh window-close   # endpoint off, wait for the GET read-back to agree, then a live stranger probe

export SHOPDEMO_AI_GATEWAY_TOKEN=...     # its own token, see "Token scope" below: account-wide for gateways and apply, gateway-scoped for the rest
deploy/ai-search/shopdemo-ai-gateway.sh gateways      # every AI Gateway of the account, and the provider keys of each
deploy/ai-search/shopdemo-ai-gateway.sh apply         # create the gateway and its one policy, read both back
deploy/ai-search/shopdemo-ai-gateway.sh status        # read both back, exit 1 unless they are exactly what the script writes
deploy/ai-search/shopdemo-ai-gateway.sh teardown      # delete the policy and the gateway, read back 404
```

**Token scope for the gateway script.** An account-wide AI Gateway Read and Edit token reads the log bodies and the provider keys of every gateway on the production account. Treat it as a strong credential.
- Use the account-wide token only for `gateways` and for the create step of `apply`. Give it the shortest life that fits. Revoke it right after those two steps.
- Run `status`, `usage` and `teardown` with a token scoped to the gateway `shopdemo-sm1218` only.
- Limit: this is a run rule, not a script check. The script does not know the scope of the token it is given. It also was not measured that Cloudflare accepts a gateway-scoped token for these three commands. The script calls only paths under `/ai-gateway/gateways/shopdemo-sm1218` in `status`, `usage` and `teardown`, so it needs no account-wide read there. But `teardown` reads back 404 after the delete, and a scoped token may answer 403 there. If so, the script stops loud (exit 1), and the read-back is done by hand with the account-wide token, then revoked. Measure this on the first real run and record the result on skyphusion-labs/skyphusion-ai#272.

Each AI Search command prints `search`, `chat`, `mcp` as `on` or `off`, the rate limit, `cache`, `ai_search_model` and `ai_gateway_id`. Every read-back, except the one inside `window-open-chat`, exits 1 if chat or MCP is not off, if the rate limit is not 60 per 60000 ms sliding, if the cache is on, if the model or the gateway id is not the pinned one, or if `enabled` is not what the window command asked for. So `status` exits 1 with `chat is not off` while the chat window is open: that is correct.

## The measurement window

The endpoint is on only inside a window: at most 2 hours, at most 4 windows in the sprint. The ruling on the spend (Conrad, 2026-12-18, on the change request) is up to $21.60 of AI Search metered spend, which holds if the rate limit is per instance. If the first window shows it is per address, windows drop to 30 minutes and a revised number goes to Conrad before the next.

1. Before the first window: the account's month-to-date AI Search query count and a usage billing notification with its setting read back (owed by the change request).
2. `window-open`, then note the time. Read back `enabled: True`, `search: on`, `chat: off`, `mcp: off`.
3. Run the measurement. Search only (a chat window is the next section).
4. `window-close` at the end of the window or at 2 hours, whichever is first. Read back `enabled: False`.
5. A stranger POST to `/search` must not return 200 after the close.

## The chat window (TM-SM1218 A1: N8 to N12; CR fleet-chezmoi#2879 amendment A1)

Why: the variable-product resolver of skyphusion-ai 0.9.0 runs only in the search-results lead block, which calls `/chat/completions`. A search-only window cannot measure it. This is ONE window, counted as one of the 4 windows.

**What the public chat URL costs.** The caller of the public chat endpoint chooses the cost: the request body takes a `model`, a query-rewrite model, up to 50 results, long messages and file parts. A model pin in the file does not bind a stranger. Two controls bound it, and they are different in kind: the AI Gateway policy (N8, a spend cap and a model allow list) and the rate limit and short window of N9 (a count cap).

**N8 path G: the AI Gateway and its one policy.** `shopdemo-ai-gateway.sh apply` creates the gateway `shopdemo-sm1218` (the `ai_gateway_id` of the file) and ONE policy: actor everyone (`company:all`), resource provider `workers-ai` and model `workers-ai/@cf/meta/llama-3.1-8b-instruct-fp8-fast`, action `limit` of 2 USD, `daily` (resets 00:00 UTC), technique `named-interval`. Once one policy exists, AI Gateway answers 403 to a request that matches no policy, so every other model is refused. A policy that lists the model and carries the cap is the allow list and the cap in one. The script reads both back and exits 1 unless the gateway has exactly this one policy. Order: `shopdemo-ai-gateway.sh apply` first, then `shopdemo-ai-search.sh apply` (it sends the model and the gateway id to the instance), then wait 15 minutes. The policy must be set 15 minutes or more before the window; paste the `status` output on the change request. A gateway with no policy allows everything, so if the policy create fails, run `apply` again before the instance `apply`.
- The policy's model id format (`<provider>/<model>`, the format of the docs' examples `openai/gpt-5.5` with provider `openai`) is not documented for Workers AI. It is NOT measured: probe 1 below decides it. If the format is wrong the pinned model is refused with a 403 (the safe direction), and the window stops.
- Not measured: that AI Search sends public chat traffic through the gateway at all. Probe 2 measures it.
- The $2 cap itself is not watched to fail (that costs $2).
- The gateway is created with `authentication` true: the docs require it on new gateways and a false value returns 400. The script reads it back.
- A model with no known price does not count toward a budget: the cap is then blind, and only the allow list (the 403 for every other model) still holds. `shopdemo-ai-gateway.sh usage` reads the policy usage; see the run order.
- Limits of the control (docs, AI Gateway Policies, Limitations): the cost is an estimate from AI Gateway's own price table; concurrent requests can pass the cap by a little because cost is recorded after the request; a change takes up to 15 minutes to apply; **if policies or spend cannot be evaluated, traffic is allowed (the gateway fails open)**; cached responses skip the cap but still face the default deny. The gateway is created with no cache.

**N9: `window-open-chat`.** No argument, no flag, no state file. The constants are in the script, and no argument, environment value or JSON value changes them: 60 requests per 3,600,000 ms, sliding; close by 15 minutes after the open (the script prints the UTC time). The PUT body differs from the file in exactly three leaves: `public_endpoint_params.enabled` true, `public_endpoint_params.chat_completions_endpoint.disabled` false, `public_endpoint_params.rate_limit` the chat constants. MCP stays disabled; `authorized_hosts`, the cache (false), the model, the gateway id and `search_endpoint` are as in the file. Only the read-back inside `window-open-chat` accepts chat on, and it needs all of: enabled true, chat on, MCP off, the chat rate limit, cache false, the pinned model, the pinned gateway id. `apply`, `window-open`, `window-close` and `status` refuse chat on. `window-close` also needs the rate limit back at 60 per 60000 ms. A failure after the PUT prints `the endpoint can be ON: run window-close, then status`. If the file says chat on, another model or gateway, or already holds the chat limit, every command refuses it with zero API calls.

**N10: the pin and the probe pair.** `ai_search_model` is `@cf/meta/llama-3.1-8b-instruct-fp8-fast` (a Workers AI text model; $0.045 per million input tokens, $0.384 output on the price page of 2026-12-18) and `ai_gateway_id` is `shopdemo-sm1218`. Both are in the file, constants in both scripts, sent by `apply`, read back every time and printed by `status`. They are in the file and not in the window PUT: a top-level field set only in the window can stay after the close. Before the window, run `shopdemo-ai-gateway.sh gateways` and paste it. Provider keys on `shopdemo-sm1218` stop the window. The other gateways of the production account can hold provider keys; that is expected. For each of them, record the provider-key count that `gateways` prints, and do not change them. The code side of this check is skyphusion-labs/pagefeather#3085. The first two requests of the window are probes from the lead: (1) a chat POST with no `model` returns 200 and the answer's `model` is the pin; (2) a chat POST with `model` set to another cheap Workers AI model must NOT answer with that model (the policy refuses it). If probe 2 answers with the other model, run `window-close` at once. Record status and the `model` field only.

**N11: one window, one sitting, run order.** Steps 2 to 7 run from one shell command whose exit path always runs `window-close` and then `status` (a trap), so the close does not depend on memory or on a token that ends early (the token ends 2 hours after the open at the earliest, SM-04).
1. N12 pre-reads, `gateways`, and `shopdemo-ai-gateway.sh status` at least 15 minutes after its `apply`.
2. `window-open-chat`, read the read-back.
3. The two probes. After probe 1, run `shopdemo-ai-gateway.sh usage` (it reads `result.total_requests` and `result.total_cost`). Three states: `total_requests` 0 prints `cap_effective: NOT MEASURED` and exits 3 (the usage can lag; wait and read again, do not go on as if the cap works); `total_requests` 1 or more with `total_cost` 0 prints `cap_effective: NO`, the cap is blind for this model and the N9 limits are the only bound (record it and decide before going on); both above 0 prints `cap_effective: yes`.
4. `lead_search` on in wp-admin, as the shopkeeper.
5. The 42 GETs, one each, in series, no repeat and no retry.
6. `lead_search` off, setting read back.
7. `window-close`: it waits until the GET read-back shows `enabled: False`, `chat: off`, 60 per 60000 ms, then a stranger POST to the chat URL must not answer 200 (see the close race below). Exit 0 means both held.
8. A stranger POST to the chat URL and to `/search` does not return 200; a stranger GET of one measured search URL has no `.cloudflare-ai-search-lead` section (during the window the same URL had one: that shows the probe can see it).
The limit is 15 minutes from step 2 to step 7. Run the 18 cases that name Hoodie or V-Neck first.

**The close race (measured in chat window 3, skyphusion-labs/skyphusion-ai#277 comment 7857538376; pagefeather#3113).** After the close PUT answered 200 with the closed config, the GET read-back still showed the OPEN config for about 6 minutes, and the live endpoint answered a stranger chat POST with 200 for between 1 and 60 seconds. The PUT answer, the GET and the live endpoint disagreed. So `window-close` does not trust the PUT answer or one GET:
1. After the PUT it reads the instance every 15 s, for up to 5 minutes, until the read-back agrees (the constants `CLOSE_POLL_S` and `CLOSE_POLL_MAX_S` in the script; no flag, argument or variable changes them). A GET that fails counts as "not agreed yet".
2. If it never agrees, it sends the close PUT once more and waits the same way. If it still never agrees, it exits 1 with a loud warning that the window may still be OPEN. Check the endpoint by hand then.
3. When the GET agrees, it sends a stranger POST (no token, one short message) to `https://<public_endpoint_id>.search.ai.cloudflare.com/chat/completions`, with the endpoint id from the read-back, and retries the same way until the answer is HTTP 404, the one measured answer of a closed endpoint (#3113, code 60004). The probe denies by default: every other code (200, 000, 5xx, 429, 3xx, 403) is "not proven closed", is retried until the deadline and then fails, and the warning names the code. If it never answers 404, it exits 1 with a loud warning. The stored config says closed then, but the live endpoint is not proven closed. The script does not PUT again on this path. One flag is set before the first close PUT and cleared only after the probe answered 404; the exit trap says "the endpoint may still be OPEN" on every non-zero exit while it is set (a failed first or second PUT, a read-back that never agrees, a probe that never answers 404, a signal).
Limits: the GET alone is not proof that the endpoint is closed, and the live endpoint alone is not proof that the stored config will not open it again, so the script needs both and a pass of both is a point in time. If the endpoint were open, the probe is a real chat call: one short message, bounded by the gateway policy and the rate limit. The probe reads only `/chat/completions`; the `/search` check of the last step stays a manual step. Not known: why the GET lagged, and what wrote the instance at 00:26:33 UTC in that window. The offline tests use a fake curl and a fake sleep: they prove the decision path and the call counts, not Cloudflare's timing.

**N12: the spend is read before and after.** Before step 2 and after step 8, with the command: the AI Search month-to-date count, the Workers AI usage of the day by model, and the gateway request count and cost. More chat requests than the lead sent (44), or any model other than the pin, is stranger traffic: report it on the change request with the numbers. The account is production, so the AI Search month-to-date count and the Workers AI usage also include ggc.sh traffic (instance `ggc-sh`): split them by instance id and by gateway id (`gateways` lists the others), and read the gateway numbers from `shopdemo-sm1218` only. A case with no lead block is "not measured", reported with the plugin's outcome counts (`ai`, `provider_error`, `rate_limited`) before and after, never as a resolver failure.

**Limits of this method.** The gateway fails open, so the N9 count limit (60 requests an hour, 15 minutes) is the backstop, and nothing in Cloudflare stops Workers AI spend on its own (budget alerts are next-day). The sliding limit let about 25% more through in window 1, so counts use 75, not 60. Whether the limit is per instance or per address is not known. Answer quality is NOT measured: a small pinned model is not what a merchant gets from Smart Default. The offline tests use a fake API: they prove the decision path, not Cloudflare's answers; the first real run is the probe pair.

**Field names and policy semantics come from** (read 2026-12-18): AI Search update instance (`ai_search_model`, `ai_gateway_id`) https://developers.cloudflare.com/api/resources/ai_search/subresources/namespaces/subresources/instances/methods/update/ ; AI Gateway create gateway https://developers.cloudflare.com/api/ai-gateway/gateways/methods/create/ ; delete gateway https://developers.cloudflare.com/api/ai-gateway/gateways/methods/delete/ ; create policy https://developers.cloudflare.com/api/ai-gateway/policies/methods/create/ ; Policies, with its Limitations https://developers.cloudflare.com/ai-gateway/features/policies/ ; the AI Gateway API index https://developers.cloudflare.com/api/resources/ai_gateway/ . The list-gateways and list-policies answer shapes are taken from the index and are read defensively (a non-list answer or a truncated list exits 1).

## Teardown, in this order (CR section Rollback and teardown)

1. `window-close`: endpoint off.
2. Delete the instance `shopdemo` (and its vector index with it). Read back: the instance GET returns 404, and a stranger request to the old `/search` URL does not return 200.
2b. `shopdemo-ai-gateway.sh teardown`: NEVER run it while chat is on (it deletes the policy first, and a gateway with zero policies allows everything); run `window-close` and read back chat off first. It deletes the policy and the gateway, then reads back 404 (base N7, SM-20). Run it after step 2 so no instance points at a deleted gateway.
3. Remove the site and its namespace parts: `deploy/provision/cli.mjs remove <name> --delete-data`, or the `deploy/wfp/site` teardown. That takes the namespace script, the site map key, site data, any media bucket, the custom hostname and DNS record, and the marker files; read each back absent. Remove the admin credential file.
4. Revoke the script token. Remove the usage notification.

Keep or remove is decided 7 days after the #259 results comment; owner the sm1218 lead, recorded on skyphusion-labs/skyphusion-ai#272.
