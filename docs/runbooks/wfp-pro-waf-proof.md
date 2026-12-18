# Runbook: the WfP Pro-tier WAF proof

**This procedure has NOT yet been run end to end on current main; Free was measured live 2026-12-08; Pro has not.**

This runbook proves one thing. `deploy/wfp/up.sh` must apply the right WAF rules for the plan of the SaaS home zone. It covers the three moves that the README marks as not measured live: Free to Pro, a clean-room Pro apply, and Pro to Free. The tracking issues are [#2048](https://github.com/skyphusion-labs/pagefeather/issues/2048) (the change request that put the test zone on Pro) and [#1861](https://github.com/skyphusion-labs/pagefeather/issues/1861) (the install-test epic; its [comment of 2026-12-09](https://github.com/skyphusion-labs/pagefeather/issues/1861#issuecomment-7551536220) puts this proof under that epic).

The rules, and why each plan gets what it gets, are in [deploy/wfp/README.md](../../deploy/wfp/README.md), "The WAF rules by zone plan (#1899)" and "Limits: what edge security this installs (#1889)". This page only says how to prove them.

## Where this runs, and what it must never touch

- Zone: `pftest-75dlo.site`, id `428815a4c5827d232c99cc27e8192a05` ([#2048 comment](https://github.com/skyphusion-labs/pagefeather/issues/2048#issuecomment-7549605125)). It is on the paid test account, whose id starts with `32ce15b8` (#2048).
- Never use the production account (its id starts with `fabcb25d`; [#2067 comment](https://github.com/skyphusion-labs/pagefeather/issues/2067#issuecomment-7560652135)). Never use the production site map, the KV namespace `wp-wfp-sites` with id `6b50a17e` (#2067). Note that the test account also gets a KV namespace with the same title `wp-wfp-sites` from `up.sh` (`deploy/wfp/terraform/shared/main.tf:25`). The title does not tell the two apart. The account id does.
- Never run `. deploy/wfp/reference.env`. That file sets the production account and zone (`deploy/wfp/README.md:31`).
- A test deploy goes to the test account only. A zone route is a change request ([AGENTS.md](../../AGENTS.md), "Safety"). #2048 is the change request for this zone.

## The plan change is a billed step

Moving a zone between Free and Pro costs money. It needs the approval of Conrad.

- The upgrade to Pro was approved by Conrad on 2026-12-09 and applied the same day. It costs 25 USD a month. The current period ends **2026-12-20T00:00:00Z** (#2048, comment of 2026-12-09).
- The downgrade to Free is step 3 below. After the proof, the zone must be on Free again, **before 2026-12-20**. If it is not, a second month is billed (#2048).
- Any other plan change (for example a second upgrade) needs a new approval from Conrad. Do not make it on your own.
- #2048 names the endpoint `POST /zones/{id}/subscription` and the Pro body `{"rate_plan":{"id":"pro"},"frequency":"monthly"}`. It says to use a short-lived token (Zone Read, Zone Settings Write, Billing Read and Write, this account only), then delete it and read back a 404. The Free body was not written down there. Do not guess it: take it from the change request, or ask the lead.
- Zone plans are not in Terraform here. The change request is the record.

## What you need

- The repo at the commit under test. Write the commit sha in the Results section.
- `terraform`, `python3`, `curl` and `git`, as for [deploy/wfp/README.md](../../deploy/wfp/README.md) "Day one".
- The Terraform state of the 2026-12-08 Free run, for step 1. Local state lives in the clone that ran `up.sh`. With `WFP_STATE=r2` it lives in the R2 state bucket (`deploy/wfp/lib.sh:2187-2199`, `tfr_backend`). Check that it holds the shared stack:

  ```sh
  (cd deploy/wfp/terraform/shared && terraform state list)
  ```

  If you cannot find that state, step 1 cannot be run. Say so in the Results section. Do not rebuild the state by hand.
- A deploy token for the test account. It needs the groups in "The deploy token" of the README, and for a SaaS zone also Zone Read, Zone WAF Edit, Workers Routes Edit, DNS Edit, and SSL and Certificates Edit on this zone (README, "The deploy token", the `up.sh` and `down.sh` paragraph). Zone WAF Edit also reads the rulesets back.
- Cloudflare for SaaS must be on for the zone. After the zone check and before any write, `up.sh` reads it and stops with exit 2 if it is off (`deploy/wfp/lib.sh:149-169`).

## Set the environment and check it

Use the names below. Replace each `<angle>` value.

```sh
export CLOUDFLARE_API_TOKEN=<the test account deploy token>
export ACCOUNT_ID=<the full id of the paid test account; it starts with 32ce15b8>
export ZONE_ID=428815a4c5827d232c99cc27e8192a05
export WFP_SAAS_ZONE_ID=$ZONE_ID
export WFP_SAAS_FALLBACK=<fallback host inside the zone, for example fallback.pftest-75dlo.site>
export SITES=none
```

Use the same fallback host as the 2026-12-08 Free run. The state holds it. `WFP_SAAS_FALLBACK` must end with `.pftest-75dlo.site`; `up.sh` refuses it otherwise (README, "`up.sh` checks the SaaS zone first (#1904)").

`SITES=none` makes the shared pieces and no site (`deploy/wfp/up.sh:36-37`). The WAF does not need a site. `check.py` is skipped with it (`deploy/wfp/up.sh:168-169`).

Run this guard before every `up.sh` and `down.sh`. It stops you if the account is not the test account.

```sh
case "$ACCOUNT_ID" in
  32ce15b8*) echo "account: the test account" ;;
  *) echo "STOP: ACCOUNT_ID is not the test account" ;;
esac
```

If you see `STOP`, fix the value. Do not go on.

## The read-back helpers

Paste these once. They read the live rulesets from the Cloudflare API. They change nothing. The token goes in a curl config on a pipe, not in the arguments (the same way as `deploy/import/c1.sh:48`).

```sh
cf_get() { # cf_get <path under /client/v4>; prints the body, then the HTTP code on the last line
  curl -q -sS -w '\n%{http_code}' \
    -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") \
    "https://api.cloudflare.com/client/v4$1"
}
waf_read() { # waf_read <phase>: the rules of the zone's entry-point ruleset for that phase
  local out code body
  out=$(cf_get "/zones/$ZONE_ID/rulesets/phases/$1/entrypoint") || { echo "$1: no answer"; return 1; }
  code=${out##*$'\n'}; body=${out%$'\n'*}
  echo "== $1 (HTTP $code)"
  printf '%s' "$body" | python3 -I -c '
import json, sys
d = json.load(sys.stdin)
r = d.get("result") or {}
print("  ruleset:", r.get("name"), r.get("id"))
for x in r.get("rules") or []:
    rl = x.get("ratelimit") or {}
    print("  rule", x.get("ref"), x.get("action"), "on" if x.get("enabled") else "OFF", "period/requests/timeout", rl.get("period"), rl.get("requests_per_period"), rl.get("mitigation_timeout"))
    print("       ", (x.get("expression") or "")[:100])
print("  rule count:", len(r.get("rules") or []))
'
}
waf_all() {
  waf_read http_request_firewall_managed
  waf_read http_request_firewall_custom
  waf_read http_ratelimit
  echo "== zone plan"; cf_get "/zones/$ZONE_ID" | python3 -I -c 'import json, sys; t = sys.stdin.read().rsplit("\n", 1); d = json.loads(t[0]); print("  HTTP", t[1], "plan.legacy_id", d["result"]["plan"]["legacy_id"])'
}
```

`waf_all` is the read-back. It prints each rule with its action, its state, and its rate-limit numbers. A phase with no ruleset prints `rule count: 0` (the API answers an error for a phase with no entry point; the HTTP code shows it).

## What each plan must show

These are the expected read-backs. They come from `deploy/wfp/terraform/shared/waf.tf`.

**Pro** (tier `pro`; also Business and Enterprise):

| Phase | Rules expected |
| --- | --- |
| `http_request_firewall_managed` | 1 rule: `exec_cf_managed_wordpress`, action `execute`, on. Its parameters name the Cloudflare Managed Ruleset `efb7b8c949ac4650a09736fc376e9aee` with the `wordpress` category on (`waf.tf:86-121`). |
| `http_request_firewall_custom` | 2 rules: `block_wp_probe_paths` (block) and `challenge_author_enumeration` (managed_challenge). No `block_xmlrpc` (`waf.tf:139-162`). |
| `http_ratelimit` | 2 rules: `challenge_wp_login` (managed_challenge; period 60, 5 requests, timeout 60) and `block_xmlrpc_burst` (block; period 60, 30 requests, timeout 600) (`waf.tf:199-226`). |

**Free** (tier `free`), for the optional step 4:

| Phase | Rules expected |
| --- | --- |
| `http_request_firewall_managed` | no ruleset. A Free zone is not entitled to it: HTTP 400 (`waf.tf:35-38`; README, "The WAF rules by zone plan"). |
| `http_request_firewall_custom` | 3 rules: the two above, plus `block_xmlrpc` (block) (`waf.tf:163-171`). |
| `http_ratelimit` | 1 rule: `block_wp_login_burst` (block; period 10, 5 requests, timeout 10) (`waf.tf:227-241`). |

`up.sh` ends with a line that counts the rulesets Terraform holds: `3 of 3` on Pro, `2 of 2` on Free (`deploy/wfp/lib.sh:2352-2363`).

## Step 0: the starting point

1. Read the plan of the zone. It must say `pro`:

   ```sh
   cf_get "/zones/$ZONE_ID" | python3 -I -c 'import json, sys; t = sys.stdin.read().rsplit("\n", 1); print("HTTP", t[1], json.loads(t[0])["result"]["plan"]["legacy_id"])'
   ```

   `up.sh` reads the same field, `result.plan.legacy_id`. `free` is Free. `pro`, `business` and `enterprise` are Pro. Any other value is exit 2 (README, "`up.sh` checks the SaaS zone first (#1904)").
2. Run `waf_all` and keep the output. If the state of the 2026-12-08 Free run is still there, it should show the Free set (the table above). That is the "before" for step 1.

## Step 1: Free to Pro on the existing state

Zone on Pro. Same state as the Free run.

```sh
rc=0; ./deploy/wfp/up.sh || rc=$?; echo "up.sh exit $rc"
waf_all
```

Expect:

- `up.sh exit 0`.
- Early in the output: `WAF plan tier: pro` and no `skipped:` line (`deploy/wfp/lib.sh:173-176`).
- The guard prints `WAF: this zone moves from the Free tier to the Pro tier: the custom block_xmlrpc rule is replaced by the xmlrpc flood limit, and the managed ruleset is added.` (`deploy/wfp/shared_plan.py:81-90`). The custom ruleset is an update and the managed ruleset is a create. Neither is a delete, so the guard lets the plan through (`deploy/wfp/lib.sh:2239-2263`, `shared_apply`).
- The last line: `WAF: SaaS zone <id>: 3 of 3 rulesets (managed, custom, rate limit) held by Terraform`.
- `waf_all` shows the Pro table above. The `block_xmlrpc` rule is gone and the xmlrpc flood limit is there.

If `up.sh` exits 2 here, copy the whole message into the Results section. It is a result.

## Step 2: down, then a clean-room Pro apply

`down.sh` runs a Terraform destroy on the whole shared stack. The state holds SaaS zone resources, so `down.sh` refuses unless you name the zone (#1908). The confirm is `WFP_SAAS_DOWN` set to the zone id recorded in the Terraform state; `WFP_SAAS_ZONE_ID` is not (`deploy/wfp/down.sh:27-28`).

```sh
rc=0; SITES='' WFP_SAAS_DOWN=$ZONE_ID ./deploy/wfp/down.sh || rc=$?; echo "down.sh exit $rc"
waf_all
```

Expect `down.sh exit 0` and the last line `down: every name above is gone ...` (`deploy/wfp/down.sh:136`). `SITES=''` removes no site. Do not keep `SITES=none` from step 1 here: `down.sh` reads it as a site named `none`. With `SITES` unset, `down.sh` removes every site in the state too (`deploy/wfp/down.sh:20-23`). If you had sites there, you lose them. Run `./deploy/wfp/site list` first if unsure.

Read back before the next step:

- `waf_all` must show `rule count: 0` for all three phases. A zone has at most one entry-point ruleset per phase. A leftover one makes the next apply fail with HTTP 409 "ruleset already exists" (`deploy/wfp/terraform/shared/waf.tf:40-44`).
- The plan of the zone still says `pro`.
- Read that the route and the fallback origin are gone:

  ```sh
  cf_get "/zones/$ZONE_ID/workers/routes"
  cf_get "/zones/$ZONE_ID/custom_hostnames/fallback_origin"
  ```

Now the clean apply, from an empty state:

```sh
rc=0; ./deploy/wfp/up.sh || rc=$?; echo "up.sh exit $rc"
waf_all
cf_get "/zones/$ZONE_ID/workers/routes"
```

Expect the same as step 1, and the route `*/*` back. With a SaaS zone, `up.sh` applies in stages: the namespace and site map, the outbound Worker and the dispatcher, then the full apply (`deploy/wfp/up.sh:77-98`). The route waits for all three rulesets (`depends_on`, #1907), so a refused ruleset leaves no route (README, "Moving a zone from Pro to Free", the route paragraph).

## Step 3: downgrade to Free; up.sh must exit 2

This step is billed. Do it only on the approval described above.

1. Downgrade the zone to Free with the mechanism in #2048 (see "The plan change is a billed step").
2. Read the plan back until it says `free`. Use the command from step 0. If it still says `pro`, stop and report that. How fast a downgrade takes effect is not measured here. Do not guess.
3. Run `up.sh`:

   ```sh
   rc=0; ./deploy/wfp/up.sh || rc=$?; echo "up.sh exit $rc"
   waf_all
   ```

Expect `up.sh exit 2`. The cause is **not** an HTTP 400 from Cloudflare. `up.sh` reads the Free tier, the plan then holds a delete of the managed ruleset, and `up.sh` never deletes on the shared stack (`deploy/wfp/lib.sh:2239-2263`, `deploy/wfp/shared_plan.py:91-99`). The output is:

- `WAF plan tier: free` and the four lines that name what Free skips, changes and adds (`deploy/wfp/lib.sh:173-178`);
- `REFUSED: the shared stack plan holds a change that is not a plain create, update, read or no-op ...`, then the address of `cloudflare_ruleset.waf_managed[0]`;
- `Cause: the zone's plan tier went DOWN (it reads Free now) ...`.

The HTTP 400 is what Cloudflare answers to a direct apply of the managed ruleset on a Free zone (README, "The WAF rules by zone plan", measured 2026-12-08 on `8282944`). `up.sh` stops before it can ask.

Read back. The guard stopped before any write, so **nothing changed**: `waf_all` must show the same Pro set as at the end of step 2, with the managed ruleset still there. The Pro-only rules are not removed by this step. Compare the output with the step 2 output; the only line that may differ is the plan, `free`.

Also check that `up.sh` made no half change: `waf_read http_request_firewall_custom` must still show 2 rules, not 3.

## Step 4 (optional): a Free apply on a state that came from Pro

The README ("Moving a zone from Pro to Free") says what to do after a downgrade and marks it "Not measured live". Run it only if the lead asks. It proves that Free rules apply on this state.

1. Remove the managed ruleset on purpose. Use the same inputs as `up.sh` (`deploy/wfp/lib.sh:67,107,108,127`):

   ```sh
   cd deploy/wfp/terraform/shared
   TF_VAR_account_id=$ACCOUNT_ID TF_VAR_saas_zone_id=$ZONE_ID \
     TF_VAR_saas_fallback_hostname=$WFP_SAAS_FALLBACK TF_VAR_saas_zone_plan=free \
     terraform destroy -target 'cloudflare_ruleset.waf_managed[0]'
   cd ../../../..
   ```

   Terraform asks you to confirm. Type `yes` only after you have read the plan: it must list that one resource and nothing else.
2. Run `up.sh` again and read back:

   ```sh
   rc=0; ./deploy/wfp/up.sh || rc=$?; echo "up.sh exit $rc"
   waf_all
   ```

   Expect exit 0, `2 of 2 rulesets`, and the Free table above. The custom ruleset gets `block_xmlrpc`, and the rate-limit ruleset holds the one `block_wp_login_burst` rule. The values on Free were not applied live when the README was written, so this is also the first live read of them. If the API refuses the Free rate-limit values, that is a result; copy the error.

## After the proof

1. The zone must be on Free. Read `plan.legacy_id` back. It must say `free`. Do this before 2026-12-20.
2. Delete the short-lived plan token. Read back a 404 (the method of #2048).
3. Decide with the lead whether the stack stays. If it goes, run `SITES='' WFP_SAAS_DOWN=$ZONE_ID ./deploy/wfp/down.sh`. Whether the destroy of the managed ruleset works on a Free zone is not measured. If it fails, copy the error and do not buy another month to get around it.
4. Fill in the Results section. Add one row to [docs/results.md](../results.md) for each deploy, as [AGENTS.md](../../AGENTS.md) ("What measured means") says: Id, Plan, Date (UTC), Wrangler, Command, Result. A failed step is a result. Keep it.
5. Remove the work you made on the box: the shell variables are gone with the shell; `unset CLOUDFLARE_API_TOKEN`.

## Where the code and the README disagree

Found when this runbook was written (main `0a46c7e2`):

- The request for this runbook, and #2048 step 3, say a downgrade to Free makes `up.sh` exit 2 "because a Free zone answers HTTP 400". The code does not do that. It exits 2 from its own no-delete guard, before any call to the managed ruleset (see step 3). The README says the same as the code ("Moving a zone from Pro to Free"). So step 3 reads back an UNCHANGED Pro set. It does not read back "nothing Pro-only left".

## Results

Fill this in at the first real run. Do not fill it from memory or from this page.

| Field | Value |
| --- | --- |
| Run date (UTC) | |
| Repo commit | |
| Run by | |
| Zone and account (ids, first 8 characters) | |
| Plan before step 1 (`plan.legacy_id`) | |
| Step 1 exit code, last line of `up.sh` | |
| Step 1 read-back matches the Pro table | |
| Step 2 `down.sh` exit code; rulesets read back empty | |
| Step 2 clean `up.sh` exit code, last line; read-back matches | |
| Step 3 plan read back as `free` after (how long it took) | |
| Step 3 `up.sh` exit code (expect 2), `Cause:` line | |
| Step 3 read-back unchanged | |
| Step 4 (if run): exit code, read-back | |
| Zone back on Free (date, time UTC) | |
| `docs/results.md` row ids | |
| Anything the docs got wrong | |
