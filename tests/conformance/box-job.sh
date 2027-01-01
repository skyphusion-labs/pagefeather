#!/bin/bash
# hb1202 conformance at the sprint head (#1593), strummer-hb1202c. One Vultr box, no inbound, creds by one-shot handoff.
# Same harness and method as the #1558 rows (ev1130): vps-run.sh run, Browser Run, 1 worker, WfP b-dosql.
#   site $SITE_WP (default hb1202c): a CLEAN WordPress (the build installs its own empty database: no dump, no WooCommerce data, no store step), the wp suite and nothing else (pagefeather#3512)
#   site $SITE_WC (default hb1202d): conformance build, fresh store, wc
#   site $SITE_STORE (default <SITE_TAG>d): the sample store (big store), added only when an arm needs it: serial, cache, or latency (the latency arm ALWAYS measures it, never a compatibility site: pagefeather#3555). Its failures are STORE failures: they never touch the wp row (exit 26)
#   site $SITE_WCAPI (default hb1202e): conformance build (wc suite), fresh store, wc-api; its own site, so no store reset (#1676)
# /root/creds.env: CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, and BROWSER_RUN_TOKEN (optional: absent, the job uses CLOUDFLARE_API_TOKEN for Browser Run,
# which is how the mr1214 broker runs it; that token then needs Browser Run Write). The broker also writes its box names (NAMESPACE, WFP_OUTBOUND,
# WFP_SITEMAP_TITLE, WFP_PROBE, WFP_STATE_BUCKET): when present they are the stack names, and a job input that differs is refused (broker_names).
# Outputs in /root/out, redacted.
# The token is per-run, short-lived and holds only the grants the job needs (#1327); it is deleted at teardown. The R2 key
# derived from it has the token's R2 grant, no less (with WFP_STATE=r2 that reaches the shared state bucket), and every
# package this script installs runs as root with the token in its environment (RV-1629 N2, N3): a throwaway box only.
#
# What leaves the box (RV-1629 B1, B2, RV-1629b B1, B2; TM-WC1202 T14). The script logs to /root/job.raw and writes every
# step file to /root/stage, both OUTSIDE /root/out, and nothing reaches /root/box.log. /root/out stays EMPTY until the end,
# so a job that dies any way (SIGKILL, a SIGTERM inside finalize) ships nothing. An EXIT trap (it runs on every exit, a stop
# included) then: reads every sensitive terraform output of each added site (before it removes the site, whatever step
# failed), removes all three sites, copies the raw log into the stage, masks every known secret VALUE (redact.py --values-file;
# raw, URL, JSON, and base64 at 3 alignments), deletes every file that is not an allowlisted regular text file (--enforce),
# runs scan.py check (a positive control first, then the scan), tars, extracts the tar and scans the extracted copy again.
# /root/out is filled ONLY from that extracted copy (new inodes), then the stage is emptied: a process that still holds a
# step log open writes to an inode that is no longer in /root/out (RV-1629c B2). Any failure deletes the stage, leaves one
# STOP.txt in /root/out, and exits 20 or more. A site that was added (or that an arm read from) must give all 5 sensitive
# outputs: fewer is a STOP, "not readable" is not "not there" (RV-1629c B1). That needs tests/conformance/scan.py at PF_SHA.
# SUMMARY (#4176): for each report-<arm>.json of the stage the EXIT trap writes summary-<arm>.json (summary_box.py: the closed fields of each
# failure, no trace and no report body), before redact.py. A failure of that step writes the word summary-failed to finalize.log (not to job.log or the log stream: COLLECT shows their last line) and changes nothing else.
# Test hooks: BOX_ROOT, BOX_OUT, BOX_FINALIZE_ONLY=1 with BOX_TEST_BODY=<file> (sourced as the job body),
# BOX_TEST_PAUSE=1 (finalize stops after the trap is cleared) and BOX_TEST_AFTERSCAN=<script> (run with the stage dir
# between the scan and the tar); tests/conformance/box-job-test.sh uses them.
# TIERS (#1680, TM-BL1203, BL1203-RULINGS D1). Set at the top of the job script text (never a secret):
#   SITE_KIND=b-dosql (default; WfP, PF_TIER=WfP) | a (WfP kind a, MySQL through Hyperdrive, PF_TIER=Hyperdrive)
#            | approach-a (deploy/deploy.sh VARIANT=a, a standalone Worker, PF_TIER=Hyperdrive; BL1681-ANSWER)
#            | paid-dosql (deploy/deploy.sh VARIANT=b-dosql, a standalone Worker with the built-in Durable Object SQLite on Workers
#              Paid, PF_TIER="Paid DO", no MySQL; mr1214 lane P b-dosql, a different tier from WfP b-dosql). State in R2 like approach-a;
#              the store site loads the sample store itself (load-sample-store.sh SITE_SOURCE=deploy); WP_STORE=preloaded is refused (no MySQL)
#   ARMS=import (mr1214, pagefeather#2511; tier a only, and the only arm of its job): the WfP kind a `site import` route of deploy/wfp/README.md
#   steps 1 to 4 on ONE plain kind a site (SITE_WP, made without IMPORT_*). The source is the sample store dump and the wp-content of
#   prepare-content.sh (a source of this job's own, not a stock site). Steps: dry run of the import (rc recorded), `site update` with IMPORT_* and
#   REPLACE_INPUTS=1 (the #2511 step: rc 0 and no "NOT recorded" line), `site import` with A_LOAD_VIA=mysql, the Store API product count and the
#   home page, then a plain `site update` (accepted only when the inputs were recorded). The verdict lines are in import-result.txt.
#   ARMS="wp wc wc-api" (default): the arms to run. approach-a refuses serial, cache and latency unless WP_STORE=preloaded (no loader is wired for it here);
#   kind a loads the sample store itself through the mysql client (#1478 is fixed), unless WP_STORE=preloaded.
# The MySQL tiers need these creds.env keys (the LEAD makes every PlanetScale database and login before the box; the admin login never
# leaves the laptop). Per arm tag T in WP, WC, WCAPI: MYSQL_DATABASE_T (must be <SITE_TAG><x>), MYSQL_USER_T (the generated PlanetScale
# login) and MYSQL_PASSWORD_T; and MYSQL_HOST (<region>.connect.psdb.cloud), PLACEMENT (e.g. aws:us-east-1), optional MYSQL_PORT. Every site
# name must carry SITE_TAG; none may carry pc1202. A password is read by mysql_pw into ONE deploy subshell, never the job env (MUST 7).
#   WP_STORE=preloaded (a and approach-a; refused on b-dosql): the lead loaded the sample store into the STORE site database BEFORE the box;
#   the store arms run on it with no loader, and conditions.txt says "store preloaded by the lead". After the add, the job
#   sets the site's own admin password through /_admin-password (the install read "already", so the dump's password is still there)
#   and reads the Store API product count back (SAMPLE_STORE_PRODUCTS); a failure of either is a job failure and the arm does not run.
#   Unset (the default) refuses the store arms on approach-a and loads the store on kind a.
# mr1214 UPGRADE ROW (#2547 for #2548), ARMS="upgrade" alone, any SITE_KIND (b-dosql, a, approach-a): one site ($SITE_WP). A second clone at
#   UPGRADE_FROM_SHA (default: the newest stable v* tag below PF_SHA, read in the clone, pagefeather#3165; or 40 hex named by the job, never PF_SHA) builds the site with the same inputs as any arm (the wc content, so WooCommerce is
#   in), tests/conformance/upgrade-check.py seed adds content and reads back counts, db_version and the pages, then PF_SHA is deployed OVER the site
#   (approach-a: the same deploy.sh run on the same state; a, b-dosql: deploy/wfp/site update), then upgrade-check.py check loads wp-admin (the DB upgrade),
#   reads the same things back and compares them (db_version == UPGRADE_DB_VERSION, default the wp_db_version of the WordPress PF_SHA builds, from tests/conformance/wp-db-versions.txt; the same WordPress as the old release: it must stay equal, else it must move to it; counts equal; front and product page 200). Needs
#   no WP_STORE (a fresh store). The arm time bound is 3600 s (seed and check 1800 s each) in the token budget. Evidence: upgrade-before.json, upgrade-after.json,
#   upgrade-seed.log, upgrade-check.log. It runs no suite and no other arm.
# RECORDING (#4715; on, the default, or off; any tier; set at the top of the job script text, never a job input of a round): off means the suite arms
#   make no trace, no screenshot and no video. Each arm states the setting in conditions.txt ("arm <a> ... recording=<word>") and in its
#   report-<arm>.json (config.metadata.pfRecording). Anything else is refused in the preflight.
# pq1210 (#2101 for #2100, #2083), approach-a only, both set at the top of the job script text (never a secret):
#   DB_CLOCK_TICK (the DB wait timing mode, #2112: per-statement wait, histogram and in-flight counts; unset, on, off; anything else is refused in the preflight, before any API call): exported into the environment of
#   deploy/deploy.sh for every site this job adds, recorded in conditions.txt. The deploy-side gate that reads it is #2099.
#   ARMS may name serial (needs WP_STORE=preloaded): on the store site, after the preloaded store is ready (the store arms run LAST, after every suite arm, so a store failure never stands in front of a suite row), tests/conformance/serial-flow.py
#   runs SERIAL_ROUNDS rounds (default 10, 1..50) of the wp suite's slow flows (on the store site), one request at a time, 300 ms before each. Its CSV ships as
#   serial.csv.txt (the output allowlist takes .log, .json and .txt only; serial-flow.py writes no nonce, cookie, body, password or query).
#   The job log and conditions.txt carry the UTC window of the serial arm and of the wp arm (Workers Logs are joined by these).
# ab1210 (#2154, #2152), approach-a only, set at the top of the job script text (never a secret). Each is validated in the preflight before any API call
# (exit 19, STOP.txt names the input and never its value), exported only into the deploy environment of each site this job adds, and recorded in conditions.txt:
#   OBJECT_CACHE_L2 (unset, 0 or 1; the object cache KV L2, a deploy input since #1078). OBJECT_CACHE_SEQLOCK was removed (skyphusion-labs/pagefeather#2307):
#   unset or 0 is accepted, any other value is refused in the preflight.
#   BOOT_SQL_PREFETCH (unset, on or off; the #2158/#2201 boot prefetch flag; runtime/boot-prefetch.mjs bootPrefetchOn treats exactly "on" as on, so 1 is refused here, never a silent no-op):
#   deploy/ reads it once #2246 lands; until then it is exported but has no effect on the site. Approach-a only, same as the two above.
#   PLACEMENT stays a creds.env key (the database region for the Worker [placement]); on approach-a the preflight now holds it to the rule of deploy/render-conf.sh
#   placement_check (host, smart, or <aws|gcp|azure>:<region>), so smart is accepted and a value deploy would refuse is refused before the paid box. conditions.txt records it.
#   ARMS may name cache (approach-a, WP_STORE=preloaded, MYSQL_PROVIDER=azure: the versions cache is the cross-request signal, and PlanetScale has no triggers): on the store site, after the serial arm, runtime/tests/cache_check.py
#   runs its approach A part alone (CACHE_CHECK_ONLY_A=1, assertions A1 to A11 of cache_check_a.py, #2157) with STRICT_SKIPS=1 and CACHE_ARM_L2=on or off as OBJECT_CACHE_L2 says
#   (the label is the deployed setting, never a separate claim). Its log ships as cache-check.log.txt. tests/conformance/oc-evidence.py then keeps ONE x-oc-stats header of a
#   draft save and the GET /_ocversions answer in oc-evidence.json. The A11 red run (the bump off) needs a deploy switch that does not exist yet: this job does not make one.
#   SPIKE_TOKEN reaches only those two commands and the location probe (where_probe_run, pagefeather#4939; on its stdin): the browser suite gets no token and PERF_HEADERS is not set (R22). Isolate ids for Workers Logs come from the perf lines.
# The creds.env KEY NAMES are an allowlist per tier (the preflight refuses any other key, RV-1685 m5): b-dosql has only
# CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID, BROWSER_RUN_TOKEN, the broker's box names and WFP_SAAS_ZONE_ID; the MySQL tiers add the MySQL keys above and HYPERDRIVE_SQL_MODE.
# A refused preflight ships its reason in /root/out/STOP.txt (names only, no value) and exits 19, with no clone and no API call.
# A MySQL site whose add failed or was refused stops the tier and is removed AT ONCE, not at finalize (RV-1685 m1, m4).
# Exit codes added: 24 (azure: no firewall rule for this box on the host, or the admin login was refused, before any API call), 19 the tier preflight refused (before any API call), 23 the stack guard refused (before any site is added), 22 a step failed or an arm has no report or no
# expected total (the box then marks FAILED; whatever was measured still ships, redacted).
# Exit 27 (#5200): a secret that the job knows holds a character outside A-Za-z0-9_.- (checked when it arrives, `scan.py vet`; the gather checks again at the end).
# Exit 26: the STORE site arms failed (load, db update, serial, cache, output files) while every suite arm passed: its own code, the wp and wc verdicts are not affected (pagefeather#3512).
# Finalize removes Cloudflare parts only (sites, Hyperdrive configs, KV, state), and, with MYSQL_PROVIDER=azure, the databases and users THIS job made
# (below). It never drops a database or user that a lead made.
# MYSQL_PROVIDER=azure on a MySQL tier: THE BOX MAKES ITS OWN DATABASES AND USERS (mr1214, pagefeather#2548). The broker hands the box three keys only:
# AZ_MYSQL_HOST (one of the exact sprint servers, never a pf-mysql* host), AZ_MYSQL_ADMIN_USER and AZ_MYSQL_ADMIN_PASSWORD. The preflight checks them (and refuses any
# MYSQL_*, PLACEMENT or other Azure key in creds.env: the job derives those). After the clone, az_provision runs the product's own deploy/azure-mysql/site_db.py create,
# once per arm tag: database = the site name (<SITE_TAG><x>), a random user, a 40 character password made by python secrets, grants read back and judged. The
# credential file is mode 600 in a private directory; its values go into creds.env (MYSQL_HOST, PLACEMENT=azure:eastus2, MYSQL_DATABASE_T, MYSQL_USER_T,
# MYSQL_PASSWORD_T) and into the mask list, never into a log or argv. The admin password is read by az_make_db and az_drop_all into ONE subshell each, never the job env.
# WP_STORE=preloaded with azure: no lead can preload a database that does not exist yet, so the job loads the sample store itself into the fresh STORE site database
# (tests/fixtures/load-sample-store.sh, SITE_SOURCE=deploy on approach-a, the mysql client with the vendored CA) after the store site is added (the wp site is a clean WordPress and never gets it).
# Finalize (az_drop_all) runs site_db.py drop for each made database and user AFTER the sites are removed; a drop that does not read back gone is exit 21 and is named.
# TEST ACCOUNT ONLY (cf1209, pagefeather#2069). The job never reads deploy/wfp/reference.env (that file is the PRODUCTION account
# and its stack). The account is CLOUDFLARE_ACCOUNT_ID in creds.env: it must be a listed test account (TEST_ACCOUNT_PREFIXES) and
# never the production one (PROD_ACCOUNT); both are refused in the preflight, before any API call (exit 19). The WfP tiers (b-dosql, a)
# take the stack from job inputs, set at the top of the job script text: NAMESPACE (no default; wp-wfp is refused) and the names below
# (SITEMAP_TITLE, OUTBOUND_NAME, STATE_BUCKET_NAME, each with its production name refused; deploy/wfp reads them as WFP_SITEMAP_TITLE, WFP_OUTBOUND, WFP_STATE_BUCKET). Before any site is added the job reads
# the id of the site map the stack resolves to (terraform shared output) and refuses the production site map by id (PROD_SITEMAP_PREFIX),
# mr1214 #2548: a box the broker named (creds.env carries WFP_STATE_BUCKET) MAKES its own stack before the site map guard: the R2 state bucket <stem>-state
# (refused when it is the production bucket or not the name of this box; hardened by deploy/wfp/state-bucket.sh, check exit 0), and for a WfP tier the shared
# pieces by deploy/wfp/up.sh (SITES=none, no purge budget: pf-purge-budget is the lead's resident and must read present, or the job stops before any create). Exit 25
# when that fails. Finalize removes them AFTER the sites (down.sh scoped to the box, then the bucket emptied and deleted), each read back gone, or exit 21.
# exit 23. No SaaS zone is used: WFP_ZONE_ID, WFP_SUBDOMAIN, WFP_SAAS_* and WFP_CUSTOM_DOMAIN are unset (phase A, workers.dev).
# SITE_TAG (default bl1203; ^[a-z]{2}[0-9]{4}[a-z]?$ or the automated form ^cq[a-z0-9]{4}[pw]$, never pc1202) is the sprint tag: every site name and every MySQL database name carries it.
# MYSQL tiers (one database per site, made by the lead before the box). MYSQL_PROVIDER (az1212 #2309, a job input set at the top of the job
# script text, never a secret) is planetscale (default) or azure; anything else is refused in the preflight.
#   planetscale: MYSQL_HOST is a <region>.connect.psdb.cloud host, MYSQL_USER_T is the PlanetScale generated login (8 to 64 of A-Za-z0-9_);
#                the job sets HYPERDRIVE_PROVIDER=planetscale (the versions cache is off, no triggers).
#   azure:       MYSQL_HOST is a <server>.mysql.database.azure.com host. The lead makes one database per arm (<SITE_TAG><x>) and ONE
#                least-privilege MySQL user per database on the shared server (grants on that database only, TRIGGER included), 1 to 32 of
#                A-Za-z0-9_. (Superseded by mr1214: the broker hands the box only the admin triple AZ_MYSQL_*, and the job makes the databases and users itself.) TLS is
#                required (the mysql client checks it, VERIFY_IDENTITY). The job sets HYPERDRIVE_PROVIDER=azure (triggers exist, so the
#                versions cache stays ON); the preflight and conditions.txt print the provider. For WP_STORE=preloaded the lead loads the
#                store from the laptop (docs/engineering/sample-store-into-throwaway-mysql.md).
# MYSQL_DATABASE_T is <SITE_TAG><x>.
# Set EXPECT_DB_WP, EXPECT_DB_WC or EXPECT_DB_WCAPI to require an exact database
# name for that arm before the job contacts a site.
# Kind a loads the sample store itself with the mysql client (#1478 is fixed): the MYSQL_PASSWORD_STORE login needs DDL rights (a PlanetScale
# admin role password, short lived). WP_STORE=preloaded still skips the loader on kind a; approach-a has no loader here and needs it.
set -u
ulimit -c 0   # no core dump: the admin password of the server is in the memory of the processes of this job
export HOME=${BOX_HOME:-/root}   # BOX_HOME: the offline preflight (#2546) runs this script on a laptop
ROOT=${BOX_ROOT:-/root}; OUT=${BOX_OUT:-$ROOT/out}; RAW=$ROOT/job.raw; PFD=$ROOT/pf; C=tests/conformance; S=$PFD/$C
export SEED_WC_DIR=$ROOT/work-wc   # #4703: seed.py reads the WooCommerce test images from the checkout "vps-run.sh install wc" makes here
O=$ROOT/stage   # EVERY job file is written here, never to $OUT (RV-1629b B1); finalize moves files to $OUT only after the scans pass
mkdir -p "$OUT" "$O"; chmod 700 "$OUT" "$O"; : > "$RAW"; chmod 600 "$RAW"; touch "$ROOT/vals.extra"; chmod 600 "$ROOT/vals.extra"
exec >> "$RAW" 2>&1
SITE_TAG=${SITE_TAG:-bl1203}; NAMESPACE=${NAMESPACE:-}
SITEMAP_TITLE=${SITEMAP_TITLE:-}; OUTBOUND_NAME=${OUTBOUND_NAME:-}   # the stack names on the test account; none has a default that is production's
SITE_WP=${SITE_WP:-${SITE_TAG}a}; SITE_WC=${SITE_WC:-${SITE_TAG}b}; SITE_WCAPI=${SITE_WCAPI:-${SITE_TAG}c}
SITE_STORE=${SITE_STORE:-${SITE_TAG}d}   # pagefeather#3512: the sample-store site (serial, cache and latency); the wp site above is a CLEAN WordPress
MYSQL_PROVIDER=${MYSQL_PROVIDER:-planetscale}   # az1212 #2309: planetscale (default) or azure; a job input, never a secret
SITE_KIND=${SITE_KIND:-b-dosql}; ARMS=${ARMS:-wp wc wc-api}; WP_STORE=${WP_STORE:-}; TIER_BAD=""
OBJECT_CACHE_SEQLOCK=${OBJECT_CACHE_SEQLOCK:-}; OBJECT_CACHE_L2=${OBJECT_CACHE_L2:-}; CACHE_WIN_START=""; CACHE_WIN_END=""; IMPORT_WIN_START=""; IMPORT_WIN_END=""   # ab1210 #2154
BOOT_SQL_PREFETCH=${BOOT_SQL_PREFETCH:-}   # bq1211 #2201 item 3, #2246
MODE=${MODE:-round}   # #3376: canary or round, a job input (round/plan.py); a canary ends at its first defect (canary_gate), a round runs every arm
ARM_SECS=${ARM_SECS:-36000}   # rc1212 #2232: the time limit of each suite arm (wp, wc, wc-api), a job input; 1800 to 36000 s, so the token budget below can fit a 24 h token
UPGRADE_FROM_SHA=${UPGRADE_FROM_SHA:-}; UPGRADE_DB_VERSION=${UPGRADE_DB_VERSION:-}; UPGRADE_FROM_TAG=""; UPGRADE_DB_MODE=""; PFD_OLD=$ROOT/pf-old; UPG_WIN_START=""; UPG_WIN_END=""   # mr1214 #2547
RECORDING=${RECORDING:-on}; DB_CLOCK_TICK=${DB_CLOCK_TICK:-}; SERIAL_ROUNDS=${SERIAL_ROUNDS:-10}; SERIAL_WIN_START=""; SERIAL_WIN_END=""; WP_WIN_START=""; WP_WIN_END=""   # pq1210 #2101
FINAL_SECS=600   # #5097: the limit of redact.py and of each of the two scans in the EXIT trap; a constant. A step that passes it stops the release
REPEAT_SECS=3600; REPEAT_EVIDENCE_SECS=900; REPEAT_PREPARE_SECS=300; REPEAT_KILL_S=600; REPEAT_PARSE_SECS=80; REPEAT_RUNS=5; REPEAT_REFUSED_RC=90   # #4732: the time caps, the repeat count and the exit of a repeat run whose prepare refused (no Playwright exit) of repeat_step; constants, never a job input (round/kinds.py REPEAT_ARM_S)
REPEATED=""   # #4807: the arms THIS job repeated (repeat_step adds each one), so a value the job inherited counts for nothing
SUMMARY_SECS=30   # #4176: the limit of the summary of one arm, in the EXIT trap, after every suite; a constant, never a job input
FORBID_TAG=pc1202; STATE_BUCKET_IN=${STATE_BUCKET_NAME:-}; STATE_BUCKET_NAME=${STATE_BUCKET_NAME:-wp-on-cf-tfstate}   # STATE_BUCKET_IN: the job input as given, before the default (broker_names compares it)   # TM-BL1203 MUST 3: names carry the sprint tag, never pc1202
TAG_RE='^([a-z]{2}[0-9]{4}[a-z]?|cq[a-z0-9]{4}[pw])$'   # the mr1214 form, and the automated round form cq + 4 letters or digits + the lane p or w (#2761); nothing wider
PROD_ACCOUNT=fabcb25d9c7eb087110ec474a03e50d2; PROD_SITEMAP_PREFIX=6b50a17e; TEST_ACCOUNT_PREFIXES="32ce15b8 b7fc7545"   # pagefeather#2069
PROD_NAMES="wp-wfp wp-wfp-sites wp-wfp-outbound wp-dispatch"; PROD_STATE_BUCKET=wp-on-cf-tfstate   # the production stack; np1209 deletes these by name on the paid test account too
DB_RE="^${SITE_TAG}[a-z0-9_]{1,40}\$"; USER_RE='^[A-Za-z0-9_]{8,64}$'; HOST_RE='^([a-z0-9-]+\.)+connect\.psdb\.cloud$';
# az1212 #2309: the Azure rules (MYSQL_PROVIDER=azure). The job makes each database and user itself (az_make_db). Only the broker's admin triple rides to the box (creds.env, never the job env or argv).
AZ_HOST_RE='^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]\.mysql\.database\.azure\.com$'
AZ_WAIT_S=${AZ_WAIT_S:-600}; AZ_WAIT_STEP_S=${AZ_WAIT_STEP_S:-10}; AZ_WAIT_TICK_S=${AZ_WAIT_TICK_S:-60}; AZ_WAIT_WHY=""   # a job input (never a secret): the wait for the firewall rule of this box (az_wait_host); the step and tick are test seams
AZ_PLACEMENT=azure:eastus2; AZ_ADMIN_USER_RE='^[A-Za-z][A-Za-z0-9_]{1,31}$'; AZ_PW_MIN=40   # the sprint servers are in eastus2 (deploy/azure-mysql/mr1214*.tfvars, #4039); the broker holds the admin password to AZ_PW_MIN letters and digits
 PLACEMENT_RE='^(host|smart|(aws|gcp|azure):[a-z0-9-]{2,40})$'; SITE_RE='^[a-z0-9]{3,24}$'; STACK_RE='^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$'
case $SITE_KIND in   # PF_TIER_VAL: the tier name vps-run.sh and the exclude lists read (BL1681-ANSWER); SITE_SENSITIVE: the sensitive terraform outputs finalize must read (F7)
  b-dosql)    PF_TIER_VAL=WfP;        SITE_SENSITIVE="admin_password spike_token snapshot_token invoice_token wp_salt" ;;
  a)          PF_TIER_VAL=Hyperdrive; SITE_SENSITIVE="admin_password spike_token snapshot_token invoice_token wp_salt" ;;
  approach-a) PF_TIER_VAL=Hyperdrive; SITE_SENSITIVE="admin_password spike_token invoice_token wp_salt" ;;
  paid-dosql) PF_TIER_VAL="Paid DO";  SITE_SENSITIVE="admin_password spike_token invoice_token wp_salt" ;;
  *)          PF_TIER_VAL=WfP;        SITE_SENSITIVE="admin_password spike_token snapshot_token invoice_token wp_salt"; TIER_BAD=1 ;;
esac
NSENS=$(set -- $SITE_SENSITIVE; echo $#)
standalone() { case $SITE_KIND in approach-a|paid-dosql) return 0;; esac; return 1; }   # a Worker made by deploy/deploy.sh, state in deploy/terraform (R2); no WfP stack
mysql_tier() { case $SITE_KIND in b-dosql|paid-dosql) return 1;; esac; return 0; }   # every tier but the two b-dosql ones has a MySQL database per site (an unknown tier is refused by TIER_BAD, after the MySQL rules)
STACK_SITEMAP=""
export SITE_KIND STATE_BUCKET_NAME
SAMPLE_STATUS="not run (the wp site was not added)"; ADDED=""; ADDOK=""; PRESEED_RAN=""; CREDS_LOADED=""   # ADDOK: sites whose add exited 0 or that an arm read from (they must give 5 values); sites this run started to add (the trap removes each); the site a preseed ran on
SPOOL=$ROOT/stream.spool; ( umask 077; : >> "$SPOOL"; : >> "$ROOT/stream.err" ) 2>/dev/null; BOXLOG_PID=""   # pf#3324: the log stream; the spool and its error file are mode 600 from the first line
log() { local l; l="$(date -u +%FT%TZ) $*"; echo "$l"; printf '%s\n' "$l" >> "$SPOOL" 2>/dev/null; return 0; }   # the spool holds log lines only; raw step output NEVER goes to it (boxlog_ship.py filters it before any POST)
addval() { printf '%s\n' "$1" >> "$ROOT/vals.extra"; }   # a secret value learned mid-run, masked by value at the end
vet_fail() { grep '^scan: STOP' "$ROOT/vet.out" > "$ROOT/vet.stop"; log "$(grep '^scan: STOP' "$ROOT/vet.out" | tr '\n' ' ')"; log "job FAILED: the value check stopped the job (exit 27)"; exit 27; }   # #5200: names only, never a value
vet_stop() { python3 -I "$S/scan.py" vet "$@" > "$ROOT/vet.out" 2>&1 || vet_fail; }   # #5200: a value the mask does not cover ends the job before more is built; the arguments of scan.py vet
where_lines() {  # pagefeather#4939: the probe lines of where.txt for conditions.txt. Suite code can write the file or make it a link: only a plain file, and only lines of the probe's exact shape
  [ ! -L "$ROOT/where.txt" ] && [ -f "$ROOT/where.txt" ] || return 0
  LC_ALL=C grep -m 100 -E '^where probe (before|after) (-|[A-Z]{3}) (-|(local|remote)-[A-Z]{3}) (-|[1-9][0-9]{0,4}) (-|0|[1-9][0-9]{0,5})$' "$ROOT/where.txt" | sed 's/^/  /'
  return 0
}
regname() { grep -qx "$2" "$ROOT/reg.$1" 2>/dev/null || echo "$2" >> "$ROOT/reg.$1"; }   # regname <site> <output name>: a name only, never a value
regcount() { sort -u "$ROOT/reg.$1" 2>/dev/null | grep -c . || true; }   # distinct outputs of <site> registered so far
# RV-1629c start: a stale stage or out from an earlier run on this root is emptied before anything is written (a value the new run does not know would ship)
start_clean() { find "$O" "$OUT" -mindepth 1 -delete 2>/dev/null; rm -f "$ROOT"/reg.* "$ROOT/vals.extra" "$ROOT/vet.stop" "$ROOT/jobfail.txt" "$ROOT/storefail.txt" "$ROOT/arm-tier.txt" "$ROOT/where.txt" "$ROOT/resources.txt" "$ROOT/tier.stop" "$ROOT/stream.stop" "$ROOT/stream.stats"; touch "$ROOT/vals.extra"; chmod 600 "$ROOT/vals.extra"; : > "$SPOOL"; : > "$ROOT/stream.err"; }

acct_check() {  # acct_check <id>: the ONE account check (RV-2072 B1), used by the preflight on the creds.env value AND by stack_env on the value it exports. Prints the refusal, never more than 8 characters of the id
  local a=$1 n ok=""
  [[ $a =~ ^[0-9a-f]{32}$ ]] || { echo "CLOUDFLARE_ACCOUNT_ID is missing or not an account id (32 lower-case hex characters)"; return 1; }
  [ "$a" != "$PROD_ACCOUNT" ] || { echo "CLOUDFLARE_ACCOUNT_ID is the PRODUCTION account (fabcb25d...): the job runs on a test account only: refused"; return 1; }
  for n in $TEST_ACCOUNT_PREFIXES; do case $a in "$n"*) ok=1;; esac; done
  [ -n "$ok" ] || { echo "CLOUDFLARE_ACCOUNT_ID (${a:0:8}...) is not a listed test account ($TEST_ACCOUNT_PREFIXES): refused"; return 1; }
}
stack_env() {  # the WfP stack of THIS job, from creds.env and the job inputs; NEVER deploy/wfp/reference.env (the production account). Run in every subshell that calls deploy/wfp
  local a=${CLOUDFLARE_ACCOUNT_ID:-$(cred CLOUDFLARE_ACCOUNT_ID)}
  local m; m=$(acct_check "$a") || { echo "stack_env: $m"; return 64; }   # the value that is EXPORTED is the value that is checked
  # #2067: the ONE harness guard (tests/prod-guard.sh), after the clone, in every subshell that runs this function. The early check above
  # (before the clone exists) keeps its own copy of the production ids; tests/prod-guard-test.sh pins that the two agree.
  # shellcheck source=../prod-guard.sh
  { . "$PFD/tests/prod-guard.sh" && pg_check_account "$a"; } || { echo "stack_env: the shared harness guard refused the account (or is not in the clone)"; return 64; }
  ACCOUNT_ID=$a; CLOUDFLARE_ACCOUNT_ID=$a; WFP_STATE=r2
  export ACCOUNT_ID CLOUDFLARE_ACCOUNT_ID WFP_STATE
  unset WFP_ZONE_ID WFP_SUBDOMAIN WFP_SAAS_ZONE_ID WFP_SAAS_FALLBACK WFP_CUSTOM_DOMAIN   # no SaaS zone, no custom domain: phase A, workers.dev
  if [ -n "${NAMESPACE:-}" ]; then export NAMESPACE; fi
  if [ -n "${OUTBOUND_NAME:-}" ]; then WFP_OUTBOUND=$OUTBOUND_NAME; export WFP_OUTBOUND; fi
  if [ -n "${SITEMAP_TITLE:-}" ]; then WFP_SITEMAP_TITLE=$SITEMAP_TITLE; export WFP_SITEMAP_TITLE; fi
  if [ -n "${STATE_BUCKET_NAME:-}" ]; then WFP_STATE_BUCKET=$STATE_BUCKET_NAME; export WFP_STATE_BUCKET; fi
  return 0
}
sitemap_guard() {  # reads (a read, not a write) the id of the site map the stack resolves to and refuses the production one BY ID, not by name; 0 only when an id was read and it is not production's
  local id
  id=$( ( stack_env && cd "$PFD" && . deploy/wfp/lib.sh && tfr shared init -input=false >/dev/null && tfr shared output -raw kv_namespace_id ) 2>/dev/null ) || id=""
  [[ $id =~ ^[0-9a-f]{32}$ ]] || { log "stack guard: the site map id of the stack could not be read (no shared pieces on this account, or the state is unreadable): REFUSED"; return 1; }
  case $id in "$PROD_SITEMAP_PREFIX"*) log "stack guard: the site map of this stack is the PRODUCTION one (id ${id:0:8}...): REFUSED"; return 1;; esac
  # shellcheck source=../prod-guard.sh
  { . "$PFD/tests/prod-guard.sh" && pg_check_sitemap "$id"; } || { log "stack guard: the shared harness guard refused the site map id: REFUSED"; return 1; }   # #2067
  STACK_SITEMAP=$id; log "stack guard: site map id ${id:0:8}... is not the production one"
}
tmo() { timeout "$@"; }   # one place for the time limits; the box is Ubuntu (coreutils timeout)
tf_out() {  # tf_out <site> <output>: approach A keeps its state in deploy/terraform (deploy.sh), the other tiers in deploy/wfp/terraform/site
  if standalone; then
    ( cd "$PFD" && export NAME=$1 DEPLOY_STATE=r2 STATE_BUCKET=${STATE_BUCKET_NAME:-wp-on-cf-tfstate} STATE_ENDPOINT="https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com" && . deploy/tf-backend.sh && site_state deploy/terraform >/dev/null && cd deploy/terraform && terraform output -raw "$2" )
  else
    ( cd "$PFD" && . deploy/wfp/lib.sh && tfr site init -input=false >/dev/null && tfr site workspace select "$1" >/dev/null && SITE_TF_WORKSPACE=$1 tfr site output -raw "$2" )
  fi
}
cred() { grep -E "^(export )?$1=" "$ROOT/creds.env" 2>/dev/null | head -1 | cut -d= -f2- | sed "s/^['\"]//; s/['\"]\$//"; }
mysql_pw() { cred "MYSQL_PASSWORD_$1"; }
load_creds() {  # MUST 7: every creds.env line EXCEPT MYSQL_PASSWORD_* is loaded for the whole job; a password is read by mysql_pw into one deploy subshell only
  CREDS_LOADED=1   # set BEFORE the first read: finalize ships no log tail once this is set (the no-clone STOP, below)
  local f=$ROOT/creds.nopw; grep -vE '^(export )?(MYSQL_PASSWORD|AZ_MYSQL_ADMIN_PASSWORD|BOXLOG_)' "$ROOT/creds.env" > "$f"; chmod 600 "$f"
  set -a
  # shellcheck disable=SC1090
  . "$f"
  set +a; rm -f "$f"
}
mysql_env() {  # mysql_env <tag>: exports the site's MySQL settings, the password included, into the CALLING subshell only (MUST 7)
  local p
  MYSQL_HOST=$(cred MYSQL_HOST); MYSQL_DATABASE=$(cred "MYSQL_DATABASE_$1"); MYSQL_USER=$(cred "MYSQL_USER_$1"); MYSQL_PASSWORD=$(mysql_pw "$1"); PLACEMENT=$(cred PLACEMENT)
  export MYSQL_HOST MYSQL_DATABASE MYSQL_USER MYSQL_PASSWORD PLACEMENT
  p=$(cred MYSQL_PORT); [ -z "$p" ] || export MYSQL_PORT=$p
  # az1212 #2309: MYSQL_PROVIDER is planetscale (versions cache off) or azure (versions cache on); the preflight refuses any other value.
  # The provider is named (deploy/lib/provider.sh then derives the sql_mode and turns the
  # object-cache versions off, #1766). kind a site add does not derive it from the host, so the job sets it. creds.env may still name a sql_mode.
  export HYPERDRIVE_PROVIDER=${MYSQL_PROVIDER:-planetscale}
  p=$(cred HYPERDRIVE_SQL_MODE); [ -z "$p" ] || export HYPERDRIVE_SQL_MODE=$p
}
az_box() { [ "${MYSQL_PROVIDER:-planetscale}" = azure ] && mysql_tier; }   # the azure MySQL tiers: the job makes its own databases and users
az_db_name() { case $1 in WP) echo "$SITE_WP";; WC) echo "$SITE_WC";; WCAPI) echo "$SITE_WCAPI";; STORE) echo "$SITE_STORE";; esac; }   # the database of an arm tag is the site name (<SITE_TAG><x>)
az_admin_check() {  # prints one line per refusal of the AZ admin triple in creds.env; names only, never a value. Used by the preflight AND again where the triple is used
  local h u w r=0
  h=$(cred AZ_MYSQL_HOST); u=$(cred AZ_MYSQL_ADMIN_USER); w=$(cred AZ_MYSQL_ADMIN_PASSWORD)
  [[ $h =~ $AZ_HOST_RE ]] || { echo "AZ_MYSQL_HOST is missing or not an Azure MySQL host (<server>.mysql.database.azure.com): refused"; r=1; }
  case $(printf %s "$h" | tr "[:upper:]" "[:lower:]") in *pf-mysql*) echo "AZ_MYSQL_HOST names a pf-mysql server (the live reference database is never a conformance server): refused"; r=1;; esac
  [[ $u =~ $AZ_ADMIN_USER_RE ]] || { echo "AZ_MYSQL_ADMIN_USER is missing or not a plain login name: refused (its value is not printed)"; r=1; }
  { [[ $w =~ ^[A-Za-z0-9]+$ ]] && [ "${#w}" -ge "$AZ_PW_MIN" ]; } || { echo "AZ_MYSQL_ADMIN_PASSWORD is missing, shorter than $AZ_PW_MIN, or not letters and digits only: refused"; r=1; }
  return $r
}
az_admin_run() {  # az_admin_run <site_db.py args...>: ONE site_db.py call; the admin triple is exported in this subshell only, never the job env or argv
  az_admin_check || return 1   # the pf-mysql* deny and the shape rules at THIS point of use (create and drop); 1 = a refusal, nothing was run
  (
    AZ_MYSQL_HOST=$(cred AZ_MYSQL_HOST); AZ_MYSQL_ADMIN_USER=$(cred AZ_MYSQL_ADMIN_USER); AZ_MYSQL_ADMIN_PASSWORD=$(cred AZ_MYSQL_ADMIN_PASSWORD)
    export AZ_MYSQL_HOST AZ_MYSQL_ADMIN_USER AZ_MYSQL_ADMIN_PASSWORD
    exec python3 -I "$PFD/deploy/azure-mysql/site_db.py" "$@"
  )
}
az_ca_file() {  # the vendored Azure CA (the pinned PEM of deploy/azure-mysql, checked by site_db.py) as a file for the mysql client; no-op unless azure on a MySQL tier
  az_box || return 0
  python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import site_db; sys.stdout.write(site_db.vendored_ca_pem())' "$PFD/deploy/azure-mysql" > "$ROOT/azure-ca.pem" 2> "$O/az-ca.log" || { AZ_WAIT_WHY="the vendored Azure CA file could not be made"; return 1; }
}
az_probe() {  # one TLS login of the admin as the mysql client does it (VERIFY_IDENTITY, the vendored CA), read-only; the password in MYSQL_PWD of this subshell only. Prints the client's error line on failure (never a value)
  az_admin_check || return 97   # the first use of the admin password: the pf-mysql* deny here too; 97 is the refusal code (a client exit is never 97), az_wait_host tells it by the code, never by text
  (
    MYSQL_PWD=$(cred AZ_MYSQL_ADMIN_PASSWORD); export MYSQL_PWD
    printf 'SELECT @@GLOBAL.max_connections;\n' | timeout 30 mysql --batch --skip-column-names --connect-timeout=10 --ssl-mode=VERIFY_IDENTITY --ssl-ca="$ROOT/azure-ca.pem" -h "$(cred AZ_MYSQL_HOST)" -P 3306 -u "$(cred AZ_MYSQL_ADMIN_USER)" 2>&1
  )
}
az_wait_host() {  # the server admits only the Cloudflare ranges until the lead adds a rule for THIS box's IP (named for the box), which happens after the box exists: wait for the first login, bounded by AZ_WAIT_S (600), a progress line every AZ_WAIT_TICK_S; AZ_WAIT_WHY says why on non-zero
  local h t0 now last o prc
  az_box || return 0
  h=$(cred AZ_MYSQL_HOST); t0=$(date +%s); last=$t0
  while :; do
    o=$(az_probe); prc=$?
    if [ $prc = 0 ]; then log "azure host $h admits this box (a TLS login answered after $(( $(date +%s) - t0 )) s)"; return 0; fi
    if [ $prc = 97 ]; then AZ_WAIT_WHY="the admin triple of $h was refused before any login (see the preflight rules)"; return 1; fi
    case $o in *SSL*|*certificate*|*TLS*) AZ_WAIT_WHY="the TLS login to $h failed on the certificate or the TLS handshake, not on a firewall rule (the client said so; the vendored CA or the host name is wrong)"; return 1;; esac
    case $o in *"Access denied"*) AZ_WAIT_WHY="$h answered but refused the admin login (AZ_MYSQL_ADMIN_USER or AZ_MYSQL_ADMIN_PASSWORD is wrong)"; return 1;; esac
    now=$(date +%s)
    [ $((now - t0)) -lt "$AZ_WAIT_S" ] || { AZ_WAIT_WHY="no firewall rule for this box on $h: no TLS login answered in $AZ_WAIT_S s (the lead adds a rule named for the box after the box exists)"; return 1; }
    if [ $((now - last)) -ge "$AZ_WAIT_TICK_S" ]; then last=$now; log "waiting for the firewall rule of this box on $h: $((now - t0)) of $AZ_WAIT_S s"; fi
    sleep "$AZ_WAIT_STEP_S"
  done
}
az_make_db() {  # az_make_db <tag>: one database (the site name) and one random user for the arm, by the product's own site_db.py create; the keys are derived into creds.env. Non-zero = nothing usable
  local t=$1 d u jf rc
  d=$(az_db_name "$t"); jf=$ROOT/az/cred-$t.json
  u=${d}u$(python3 -I -c 'import secrets; print(secrets.token_hex(3))') || return 1   # the site name and a random tail: the user carries the box's own name (the ownership rule), 3 to 32 of a-z0-9 (a site name is 24 at most)
  mkdir -p "$ROOT/az" && chmod 700 "$ROOT/az" && rm -f "$jf" || return 1
  echo "azure-mysql-database $d user $u (made and dropped by this job, on the exact server of AZ_MYSQL_HOST)" >> "$ROOT/resources.txt"   # names only, BEFORE the create
  az_admin_run create --database "$d" --user "$u" --out "$jf" > "$O/az-db-$t.log" 2>&1; rc=$?
  log "az_db_${t}_exit:$rc"
  if [ $rc != 1 ] || grep -aq 'LEFT BEHIND' "$O/az-db-$t.log"; then echo "$d $u" >> "$ROOT/az-made.txt"; fi   # every exit but a clean refusal (1: nothing changed, create rolled back) leaves a row: a kill (137) or a timeout may have made the user; a row for nothing makes the drop fail its read back, which is exit 21 and a named line
  [ $rc = 0 ] || { rm -f "$jf"; return 1; }
  python3 -I - "$jf" "$ROOT/creds.env" "$ROOT/vals.extra" "$t" "$d" "$u" "$AZ_PLACEMENT" "$(cred AZ_MYSQL_HOST)" > "$O/az-derive-$t.log" 2>&1 <<'PY'
import json, os, re, sys
jf, creds, vals, t, d, u, placement, host = sys.argv[1:9]
try:
    c = json.load(open(jf))
    if c.get("host") != host or c.get("database") != d or c.get("user") != u:
        raise ValueError("credential file does not match the request")
    pw = c.get("password")
    if not isinstance(pw, str) or not re.fullmatch(r"[A-Za-z0-9]{32,64}", pw):
        raise ValueError("password shape")
    with open(vals, "a") as f:            # the mask list FIRST: a value is known to the scrubber before it is used anywhere
        f.write(pw + "\n")
    cur = open(creds).read()
    out = "" if cur.endswith("\n") or not cur else "\n"
    if not re.search(r"(?m)^MYSQL_HOST=", cur):
        out += "%s=%s\nPLACEMENT=%s\n" % ("MYSQL_" + "HOST", host, placement)   # the name is not written whole: the preflight reads job text for a literal of it (MUST 17)
    out += "MYSQL_DATABASE_%s=%s\nMYSQL_USER_%s=%s\nMYSQL_PASSWORD_%s=%s\n" % (t, d, t, u, t, pw)
    with open(creds, "a") as f:
        f.write(out)
    os.unlink(jf)
except Exception as e:                    # the type only: a message could hold a value
    print("derive failed: %s" % type(e).__name__)
    sys.exit(1)
print("derived MYSQL_DATABASE_%s, MYSQL_USER_%s, MYSQL_PASSWORD_%s from the credential file (no value printed)" % (t, t, t))
PY
  rc=$?; rm -f "$jf"
  log "az_derive_${t}_exit:$rc"
  [ $rc = 0 ]
}
az_sweep() {  # pagefeather#3457, before the first create: drop, on THIS server, every conformance database and user (exact shape, see site_db.py sweep) of a round tag that is not this box's own; read back gone. A refused drop is a named jobfail. A SITE_TAG that is not a round box (cq + 4 + p|w) sweeps nothing
  local rc line
  [[ ${SITE_TAG:-} =~ ^cq[a-z0-9]{4}[pw]$ ]] || return 0
  az_admin_run sweep --keep-tag "${SITE_TAG:0:6}" > "$O/az-sweep.log" 2>&1; rc=$?
  line=$(grep -a -m1 -E '^az sweep: dropped [0-9]+ db, [0-9]+ users from other rounds( tags=[a-z0-9,+]+)?$' "$O/az-sweep.log")
  log "az_sweep_exit:$rc"
  if [ $rc = 0 ] && [ -n "$line" ]; then log "$line"; return 0; fi
  jobfail "az sweep: dropping the other rounds databases did not read back gone (exit $rc)"
  return 1
}
az_room() {  # pagefeather#3457, after the sweep and before the creates: the server must have room for one default-cap user per arm tag (SUM(max_user_connections) against @@max_connections); a full server is a named jobfail
  local n rc line
  n=$(arm_tags | sort -u | wc -l | tr -d " ")
  az_admin_run room --creates "$n" > "$O/az-room.log" 2>&1; rc=$?
  line=$(grep -a -m1 -E '^(site_db: REFUSED: )?az room: [0-9]+/[0-9]+, need [0-9]+' "$O/az-room.log" | sed 's/^site_db: REFUSED: //')
  [ $rc = 0 ] && return 0
  case $line in "az room: "[0-9]*) jobfail "$line";; *) jobfail "az room: could not be measured (exit $rc)";; esac
  return 1
}
az_provision() {  # the azure tier: the vendored CA file, then one database and user per arm tag; non-zero = stop (what was made is dropped by finalize)
  local t
  az_box || return 0
  rm -f "$ROOT/az-made.txt"
  az_sweep || { : > "$ROOT/tier.stop"; return 1; }
  az_room || { : > "$ROOT/tier.stop"; return 1; }
  for t in $(arm_tags); do az_make_db "$t" || { jobfail "azure database for arm tag $t was not made"; : > "$ROOT/tier.stop"; return 1; }; done
}
az_drop_all() {  # finalize: site_db.py drop (DROP USER, DROP DATABASE, read back gone) for every database and user this job made; non-zero = something is LEFT BEHIND (fail closed: the caller says so and exits 21)
  local d u r bad=0
  [ -s "$ROOT/az-made.txt" ] || return 0
  while read -r d u; do
    [ -n "$d" ] && [ -n "$u" ] || continue
    r=0; az_admin_run drop --database "$d" --user "$u" > "$O/az-drop-$d.log" 2>&1 || r=$?
    log "az_drop_${d}_exit:$r"
    [ $r = 0 ] || { log "AZURE DATABASE $d AND USER $u STILL THERE: the drop did not read back gone (exit $r); drop them by hand with deploy/azure-mysql/site_db.py drop"; bad=1; }
  done < "$ROOT/az-made.txt"
  [ $bad = 0 ]
}
BOX_STEM_RE='^cq[a-z0-9]{4}[pw]-b[0-9]{2}$'   # the shape of a broker box stem, the grammar of parallel.OWNED_STEM_RE and round/kinds.STEM_RE (cq7k2mp-b01): the NAMESPACE of a broker-named box
cfx() {  # cfx <METHOD> <path under the account> [json body]: ONE Cloudflare API call (mr1214 #2548); prints the body, then the HTTP status alone on the last line (000 = no answer). The token goes to curl by a config pipe, never argv
  local m=$1 p=$2 d=${3:-}
  if [ -n "$d" ]; then curl -q -sS -m 60 -X "$m" -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") -H 'content-type: application/json' -d "$d" -w '\n%{http_code}' "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$p"
  else curl -q -sS -m 60 -X "$m" -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") -w '\n%{http_code}' "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$p"; fi
}
cfx_code() { cfx "$@" | tail -1; }
box_named() { [ -n "$(cred WFP_STATE_BUCKET)" ]; }   # the broker named this box's stack (parallel.box_env): the job makes it, and finalize removes it
box_owned_ok() {  # prints the refusal and returns 1 unless every name of this box is the one it owns (parallel.box_env of the stem), never the production bucket (#2548 MUST 4). S1 (ernst): all five names are required, none has a default
  local ns pr k want; ns=$(cred NAMESPACE)
  [ "$STATE_BUCKET_NAME" = "$PROD_STATE_BUCKET" ] && { echo "the state bucket is the production one ($PROD_STATE_BUCKET): refused"; return 1; }
  [[ $ns =~ $BOX_STEM_RE ]] || { echo "NAMESPACE in creds.env is not a box stem: refused (the job makes only a bucket named for its own box)"; return 1; }
  [ "$STATE_BUCKET_NAME" = "$ns-state" ] || { echo "the state bucket $STATE_BUCKET_NAME is not $ns-state, the name this box owns: refused"; return 1; }
  for pr in WFP_OUTBOUND:wp-wfp-$ns WFP_SITEMAP_TITLE:$ns WFP_PROBE:wp-wfp-probe-$ns WFP_STATE_BUCKET:$ns-state; do
    k=${pr%%:*}; want=${pr#*:}
    [ "$(cred "$k")" = "$want" ] || { echo "$k in creds.env is absent or is not $want, the name this box owns: refused (the broker gives all five names and none has a default)"; return 1; }
  done
}
box_budget_present() { ( stack_env && cd "$PFD" && . deploy/wfp/lib.sh && purge_budget_present ) 2>/dev/null; }   # yes, no or unknown (the product's own read)
box_bucket_make() {  # the R2 state bucket of this box: read first (404 expected: a bucket this job did not make is never touched), recorded BEFORE the create (MUST 14), created, hardened, and checked
  local b=$STATE_BUCKET_NAME c why rc
  why=$(box_owned_ok) || { log "state bucket: $why"; return 1; }
  c=$(cfx_code GET "r2/buckets/$b")
  [ "$c" = 404 ] || { log "state bucket $b: the read before the create answered HTTP $c, not 404 (it is there already, or could not be read): REFUSED; this job removes only what it made"; return 1; }
  echo "bucket $b" >> "$ROOT/box-stack.txt"; echo "r2-bucket $b (the state bucket of this box: made and removed by this job)" >> "$ROOT/resources.txt"
  c=$(cfx_code POST r2/buckets "{\"name\":\"$b\"}")
  [ "$c" = 200 ] || { log "state bucket $b: the create answered HTTP $c"; return 1; }
  ( stack_env && cd "$PFD" && deploy/wfp/state-bucket.sh harden ) > "$O/box-state-bucket.log" 2>&1
  ( stack_env && cd "$PFD" && deploy/wfp/state-bucket.sh check ) >> "$O/box-state-bucket.log" 2>&1; rc=$?
  [ $rc = 0 ] || { log "state bucket $b: state-bucket.sh check exit $rc (0 required)"; return 1; }
  log "state bucket $b made, hardened, check exit 0"
}
box_shared_make() {  # the WfP tiers: the shared pieces by the product's own up.sh, with no site and no purge budget (pf-purge-budget is the lead's resident, MUST 12)
  local rc
  printf 'shared %s\n' "$NAMESPACE" >> "$ROOT/box-stack.txt"
  { echo "dispatch-namespace $NAMESPACE"; echo "kv-namespace $SITEMAP_TITLE (the site map)"; echo "worker $OUTBOUND_NAME"; echo "worker $(cred WFP_PROBE)"; } >> "$ROOT/resources.txt"
  ( stack_env && cd "$PFD" && export SITES=none BUILD=0 CHECK=0 CACHE_PROBE=0 PURGE_BUDGET_RESIDENT=1 && tmo "${BOX_SHARED_TIMEOUT:-2400}" deploy/wfp/up.sh ) > "$O/box-shared-up.log" 2>&1; rc=$?
  [ $rc = 0 ] || { log "shared pieces: up.sh exit $rc"; return 1; }
  log "shared pieces made by up.sh (SITES=none, no purge budget)"
}
box_stack_make() {  # mr1214 #2548: BEFORE the site map guard and every site. A job the broker did not name makes nothing. Order: the resident check (before ANY create), the bucket, then the shared pieces
  box_named || return 0
  if ! standalone; then
    local p; p=$(box_budget_present) || p=""
    [ "$p" = yes ] || { log "pf-purge-budget does not read as present on this account (answer: ${p:-none}): REFUSED before any create. It is the lead's resident (deploy it before the baseline, #2548 MUST 12); a box never creates it"; return 1; }
  fi
  box_bucket_make || return 1
  ! standalone || return 0
  box_shared_make
}
box_gone() {  # box_gone <what> <path under the account>: 0 only when the API reads 404; anything else is NOT shown gone
  local c; c=$(cfx_code GET "$2")
  [ "$c" = 404 ] && { log "read-back: $1 is gone (HTTP 404)"; return 0; }
  log "read-back: $1 is NOT shown gone (HTTP $c): STILL THERE or could not be read"; return 1
}
box_kv_title_gone() {  # box_kv_title_gone <title>: 0 only when EVERY page of the KV namespace list reads 200 and none has this title; a list that cannot be read, or a title that is there, is NOT gone (B1)
  local t=$1 p=1 tp=1 out code res
  [ -n "$t" ] || { log "read-back: the site map title is empty: NOT shown gone"; return 1; }
  while [ "$p" -le "$tp" ]; do
    out=$(cfx GET "storage/kv/namespaces?per_page=100&page=$p"); code=${out##*$'\n'}
    [ "$code" = 200 ] || { log "read-back: KV namespace list page $p answered HTTP $code: the site map $t is NOT shown gone"; return 1; }
    res=$(B=${out%$'\n'*} python3 -I -c 'import json, os, sys
try: d = json.loads(os.environ["B"])
except ValueError: print("BAD"); sys.exit()
r = d.get("result") if isinstance(d, dict) else None
if not isinstance(r, list): print("BAD"); sys.exit()
if any(isinstance(e, dict) and e.get("title") == sys.argv[1] for e in r): print("FOUND"); sys.exit()
ri = d.get("result_info") or {}
print("NONE %d" % (ri.get("total_pages") or 1) if isinstance(ri.get("total_pages") or 1, int) else "BAD")' "$t") || res=BAD
    case $res in
      FOUND) log "read-back: the site map KV namespace $t is STILL THERE (found by title)"; return 1 ;;
      NONE\ *) tp=${res#NONE }; [ "$tp" -le 50 ] || { log "read-back: the KV list has $tp pages: NOT shown gone (could not measure)"; return 1; } ;;
      *) log "read-back: KV namespace list page $p is not readable JSON: the site map $t is NOT shown gone"; return 1 ;;
    esac
    p=$((p + 1))
  done
  log "read-back: no KV namespace titled $t (the list read 200 on all $tp page(s)): the site map is gone"
}
box_shared_down() {  # finalize, after the sites: the product's down.sh scoped to this box (no site, no cache probe, the purge budget KEPT), then each name read back gone
  local rc p bad=0 why pn; pn=$(cred WFP_PROBE)
  why=$(box_owned_ok) || { log "shared pieces of $NAMESPACE: not removed, $why"; return 1; }   # S1: no name is taken on trust, no default probe
  ( stack_env && cd "$PFD" && export SITES='' CACHE_PROBE=0 PURGE_BUDGET_RESIDENT=1 && tmo "${BOX_SHARED_TIMEOUT:-2400}" deploy/wfp/down.sh ) > "$O/box-shared-down.log" 2>&1; rc=$?
  log "box_shared_down_exit:$rc"
  box_gone "namespace $NAMESPACE" "workers/dispatch/namespaces/$NAMESPACE" || bad=1
  box_gone "outbound Worker $OUTBOUND_NAME" "workers/scripts/$OUTBOUND_NAME" || bad=1
  box_gone "probe Worker $pn" "workers/scripts/$pn" || bad=1
  if [ -n "${STACK_SITEMAP:-}" ]; then box_gone "site map ${STACK_SITEMAP:0:8}..." "storage/kv/namespaces/$STACK_SITEMAP" || bad=1
  else box_kv_title_gone "$SITEMAP_TITLE" || bad=1; fi   # B1: no id (up.sh failed before the guard read it): the list must read 200 and hold no namespace of that title
  p=$(box_budget_present) || p=""
  [ "$p" = yes ] || { log "pf-purge-budget no longer reads as present (answer: ${p:-none}): the lead's resident is GONE or unreadable after this box's remove"; bad=1; }
  [ $bad = 0 ] || log "SHARED PIECES OF $NAMESPACE NOT SHOWN GONE (see box-shared-down.log); remove them by hand with deploy/wfp/down.sh"
  [ $bad = 0 ]
}
box_bucket_drop() {  # empty the state bucket with a temporary credential for that bucket only (the product's r2_temp.py and r2-empty.sh), delete it, read it back gone
  local b=$1 cf rc=0 c why
  why=$(box_owned_ok) || { log "state bucket $b: not removed, $why"; return 1; }
  c=$(cfx_code GET "r2/buckets/$b")
  [ "$c" != 404 ] || { log "state bucket $b: not there, nothing to remove"; return 0; }
  cf=$(mktemp "$ROOT/r2cred.XXXXXX"); chmod 600 "$cf"
  ( stack_env && cd "$PFD" && python3 -I deploy/wfp/r2_temp.py mint "$b" 3600 "$cf" ) > "$O/box-bucket-empty.log" 2>&1 || { log "state bucket $b: no temporary credential, so it was not emptied"; rm -f "$cf"; return 1; }
  ( stack_env && cd "$PFD" && R2_CRED_FILE=$cf R2_CRED_REFRESH=$(printf 'python3 -I %q mint %q 3600 %q' "$PFD/deploy/wfp/r2_temp.py" "$b" "$cf") tmo 900 deploy/variants/r2-empty.sh "https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com" "$b" ) >> "$O/box-bucket-empty.log" 2>&1 || rc=$?
  rm -f "$cf" "$cf.flock" "$cf.minted"
  [ $rc = 0 ] || { log "state bucket $b: emptying failed (exit $rc)"; return 1; }
  c=$(cfx_code DELETE "r2/buckets/$b"); log "box_bucket_delete_${b}_http:$c"
  for _ in 1 2 3 4 5; do box_gone "state bucket $b" "r2/buckets/$b" && return 0; sleep "${BOX_GONE_WAIT_S:-3}"; done
  log "STATE BUCKET $b STILL THERE: the delete did not read back gone; delete it by hand"; return 1
}
box_stack_drop() {  # finalize: what box_stack_make recorded, removed in the reverse order, each read back gone; non-zero = something is LEFT BEHIND (the caller exits 21). A box that made nothing removes nothing
  local live=$1 bad=0 b ns
  [ -s "$ROOT/box-stack.txt" ] || return 0
  b=$(awk '$1=="bucket"{print $2}' "$ROOT/box-stack.txt"); ns=$(awk '$1=="shared"{print $2}' "$ROOT/box-stack.txt")
  [ -z "$live" ] || { log "BOX STACK KEPT: site(s)$live are still up and use it; nothing of the state bucket or the shared pieces was removed"; return 1; }
  if [ -n "$ns" ]; then box_shared_down || bad=1; fi
  if [ -n "$b" ]; then
    if [ $bad = 1 ]; then log "state bucket $b KEPT: the shared pieces are not gone and their state is in it"
    else box_bucket_drop "$b" || bad=1; fi
  fi
  [ $bad = 0 ]
}
store_needed() { want_arm serial || want_arm cache || want_arm latency; }   # pagefeather#3512: a job needs the sample-store site when an arm measures a real store; the wp suite never does
arm_tags() { local a; for a in $ARMS; do case $a in import|upgrade|wp) echo WP;; wc) echo WC;; wc-api) echo WCAPI;; serial) echo STORE;; cache) case " $ARMS " in *" serial "*) ;; *) echo STORE;; esac;; latency) case " $ARMS " in *" serial "*|*" cache "*) ;; *) echo STORE;; esac;; esac; done; }
mysql_need_tags() { local t; mysql_tier || return 0; for t in $(arm_tags); do { ! az_box || [ -n "$(mysql_pw "$t")" ]; } && echo "$t"; done; }   # azure: a password exists once az_make_db derived it
mysql_need_names() { local t out=""; for t in $(mysql_need_tags); do out="$out${out:+,}MYSQL_PASSWORD_$t"; done; ! az_box || out="$out${out:+,}AZ_MYSQL_ADMIN_PASSWORD"; echo "$out"; }
want_arm() { [ -z "$1" ] || case " $ARMS " in *" $1 "*) return 0;; *) return 1;; esac; }
jobfail() { if [ -n "${STORE_CTX:-}" ]; then echo "$*" >> "$ROOT/storefail.txt"; else echo "$*" >> "$ROOT/jobfail.txt"; fi; }   # pagefeather#3512: a store-site failure (STORE_CTX=1) is its own channel, storefail.txt; the wp suite verdict reads only jobfail.txt
# #3376 canary fail-fast. The box knows its mode by the MODE job input (round/plan.py writes it on every job; never by ARM_SECS, whose canary value moves). In a canary the first failed install, site add, summarize exit 3 or suite arm ends the job at once by the jobfail path (exit 22, JOB_FAILED); a round runs every arm as before.
# A suite arm cut by the time cap is no defect: the canary cuts every suite arm on purpose (round/classify.py arm_cut_only), so the cut items of an arm whose run logged the cap signature pass.
canary_mode() { [ "$MODE" = canary ]; }
canary_defect() {  # prints the first jobfail line that is a defect, not the cut of an arm the time cap stopped (its `arm <a>_run_exit:124 end` line is in the job log); 1 = none
  local l a
  [ -s "$ROOT/jobfail.txt" ] || return 1
  while IFS= read -r l; do
    case $l in "arm "*" summarize exit 3") echo "$l"; return 0;; esac   # a STOP of summarize (global setup, no test ran) is a defect also on a cut arm; the cut items match round/classify.py _CUT_ITEM
    a=$(printf '%s\n' "$l" | sed -nE 's/^arm (wp|wc|wc-api)(: test total [0-9]{1,7} is not the expected [0-9]{1,7} for tier [a-z-]{1,20}: not measured| run exit 124| summarize exit [1-9][0-9]{0,2}|: no report)$/\1/p')
    [ -n "$a" ] && grep -qxE "[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z arm ${a}_run_exit:124 end" "$RAW" 2>/dev/null && continue   # the whole log() line (ernst nit, #3391): the same text inside step output is no cut
    echo "$l"; return 0
  done < "$ROOT/jobfail.txt"
  return 1
}
canary_gate() {  # canary_gate: in a canary, the first defect ends the job here, by the jobfail path; the remaining arms (the latency arm too) do not run. A no-op in a round
  local d
  canary_mode || return 0
  d=$(canary_defect) || return 0
  log "canary fail-fast (pagefeather 3376): the first defect ends the job, the remaining arms do not run: $d"
  log "job FAILED: $(tr '\n' ';' < "$ROOT/jobfail.txt")"; exit 22
}
canary_install() {  # canary_install <suite> <rc> <arms that need it>: an install that failed is a jobfail line in a canary only, and only when ARMS names an arm that needs it (a round keeps today's log line and goes on)
  local a need=""
  for a in $3; do want_arm "$a" && need=1; done
  [ "$2" = 0 ] || [ -z "$need" ] || ! canary_mode || jobfail "install $1 exit $2"
  canary_gate
}
site_url() { case $SITE_KIND in approach-a|paid-dosql) echo "https://$1.$SUB.workers.dev";; *) echo "https://wp-$1.$SUB.workers.dev";; esac; }
# wp is 118 since the suite moved to WordPress 7.2 (#2498; 22 at the 7.1.5 pin): playwright test --list on wordpress-develop WP_DEVELOP_SHA, run through the config runner.py writes. Count it again whenever that pin moves (pins.env), here AND in tests/conformance/round/classify.py.
expected_total() {  # expected_total <arm> <kind>: the test total a README cell needs (MUST 11; BL1681-ANSWER, #5068: wc-api is 210 on the Hyperdrive tiers and stock, 239 on b-dosql)
  case $1 in wp) echo 118;; wc) echo 230;; wc-api) if [ "$2" = b-dosql ] || [ "$2" = paid-dosql ]; then echo 239; else echo 210; fi;; *) echo 0;; esac
}
report_total() { jq -r '.stats | (.expected + .unexpected + .skipped + .flaky)' "$1" 2>/dev/null || echo unreadable; }
total_ok() { [ "$(report_total "$2")" = "$(expected_total "$1" "$SITE_KIND")" ]; }
store_verdict() {  # the store arms' own output checks: a missing file is a STORE failure, never a wp failure (pagefeather#3512)
  local STORE_CTX=1
  ! want_arm serial || [ -s "$O/serial.csv.txt" ] || jobfail "arm serial: no serial.csv"
  ! want_arm cache || [ -s "$O/cache-check.log.txt" ] || jobfail "arm cache: no cache-check.log"
  ! want_arm cache || [ -s "$O/oc-evidence.json" ] || jobfail "arm cache: no oc-evidence.json"
}
job_verdict() {  # the last step of the job: a failed step, a requested arm with no report, or a wrong total makes the job FAIL (MUST 11, pc1202 M6)
  local a
  for a in $ARMS; do case $a in serial|cache|import|upgrade|latency) ;; *) [ -s "$O/report-$a.json" ] || jobfail "arm $a: no report";; esac; done   # latency is no verdict arm: its failure is its own state in latency.txt (TM-LT1218 MUST 22)
  ! want_arm import || [ -s "$O/import-result.txt" ] || jobfail "arm import: no import-result.txt"
  ! want_arm upgrade || [ -s "$O/upgrade-after.json" ] || jobfail "arm upgrade: no upgrade-after.json"
  store_verdict
  if [ -s "$ROOT/jobfail.txt" ]; then [ ! -s "$ROOT/storefail.txt" ] || log "store failures also: $(tr '\n' ';' < "$ROOT/storefail.txt")"; log "job FAILED: $(tr '\n' ';' < "$ROOT/jobfail.txt")"; exit 22; fi
  if [ -s "$ROOT/storefail.txt" ]; then log "job STORE FAILED (wp and wc rows stand): $(tr '\n' ';' < "$ROOT/storefail.txt")"; exit 26; fi
  log "job end"
}
resources_add() {  # resources_add <site> <tag>: names only, written BEFORE the first create of this site (MUST 14); finalize ships the file
  local s=$1 t=$2
  {
    echo "site $s ($SITE_KIND)"
    case $SITE_KIND in
      a) echo "hyperdrive-config wp-wfp-$s"; echo "kv-namespace wp-wfp-$s-oc" ;;
      approach-a) echo "worker $s"; echo "hyperdrive-config $s"; echo "kv-namespace $s-oc"; echo "r2-bucket $s-media"; echo "terraform-state env:/$s/deploy/$s/terraform.tfstate in $STATE_BUCKET_NAME" ;;
      paid-dosql) echo "worker $s"; echo "r2-bucket $s-media"; echo "terraform-state env:/$s/deploy/$s/terraform.tfstate in $STATE_BUCKET_NAME" ;;
    esac
    [ -z "$t" ] || ! mysql_tier || echo "mysql-database $(cred "MYSQL_DATABASE_$t") user $(cred "MYSQL_USER_$t") (a $([ "${MYSQL_PROVIDER:-planetscale}" = azure ] && echo Azure || echo PlanetScale) database made and dropped by $(az_box && echo "this job" || echo "the lead, never by this job"))"
  } >> "$ROOT/resources.txt"
}
deploy_site() {  # deploy_site <site> <tag>: the add itself, run INSIDE addsite's subshell; the MySQL password is exported in a nested subshell for this one command (MUST 7)
  local s=$1 t=$2
  case $SITE_KIND in
    a) ( mysql_env "$t"; export KIND=a; deploy/wfp/site add "$s" ) ;;
    approach-a) ( mysql_env "$t"; export NAME=$s VARIANT=a MYSQL=external DEPLOY_STATE=r2 STATE_BUCKET=$STATE_BUCKET_NAME STATE_ENDPOINT="https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com" BENCH=0 MEDIA=1; deploy/deploy.sh ) ;;   # MEDIA=1: the media bucket every other tier makes; destroy.sh empties it
    paid-dosql) ( export NAME=$s VARIANT=b-dosql DEPLOY_STATE=r2 STATE_BUCKET=$STATE_BUCKET_NAME STATE_ENDPOINT="https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com" BENCH=0 MEDIA=1; deploy/deploy.sh ) ;;   # no MySQL; WOO_ACTIVE=1 and the conformance inputs come from addsite
    *) deploy/wfp/site add "$s" ;;
  esac
}
grants_guard() {  # grants_guard <origin> <token> <database>: the grants guard (#1545) for a tier that site add does not guard; FAIL CLOSED (MUST 6, F4)
  local f code try=0 rc=1
  f=$(mktemp); chmod 600 "$f"
  # #2748: the one retry rule (pf_grants_retry), read from the release under test. If it cannot be read there is one try: fail closed.
  # shellcheck source=../../deploy/lib/grants-guard.sh
  declare -F pf_grants_retry >/dev/null || . "$PFD/deploy/lib/grants-guard.sh"
  while :; do
    try=$((try + 1))
    code=$(printf 'header = "x-spike-token: %s"\n' "$2" | curl -q -s -K - -m 90 -A pf-box-grants/1 -o "$f" -w '%{http_code}' "$1/_sqlimport?grants=1") || code=000
    pf_grants_retry "$code" "$try" "$f" || break
    sleep "${GRANTS_RETRY_S:-10}"
  done
  if [ "$code" != 200 ]; then
    log "grants guard: GET /_sqlimport?grants=1 answered HTTP $code after $try tries: the site is REFUSED (fail closed)"
  elif python3 -I "$PFD/deploy/wfp/grants_check.py" "$3" < "$f"; then
    rc=0; log "grants guard: the MySQL user reaches $3 only (read back through the site Hyperdrive binding)"
  else
    log "grants guard: the MySQL user is REFUSED (reasons above); nothing was seeded"
  fi
  rm -f "$f"
  return "$rc"
}
state_code() {  # state_code <site>: the HTTP status of a presigned HEAD of the site Terraform state object in the R2 state bucket (MUST 13); 000 = could not ask
  local u
  u=$(PFD="$PFD" SB="$STATE_BUCKET_NAME" python3 -I -c 'import os, sys; sys.path.insert(0, os.environ["PFD"] + "/tools/box"); import presign; n = sys.argv[1]; print(presign.presign("HEAD", "https://%s.r2.cloudflarestorage.com" % os.environ["CLOUDFLARE_ACCOUNT_ID"], os.environ["SB"], "env:/%s/deploy/%s/terraform.tfstate" % (n, n), os.environ["AWS_ACCESS_KEY_ID"], os.environ["AWS_SECRET_ACCESS_KEY"], 300))' "$1") || { echo 000; return 0; }
  curl -q -s -o /dev/null -I -m 60 -w '%{http_code}' -K <(printf 'url = "%s"\n' "$u") || echo 000
}
state_gone() {  # state_gone <site>: 0 only when the state object reads 404; any other answer is NOT shown gone (MUST 13)
  local c; c=$(state_code "$1")
  if [ "$c" = 404 ]; then echo "state read-back: env:/$1/deploy/$1/terraform.tfstate HTTP 404 (gone)"; return 0; fi
  echo "state read-back: env:/$1/deploy/$1/terraform.tfstate HTTP $c: NOT shown gone (still there, or could not measure)"; return 1
}
site_remove() {  # site_remove <site>: ONE exact site name, no glob and no prefix loop (MUST 3); non-zero when it is still up or its state is not read back gone
  local s=$1
  case $s in ""|*[!a-z0-9]*) echo "site_remove: refusing a name that is not a plain site name: [$s]"; return 64 ;; esac
  case $SITE_KIND in
    approach-a|paid-dosql)
      ( stack_env && cd "$PFD" && export NAME=$s DEPLOY_STATE=r2 STATE_BUCKET=$STATE_BUCKET_NAME STATE_ENDPOINT="https://$ACCOUNT_ID.r2.cloudflarestorage.com" && tmo "${BOX_REMOVE_TIMEOUT:-900}" deploy/destroy.sh ) || return $?
      state_gone "$s" ;;
    # mr1214 D5 (canary c11): the job KNOWS its tier. A b-dosql site whose add failed before its workspace has no record to say so, and the b-dosql lane token has no Hyperdrive Read, so say KIND=b-dosql (deploy/wfp/site: a declaration; the 403 skip still needs the list to answer 403). Any other tier says nothing
    *) ( stack_env && cd "$PFD" && { [ "$SITE_KIND" != b-dosql ] || export KIND=b-dosql; } && tmo "${BOX_REMOVE_TIMEOUT:-900}" deploy/wfp/site remove "$s" ) ;;
  esac
}
ns_script_state_box() {  # ns_script_state_box <script>: present | gone | unknown. The SAME rule as deploy/wfp/lib.sh ns_script_state: the namespace list must read 200; present when the list has the script; else gone when the single GET is 404 or answers 200 with an EMPTY record (the API does that for a script that is not there); anything else is unknown
  local l o
  l=$(cfx GET "workers/dispatch/namespaces/$NAMESPACE/scripts?per_page=1000"); o=$(cfx GET "workers/dispatch/namespaces/$NAMESPACE/scripts/$1")
  L=$l O=$o python3 -I -c 'import json, os, sys
name = sys.argv[1]
def rd(s):
    b, _, c = s.rpartition("\n")
    try: return c.strip(), json.loads(b)
    except ValueError: return c.strip(), None
def ids(e): return {e.get("id"), (e.get("script") or {}).get("id")} if isinstance(e, dict) else set()
lc, l = rd(os.environ["L"]); oc, o = rd(os.environ["O"])
if lc != "200" or not isinstance(l, dict) or not isinstance(l.get("result"), list): print("unknown")
elif any(name in ids(e) for e in l["result"]): print("present")
elif oc == "404": print("gone")
elif oc == "200" and isinstance(o, dict) and isinstance(o.get("result"), dict): print("present" if name in ids(o["result"]) else "gone")
else: print("unknown")' "$1" 2>/dev/null || echo unknown
}
site_still_up() {  # site_still_up <site>: 0 = live or not shown gone; 1 only when the dispatcher reads 404 AND the user Worker reads gone by the product's rule (ns_script_state_box: a 200 with an empty record is gone). The approach A tiers keep their own state read-back (state_gone), so they are always live here
  local s=$1 d u
  case $SITE_KIND in approach-a|paid-dosql) return 0;; esac
  [ -n "${NAMESPACE:-}" ] || return 0
  d=$(cfx_code GET "workers/scripts/wp-$s"); u=$(ns_script_state_box "site-$s")
  if [ "$d" = 404 ] && [ "$u" = gone ]; then log "site $s: the remove exited non-zero, but the dispatcher wp-$s reads 404 and the user Worker site-$s reads gone: not live"; return 1; fi
  log "site $s: read-back of the dispatcher (HTTP $d) and the user Worker ($u): not shown gone"; return 0
}
failed_site_remove() {  # failed_site_remove <site>: a MySQL site whose add failed or was refused is taken down NOW, not at finalize (RV-1685 m4); the tier is already stopped
  local s=$1 n keep=""
  register_site_values "$s" >> "$O/finalize-values.txt" 2>&1   # its outputs are read for masking BEFORE the remove (RV-1629b B2); a site that never got terraform reads none
  site_remove "$s" > "$O/remove-$s.log" 2>&1
  local rx=$?; log "site_remove_${s}_exit:$rx (at once, after the failed add)"
  if [ $rx = 0 ]; then for n in $ADDED; do [ "$n" = "$s" ] || keep="$keep $n"; done; ADDED=$keep   # gone: finalize does not remove it again
  else log "site $s: the remove after the failed add did NOT finish; finalize tries again"; fi
}
boxlog_start() {  # pf#3324: start the shipper once the creds are loaded, only when both keys are present; a failed stream never fails the job
  [ -n "$(cred BOXLOG_TOKEN)" ] && [ -n "$(cred BOXLOG_URL)" ] || { log "boxlog: BOXLOG_TOKEN and BOXLOG_URL are not both in creds.env: the log stream is off"; return 0; }
  [ -f "$S/boxlog_ship.py" ] && [ -f "$S/boxlog/contract.py" ] || { log "boxlog: this PF_SHA has no boxlog_ship.py: the log stream is off"; return 0; }
  python3 -I "$S/boxlog_ship.py" --root "$ROOT" >/dev/null 2>>"$ROOT/stream.err" &
  BOXLOG_PID=$!
  log "boxlog: the log stream is on"
  return 0
}
boxlog_stop() {  # pf#3324: the EXIT flush, once, bounded to 10 s (contract EXIT_FLUSH_SECONDS); never changes the exit code
  [ -n "${BOXLOG_PID:-}" ] || return 0
  : > "$ROOT/stream.stop"
  local i=0
  while kill -0 "$BOXLOG_PID" 2>/dev/null && [ "$i" -lt 50 ]; do sleep 0.2; i=$((i + 1)); done
  ! kill -0 "$BOXLOG_PID" 2>/dev/null || kill -9 "$BOXLOG_PID" 2>/dev/null
  BOXLOG_PID=""
  return 0
}
arm_result_note() {  # arm_result_note <arm> <expected total>: pagefeather#3646, the moment an arm ends, TWO stream lines from the summarize rows of results-<arm>.json: the counts (`arm wp result: 100/118 pass, 15 fail, 3 skip`) and the failing test names (the safe alphabet, cut and cap of seed_failed_note, `(+k more)`). COLLECT is the only other place the counts reach the lead, after the store arms. #4732: each joined name (spec file > suites > title) is masked with the known values and the patterns of redact.py BEFORE the alphabet and the cut; when the values cannot be gathered, no name is logged
  local out f nenv=() vf=$ROOT/vals.note
  for f in "$ROOT"/creds.env "$ROOT"/seed-*/creds.env; do [ -f "$f" ] && nenv+=(--env-file "$f"); done
  rm -f "${vf:?}"
  python3 -I "$S/scan.py" gather --out "$vf" --env CLOUDFLARE_API_TOKEN,BROWSER_RUN_TOKEN,AWS_SECRET_ACCESS_KEY ${nenv[@]+"${nenv[@]}"} --lines-file "$ROOT/vals.extra" > /dev/null 2>&1 || rm -f "${vf:?}"
  out=$(python3 -I -c 'import sys, json, re
arm, exp = sys.argv[1], sys.argv[3]
try:
    rows = json.load(open(sys.argv[2]))
    if not isinstance(rows, list) or not rows:
        raise ValueError("no rows")
    if not any(isinstance(r, dict) for r in rows):
        raise ValueError("no row is a dict")
    st = [r.get("status") if isinstance(r, dict) else None for r in rows]
except Exception:
    print("arm %s result: results not read" % arm); sys.exit(0)
n = lambda k: sum(1 for x in st if x == k)
flaky = n("flaky")
print("arm %s result: %d/%s pass, %d fail, %d skip%s" % (arm, n("expected") + flaky, re.sub(r"[^0-9]", "", exp)[:7] or "?", n("unexpected"), n("skipped"), (", %d flaky" % flaky) if flaky else ""))
failed = [r for r in rows if isinstance(r, dict) and r.get("status") == "unexpected"]
try:
    sys.path.insert(0, sys.argv[4])
    import redact, repeats
    forms = redact.all_forms(redact.load_values(sys.argv[5]))
    titles = []   # #4806: the mask reads the JOINED name (spec file > suites > title), as the count file does; the file is then taken off again
    for r in failed:
        head = str(r.get("file") or "") + " > "
        t = repeats.mask_title(head + str(r.get("title", "")), forms)
        titles.append(t[len(head):] if t.startswith(head) else t)
except Exception:
    if failed:
        print("arm %s failed: %d test(s), names withheld (the values to mask could not be read)" % (arm, len(failed)))
    sys.exit(0)
names_l = [re.sub(r"([-A-Za-z0-9_]{24})(?=[A-Za-z0-9_-])", r"\1 ", re.sub(r"::+", ":", re.sub(r"[^A-Za-z0-9 ._=:()/-]", "_", t)[:60])) for t in titles]
if names_l:
    kept = []
    for nm in names_l:
        if len(",".join(kept + [nm])) > 150:
            break
        kept.append(nm)
    dropped = len(names_l) - len(kept)
    print("arm %s failed: %s%s" % (arm, ",".join(kept), " (+%d more)" % dropped if dropped else ""))' "$1" "$O/results-$1.json" "$2" "$S" "$vf" 2>/dev/null) || out="arm $1 result: results not read"
  rm -f "${vf:?}"
  local l; while IFS= read -r l; do [ -z "$l" ] || log "$l"; done <<< "$out"
  return 0
}
boxlog_stop_lines() {  # boxlog_stop_lines <arm>: the first 3 'STOP: ' lines of summarize-<arm>.log become log lines of our own (they ship; the raw log never does)
  local l
  grep -a '^STOP: ' "$O/summarize-$1.log" 2>/dev/null | head -3 | while IFS= read -r l; do log "arm $1 summarize: $l"; done
  return 0
}
boxlog_dead_rows() {  # boxlog_dead_rows <arm> <run dir>: the exclude rows that match no test (#5140) become log lines; they are text of our own lists
  local l
  [ -s "$2/dead-rows.txt" ] || return 0
  head -50 "$2/dead-rows.txt" | while IFS= read -r l; do log "arm $1 dead exclude row: $l"; done
  return 0
}
creds_keys_check() {  # RV-1685 m5: every creds.env line is KEY=value with a KEY NAME on the allowlist of the tier; any other key refuses the job. Prints names only, never a value
  local f=$ROOT/creds.env ln=0 line k bad=0 seen=""
  [ -s "$f" ] || { echo "creds.env is missing or empty"; return 1; }
  while IFS= read -r line || [ -n "$line" ]; do
    ln=$((ln + 1)); case $line in ""|"#"*) continue;; esac
    case $line in *=*) ;; *) echo "creds.env line $ln is not KEY=value: refused"; bad=1; continue;; esac
    k=${line#export }; k=${k%%=*}
    [[ $k =~ ^[A-Za-z_][A-Za-z0-9_]{0,59}$ ]] || { echo "creds.env line $ln has a key that is not a plain name: refused"; bad=1; continue; }
    case " $seen " in *" $k "*) echo "creds.env key $k appears more than once: refused (the preflight reads the first line, the job the last)"; bad=1; continue;; esac   # RV-2072 B1
    seen="$seen $k"
    case $k in
      CLOUDFLARE_API_TOKEN|CLOUDFLARE_ACCOUNT_ID|BROWSER_RUN_TOKEN) ;;
      BOXLOG_TOKEN|BOXLOG_URL) ;;   # pf#3324: the log stream's bearer and URL; boxlog_ship.py reads them, load_creds never exports them
      NAMESPACE|WFP_OUTBOUND|WFP_SITEMAP_TITLE|WFP_PROBE|WFP_STATE_BUCKET) ;;   # mr1214 #2548: the broker's box names (parallel.box_env); broker_names makes them THE names of the job
      WFP_SAAS_ZONE_ID) ;;   # a broker public key (kinds.json "public"); stack_env unsets it (phase A, workers.dev), so it changes nothing here
      AZ_MYSQL_HOST|AZ_MYSQL_ADMIN_USER|AZ_MYSQL_ADMIN_PASSWORD)
        az_box || { echo "creds.env key $k is for MYSQL_PROVIDER=azure on a MySQL tier only: refused"; bad=1; } ;;
      MYSQL_HOST|MYSQL_PORT|PLACEMENT|HYPERDRIVE_SQL_MODE|MYSQL_DATABASE_WP|MYSQL_DATABASE_WC|MYSQL_DATABASE_WCAPI|MYSQL_DATABASE_STORE|MYSQL_USER_WP|MYSQL_USER_WC|MYSQL_USER_WCAPI|MYSQL_USER_STORE|MYSQL_PASSWORD_WP|MYSQL_PASSWORD_WC|MYSQL_PASSWORD_WCAPI|MYSQL_PASSWORD_STORE)
        mysql_tier || { echo "creds.env key $k is not allowed on tier $SITE_KIND (no MySQL): refused"; bad=1; }
        case $k in HYPERDRIVE_SQL_MODE) ;; *) ! az_box || { echo "creds.env key $k: with MYSQL_PROVIDER=azure the job makes its own databases and users and derives this key from AZ_MYSQL_*: refused"; bad=1; } ;; esac ;;
      *) echo "creds.env key $k is not on the allowlist: refused (the job takes no other key)"; bad=1 ;;
    esac
  done < "$f"
  [ "$bad" = 0 ]
}
broker_names() {  # mr1214 #2548 (ernst sweep 3): ONE source for the stack names. When creds.env carries the broker's names (parallel.box_env of the box stem), they ARE
  # the names of this job; a job input that names something else is refused, never silently overridden. Prints names of keys only, never a value
  local p var k v cur bad=0
  for p in NAMESPACE:NAMESPACE OUTBOUND_NAME:WFP_OUTBOUND SITEMAP_TITLE:WFP_SITEMAP_TITLE STATE_BUCKET_IN:WFP_STATE_BUCKET; do
    var=${p%%:*}; k=${p#*:}; v=$(cred "$k")
    [ -n "$v" ] || continue
    cur=${!var:-}
    if [ -n "$cur" ] && [ "$cur" != "$v" ]; then echo "job input ${var/STATE_BUCKET_IN/STATE_BUCKET_NAME} differs from the broker's $k in creds.env: refused (the broker names the stack; drop the input from the job)"; bad=1; continue; fi
    printf -v "$var" %s "$v"
  done
  [ -z "$STATE_BUCKET_IN" ] || STATE_BUCKET_NAME=$STATE_BUCKET_IN
  if box_named; then for k in NAMESPACE WFP_OUTBOUND WFP_SITEMAP_TITLE WFP_PROBE; do [ -n "$(cred "$k")" ] || { echo "creds.env $k is missing while WFP_STATE_BUCKET is set: refused (the broker gives all five names and none has a default)"; bad=1; }; done; fi   # S1
  v=$(cred WFP_PROBE); [ -z "$v" ] || [[ $v =~ $STACK_RE ]] || { echo "creds.env WFP_PROBE is not a lower-case name of 3 to 40 characters: refused"; bad=1; }
  [ "$bad" = 0 ]
}
tier_preflight() {  # prints one line per refusal, returns non-zero if any. Runs BEFORE any API call (MUST 1, 3). Reads names and the creds file; never prints a password
  local bad=0 s t a d u p seen="" acct n pl expected
  [[ $SITE_TAG =~ $TAG_RE ]] || { echo "SITE_TAG must be 2 letters, 4 digits and an optional letter (for example cf1209), or cq, 4 letters or digits and p or w (for example cq7k2mp): refused"; return 1; }
  [ "$SITE_TAG" != "$FORBID_TAG" ] || { echo "SITE_TAG is $FORBID_TAG: refused"; return 1; }
  [ -z "$TIER_BAD" ] || { echo "SITE_KIND must be b-dosql, a, approach-a or paid-dosql, not $SITE_KIND"; bad=1; }
  creds_keys_check || bad=1
  broker_names || bad=1   # before the name checks below, so they judge the names the job will use
  acct=$(cred CLOUDFLARE_ACCOUNT_ID)   # pagefeather#2069: test accounts only, and never the production one
  acct_check "$acct" || bad=1
  if ! standalone; then   # the WfP tiers read a stack that is named by the run, never by a default
    for n in "NAMESPACE:$NAMESPACE" "SITEMAP_TITLE:$SITEMAP_TITLE" "OUTBOUND_NAME:$OUTBOUND_NAME"; do
      [ -n "${n#*:}" ] || { echo "${n%%:*} is not set: the test-account stack names its own namespace, site map and outbound Worker (for example cf1209-wfp, cf1209-wfp-sites, cf1209-wfp-outbound)"; bad=1; continue; }
      [[ ${n#*:} =~ $STACK_RE ]] || { echo "${n%%:*} is not a lower-case name of 3 to 40 characters (a-z, 0-9, hyphen): refused"; bad=1; }
      case " $PROD_NAMES wp-probe wp-cacheprobe " in *" ${n#*:} "*) echo "${n%%:*} is $(printf %s "${n#*:}"): a name of the production stack, refused"; bad=1;; esac
    done
  fi
  [ "$STATE_BUCKET_NAME" != "$PROD_STATE_BUCKET" ] || { echo "STATE_BUCKET_NAME is the production state bucket $PROD_STATE_BUCKET: refused (name the test stack's own, for example cf1209-tfstate)"; bad=1; }
  [[ $STATE_BUCKET_NAME =~ $STACK_RE ]] || { echo "STATE_BUCKET_NAME is not a lower-case name of 3 to 40 characters: refused"; bad=1; }
  case $WP_STORE in ""|preloaded) ;; *) echo "WP_STORE must be unset or preloaded, not $WP_STORE"; bad=1;; esac
  [ "$WP_STORE" != preloaded ] || mysql_tier || { echo "WP_STORE=preloaded is for the MySQL tiers (a, approach-a) only: $SITE_KIND loads the store itself"; bad=1; }
  [ -n "$ARMS" ] || { echo "ARMS is empty"; bad=1; }
  [[ $ARM_SECS =~ ^[1-9][0-9]{3,4}$ ]] && [ "$ARM_SECS" -ge 1800 ] && [ "$ARM_SECS" -le 36000 ] || { echo "ARM_SECS must be a whole number of seconds from 1800 to 36000: refused (its value is not printed)"; bad=1; }   # rc1212 #2232
  case $MODE in canary|round) ;; *) echo "MODE must be canary or round: refused (its value is not printed)"; bad=1;; esac   # #3376
  for a in $ARMS; do case $a in wp|wc|wc-api|serial|cache|import|upgrade|latency) ;; *) echo "ARMS may name wp, wc, wc-api, serial, cache, import, upgrade and latency, not $a"; bad=1;; esac; done
  case " $ARMS " in *" latency "*) want_arm wp || { echo "ARMS names latency: it measures the store site, never a compatibility site, and the clean wp suite is the verdict of the job, so ARMS must also name wp: refused"; bad=1; } ;; esac   # lt1218 #2996: import and upgrade run alone (checked below), so they never carry it
  case " $ARMS " in *" import "*)
    [ "$SITE_KIND" = a ] || { echo "ARMS names import: it is for tier a (WfP kind a) only: refused"; bad=1; }
    [ "$ARMS" = import ] || { echo "ARMS names import: import is the only arm of its job: refused"; bad=1; }
    [ -z "$WP_STORE" ] || { echo "ARMS names import: WP_STORE is not used (the dump is loaded by site import): refused"; bad=1; } ;; esac
  case " $ARMS " in *" upgrade "*)   # mr1214 #2547: the upgrade row is its own job, one site, a fresh store
    [ "$ARMS" = upgrade ] || { echo "ARMS names upgrade: it runs alone (ARMS=upgrade): refused"; bad=1; }
    [ -z "$WP_STORE" ] || { echo "ARMS names upgrade: it builds a fresh store, so WP_STORE must be unset: refused"; bad=1; }
    # pagefeather#3165: both are empty by default and resolved after the clone (upgrade_resolve: the newest stable tag below PF_SHA); a value the job names is judged here
    [ -z "$UPGRADE_FROM_SHA" ] || [[ $UPGRADE_FROM_SHA =~ ^[0-9a-f]{40}$ ]] || { echo "UPGRADE_FROM_SHA must be a 40-hex commit: refused"; bad=1; }
    [ -z "$UPGRADE_FROM_SHA" ] || [ "$UPGRADE_FROM_SHA" != "$PF_SHA" ] || { echo "UPGRADE_FROM_SHA is PF_SHA: an upgrade from itself proves nothing: refused"; bad=1; }
    [ -z "$UPGRADE_DB_VERSION" ] || [[ $UPGRADE_DB_VERSION =~ ^[1-9][0-9]{4,6}$ ]] || { echo "UPGRADE_DB_VERSION must be a whole number (the code's wp_db_version): refused"; bad=1; } ;; esac
  { [[ $AZ_WAIT_S =~ ^[0-9]{1,4}$ ]] && [ "$AZ_WAIT_S" -ge 1 ] && [ "$AZ_WAIT_S" -le 1800 ]; } || { echo "AZ_WAIT_S must be a whole number of seconds from 1 to 1800: refused (its value is not printed)"; bad=1; }
  case $RECORDING in on|off) ;; *) echo "RECORDING must be on or off: refused (its value is not printed)"; bad=1;; esac   # #4715
  case $DB_CLOCK_TICK in ""|on|off) ;; *) echo "DB_CLOCK_TICK must be unset, on or off: refused"; bad=1;; esac   # pq1210 #2101
  [ -z "$DB_CLOCK_TICK" ] || [ "$SITE_KIND" = approach-a ] || { echo "DB_CLOCK_TICK is for tier approach-a only: refused"; bad=1; }
  case ${OBJECT_CACHE_SEQLOCK:-} in ""|0) ;; *) echo "OBJECT_CACHE_SEQLOCK was removed (skyphusion-labs/pagefeather#2307): unset it: refused"; bad=1;; esac
  case ${OBJECT_CACHE_L2:-} in ""|0|1) ;; *) echo "OBJECT_CACHE_L2 must be unset, 0 or 1: refused"; bad=1;; esac
  case ${BOOT_SQL_PREFETCH:-} in ""|on|off) ;; *) echo "BOOT_SQL_PREFETCH must be unset, on or off: refused"; bad=1;; esac   # bq1211 #2201
  [ -z "${BOOT_SQL_PREFETCH:-}" ] || [ "$SITE_KIND" = approach-a ] || { echo "BOOT_SQL_PREFETCH is for tier approach-a only: refused"; bad=1; }
  [ -z "${OBJECT_CACHE_L2:-}" ] || [ "$SITE_KIND" = approach-a ] || { echo "OBJECT_CACHE_L2 is for tier approach-a only: refused"; bad=1; }
  case " $ARMS " in *" cache "*)
    [ "$SITE_KIND" = approach-a ] || { echo "ARMS names cache: it is for tier approach-a only: refused"; bad=1; }
    [ "$WP_STORE" = preloaded ] || { echo "ARMS names cache: it runs on the preloaded sample store (the store site, never the clean wp site), so WP_STORE must be preloaded: refused"; bad=1; }
    [ "$MYSQL_PROVIDER" = azure ] || { echo "ARMS names cache: its checks need the cross-request cache, which is the versions cache (it needs triggers), so MYSQL_PROVIDER must be azure: refused"; bad=1; } ;; esac
  case " $ARMS " in *" serial "*)
    [ "$SITE_KIND" = approach-a ] || { echo "ARMS names serial: it is for tier approach-a only: refused"; bad=1; }
    [ "$WP_STORE" = preloaded ] || { echo "ARMS names serial: it runs on the preloaded sample store (the store site, never the clean wp site), so WP_STORE must be preloaded: refused"; bad=1; } ;; esac
  { [[ $SERIAL_ROUNDS =~ ^[0-9]{1,2}$ ]] && [ "$SERIAL_ROUNDS" -ge 1 ] && [ "$SERIAL_ROUNDS" -le 50 ]; } || { echo "SERIAL_ROUNDS must be a whole number from 1 to 50: refused"; bad=1; }
  for s in "$SITE_WP" "$SITE_WC" "$SITE_WCAPI" "$SITE_STORE"; do
    case $s in *"$FORBID_TAG"*) echo "site name $s contains $FORBID_TAG: refused"; bad=1;; esac
    [[ $s =~ $SITE_RE ]] || { echo "site name must be 3 to 24 characters of a-z and 0-9: $s"; bad=1; }
    case $s in *"$SITE_TAG"*) ;; *) echo "site name $s does not carry $SITE_TAG: refused"; bad=1;; esac
  done
  { [ "$SITE_WP" != "$SITE_WC" ] && [ "$SITE_WP" != "$SITE_WCAPI" ] && [ "$SITE_WC" != "$SITE_WCAPI" ] && [ "$SITE_STORE" != "$SITE_WP" ] && [ "$SITE_STORE" != "$SITE_WC" ] && [ "$SITE_STORE" != "$SITE_WCAPI" ]; } || { echo "the four site names must differ"; bad=1; }
  if mysql_tier; then
    # kind a loads the store itself (the mysql client, #1478 is fixed); approach-a has no loader wired here, so its store site needs the lead's preload. The wp site is a clean WordPress and needs no store (pagefeather#3512)
    if [ "$SITE_KIND" = approach-a ] && [ "$WP_STORE" != preloaded ] && store_needed; then echo "tier approach-a has no sample-store loader in this job (the loader reads a deploy/wfp site workspace): ARMS must not name serial, cache or latency unless WP_STORE=preloaded"; bad=1; fi
    case $MYSQL_PROVIDER in
      planetscale) d=$(cred MYSQL_HOST); [[ $d =~ $HOST_RE ]] || { echo "MYSQL_HOST is missing or not a PlanetScale direct host (<region>.connect.psdb.cloud): refused"; bad=1; } ;;
      azure) az_admin_check || bad=1
        echo "MYSQL_PROVIDER=azure: HYPERDRIVE_PROVIDER=azure, the object-cache versions cache is expected ON (triggers exist on this backend)" ;;
      *) echo "MYSQL_PROVIDER must be planetscale or azure: refused"; bad=1 ;;
    esac
    az_box || [ -n "$(cred PLACEMENT)" ] || { echo "PLACEMENT (the database region, for example aws:us-east-1) is missing"; bad=1; }
    if [ "$SITE_KIND" = approach-a ]; then   # ab1210 #2152: the rule of deploy/render-conf.sh placement_check, before the paid box (host and smart are valid)
      pl=$(cred PLACEMENT); [ -z "$pl" ] || [[ $pl =~ $PLACEMENT_RE ]] || { echo "PLACEMENT must be host, smart or <aws|gcp|azure>:<region> (render-conf.sh placement_check): refused (its value is not printed)"; bad=1; }
    fi
    for t in $(arm_tags); do
      if az_box; then d=$(az_db_name "$t"); u=""; else d=$(cred "MYSQL_DATABASE_$t"); u=$(cred "MYSQL_USER_$t"); fi
      expected=EXPECT_DB_$t
      if [ -n "${!expected:-}" ] && [ "$d" != "${!expected}" ]; then
        echo "$expected does not match MYSQL_DATABASE_$t: refused"; bad=1
      fi
      [[ $d =~ $DB_RE ]] || { echo "MYSQL_DATABASE_$t [$d] is not $SITE_TAG<x> of a-z, 0-9, _: refused"; bad=1; }
      if az_box; then   # the job makes the user and the password on the box (az_make_db); only the database name, the site name, is known now
        case " $seen " in *" $d "*) echo "a MySQL database or user name is used twice (derived $t)"; bad=1;; esac; seen="$seen $d"
        case "$d" in *"$FORBID_TAG"*) echo "the Azure database name of arm $t carries $FORBID_TAG: refused"; bad=1;; esac
        continue
      fi
      [[ $u =~ $USER_RE ]] || { echo "MYSQL_USER_$t is not a PlanetScale login name (8 to 64 of A-Za-z0-9_): refused (its value is not printed)"; bad=1; }   # azure never gets here: az_box continued above
      [ "$u" != "$d" ] || { echo "MYSQL_USER_$t is the database name: refused (the admin login never rides to a box; its value is not printed)"; bad=1; }
      case "$d $u" in *"$FORBID_TAG"*) echo "a MySQL name for $t contains $FORBID_TAG: refused"; bad=1;; esac
      case " $seen " in *" $d "*|*" $u "*) echo "a MySQL database or user name is used twice ($t)"; bad=1;; esac; seen="$seen $d $u"
      p=$(mysql_pw "$t"); [ "${#p}" -ge 12 ] || { echo "MYSQL_PASSWORD_$t is missing or shorter than 12"; bad=1; }; p=""
    done
  fi
  [ "$bad" = 0 ]
}
site_secrets() {  # site_secrets <site>: sets APW and STOK for the arm and registers both the moment the job holds them (RV-1629c B1)
  APW=$(tf_out "$1" admin_password); STOK=$(tf_out "$1" spike_token)
  ADDOK="$ADDOK $1"
  [ -z "$APW" ] || { addval "$APW"; regname "$1" admin_password; }
  [ -z "$STOK" ] || { addval "$STOK"; regname "$1" spike_token; }
}
# RV-1629b B2: every sensitive output of a site, read BEFORE the site is removed, registered for value masking.
# SITE_SENSITIVE (per tier) is set with the tier at the top; NSENS is its length.
register_site_values() {  # register_site_values <site>: prints a line for finalize.log; never prints a value
  local s=$1 n v got=0 miss="" bad=0
  : > "$ROOT/vet.out"
  for n in $SITE_SENSITIVE; do
    # tf_out calls standalone: a bash -c that gets only tf_out cannot find it ("command not found"), so approach-a and paid-dosql read the
    # WfP state branch and every output reads empty (canary c9 and c10, 2026-12-16: "only 2 of 4 sensitive outputs", nothing shipped).
    # SITE_KIND and STATE_BUCKET_NAME are exported (line 160), so the two functions are enough.
    v=$(tmo 120 bash -c "$(declare -f tf_out standalone); PFD=$PFD; tf_out $s $n" 2>/dev/null) || v=""
    if [ -n "$v" ]; then addval "$v"; regname "$s" "$n"; got=$((got+1)); ( export "$n=$v"; python3 -I "$S/scan.py" vet --env "$n" ) >> "$ROOT/vet.out" 2>&1 || bad=1; else miss="$miss $n"; fi
  done
  echo "site $s: $got sensitive output(s) registered for masking; none read for:${miss:- (none missing)}"
  [ "$bad" = 0 ]   # #5200: the add path stops on 1
}
cron_default() { grep -aoE 'CRON_INTERVAL_MS\)? \|\| [0-9]+' "$PFD/runtime/index.js" 2>/dev/null | head -1 | grep -o '[0-9]*$' || true; }
cron_readback() {  # cron_readback <site>: the value the deploy recorded for the site, read from its media bucket
  local s=$1 b j v; j=$ROOT/settings-$s.json
  ! standalone || { echo "not read back here (approach A or Paid DO: deploy.sh: deploy.sh reads it; there is no deploy/wfp record)"; return 0; }
  b=$(tf_out "$s" media_bucket 2>/dev/null) && [ -n "$b" ] || { echo "unreadable (no media bucket name from terraform)"; return 0; }
  ( stack_env && cd "$PFD" && tmo 60 python3 -I deploy/wfp/site_settings.py get "$b" "$j" ) >/dev/null 2>&1 || { echo "unreadable (no settings record in the bucket)"; return 0; }
  v=$(jq -r '.settings.CRON_INTERVAL_MS // empty' "$j" 2>/dev/null); rm -f "$j"
  echo "${v:-not set in the record (the engine default applies)}"
}

conditions() {  # T12: what the item 6 row needs to compare with hb1202c; no secret in it
  local f=$O/conditions.txt arm s pl
  {
    echo "recorded $(date -u +%FT%TZ) (a row compares these with hb1202c: fewer tests, a longer cron interval, a preseed, a renamed event or 4 login tries can each lower a count with no fix)"
    echo "pagefeather_sha=$(git -C "$PFD" rev-parse HEAD 2>/dev/null) requested=${PF_SHA:-unset}"
    echo "job_script_sha256=$(sha256sum "$0" 2>/dev/null | cut -d' ' -f1)"
    echo "sites: wp=$SITE_WP (clean WordPress, wp suite only) wc=$SITE_WC wc-api=$SITE_WCAPI store=$SITE_STORE; browser=${PF_BROWSER:-unset} workers=${PF_WORKERS:-unset}"
    echo "arm time limit: ARM_SECS=$ARM_SECS s per suite arm (rc1212 #2232)"
    echo "tier: kind=$SITE_KIND PF_TIER=$PF_TIER_VAL arms=$ARMS (b-dosql: WfP; paid-dosql: Paid DO; kind a and approach A: Hyperdrive, BL1681-ANSWER)"
    echo "stack: account $(cred CLOUDFLARE_ACCOUNT_ID | cut -c1-8)... (a test account; the production account is refused) tag=$SITE_TAG namespace=${NAMESPACE:-none} outbound=${OUTBOUND_NAME:-none} sitemap_title=${SITEMAP_TITLE:-none} site_map_id=${STACK_SITEMAP:+${STACK_SITEMAP:0:8}...} state_bucket=$STATE_BUCKET_NAME"
    ! mysql_tier || echo "database: $MYSQL_PROVIDER, one database per site ($(az_box && echo 'made and dropped by this job from the AZ admin login, site_db.py' || echo 'made by the lead')); HYPERDRIVE_PROVIDER=$MYSQL_PROVIDER, object-cache versions cache expected $([ "$MYSQL_PROVIDER" = azure ] && echo ON || echo OFF); the wp store on kind a: $({ [ "$WP_STORE" = preloaded ] && ! az_box; } && echo preloaded || echo 'loaded by the job through the mysql client')"
    echo "db_clock_tick: ${DB_CLOCK_TICK:-unset} (approach-a only; exported to deploy.sh for every site this job adds)"
    echo "object_cache_l2: ${OBJECT_CACHE_L2:-unset} (approach-a only; exported to deploy.sh for every site this job adds)"
    echo "boot_sql_prefetch: ${BOOT_SQL_PREFETCH:-unset} (approach-a only; exported to deploy.sh for every site this job adds; deploy/ reads it once #2246 lands)"
    if [ "$SITE_KIND" = approach-a ]; then pl=$(cred PLACEMENT); if [[ $pl =~ $PLACEMENT_RE ]]; then echo "placement: $pl (creds.env PLACEMENT, the Worker [placement] of every site this job adds; checked in the preflight against render-conf.sh placement_check)"; else echo "placement: unreadable or not a valid shape"; fi
    else echo "placement: not recorded (tier $SITE_KIND)"; fi
    if want_arm cache; then echo "arm cache: window ${CACHE_WIN_START:-not started} .. ${CACHE_WIN_END:-not ended} (UTC; cache-check.log.txt and oc-evidence.json; STRICT_SKIPS=1, CACHE_ARM_L2=$([ "${OBJECT_CACHE_L2:-}" = 1 ] && echo on || echo off); the A11 red run was NOT made by this job)"; else echo "arm cache: not requested"; fi
    if want_arm serial; then echo "arm serial: rounds=$SERIAL_ROUNDS window ${SERIAL_WIN_START:-not started} .. ${SERIAL_WIN_END:-not ended} (UTC; serial.csv.txt, one request at a time, 300 ms before each)"; else echo "arm serial: not requested"; fi
    if want_arm upgrade; then echo "arm upgrade: old release ${UPGRADE_FROM_TAG:-named} $UPGRADE_FROM_SHA (head read back $(git -C "$PFD_OLD" rev-parse HEAD 2>/dev/null || echo unreadable)) upgraded to $PF_SHA, expected db_version $UPGRADE_DB_VERSION, window ${UPG_WIN_START:-not started} .. ${UPG_WIN_END:-not ended} (UTC; upgrade-before.json, upgrade-after.json)"; else echo "arm upgrade: not requested"; fi
    echo "arm wp window: ${WP_WIN_START:-not started} .. ${WP_WIN_END:-not ended} (UTC, from the first seed request to the end of the run)"
    [ ! -s "$ROOT/arm-tier.txt" ] || sed 's/^/  /' "$ROOT/arm-tier.txt"
    # pagefeather#4939, read by round/where.py only; p50 and p90 come from these probe requests before and after the suite, not from the requests of the suite
    [[ ! ${BOX_REGION:-} =~ ^[a-z]{3}$ ]] || echo "  where region $BOX_REGION"
    where_lines
    echo "job failures: $( [ -s "$ROOT/jobfail.txt" ] && tr '\n' ';' < "$ROOT/jobfail.txt" || echo none)"
    echo "store failures: $( [ -s "$ROOT/storefail.txt" ] && tr '\n' ';' < "$ROOT/storefail.txt" || echo none) (the store site arms only; they never change the wp suite verdict, pagefeather#3512)"
    echo "files changed since v0.3.0 (15a39f0) at this sha: $(git -C "$PFD" diff --name-only 15a39f0 HEAD 2>/dev/null | tr '\n' ' ' | grep . || echo 'none, or the diff could not be read')"
    echo "cron_interval_ms: engine default $(cron_default | grep . || echo unreadable) (index.js at this sha)"
    for s in $ADDED; do echo "cron_interval_ms site $s (read back from the deploy record): $(cron_readback "$s")"; done
    [ -n "$ADDED" ] || echo "cron_interval_ms: no site was added, nothing to read back"
    if [ -n "$PRESEED_RAN" ]; then echo "preseed: ran on $PRESEED_RAN, a seed with NO store reset first"; else echo "preseed: none ran"; fi
    echo "sample store (store site $SITE_STORE; the wp site $SITE_WP is a clean WordPress with no store): $SAMPLE_STATUS"
    [ ! -f "$O/sample-store-c.log" ] || grep -a '^  \(ok\|FAIL\) ' "$O/sample-store-c.log" | sed 's/^/  sample readback:/'
    if want_arm import; then echo "arm import window: ${IMPORT_WIN_START:-not started} .. ${IMPORT_WIN_END:-not ended} (UTC); $(tr '\n' ' ' < "$O/import-result.txt" 2>/dev/null | grep . || echo 'no import-result.txt')"; else echo "arm import: not requested"; fi
    for arm in wp wc wc-api; do
      want_arm import && { echo "arm $arm tests: not requested (the import job)"; continue; }
      local rep=$O/report-$arm.json
      if [ -s "$rep" ]; then
        echo "arm $arm tests: $(jq -c '.stats | {expected,unexpected,skipped,flaky,duration}' "$rep" 2>/dev/null || echo unreadable)"
        echo "arm $arm total: $(report_total "$rep") of expected $(expected_total "$arm" "$SITE_KIND") for tier $SITE_KIND ($(total_ok "$arm" "$rep" && echo MATCH || echo 'MISMATCH, a README cell reads not measured'))"
      else echo "arm $arm tests: no report (the arm did not run to a report)"; fi
    done
    for f2 in "$O"/seed-*.log; do [ -f "$f2" ] || continue
      echo "seed $(basename "$f2"): $(grep -aoE 'login_attempts[=\": ]*[0-9]+' "$f2" | tr '\n' ' ' | grep . || echo 'no login_attempts in this log')"
    done
    for ev in write-loss php-fatal frame-stranded frame-rollback-failed frame-recover memory-reset x-write-loss x-platform-error; do
      echo "event-name '$ev' occurs $(git -C "$PFD" grep -c -e "$ev" -- runtime 2>/dev/null | awk -F: '{s+=$NF} END {print s+0}') time(s) in runtime at this sha (0 = renamed or gone)"
    done
    echo "log query: not run on the box; the row's query must state its cap (2,000 events per slice) and the window of each arm from job.log"
  } > "$f"
}

summary_step() {  # summary_step <values file>: #4176, wiring step 1. summary-<arm>.json next to each report-<arm>.json, while the report is still raw. It never sets stop, rc or a job failure
  local a rep
  rm -f "$ROOT/summary.words"
  for a in wp wc wc-api; do
    rm -f "$O/summary-$a.json" "$ROOT/summary.tmp"
    [ -f "$O/report-$a.json" ] || continue
    rep=(); case " ${REPEATED:-} " in *" $a "*) rep=(--repeats-dir "$ROOT/repeat-$a") ;; esac   # #4807: only a folder that THIS job made
    timeout --signal=KILL "$SUMMARY_SECS" python3 -I "$S/summary_box.py" --values-file "$1" --report "$O/report-$a.json" ${rep[@]+"${rep[@]}"} --out "$ROOT/summary.tmp" > "$ROOT/summary.out" 2>&1 \
      && mv "$ROOT/summary.tmp" "$O/summary-$a.json" || { rm -f "$ROOT/summary.tmp"; echo summary-failed >> "$ROOT/summary.words"; }
  done
}
finalize() {
  local rc=$? s stop="" vf=$ROOT/vals.txt msg x="" live="" azl="" bsl="" n
  trap - EXIT
  local rc0=$rc   # the job's own exit code, before the loop below may raise rc to 21
  log "finalize start (job rc $rc)"
  for s in $ADDED; do register_site_values "$s" >> "$O/finalize-values.txt" 2>&1; done   # B2: before the removal, whatever step failed
  for s in $(printf '%s\n' $ADDOK | sort -u); do   # RV-1629c B1: a site that was added must give all 5 values (early or now); fewer is a STOP
    n=$(regcount "$s")
    [ "$n" -ge "$NSENS" ] || { stop="site $s was added but only $n of $NSENS sensitive outputs were registered (terraform was unreadable): its values cannot all be masked, nothing ships"; log "$stop"; }
  done
  conditions   # BEFORE the removal (#1657): the cron read-back needs the site terraform workspace and its bucket, both gone after remove
  for s in $ADDED; do   # a site left up keeps its admin password live
    site_remove "$s" > "$O/remove-$s.log" 2>&1
    local rx=$?; log "site_remove_${s}_exit:$rx"
    # mr1214 #2548 (canary c8, 2026-12-16): a remove that exits non-zero is NOT proof the site is up. A failed add had already removed every
    # part itself, so the second remove exited 2 ("no site ...: nothing to remove") and the box stack was KEPT. A site is live only when a
    # read-back shows it (site_still_up), and a read that fails counts as live.
    # mr1214 #2548 (ernst B2): a failed remove counts clean ONLY when the read-back says gone AND the remove itself said, in its own log, that nothing was left
    # (deploy/wfp/site: "no site <s>: nothing to remove"). Any other non-zero exit ("not every part is gone", exit 2 refusals) may leave the media bucket, the map entry,
    # the search index or the Hyperdrive config, and the state bucket holds the workspace a retry needs: rc=21, named, the stack KEPT.
    if [ $rx != 0 ]; then
      if site_still_up "$s" || ! grep -qxF "no site $s: nothing to remove" "$O/remove-$s.log" 2>/dev/null; then
        log "SITE $s STILL UP: remove exit $rx and not shown gone with 'no site $s: nothing to remove' in its log (a part may be left); its credential may be live and the stack is KEPT"; live="$live $s"; rc=21
      fi
    fi
  done
  az_drop_all || { azl=1; rc=21; }   # the made databases and users go AFTER the sites that used them; a drop that does not read back gone is exit 21
  box_stack_drop "$live" || { bsl=1; rc=21; }   # mr1214 #2548: the shared pieces, then the state bucket, AFTER the sites that used them; each read back gone, or exit 21 and named
  if [ -z "$stop" ] && { [ ! -f "$S/scan.py" ] || [ ! -f "$S/redact.py" ]; }; then
    stop="no scan.py/redact.py at $PFD (PF_SHA must contain them): nothing can be redacted"
    # The job died BEFORE the clone (apt, node, terraform or the clone itself): its own exit code and the last log lines are the
    # real reason, and they must reach STOP.txt (a canary, 2026-12-16, shipped only the line above and no cause). Safe ONLY because
    # no credential is loaded before the clone: load_creds runs after the clone (CREDS_LOADED is set as its first act), so $RAW then
    # holds only log lines, apt and curl stderr, and preflight names. If load_creds ran, ship nothing (the old behaviour).
    if [ ! -f "$S/scan.py" ] && [ -z "$CREDS_LOADED" ]; then
      stop="$stop; job exit code $rc0; last log lines: $(tail -n 8 "$RAW" 2>/dev/null | tr '\n' ';' | LC_ALL=C tr -cd '[:print:]' | cut -c1-1500)"
    fi
  fi
  if [ -z "$stop" ]; then
    cp "$RAW" "$O/job.log"; [ ! -f "$ROOT/resources.txt" ] || cp "$ROOT/resources.txt" "$O/resources.txt"
    [ -z "${BOX_TEST_PAUSE:-}" ] || { : > "$ROOT/finalize.paused"; sleep 30; }   # test hook: a kill lands here, raw files are in the stage
    local envf=(); local f
    for f in "$ROOT"/creds.env "$ROOT"/seed-*/creds.env; do [ -f "$f" ] && envf+=(--env-file "$f"); done
    local mysql_need pwenv=() t; mysql_need=$(mysql_need_names)
    ! az_box || pwenv+=("AZ_MYSQL_ADMIN_PASSWORD=$(cred AZ_MYSQL_ADMIN_PASSWORD)")
    for t in $(mysql_need_tags); do pwenv+=("MYSQL_PASSWORD_$t=$(mysql_pw "$t")"); done   # the passwords reach ONLY this gather process (MUST 10); an absent one is a STOP through --need
    env ${pwenv[@]+"${pwenv[@]}"} python3 -I "$S/scan.py" gather --out "$vf" --need CLOUDFLARE_API_TOKEN,BROWSER_RUN_TOKEN${mysql_need:+,$mysql_need} --env CLOUDFLARE_API_TOKEN,BROWSER_RUN_TOKEN,AWS_SECRET_ACCESS_KEY${mysql_need:+,$mysql_need} ${envf[@]+"${envf[@]}"} --lines-file "$ROOT/vals.extra" > "$ROOT/gather.out" 2>&1 \
      || stop="could not gather the secret values: $(if [ -s "$ROOT/vet.stop" ]; then head -n 1 "$ROOT/vet.stop"; else tr -d '\n' < "$ROOT/gather.out"; fi | cut -c1-120)"   # #5200: the early check names the variable, gather only a line of vals.extra
  fi
  if [ -z "$stop" ]; then   # #4732: a repeats file holds ESCAPED names, so its raw titles are masked before redact.py (it reads the first report while that is still raw)
    for f in "$O"/repeats-*.json; do
      [ -f "$f" ] || continue
      timeout --signal=KILL "$REPEAT_PARSE_SECS" python3 -I "$S/repeats.py" mask --values-file "$vf" --counts "$f" --report "$O/report-${f##*/repeats-}" > "$ROOT/mask.out" 2>&1 || stop="the mask of the repeats files failed"
    done
  fi
  [ -n "$stop" ] || summary_step "$vf"   # before redact.py --enforce: the report it reads is still raw
  if [ -z "$stop" ]; then
    msg=$(timeout --signal=KILL "$FINAL_SECS" python3 -I "$S/redact.py" --values-file "$vf" --enforce "$O" 2>&1) || stop="redact failed"
    echo "$msg" > "$O/finalize.log"
    [ ! -f "$ROOT/summary.words" ] || cat "$ROOT/summary.words" >> "$O/finalize.log"
  fi
  if [ -z "$stop" ]; then
    timeout --signal=KILL "$FINAL_SECS" python3 -I "$S/scan.py" check --values-file "$vf" "$O" >> "$O/finalize.log" 2>&1 || stop="the pre-ship scan failed (see below)"
  fi
  [ -z "${BOX_TEST_AFTERSCAN:-}" ] || bash "$BOX_TEST_AFTERSCAN" "$O"   # test hook: a late writer between the directory scan and the tar
  if [ -z "$stop" ]; then
    tar -czf "$ROOT/out.tgz.tmp" -C "$O" . || stop="tar failed"
  fi
  if [ -z "$stop" ]; then   # the tar is the thing that is uploaded: scan its contents, and ship the EXTRACTED copy (RV-1629c B2)
    x=$(mktemp -d "$ROOT/tarcheck.XXXXXX")
    tar -xzf "$ROOT/out.tgz.tmp" -C "$x" && timeout --signal=KILL "$FINAL_SECS" python3 -I "$S/scan.py" scan --values-file "$vf" "$x" >> "$O/finalize.log" 2>&1 \
      || stop="the scan of the tar contents failed"
  fi
  if [ -n "$stop" ]; then
    local detail="" lv=""; [ ! -f "$O/finalize.log" ] || detail=$(grep -a '^scan: FINDING\|CONTROL FAILED' "$O/finalize.log" | head -20)
    [ -z "$azl" ] || lv="AZURE DATABASE LEFT BEHIND (the drop did not read back gone; see az-drop log lines in job.log; drop it by hand). "
    [ -z "$bsl" ] || lv="$lv""BOX STACK LEFT BEHIND (the state bucket or the shared pieces did not read back gone; see box_* lines in job.log; remove them by hand). "
    [ -z "$live" ] || lv="$lv""LIVE SITE LEFT UP:$live (site remove failed; its admin password and tokens are live; remove it by hand)"
    find "$O" -mindepth 1 -delete; find "$OUT" -mindepth 1 -delete; rm -f "$ROOT/out.tgz.tmp"; [ -z "$x" ] || rm -rf "$x"
    printf 'STOPPED: %s\n%s\n%s\n' "$stop" "$lv" "$detail" > "$OUT/STOP.txt"
    [ -z "$lv" ] || echo "box-job: $lv" >&2
    echo "box-job: STOP: $stop; /root/out holds only STOP.txt" >&2
    boxlog_stop
    exit $(( rc > 20 ? rc : 20 ))
  fi
  local mf   # nothing is in /root/out before this point. /root/out gets the EXTRACTED copy the last scan read: new inodes, so a
  # process that still holds a stage file open cannot write into /root/out (RV-1629c B2). The stage is emptied after.
  for mf in "$x"/*; do [ -f "$mf" ] && [ ! -L "$mf" ] && mv "$mf" "$OUT/"; done
  rm -rf "$x"; find "$O" -mindepth 1 -delete
  mv "$ROOT/out.tgz.tmp" "$OUT/out.tgz"
  log "finalize ok: redacted, allowlisted, scanned with a control, tar scanned (not in job.log, which was copied before this line)"
  boxlog_stop
  exit "$rc"
}
load_sample() {  # load_sample <site>: the sample store into <site>; returns non-zero on any failure (#1656)
  # The path is captured HERE, before deploy/wfp/lib.sh is sourced: lib.sh sets its own ROOT (the repo root), and a
  # $ROOT written after the source pointed at a file that is not there, so the load never ran on the fixture.
  local sample=$ROOT/sample-store.sql.gz
  # kind a (#1478): the loader reads the login from the environment (the password stays in this one subshell, MUST 7); mysql_env runs BEFORE lib.sh, which resets ROOT
  ( if mysql_tier; then mysql_env STORE; fi
    if [ "$SITE_KIND" = approach-a ]; then export SITE_SOURCE=deploy NAME=$1 DEPLOY_STATE=r2 STATE_BUCKET=$STATE_BUCKET_NAME STATE_ENDPOINT="https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com" MYSQL_SSL_CA=$ROOT/azure-ca.pem; fi   # approach A only runs here with MYSQL_PROVIDER=azure (the job made the wp database); the loader reads the deploy.sh state
    stack_env && cd "$PFD" && . deploy/wfp/lib.sh && if [ "$SITE_KIND" = paid-dosql ]; then export SITE_SOURCE=deploy NAME=$1 DEPLOY_STATE=r2 STATE_BUCKET=$STATE_BUCKET_NAME STATE_ENDPOINT="https://$CLOUDFLARE_ACCOUNT_ID.r2.cloudflarestorage.com"; unset SITE_ORIGIN; fi && SAMPLE_STORE=$sample tests/fixtures/load-sample-store.sh "$1" ) > $O/sample-store-c.log 2>&1
  local rc=$?
  log "sample_store_c_exit:$rc"
  if [ $rc = 0 ]; then SAMPLE_STATUS="loaded into $1$([ "$SITE_KIND" = a ] && echo ' by the job through the mysql client, kind a, #1478') (exit 0, every readback check passed)"; else SAMPLE_STATUS="NOT loaded into $1 (exit $rc): the arm did not run on it"; jobfail "sample store not loaded into $1 (exit $rc)"; fi
  return $rc
}
engine_pin() {  # engine_pin <commit>: "<wasm sha256> <js sha256>" of runtime/engine.lock at that commit of $PFD; non-zero = unreadable or not two 64-hex values (#4702)
  local lock w j
  lock=$(git -C "$PFD" show "$1:runtime/engine.lock" 2>/dev/null) || return 1
  w=$(printf '%s\n' "$lock" | sed -n 's/^LEAN_WASM_SHA256=//p'); j=$(printf '%s\n' "$lock" | sed -n 's/^LEAN_JS_SHA256=//p')
  [[ $w =~ ^[0-9a-f]{64}$ && $j =~ ^[0-9a-f]{64}$ ]] || return 1
  echo "$w $j"
}
upgrade_redeploy() {  # upgrade_redeploy <site> <tag>: the release under test ($PFD) over the site the old release built; non-zero = it failed, with the class word in UPG_CLASS. Runs at the top level of the job (cwd $PFD)
  local s=$1 t=$2 line old new engine=""
  UPG_CLASS=other   # pagefeather#4108: a failure before the deploy has no deploy log to read
  line=$(set -o pipefail; bash $C/prepare-content.sh "$ROOT/content-$s-new" wc | tail -1) || { log "prepare-content FAILED (upgrade)"; return 1; }
  case $line in IMPORT_CONTENT=*) ;; *) log "prepare-content gave no IMPORT_CONTENT= line (upgrade): refused"; return 1;; esac
  case $line in *[\;\$\`\&\|\<\>\(\)\\\"]*) log "prepare-content line has a shell metacharacter (upgrade): refused"; return 1;; esac
  case $SITE_KIND in
    approach-a|paid-dosql) ;;   # deploy.sh: it has no recorded-engine check
    *)   # #4702: deploy/wfp/site update refuses another engine than the site runs. When the two releases pin different ones, run the documented ENGINE_UPGRADE=1 (deploy/wfp/README.md), else never set it
      if ! old=$(engine_pin "$UPGRADE_FROM_SHA") || ! new=$(engine_pin "$PF_SHA"); then
        UPG_CLASS="engine-pin-unreadable"
        log "arm upgrade: an engine pin (runtime/engine.lock at the old release or at PF_SHA) is unreadable or not 64 hex: refused, no update was run"
        jobfail "arm upgrade: an engine pin is unreadable: no update was run"
        return 1
      fi
      [ "$old" = "$new" ] || { engine=1; log "arm upgrade: the two releases pin different engines: the site update runs with ENGINE_UPGRADE=1"; } ;;
  esac
  log "upgrade deploy $s start ($PF_SHA over $UPGRADE_FROM_SHA, tier $SITE_KIND)"
  ( cd "$PFD" && eval "export $line $TS"; export CONFORMANCE=on THROWAWAY=1 OBSERVABILITY=1 BUILD=1 WOO_ACTIVE=1
    unset ENGINE_UPGRADE; [ -z "$engine" ] || export ENGINE_UPGRADE=1
    case $SITE_KIND in
      approach-a|paid-dosql) deploy_site "$s" "$t" ;;   # a standalone Worker: deploy/wfp/site update has no site for it; the same deploy.sh run on the same NAME and R2 state: for approach A that IS the upgrade
      a) ( mysql_env "$t"; export KIND=a; deploy/wfp/site update "$s" ) ;;
      *) deploy/wfp/site update "$s" ;;
    esac ) > "$O/upgrade-deploy.log" 2>&1
  local rc=$? c=""
  if [ "$rc" != 0 ]; then UPG_CLASS=$(upgrade_log_class "$O/upgrade-deploy.log"); c=" class=$UPG_CLASS"; fi
  log "upgrade_deploy_exit:$rc site=$s$c"   # the site is its own word: joined to the key it can make a run of 32 characters, which the public log withholds
  return $rc
}
upgrade_log_class() {  # <upgrade-deploy.log>: ONE word from a FIXED list for a failed upgrade deploy (pagefeather#4108); no log text ever leaves. data-import | engine-refused | build-not-live | unreachable | home-check | upload | build-failed | install, else the word of add_log_class. The patterns are the fixed stop lines of deploy/deploy.sh, deploy/wfp/site and deploy/wfp/lib.sh (wait_site, wait_build)
  local f=$1 w
  # a database that may be PARTIAL outranks the failure that started the rollback
  if LC_ALL=C grep -aqE '^site [^ ]+: (DATA RESTORE FAILED|the data restore FAILED)' "$f" 2>/dev/null; then echo data-import; return 0; fi
  # the FIRST stop line wins: a rollback that follows prints its own wait lines
  w=$(LC_ALL=C awk '
    /^this run would build another engine than the site runs; refused\./ { print "engine-refused"; exit }
    /^site [^ ]+: upload failed:/ || /^deploy: the upload failed/ { print "upload"; exit }
    /^the new (build|worker build) [^ ]+ did not go live in / { print "build-not-live"; exit }
    /^could not reach [^ ]+ to read / || /^site [^ ]+: could not reach [^ ]+ to read the home page/ || /^the site did not answer in [0-9]+ s/ { print "unreachable"; exit }
    /^site [^ ]+: the site did not answer 200 after the update/ { print "home-check"; exit }
    /^build\.sh failed:/ || /^prepare\.sh failed/ || /^opcache\.sh failed/ || /^site [^ ]+: the build failed/ { print "build-failed"; exit }
    /^deploy: the WordPress install failed/ { print "install"; exit }
  ' "$f" 2>/dev/null)
  if [ -n "$w" ]; then echo "$w"; else add_log_class "$f"; fi
}
upgrade_old_add() {  # c15 (p-upgrade-a, 2026-12-16 18:11Z): the old release's grants guard answered HTTP 404 right after the deploy (a workers.dev propagation race; the old release cannot change). Only that exact refusal in the add log earns one more add after 30 s (deploy.sh: run the deploy again to carry on); any other failure, or a second failure, is today's STOP. ernst review 6379340184: on a MySQL tier the failed add stopped the tier and removed the site (failed_site_remove), so the retry first needs (F1) the tier.stop THIS add wrote cleared, and only once (F2) the remove is read back as finished: the site is out of ADDED (addsite and failed_site_remove keep that list; it is never hand-edited here). A remove that did not finish means no second add, and finalize removes the site
  local rc la=$O/add-$SITE_WP.log pre_stop=0 jl ADD_CLASS1   # ADD_CLASS1 is local: addsite reads it only during THIS call
  if [ -e "$ROOT/tier.stop" ]; then pre_stop=1; fi
  DEPLOY_TREE=$PFD_OLD addsite "$SITE_WP" wc; rc=$?
  [ "$rc" != 0 ] || return 0
  if grep -qF 'grants guard: GET /_sqlimport?grants=1 answered HTTP 404 after' "$la" 2>/dev/null; then
    cp "$la" "$la.attempt1" 2>/dev/null
    ADD_CLASS1=$(add_log_class "$la.attempt1"); jl=${ADD_FAIL_LINE:-}   # the first add's own line has no class1=; the second add's line carries class1=
    log "arm upgrade: the old-release add (attempt 1) exited $rc on the grants guard 404 (propagation race; first log kept as add-$SITE_WP.log.attempt1)"
    case " $ADDED " in *" $SITE_WP "*)
      if mysql_tier; then log "arm upgrade: the site $SITE_WP is still in the added list (its remove after the failed add did not finish): no second add; finalize removes it"; return "$rc"; fi ;;
    esac
    if [ -e "$ROOT/tier.stop" ]; then
      [ "$pre_stop" = 0 ] || { log "arm upgrade: tier.stop existed before this add: not cleared, no second add"; return "$rc"; }
      rm -f "$ROOT/tier.stop"; log "arm upgrade: cleared the tier.stop this add wrote (the site is gone: the remove finished)"
    fi
    log "arm upgrade: waiting 30 s, then the same add once more"
    sleep 30
    DEPLOY_TREE=$PFD_OLD addsite "$SITE_WP" wc; rc=$?
    log "arm upgrade: the old-release add (attempt 2) exited $rc"
    # the first attempt's own failure line stays only if the second one failed too; an add that built the site is not a failed job
    if [ "$rc" = 0 ] && [ -s "$ROOT/jobfail.txt" ]; then grep -vxF "$jl" "$ROOT/jobfail.txt" > "$ROOT/jobfail.new"; [ $? -le 1 ] && mv "$ROOT/jobfail.new" "$ROOT/jobfail.txt"; fi   # grep 1 = no line left; 2 or a failed write keeps the whole file
  fi
  return "$rc"
}
upgrade_resolve() {  # pagefeather#3165, #3166: fill UPGRADE_FROM_SHA (the newest stable v* tag below PF_SHA, never an -rc tag) and UPGRADE_DB_VERSION (the wp_db_version of the WordPress that PF_SHA builds) when the job named none; non-zero = refused, with the reason on stdout
  local tag wn wo dn do_ tbl=$PFD/tests/conformance/wp-db-versions.txt
  if [ -z "$UPGRADE_FROM_SHA" ]; then
    tag=$(git -C "$PFD" describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' --exclude '*-*' "$PF_SHA^" 2>/dev/null) || tag=""
    [ -n "$tag" ] || { echo "UPGRADE_FROM_SHA is not set and no stable v* tag lies below PF_SHA: refused"; return 1; }
    UPGRADE_FROM_SHA=$(git -C "$PFD" rev-parse --verify "$tag^{commit}" 2>/dev/null) || UPGRADE_FROM_SHA=""
    [[ $UPGRADE_FROM_SHA =~ ^[0-9a-f]{40}$ ]] || { echo "the tag $tag did not read back as a 40-hex commit: refused"; UPGRADE_FROM_SHA=""; return 1; }
    UPGRADE_FROM_TAG=$tag
  fi
  [ "$UPGRADE_FROM_SHA" != "$PF_SHA" ] || { echo "UPGRADE_FROM_SHA is PF_SHA: an upgrade from itself proves nothing: refused"; return 1; }
  wn=$(git -C "$PFD" show "$PF_SHA:runtime/build.sh" 2>/dev/null | sed -n 's/^WP_VERSION=\([0-9.]*\).*$/\1/p' | head -1)
  wo=$(git -C "$PFD" show "$UPGRADE_FROM_SHA:runtime/build.sh" 2>/dev/null | sed -n 's/^WP_VERSION=\([0-9.]*\).*$/\1/p' | head -1)
  dn=$([ -n "$wn" ] && [ -f "$tbl" ] && awk -v v="$wn" '$1 == v && $2 ~ /^[1-9][0-9]+$/ {print $2; exit}' "$tbl")
  do_=$([ -n "$wo" ] && [ -f "$tbl" ] && awk -v v="$wo" '$1 == v && $2 ~ /^[1-9][0-9]+$/ {print $2; exit}' "$tbl")
  if [ -z "$UPGRADE_DB_VERSION" ]; then
    [ -n "$dn" ] || { echo "UPGRADE_DB_VERSION is not set and the wp_db_version of WordPress ${wn:-unreadable} (runtime/build.sh at PF_SHA) is not in tests/conformance/wp-db-versions.txt: refused"; return 1; }
    UPGRADE_DB_VERSION=$dn
  fi
  [ -n "$do_" ] || { echo "the wp_db_version of the old release (WordPress ${wo:-unreadable}, runtime/build.sh at UPGRADE_FROM_SHA) is not in tests/conformance/wp-db-versions.txt: the expectation (moved or same) cannot be set: refused"; return 1; }
  if [ "$do_" = "$UPGRADE_DB_VERSION" ]; then UPGRADE_DB_MODE=same; else UPGRADE_DB_MODE=moved; fi   # same WordPress: db_version must stay equal; else it must move to UPGRADE_DB_VERSION
  return 0
}
upgrade_arm_run() {  # mr1214 #2547: the old release builds the site, content goes in, the release under test is deployed over it, upgrade-check.py reads it back; non-zero = it failed, and the job fails
  local APW STOK base rc t=WP
  base=$(site_url "$SITE_WP")
  UPG_WIN_START=$(date -u +%FT%TZ); log "arm upgrade window start $UPG_WIN_START (site $SITE_WP, $UPGRADE_FROM_SHA -> $PF_SHA)"
  git clone -q https://github.com/skyphusion-labs/pagefeather.git "$PFD_OLD" && ( cd "$PFD_OLD" && git checkout -q "$UPGRADE_FROM_SHA" ) || { log "arm upgrade: clone of the old release FAILED"; jobfail "arm upgrade: old clone failed"; return 1; }
  [ "$(git -C "$PFD_OLD" rev-parse HEAD)" = "$UPGRADE_FROM_SHA" ] || { log "arm upgrade: the old clone is not at $UPGRADE_FROM_SHA"; jobfail "arm upgrade: old clone is not at UPGRADE_FROM_SHA"; return 1; }
  upgrade_old_add || { log "arm upgrade: the old release did not build the site, STOP"; return 1; }
  site_secrets "$SITE_WP"
  ( ADMIN_PASSWORD="$APW" B="$base"; export ADMIN_PASSWORD B; cd "$PFD" && tmo 1800 python3 -I $C/upgrade-check.py seed "$O/upgrade-before.json" ) > "$O/upgrade-seed.log" 2>&1
  rc=$?; log "arm upgrade_seed_exit:$rc"
  [ $rc = 0 ] || { upgrade_failed_note seed "$O/upgrade-before.json" $rc; jobfail "arm upgrade: the seed on the old release failed (exit $rc)"; return 1; }
  upgrade_redeploy "$SITE_WP" "$t" || { jobfail "arm upgrade: the deploy of ${PF_SHA:0:12} over the site failed class=$UPG_CLASS"; return 1; }   # a full 40-hex sha makes the public line "[withheld: long token]" (#4108)
  ( ADMIN_PASSWORD="$APW" B="$base" EXPECT_DB_VERSION="$UPGRADE_DB_VERSION" EXPECT_DB_MODE="$UPGRADE_DB_MODE"; export ADMIN_PASSWORD B EXPECT_DB_VERSION EXPECT_DB_MODE; cd "$PFD" && tmo 1800 python3 -I $C/upgrade-check.py check "$O/upgrade-before.json" "$O/upgrade-after.json" ) > "$O/upgrade-check.log" 2>&1
  rc=$?; UPG_WIN_END=$(date -u +%FT%TZ); log "arm upgrade_check_exit:$rc window end $UPG_WIN_END"
  [ $rc = 0 ] || { upgrade_failed_note check "$O/upgrade-after.json" $rc; jobfail "arm upgrade: the check after the upgrade failed (exit $rc)"; }
  return $rc
}
trap finalize EXIT
# shellcheck disable=SC1090
if [ "${BOX_FINALIZE_ONLY:-}" = 1 ]; then [ -z "${BOX_TEST_BODY:-}" ] || . "$BOX_TEST_BODY"; exit 0; fi   # test hook

start_clean   # RV-1629c N2
PF_SHA=${PF_SHA:?set PF_SHA to the pagefeather commit to test (40 hex)}
case $PF_SHA in *[!0-9a-f]*) log "PF_SHA is not a 40-hex commit"; exit 9;; esac
[ ${#PF_SHA} = 40 ] || { log "PF_SHA is not a 40-hex commit"; exit 9; }
log "job start, pagefeather $PF_SHA"
# TM-BL1203 MUST 1, 3, 6: names, creds shape and tier are checked BEFORE the first apt, curl or API call
tier_preflight > "$ROOT/preflight.out" 2>&1 || {
  why=$(tr '\n' ';' < "$ROOT/preflight.out" | LC_ALL=C tr -cd '[:print:]' | cut -c1-1500)   # names only; no clone exists yet, so finalize cannot ship anything: STOP.txt is written here (RV-1685 m2)
  log "tier preflight REFUSED the run (no API call was made): $why"
  trap - EXIT; find "$O" "$OUT" -mindepth 1 -delete 2>/dev/null
  printf 'STOPPED: the tier preflight refused the run (exit 19, no API call was made): %s\n' "$why" > "$OUT/STOP.txt"; exit 19; }
log "tier $SITE_KIND, PF_TIER=$PF_TIER_VAL, arms: $ARMS"
export DEBIAN_FRONTEND=noninteractive
# First boot: cloud-init and unattended-upgrades hold the dpkg and apt locks, and a bare apt-get exits 100 on them (canary 2026-12-16,
# apt FAILED, exit 10). Wait for cloud-init (bounded 600 s), then make EVERY apt-get in this job wait up to 600 s for the lock,
# including the one the nodesource setup script runs itself, through an apt.conf.d drop-in. Bounded: a lock held longer still fails.
if command -v cloud-init >/dev/null 2>&1; then timeout 600 cloud-init status --wait >/dev/null 2>&1 || log "cloud-init status --wait did not finish: continuing, apt waits for the lock itself"; fi
printf 'DPkg::Lock::Timeout "600";\n' > /etc/apt/apt.conf.d/99box-lock-timeout 2>/dev/null || log "could not write the apt lock-timeout drop-in: the -o option on each apt command still applies"
apt-get -o DPkg::Lock::Timeout=600 update -q && apt-get -o DPkg::Lock::Timeout=600 install -yq git python3 curl unzip ca-certificates jq php-cli composer zip php-sqlite3 php-mbstring php-xml php-curl php-zip php-gd php-intl php-bcmath php-mysql mysql-client psmisc >/dev/null || { log "apt FAILED"; exit 10; }
node_install() {  # D7 (canary c13, 2026-12-16): the old piped fetch-and-run form let a failed fetch feed bash nothing (exit 0), the nodesource repo was never added, Ubuntu's own nodejs (no npm) installed and npm was missing. Fetch to a file, run it only if the fetch exited 0, then require node v24 and npm. Candidate gate (canary c15, 2026-12-16 18:07Z, box mr1214w-b05): the setup script exited 0 although its own index update could not reach the nodesource repo, apt kept Ubuntu's 18.19.1 as the candidate and the install read v18. Before the install, require the apt candidate of nodejs to be 24.x from deb.nodesource.com; if not, re-run the apt index update (4 tries, 15 s apart), then the setup script once more, then stop with the candidate and the update result named
  local s v nc_cand nc_pol nc_try nc_rc nc_ok nc_src nc_sd nc_s nc_f nc_w; s=$(mktemp); nc_rc=none; nc_ok=0
  curl -q -fsSL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 20 --max-time 120 -o "$s" https://deb.nodesource.com/setup_24.x || { log "node FAILED: the nodesource setup script could not be fetched (curl)"; rm -f "$s"; return 11; }
  # canary c18 (2026-12-16): the setup script printed "Unable to acquire the dpkg frontend lock" yet exited 0 and wrote no nodesource source file, so four index updates found nothing. Wait (bounded, 600 s) until no process holds the dpkg or apt lock, run the setup script, and treat "no nodesource.* source file after it" as the setup failing: run it again at once (3 runs) instead of spending index updates
  nc_sd=${NODESOURCE_SRC_DIR:-/etc/apt/sources.list.d}; nc_s=0; nc_f=0
  command -v fuser >/dev/null 2>&1 || log "node: fuser is not installed (psmisc): the dpkg lock is not asked before the setup script; the apt lock timeout and the source-file check still apply"
  while [ "$nc_s" -lt 3 ]; do
    nc_s=$((nc_s + 1)); nc_w=0
    while [ "$nc_w" -lt 40 ] && command -v fuser >/dev/null 2>&1 && fuser /var/lib/dpkg/lock-frontend /var/lib/dpkg/lock /var/lib/apt/lists/lock >/dev/null 2>&1; do nc_w=$((nc_w + 1)); sleep 15; done
    [ "$nc_w" = 0 ] || log "node: a process held the dpkg or apt lock; waited $nc_w x 15 s before setup run $nc_s"
    bash "$s" >/dev/null; nc_src=$?
    [ "$nc_src" = 0 ] || { log "node FAILED: the nodesource setup script exited non-zero ($nc_src)"; rm -f "$s"; return 11; }
    if ls "$nc_sd"/nodesource.* >/dev/null 2>&1; then nc_f=1; break; fi
    log "node: the setup script exited 0 but wrote no nodesource source file (run $nc_s of 3): running it again"
    sleep 15
  done
  [ "$nc_f" = 1 ] || { log "node FAILED: the nodesource setup script exited 0 three times and left no nodesource source file in $nc_sd"; rm -f "$s"; return 11; }
  nc_try=0
  while :; do
    nc_pol=$(apt-cache policy nodejs 2>/dev/null) || nc_pol=""
    nc_cand=$(printf '%s\n' "$nc_pol" | awk '/Candidate:/ { print $2; exit }')
    case $nc_cand in 24.*) grep -q 'deb\.nodesource\.com' <<<"$nc_pol" && { nc_ok=1; break; } ;; esac
    if [ "$nc_try" -ge 4 ]; then break; fi
    if [ "$nc_try" = 0 ]; then
      log "node: evidence: setup script exit $nc_src; nodesource source files [$(ls /etc/apt/sources.list.d/nodesource.* 2>&1 | tr '\n' ' ')]; policy lines [$(printf '%s\n' "$nc_pol" | grep -E 'Candidate|Installed|Packages' | tr '\n' ';')]"
    fi
    nc_try=$((nc_try + 1))
    log "node: the apt candidate for nodejs is [${nc_cand:-none}], not 24.x from deb.nodesource.com: index update try $nc_try of 4"
    sleep 15
    apt-get -o DPkg::Lock::Timeout=600 update -q >/dev/null 2>&1; nc_rc=$?
  done
  if [ "$nc_ok" != 1 ]; then
    log "node: the candidate is still [${nc_cand:-none}] after 4 index update tries (last rc $nc_rc): running the setup script once more"
    bash "$s" >/dev/null 2>&1 || log "node: the second setup run exited non-zero"
    nc_pol=$(apt-cache policy nodejs 2>/dev/null) || nc_pol=""
    nc_cand=$(printf '%s\n' "$nc_pol" | awk '/Candidate:/ { print $2; exit }')
    case $nc_cand in 24.*) grep -q 'deb\.nodesource\.com' <<<"$nc_pol" && nc_ok=1 ;; esac
  fi
  rm -f "$s"
  [ "$nc_ok" = 1 ] || { log "node FAILED: the apt candidate for nodejs is [${nc_cand:-none}], not 24.x from deb.nodesource.com, after 4 index update tries (last rc $nc_rc) and a second setup run; nodejs was not installed"; return 11; }
  apt-get -o DPkg::Lock::Timeout=600 install -yq nodejs >/dev/null || { log "node FAILED: the nodejs package install"; return 11; }
  v=$(node --version 2>/dev/null) || v=""
  case $v in v24.*) ;; *) log "node FAILED: node --version reads [${v:-none}], not v24.x"; return 11 ;; esac
  command -v npm >/dev/null 2>&1 || { log "node FAILED: npm is not installed after nodejs"; return 11; }
  npm install -g npm@11 >/dev/null || { log "node FAILED: npm install -g npm@11"; return 11; }
}
node_install || exit 11
curl -q -fsSL --retry 5 --retry-all-errors --retry-delay 3 --connect-timeout 20 --max-time 120 -o /tmp/tf.zip https://releases.hashicorp.com/terraform/1.17.2/terraform_1.17.2_linux_amd64.zip
echo "e6f16b2f0b137ee5729caa8c4e79a3bae4ee261acd198a1fcfa8584a6296605b  /tmp/tf.zip" | sha256sum -c - || { log "terraform checksum FAILED"; exit 12; }
unzip -oq /tmp/tf.zip -d /usr/local/bin terraform
log "versions: node $(node --version) npm $(npm --version) $(terraform version | head -1) $(python3 --version) $(php --version | head -1) $(uname -r)"
git clone -q https://github.com/skyphusion-labs/pagefeather.git "$PFD" && cd "$PFD" && git checkout -q "$PF_SHA" || { log "clone FAILED"; exit 13; }
log "pagefeather HEAD $(git rev-parse HEAD)"
if want_arm upgrade; then upgrade_resolve > "$ROOT/upgrade-resolve.out" 2>&1 || { why=$(tr '\n' ';' < "$ROOT/upgrade-resolve.out" | LC_ALL=C tr -cd '[:print:]' | cut -c1-600); log "upgrade arm refused before any API call: $why"; printf 'STOPPED: the upgrade arm refused (exit 26, no API call was made): %s\n' "$why" > "$OUT/STOP.txt"; exit 26; }; log "upgrade arm: from ${UPGRADE_FROM_TAG:-the named commit} $UPGRADE_FROM_SHA, expected db_version $UPGRADE_DB_VERSION ($UPGRADE_DB_MODE)"; fi
[ -f "$S/scan.py" ] && [ -f "$S/redact.py" ] && [ -f "$S/token-expiry.py" ] || { log "PF_SHA has no scan.py/redact.py/token-expiry.py: refusing to run a job whose outputs cannot be redacted"; exit 17; }
load_creds
boxlog_start
if [ -z "${BROWSER_RUN_TOKEN:-}" ]; then   # mr1214 #2548 (ernst sweep 2): the broker hands one token per box, with Browser Run Write on it (lead kinds.json); a hand-made creds.env may still name its own
  BROWSER_RUN_TOKEN=$CLOUDFLARE_API_TOKEN; export BROWSER_RUN_TOKEN; log "Browser Run: creds.env has no BROWSER_RUN_TOKEN, the box token is used for Browser Run"
fi   # here, right after load_creds: finalize (scan.py gather --need BROWSER_RUN_TOKEN) runs on every exit after this line, exit 24 included
vet_stop --env CLOUDFLARE_API_TOKEN,BROWSER_RUN_TOKEN --env-file "$ROOT/creds.env"   # #5200: before any API call and any site
stack_env || { log "stack_env refused the account: no API call was made"; exit 23; }   # RV-2072 B1: the account is proven BEFORE any token, verify or API call
if ! { az_ca_file && az_wait_host; }; then log "azure database host not usable, job FAILED before any API call: ${AZ_WAIT_WHY:-unknown}"; exit 24; fi   # exit 24: the host did not admit this box; nothing was made or added
printf %s "$BROWSER_RUN_TOKEN" > "$ROOT/br.token"; chmod 600 "$ROOT/br.token"
export PF_BROWSER=browser-run PF_BROWSER_RUN_ACCOUNT=$CLOUDFLARE_ACCOUNT_ID PF_BROWSER_RUN_TOKEN_FILE=$ROOT/br.token PF_WORKERS=1
# the token goes to curl by a config file read from a pipe, never in argv (RV-1629 N1)
cfapi() { curl -q -fsS -K <(printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN") "https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID/$1"; }
ver=$(cfapi tokens/verify) || ver=""
tid=$(printf %s "$ver" | jq -r .result.id)
[ -n "$tid" ] && [ "$tid" != null ] || { log "token verify FAILED"; exit 14; }
# RV-1629c: the token must outlive the run (the job's own time budget). Refuse to start if its expiry is earlier; say so if it cannot be read.
NSUITE=0; XTRA=0; for a in $ARMS; do case $a in wp|wc|wc-api) NSUITE=$((NSUITE + 1));; serial) XTRA=$((XTRA + 1800));; import) XTRA=$((XTRA + 5400));; upgrade) XTRA=$((XTRA + 3600));; cache) XTRA=$((XTRA + 2700));; latency) XTRA=$((XTRA + 900));; esac; done   # rc1212 #2232: the serial and cache arm bounds (1800; 2400 plus the 300 evidence read); lt1218: the latency arm bound, 900 s (round/kinds.py ARM_BOUND_S, and the tmo of latency_arm_run)
BUDGET=$((NSUITE * (ARM_SECS + REPEAT_SECS + REPEAT_EVIDENCE_SECS + 2 * (REPEAT_PREPARE_SECS + REPEAT_KILL_S) + 3 * REPEAT_PARSE_SECS) + XTRA + 3 * FINAL_SECS + 7200))   # each named suite arm at its time limit (ARM_SECS) plus the longest its repeat runs can take (#4732: each run to its KILL, two prepares, two reads), the serial and cache bounds, plus installs, adds and the finalize
log "token budget: $BUDGET s (ARM_SECS=$ARM_SECS per suite arm, $NSUITE suite arms)"
printf %s "$ver" | python3 -I "$S/token-expiry.py" --budget "$BUDGET"; texp=$?
[ $texp != 4 ] || { log "token expires before the run can end: refused (mint a token that outlives $BUDGET s)"; exit 18; }
AWS_SECRET_ACCESS_KEY=$(printf %s "$CLOUDFLARE_API_TOKEN" | sha256sum | cut -d" " -f1)
export AWS_ACCESS_KEY_ID=$tid AWS_SECRET_ACCESS_KEY
box_stack_make || { log "the box stack (the state bucket, and for a WfP tier the shared pieces) could not be made: job FAILED (what was made is removed by finalize)"; exit 25; }   # mr1214 #2548: a broker-named box makes the names the broker gave it; BEFORE the guard below reads the site map
if ! standalone; then sitemap_guard || exit 23; fi   # BEFORE the first site is added: the production site map is refused by id
TS="TURNSTILE_LOGIN=off TURNSTILE_LOSTPASSWORD=off TURNSTILE_SITEKEY=1x00000000000000000000AA TURNSTILE_SECRET=1x0000000000000000000000000000000AA HTTP_ALLOW_HOSTS=.wordpress.org,.woocommerce.com,.gravatar.com,cldup.com"
SUB=$(cfapi workers/subdomain | jq -r .result.subdomain)
log "workers subdomain read: ${SUB:+SET}"
# the sample store fixture: a presigned GET made on the box from the derived R2 key
PFD="$PFD" ROOT="$ROOT" python3 -I - <<'PY' || { log "fixture presign FAILED"; exit 15; }
import os, sys
sys.path.insert(0, os.environ["PFD"] + "/tools/box")
import presign
env = open(os.environ["PFD"] + "/tests/fixtures/sample-store.env").read()
key = [l.split("=",1)[1].strip() for l in env.splitlines() if l.startswith("SAMPLE_STORE_KEY=")][0]
bk = [l.split("=",1)[1].strip() for l in env.splitlines() if l.startswith("SAMPLE_STORE_BUCKET=")][0]
u = presign.presign("GET", "https://%s.r2.cloudflarestorage.com" % os.environ["CLOUDFLARE_ACCOUNT_ID"], bk, key, os.environ["AWS_ACCESS_KEY_ID"], os.environ["AWS_SECRET_ACCESS_KEY"], 600)
open(os.environ["ROOT"] + "/fixture.url", "w").write(u)
PY
curl -q -fsS -o "$ROOT/sample-store.sql.gz" -K <(printf 'url = "%s"\n' "$(cat "$ROOT/fixture.url")") && rm -f "$ROOT/fixture.url" && log "fixture fetched $(wc -c < "$ROOT/sample-store.sql.gz") bytes" || { log "fixture fetch FAILED"; exit 16; }

add_log_class() {  # <add log>: ONE word from a FIXED list that names why a site add failed; the box log line is public, so no log text ever reaches it (no host, account id, secret or URL). The words are listed in docs/engineering/conformance.md, "Add class words" (pagefeather#3026, #4185)
  local f=$1 g l w low re='answered HTTP ([0-9][0-9][0-9]) after'
  # the last line, without the two trailers that follow a stop: deploy.sh's "left behind" block and site add's own "the add failed after" line (#4185)
  l=$(LC_ALL=C awk '/^deploy stopped \(exit [0-9]+\) AFTER Terraform made the data plane/ { exit } /^site [^ ]+: the add failed after its Hyperdrive config was made;/ { next } /[^ \t\r]/ { l = $0 } END { print l }' "$f" 2>/dev/null | tr -d '\r')
  [ -n "$l" ] || { echo empty; return 0; }
  # the grants guard is not the last line of the log (deploy.sh prints its own REFUSED line after it), so it is read from the whole log
  g=$(grep -a '^grants guard: GET /_sqlimport?grants=1 answered HTTP' "$f" 2>/dev/null | tail -n 1)
  if [ -n "$g" ] && [[ $g =~ $re ]]; then
    case ${BASH_REMATCH[1]} in 404) echo grants-404;; 5*) echo grants-5xx;; *) echo grants-other;; esac; return 0
  fi
  if grep -aq '^grants guard: ' "$f" 2>/dev/null || grep -aqF 'the MySQL user is REFUSED (the grants guard' "$f" 2>/dev/null; then echo grants-other; return 0; fi
  # a_ocv_install's own stop lines (pagefeather#4070): site.sh prints a general line after them, so they are read from the whole log
  if grep -aq '^versions table: the status ' "$f" 2>/dev/null; then echo ocv-status; return 0; fi
  if grep -aq '^versions table: the install failed' "$f" 2>/dev/null; then echo ocv-install; return 0; fi
  if grep -aq '^versions table: installed, but the read-back' "$f" 2>/dev/null; then echo ocv-readback; return 0; fi
  # the stop lines of OUR scripts, each from the start of its line. The last one wins: a foreign reply or a tool's output comes before the stop. A build stop ends the read, because the build log's tail follows it
  w=$(LC_ALL=C awk '
    /^(build\.sh failed:|prepare\.sh failed|opcache\.sh failed|the PHP engine cannot be resolved|bundle size: missing |bundle size: [0-9.]+ MiB is over |b-dosql is not built|the remote assets check refused )/ || /^KIND=a: the build in .* is not an approach A build/ { w = "build-failed"; exit }
    /^(deploy: the upload failed|the dispatcher did not deploy to )/ || /^dispatcher [^ ]+ is not on the account after deploy/ { w = "upload" }
    /^site [^ ]+: the .*query-string redaction did NOT read back/ { w = "redact" }
    /^the site did not answer in [0-9]+ s; last: HTTP / || /^the dispatcher answered [0-9]+ (bad-entry|dispatch)[ :]/ { w = "unreachable" }
    /^deploy: the WordPress install failed/ || /^site [^ ]+: WordPress install or WooCommerce activation failed at / { w = "install" }
    /^site add [^ ]+: ADDED, but the post-install check FAILED/ { w = "post-check" }
    /^site [^ ]+: not every part is there after the add/ { w = "incomplete" }
    /^(bad site name |site [^ ]+ already exists, in part or in full|site [^ ]+: not every part could be read)/ { w = "refused" }
    /^(mysql_(transport|stage|budget)_(refused|changed): |KIND=a has no scheduled snapshot |  A Hyperdrive config named like this site already exists )/ { w = "refused" }
    /^(site [^ ]+: terraform init or the workspace select failed|site [^ ]+: terraform init of the (shared|site) root failed|site [^ ]+: its workspace could not be selected|tf_init: terraform init in .* failed (\(status [0-9]+\)|after [0-9]+ attempts)|site [^ ]+: the workspace list could not be read|site\.sh up [^ ]+: the shared stack has no kv_namespace_id output|the shared Terraform outputs did not read|the R2 bucket name is still blocked)/ { w = "terraform" }
    /^site [^ ]+: the grants guard could not read the grants/ { w = "grants-other" }
    END { print w }' "$f" 2>/dev/null)
  [ -z "$w" ] || { echo "$w"; return 0; }
  low=$(printf '%s' "$l" | tr '[:upper:]' '[:lower:]')
  case $low in
    *wrangler*|*'[error]'*|*'cloudflare api'*) echo wrangler;;
    *mysql*|*'error 1'[0-9][0-9][0-9]*|*'error 2'[0-9][0-9][0-9]*|*'access denied'*) echo mysql;;
    *'timed out'*|*timeout*|*etimedout*) echo timeout;;
    *) echo other;;
  esac
}
add_log_cause() {  # <add log>: "step=S", and for a stop in the site wait " http=NNN reason=R". S and R are words from FIXED lists, NNN is three digits: no log text reaches the public line (#4185, #4787). The step is the last header or result line that the ADD path of our scripts printed (the remove path's headers do not match); a grants guard refusal line is final
  LC_ALL=C awk '
    BEGIN { step = "none" }
    { sub(/\r$/, "") }
    /^(build\.sh failed:|prepare\.sh failed|opcache\.sh failed)/ { exit }
    /^== build/ { step = "build" }
    /^== terraform: / || /^== site [^ ]+: data plane and site map entry/ { step = "data-plane" }
    /^== site [^ ]+: user Worker [^ ]+ in / || /^== deploy/ { step = "user-upload" }
    /^== site [^ ]+: (dispatcher [^ ]+(, with | \(kind a)|phase B, routed |its cron-only copy [^ ]+ \(no route)/ { step = "dispatcher" }
    /^== site [^ ]+: wait for / { step = "site-wait" }
    /^== grants guard/ { step = "grants-guard" }
    # kind a on Workers for Platforms has no header for its guard (site.sh runs it after the site answered): the refusal names the step, and it ends the read, because the remove follows
    /^grants guard: / || /^site [^ ]+: (the grants guard could not read the grants|the MySQL user is REFUSED \(the grants guard)/ { step = "grants-guard"; exit }
    /^  the site answered HTTP [0-9]+ after / || /^== site [^ ]+: install WordPress/ || /^== (install|activate WooCommerce)/ { step = "install" }
    /^== measure/ { step = "measure" }
    /^site [^ ]+: up at / { step = "artifact" }
    /^site check http/ || /^site add [^ ]+: ADDED, but the post-install check FAILED/ { step = "site-check" }
    /^the site did not answer in [0-9]+ s; last: HTTP [0-9][0-9][0-9]/ {
      step = "site-wait"; s = $0; sub(/, body: .*$/, "", s)   # the body is the site text: it is never read
      match(s, /last: HTTP [0-9][0-9][0-9]/); wait = " http=" substr(s, RSTART + 11, 3)
      if (match(s, /, x-wfp-error [^,]+/)) { reason = substr(s, RSTART + 14, RLENGTH - 14); if (!(reason ~ /^(no-site|not-deployed|bad-entry|dispatch|moving)$/)) reason = "other" }
      else if (index(s, "Cloudflare edge error code")) reason = "edge-error"
      else reason = "none"
      wait = wait " reason=" reason
    }
    /^the dispatcher answered [0-9][0-9][0-9] (bad-entry|dispatch)[ :]/ { step = "site-wait"; split($0, p, /[ :]+/); wait = " http=" p[4] " reason=" p[5] }
    END { print "step=" step (step == "site-wait" ? wait : "") }' "$1" 2>/dev/null
}
addsite() {  # addsite <site> <suite>
  local s=$1 suite=$2 line="" t="" arm=""
  ADD_FAIL_LINE=""   # upgrade_old_add deletes this exact line from jobfail.txt: only THIS call may set it
  case $s in "$SITE_WP") t=WP; arm="wp";; "$SITE_WC") t=WC; arm="wc";; "$SITE_WCAPI") t=WCAPI; arm="wc-api";; "$SITE_STORE") t=STORE; arm="store";; esac
  if [ "$arm" = store ]; then store_needed || { log "no arm needs the store site: site $s is not added"; return 1; }
  else want_arm "$arm" || { [ "$arm" = wp ] && { want_arm import || want_arm upgrade; }; } || { log "arm $arm is not in ARMS: site $s is not added"; return 1; }; fi
  [ ! -e "$ROOT/tier.stop" ] || { log "tier stopped by an earlier refusal: site $s is NOT added"; jobfail "site $s not added: the tier was stopped"; return 1; }
  resources_add "$s" "$t"   # BEFORE the first create of this site (MUST 14): a box that dies leaves the list
  case " $ADDED " in *" $s "*) ;; *) ADDED="$ADDED $s";; esac   # once: a retried add of the same site must not list it twice
  if [ -z "${ADD_PLAIN:-}" ]; then   # ADD_PLAIN=1 (the import arm): a site made WITHOUT IMPORT_*, so its recorded build inputs are empty (#2511)
    line=$(set -o pipefail; bash $C/prepare-content.sh "$ROOT/content-$s" $suite | tail -1) || { log "prepare-content FAILED"; return 1; }
    case $line in IMPORT_CONTENT=*) ;; *) log "prepare-content gave no IMPORT_CONTENT= line: refused"; return 1;; esac
    case $line in *[\;\$\`\&\|\<\>\(\)\\\"]*) log "prepare-content line has a shell metacharacter: refused"; return 1;; esac
  fi
  log "site add $s start ($suite, tier $SITE_KIND)"
  local t0=$SECONDS
  ( cd "${DEPLOY_TREE:-$PFD}" && eval "export $line $TS"   # DEPLOY_TREE: the upgrade row builds the site from the OLD release's clone
    if [ -n "${ADD_PLAIN:-}" ]; then export THROWAWAY=1 OBSERVABILITY=1 BUILD=1 WOO_ACTIVE=0; else export CONFORMANCE=on THROWAWAY=1 OBSERVABILITY=1 BUILD=1 WOO_ACTIVE=${ADD_WOO:-1}; fi   # ADD_WOO=0: the clean wp site has no WooCommerce in its build (pagefeather#3512)
    [ -z "${DB_CLOCK_TICK:-}" ] || export DB_CLOCK_TICK   # pq1210 #2101: reaches deploy/deploy.sh, whose gate (#2099) refuses it on a live site
    [ -z "${OBJECT_CACHE_L2:-}" ] || export OBJECT_CACHE_L2
    [ -z "${BOOT_SQL_PREFETCH:-}" ] || export BOOT_SQL_PREFETCH   # bq1211 #2201: the flag runtime/boot-prefetch.mjs reads; deploy/ passes it on once #2246 lands
    deploy_site "$s" "$t" ) > $O/add-$s.log 2>&1
  local rc=$? secs=$((SECONDS - t0)); log "site_add_${s}_exit:$rc"
  # RV-1629c B1: a good add means terraform holds the site: read all 5 outputs NOW, while the per-run token is fresh
  if [ $rc = 0 ]; then ADDOK="$ADDOK $s"; register_site_values "$s" >> "$O/finalize-values.txt" 2>&1 || vet_fail; fi
  if [ $rc = 0 ] && mysql_tier; then   # MUST 6: the grants guard on EVERY MySQL site, approach A included, before any seed write
    grants_guard "$(site_url "$s")" "$(tf_out "$s" spike_token)" "$(cred "MYSQL_DATABASE_$t")" || rc=42
  fi
  if [ $rc = 0 ] && standalone; then   # the positive control for the state read-back at teardown (MUST 13): the probe must SEE the state now
    [ "$(state_code "$s")" = 200 ] || { log "state probe: the state object of $s does not read 200 after the deploy: a 404 at teardown would prove nothing"; jobfail "state probe has no positive control on $s"; }
  fi
  if [ $rc != 0 ]; then   # pagefeather#3026, #4185: this line of FIXED words is the only channel for the add log's cause (the log goes away with the box); pagefeather#3055: exit 42 is the job's own grants guard (the add log is the log of a deploy that PASSED), pagefeather#3054: class1 only from the fixed list
    local cls c1="" cz
    if [ $rc = 42 ]; then cls=grants-job; else cls=$(add_log_class "$O/add-$s.log"); fi
    if [ $rc = 42 ]; then cz=step=grants-guard; else cz=$(add_log_cause "$O/add-$s.log"); fi
    cz=${cz:-step=none}   # no add log to read (awk printed nothing)
    case ${ADD_CLASS1:-} in grants-404|grants-5xx|grants-other|ocv-status|ocv-install|ocv-readback|upload|redact|unreachable|install|build-failed|post-check|incomplete|refused|terraform|wrangler|mysql|timeout|empty|other) c1=" class1=$ADD_CLASS1";; esac
    ADD_FAIL_LINE="site add $s failed (exit $rc) class=$cls ${cz%% *} secs=$secs"   # class1= goes last: it is the field a cut may take
    case $cz in *" "*) ADD_FAIL_LINE="$ADD_FAIL_LINE ${cz#* }";; esac
    ADD_FAIL_LINE=$ADD_FAIL_LINE$c1
    log "$ADD_FAIL_LINE"   # at once: the line is out even if the box dies before the job verdict
    jobfail "$ADD_FAIL_LINE"
  fi
  # RV-1685 m1, m4: on a MySQL tier ANY failed or refused add stops the tier (deploy/wfp/site answers 2 after it removed a refused
  # site, 1 when that remove did not finish, 42 only inside site.sh; the exit code is not the test) and the site comes down NOW
  if [ $rc != 0 ] && mysql_tier; then : > "$ROOT/tier.stop"; failed_site_remove "$s"; fi
  grep -a "build id\|build-id\|^build" $O/add-$s.log | tail -3
  log "local build id: $(cat "$PFD/runtime/build/build-id.js" 2>/dev/null | tr -d '\n' | cut -c1-160)"
  return $rc
}
runarm() {  # runarm <label> <site> <suite> <seed-extra-env> [theme]
  local label=$1 site=$2 suite=$3 seedenv=$4 theme=${5:-}
  local base D=$ROOT/seed-$label-$site R=$ROOT/run-$label W arm_tier=$PF_TIER_VAL
  base=$(site_url "$site")
  case "$suite" in wc-api|wc-cpt) W=$ROOT/work-wc;; *) W=$ROOT/work-$suite;; esac   # same map as vps-run.sh: these suites run in the wc checkout (#1672)
  mkdir -p "$D"; chmod 700 "$D"
  local prev; prev=$(ls -t $ROOT/seed-*-$site/creds.env 2>/dev/null | head -1)
  local APW STOK; site_secrets "$site"
  log "arm $label seed start ($site $suite, from $( [ -n "$prev" ] && echo previous creds || echo terraform admin ))"
  # shellcheck disable=SC1090
  ( set -a; [ -n "$prev" ] && . "$prev"; set +a
    [ -n "$prev" ] && ADMIN_PASSWORD="$WP_PASSWORD" || ADMIN_PASSWORD="$APW"
    export ADMIN_PASSWORD B="$base" SPIKE_TOKEN="$STOK"
    # shellcheck disable=SC2163
    export "$seedenv"
    cd "$PFD" && python3 -I $C/seed.py "$D" ${theme:+--theme $theme} ) > $O/seed-$label.log 2>&1
  local sx=$?; log "arm ${label}_seed_exit:$sx"
  [ ! -f "$D/creds.env" ] || vet_stop --env-file "$D/creds.env"   # #5200: the passwords the seed made
  [ -s "$D/creds.env" ] && [ $sx = 0 ] || { [ $sx = 0 ] || seed_failed_note "$label" "$D" $sx; log "arm $label: SEED FAILED, STOP (no suite run)"; jobfail "arm $label seed failed"; return 1; }
  ( set -a; . "$D/creds.env"; set +a; python3 -I $C/runner.py prepare --suite $suite --base-url "$base" --cache on --run-dir "$R" ) > $O/prepare-$label.log 2>&1
  local px=$?; log "arm ${label}_prepare_exit:$px"; [ $px = 0 ] || { log "arm $label: prepare refused: STOP"; jobfail "arm $label prepare refused"; return 1; }
  log "arm $label BUILD CHECK: live site config for $site read at $(date -u +%FT%TZ)"
  [ "$label" != wc ] || email_option save "$base" "$D/creds.env" || log "arm $label: email editor option NOT saved (#4940)"
  log "arm $label run start"
  echo "arm $label PF_TIER=$arm_tier recording=$RECORDING" >> "$ROOT/arm-tier.txt"   # what this arm was given (BL1681-ANSWER); conditions.txt lists it
  PF_RECORDING=$RECORDING PF_KILL_AFTER=$((ARM_SECS + 600)) PF_TIER=$arm_tier timeout --signal=INT "$ARM_SECS" bash $C/vps-run.sh run $suite "$W" "$R" > $O/run-$label.log 2>&1
  local rx=$?; log "arm ${label}_run_exit:$rx end"
  [ $rx != 3 ] || boxlog_dead_rows "$label" "$R"
  # The time cap sends INT, not timeout's default TERM: Playwright writes report.json on INT (a partial report, the tests that ran) and dies with no report on TERM (measured, ca1216 #3024). No --kill-after: uutils timeout (the Ubuntu 26.04 runner has it) sends KILL at once when -k is given, so the INT never lands (rc 137, no report; measured in CI). INT reaches the whole group on GNU and on uutils. Without the report a cut arm has no stats, so the arm cut was read as a defect.
  # A Playwright that does not end on the INT is killed 600 s later from inside the group (kill_after in vps-run.sh, #4435).
  # Playwright exits 1 when tests fail (that is a result); anything else (a STOP 2 or 3, a timeout 124, a kill) is a failed run
  [ $rx = 0 ] || [ $rx = 1 ] || jobfail "arm $label run exit $rx"
  python3 -I $C/runner.py summarize --report "$R/report.json" --out "$O/results-$label.json" > $O/summarize-$label.log 2>&1
  local sm=$?; log "arm ${label}_summarize_exit:$sm"; [ $sm = 0 ] || jobfail "arm $label summarize exit $sm"
  boxlog_stop_lines "$label"
  [ $sm != 0 ] || arm_result_note "$label" "$(expected_total "$label" "$SITE_KIND")"
  cp "$R/report.json" "$O/report-$label.json" 2>/dev/null
  [ -s "$O/report-$label.json" ] || jobfail "arm $label: no report"
  [ ! -s "$O/report-$label.json" ] || total_ok "$label" "$O/report-$label.json" || jobfail "arm $label: test total $(report_total "$O/report-$label.json") is not the expected $(expected_total "$label" "$SITE_KIND") for tier $SITE_KIND: not measured"
  case $label in wp|wc|wc-api) if [ -s "$O/report-$label.json" ] && total_ok "$label" "$O/report-$label.json"; then repeat_step "$label" "$W" "$base" "$D/creds.env" "$arm_tier"; fi;; esac   # #4732: only for an arm whose total is right, while its site still exists
}
# #4732, epic #4733, TM-RP1226 N7 to N13: the failed tests of a suite arm run REPEAT_RUNS more times with recording off (the counted run), then once with recording on for later evidence
# (no count; its traces stay on this box). Only repeats-<arm>.json ships: names and numbers (repeats.py). Each run has its own folder under $ROOT, so the first report cannot change.
# Every command has a time limit, the step always returns 0 and it adds no job failure: a name without a count reads "not repeated", which COLLECT judges.
repeat_tier() { case $SITE_KIND in approach-a) echo p-approach-a;; paid-dosql) echo p-paid-dosql;; a) echo w-kind-a;; b-dosql) echo w-b-dosql;; *) echo none;; esac; }
repeat_name_secs() { case $1 in wp) echo 600;; *) echo 720;; esac; }   # one name of the counted run: 6 test timeouts of the pinned suite (wp 100 s, wc 120 s): 5 runs and the start
repeat_run() {  # repeat_run <suite> <work dir> <run dir> <base url> <creds.env> <PF_TIER> <seconds> <recording> [repeat each] [seconds of one name: one command for each filter]
  local rsuite=$1 rwork=$2 rdir=$3 rbase=$4 rcreds=$5 rtier=$6 rsecs=$7 rec=$8 each=${9:-}
  # shellcheck disable=SC1090
  ( set -a; . "$rcreds"; set +a; timeout "$REPEAT_PREPARE_SECS" python3 -I $C/runner.py prepare --suite "$rsuite" --base-url "$rbase" --cache on --run-dir "$rdir" --skip-welcome-guide ) > "$rdir.prepare.log" 2>&1 || return "$REPEAT_REFUSED_RC"
  # The 60 s of PF_TOTAL_SECS must stay: a name runs in its own process group (bounded, vps-run.sh), which the outer KILL does not reach, so its own KILL must come first.
  PF_SPECS_FILE=${rdir%/*}/filters PF_GREPS_FILE=${rdir%/*}/greps PF_REPEAT_EACH=$each PF_RECORDING=$rec PF_KILL_AFTER=$((rsecs + REPEAT_KILL_S)) PF_NAME_SECS=${10:-} PF_TOTAL_SECS=$((rsecs - 60)) PF_NAME_KILL=$REPEAT_KILL_S PF_TIER=$rtier timeout --signal=INT "$rsecs" bash $C/vps-run.sh run "$rsuite" "$rwork" "$rdir" > "$rdir.run.log" 2>&1
}
repeat_note() {  # repeat_note <arm> <counted|recorded> <exit of repeat_run>: fixed words and the number only, never text of a log
  if [ "$3" = "$REPEAT_REFUSED_RC" ]; then log "arm $1 repeats $2 run not started: prepare refused (exit $3)"; else log "arm $1 repeats $2 run exit $3"; fi
}
repeat_count() {  # repeat_count <arm> <ran|not-run>: the count file is written whole or not at all, so a later failure keeps the earlier one
  local X=$ROOT/repeat-$1
  timeout --signal=KILL "$REPEAT_PARSE_SECS" python3 -I $C/repeats.py count --plan "$X/plan.json" --reports "$X/counted" --arm "$1" --evidence "$2" --out "$X/counts.json" > "$X/count.log" 2>&1 && mv -f "$X/counts.json" "$O/repeats-$1.json"
}
# #4940: a suite run can leave the block email editor option at yes, and the repeats use the same site. The wc arm saves the value before its
# suite (seed.py --email-editor, the wc/v3 settings route of the seed) and writes it back before each repeat run. A restore that fails is one line
# of the box record; the repeats then keep the state the suite left, which adds no pass. One call is 60 s at most, inside the 7200 s of BUDGET.
email_option() {  # email_option <save|restore> <base url> <seed creds.env>
  local dir=${3%/*}/email-editor
  # shellcheck disable=SC1090
  ( set -a; . "$3"; set +a; B=$2 ADMIN_PASSWORD=${WP_PASSWORD-} timeout --signal=KILL 60 python3 -I $C/seed.py "$dir" --email-editor "$1" ) >> "$dir.log" 2>&1
}
repeat_option() {  # repeat_option <arm> <counted|recorded> <base url> <seed creds.env>
  [ "$1" = wc ] || return 0
  email_option restore "$3" "$4" || log "arm $1 repeats $2 run: email editor option NOT restored (#4940)"
}
repeat_step() {  # repeat_step <arm = suite> <work dir> <base url> <creds.env> <PF_TIER>; the output of the runs stays in $ROOT/repeat-<arm> (it holds test names)
  local label=$1 work=$2 base=$3 creds=$4 tier=$5 X=$ROOT/repeat-$1 ev=not-run rc
  # An earlier job on this root leaves reports here, and they must never count. The guard: the rm takes only ROOT/repeat-<arm>.
  [[ -n "${ROOT:-}" && $label =~ ^(wp|wc|wc-api)$ ]] || return 0
  rm -rf "${ROOT:?}/repeat-${label:?}" "${O:?}/repeats-${label:?}.json" || return 0
  mkdir -p "$X" && chmod 700 "$X" || return 0
  REPEATED="${REPEATED:-} $label"   # #4807: summary_step reads this folder for the lines of the failed repeats
  timeout --signal=KILL "$REPEAT_PARSE_SECS" python3 -I $C/repeats.py select --report "$O/report-$label.json" --arm "$label" --tier "$(repeat_tier)" --baseline "$PFD/tests/ci/name_baseline.json" --plan "$X/plan.json" --filters "$X/filters" --greps "$X/greps" > "$X/select.log" 2>&1 \
    || { log "arm $label repeats: the first report was refused, no counts"; return 0; }
  log "arm $label repeats: $(tail -n 1 "$X/select.log")"
  if [ -s "$X/filters" ]; then
    log "arm $label repeats counted run start (recording off, $REPEAT_SECS s at most)"
    repeat_option "$label" counted "$base" "$creds"
    repeat_run "$label" "$work" "$X/counted" "$base" "$creds" "$tier" "$REPEAT_SECS" off "$REPEAT_RUNS" "$(repeat_name_secs "$label")"; repeat_note "$label" counted $?
    repeat_count "$label" not-run   # a job that dies in the recorded run keeps the counts
    repeat_option "$label" recorded "$base" "$creds"
    repeat_run "$label" "$work" "$X/recorded" "$base" "$creds" "$tier" "$REPEAT_EVIDENCE_SECS" on; rc=$?; repeat_note "$label" recorded "$rc"
    case $rc in 0|1) [ ! -s "$X/recorded/report.json" ] || ev=ran ;; esac   # a run that was cut leaves a partial report: that is not "ran"
  fi
  repeat_count "$label" "$ev" || { log "arm $label repeats: the counts were refused"; return 0; }
  log "arm $label repeats: $(tail -n 1 "$X/count.log")"
}

seed_failed_note() {  # seed_failed_note <label> <seed dir> <exit>: ONE stream line naming the checks seed.json lists under failed (pagefeather#3600), and for a failed customer check two more: each request and what was read back, as closed words, and for the two writes (save,name) the engine counts of failed statements and lost writes when an answer had them (pagefeather#4818). COLLECT deletes seed.json and the seed log at teardown, so the line is all that survives. seed.py check names are fixed words; each is cut to a safe alphabet and 60 characters, with a space after every 24 token characters (line_ok withholds a run of 32), and the list to 150 characters with a count. A refused seed (#4937) gives the reason, step and HTTP status, and a second line with the engine headers. No seed.json (seed.py died first) is said, never guessed
  local names more
  names=$(python3 -I -c 'import sys, json, re
try:
    doc = json.load(open(sys.argv[1]))
    failed_l = doc.get("failed")
except Exception:
    print("no readable seed.json"); sys.exit(0)
refused = doc.get("refused")
if isinstance(refused, dict):
    def closed(v):
        return v if isinstance(v, str) and len(v) <= 24 and re.fullmatch("[a-z]+(-[a-z]+)*", v) else "other"
    status = refused.get("status")
    shown = "-" if status is None else str(status) if type(status) is int and 0 <= status <= 999 else "?"
    print("refused: reason=%s step=%s status=%s" % (closed(refused.get("reason")), closed(refused.get("step")), shown))
    heads = refused.get("headers")
    words = []
    for name in ("x-isolate-reset", "x-write-loss", "x-sql-failure", "x-platform-error", "x-overloaded"):
        v = heads.get(name) if isinstance(heads, dict) else None
        if v is not None:
            words.append(name + "=" + (v if isinstance(v, str) and re.fullmatch("[0-9]{1,4}|none|unknown|rolled-back|memory|storage|internal", v) else "other"))
    if words:
        print(" ".join(words))
    sys.exit(0)
if not isinstance(failed_l, list) or not failed_l:
    print("seed.json lists no failed check"); sys.exit(0)
names_l = [re.sub(r"([A-Za-z0-9_-]{24})(?=[A-Za-z0-9_-])", r"\1 ", re.sub(r"::+", ":", re.sub(r"[^A-Za-z0-9 ._=:()/-]", "_", str(item))[:60])) for item in failed_l]
kept = []
for nm in names_l:
    if len(",".join(kept + [nm])) > 150:
        break
    kept.append(nm)
dropped = len(names_l) - len(kept)
print(",".join(kept) + (" (+%d more)" % dropped if dropped else ""))
try:
    mine = [x_check for x_check in failed_l if str(x_check).startswith("customer:")]
    if mine:
        seen = doc["customer"]
        def word(v, allowed):
            return v if v in allowed else "other"
        def got(row):
            return word(row.get("got", "none"), ("new", "old", "none"))
        def req(x_req):
            row = seen.get(x_req)
            if row is None:
                return "none"
            status, code = row.get("status"), row.get("code")
            out = str(status) if type(status) is int and 0 <= status <= 999 else "?"
            if code is None:
                return out
            return out + "/" + (code if isinstance(code, str) and len(code) <= 31 and re.fullmatch("[a-z]+([_-][a-z]+)+", code) else "other")
        def signal(header, pattern):
            out = []
            for x_req in ("save", "name"):
                v = (seen.get(x_req) or {}).get(header)
                out.append("-" if v is None else v if isinstance(v, str) and re.fullmatch(pattern, v) else "other")
            return ",".join(out)
        dbfail, loss = signal("x-d1-failures", "[0-9]{1,4}"), signal("x-write-loss", "[0-9]{1,4}|none|unknown|rolled-back")
        signals = "" if (dbfail, loss) == ("-,-", "-,-") else " write_dbfail=%s write_loss=%s" % (dbfail, loss)
        fields = doc["checks"][mine[0]]["fields"]
        wrong = [x_field for x_field in ("username", "roles", "email", "first_name", "last_name", "name", "login") if fields.get(x_field) is False]
        lines = ["requests: " + " ".join("%s=%s" % (x_req, req(x_req)) for x_req in ("find", "save", "name", "read")),
                 "read back: answer=%s read=%s again=%s wrong=%s" % (word(seen.get("answer", "none"), ("new", "old", "none")), got(seen.get("read") or {}),
                     ",".join(got(x_row) for x_row in seen.get("again", [])[:2]) or "none", ",".join(wrong) or "none") + signals]
        print("\n".join(lines))
except Exception:
    pass' "$2/seed.json" 2>/dev/null) || names="seed.json not read"
  if [[ $names = "refused: "* ]]; then  # #4937: seed.py stopped before any write and said why
    log "seed $1 exit $3, ${names%%$'\n'*}"
    case $names in *$'\n'*) log "seed $1 refused headers: ${names#*$'\n'}" ;; esac
    return 0
  fi
  log "seed $1 exit $3, failed checks: ${names%%$'\n'*}"
  case $names in *$'\n'*) printf '%s\n' "${names#*$'\n'}" | while IFS= read -r more; do log "seed $1 customer $more"; done ;; esac
}
upgrade_failed_note() {  # upgrade_failed_note <seed|check> <upgrade json> <exit>: ONE stream line naming the failed checks of an upgrade-check.py file, with the HTTP status a check kept (#4937). The details (paths, counts) stay in the file. A missing or unreadable file is said, never read as a pass
  local names
  names=$(python3 -I -c 'import sys, json, re, os
try:
    checks = json.load(open(sys.argv[1]))["checks"]
    rows = [(k, v) for k, v in checks.items() if not (isinstance(v, dict) and v.get("ok") is True)]
except Exception:
    print("no readable " + os.path.basename(sys.argv[1])); sys.exit(0)
if not rows:
    print(os.path.basename(sys.argv[1]) + " lists no failed check"); sys.exit(0)
out = []
for name, row in rows:
    word = name if len(name) <= 24 and re.fullmatch("[a-z]+(-[a-z]+)*", name) else "other"
    status = row.get("status") if isinstance(row, dict) else None
    out.append(word + (" status=%d" % status if type(status) is int and 0 <= status <= 999 else ""))
kept = []
for nm in out:
    if len(",".join(kept + [nm])) > 150:
        break
    kept.append(nm)
print(",".join(kept) + (" (+%d more)" % (len(out) - len(kept)) if len(out) > len(kept) else ""))' "$2" 2>/dev/null) || names="$(basename "$2") not read"
  log "upgrade $1 exit $3, failed checks: $names"
}
preseed() {  # preseed <site> <theme>: a seed with no store reset, so the test plugins are active before the reset route is called
  local site=$1 theme=$2 D=$ROOT/seed-pre-$1
  mkdir -p "$D"; chmod 700 "$D"
  local APW STOK; site_secrets "$site"; PRESEED_RAN="${PRESEED_RAN:+$PRESEED_RAN,}$site"
  ( ADMIN_PASSWORD="$APW" B="$(site_url "$site")" SPIKE_TOKEN="$STOK"; export ADMIN_PASSWORD B SPIKE_TOKEN
    cd "$PFD" && python3 -I $C/seed.py "$D" --theme $theme ) > $O/seed-pre-$site.log 2>&1
  local px=$?; log "preseed_${site}_exit:$px (no store reset)"; [ ! -f "$D/creds.env" ] || vet_stop --env-file "$D/creds.env"; [ $px = 0 ] || { seed_failed_note "pre-$site" "$D" $px; jobfail "preseed $site exit $px"; }
}
preloaded_ready() {  # preloaded_ready <site>: the site add found the preloaded store installed ("already"), so the admin password is still the dump's: set the site's own (/_admin-password, #1375), then read the product count back. Non-zero = the arm does not run
  local s=$1 origin try r n want APW STOK
  origin=$(site_url "$s"); site_secrets "$s"
  want=$(sed -n 's/^SAMPLE_STORE_PRODUCTS=//p' "$PFD/tests/fixtures/sample-store.env" 2>/dev/null | head -1)
  [ -n "$want" ] || want=2609
  r=""; try=0
  while [ "$try" -lt 3 ]; do   # the token and the password reach curl by -K on stdin, never argv
    try=$((try + 1))
    r=$(printf 'header = "x-spike-token: %s"\nheader = "x-admin-password: %s"\nheader = "x-admin-user: admin"\n' "$STOK" "$APW" | curl -q -s -K - -m 120 -X POST -A pf-box-preload/1 "$origin/_admin-password") || r=""
    case "$r" in *'"ok":true'*) break;; esac
    [ "$try" -lt 3 ] && sleep "${PRELOAD_RETRY_S:-10}"
  done
  case "$r" in *'"ok":true'*) ;; *) log "preloaded store: /_admin-password did not answer ok on $s after $try tries: ${r:0:120}"; jobfail "preloaded store on $s: the admin password was not set"; return 1;; esac
  try=0; n=""
  while [ "$try" -lt 3 ]; do
    try=$((try + 1))
    n=$(curl -q -s -o /dev/null -D - -m 120 -A pf-box-preload/1 "$origin/?rest_route=/wc/store/v1/products&per_page=1&nocache=$RANDOM" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-wp-total"{print $2}') || n=""
    [ "$n" = "$want" ] && break
    [ "$try" -lt 3 ] && sleep "${PRELOAD_RETRY_S:-10}"
  done
  if [ "$n" != "$want" ]; then
    SAMPLE_STATUS="preloaded store NOT as expected on $s: Store API products ${n:-none}, want $want: the arm did not run"
    log "preloaded store: $SAMPLE_STATUS"; jobfail "preloaded store on $s: products ${n:-none}, want $want"; return 1
  fi
  SAMPLE_STATUS="$SAMPLE_STATUS; admin password set through /_admin-password; Store API products $n (want $want)"
  log "preloaded store: $SAMPLE_STATUS"
}
db_update_note() {  # db_update_note <db-update.log>: one short job-log note from the check lines (name=ok, name=FAIL and the detail of a FAIL), safe characters only, 32+ character runs replaced by (long), cut to 120: the whole log line must pass the stream's line_ok (240 with the timestamp)
  grep -a '^\(ok  \|FAIL \|db-update:\)' "$1" 2>/dev/null | sed -E 's/^ok +([A-Za-z0-9-]+).*$/\1=ok/; s/^FAIL ([A-Za-z0-9-]+): ?/\1=FAIL /; s/^db-update: /db-update=/' | tr '\n' ' ' | LC_ALL=C tr -cd 'A-Za-z0-9 ._,:()=/-' | sed -E 's/[A-Za-z0-9_-]{32,}/(long)/g; s/ +$//' | cut -c1-120
}
store_db_update() {  # pagefeather#3447: a preloaded sample store keeps the db_version of the WordPress that dumped it, so WordPress sends every wp-admin page to upgrade.php (a 302) until an administrator runs the update (docs/guide/adopt-existing-site.md, "Update the database if WordPress asks"). The serial and cache arms run BEFORE the wp arm's seed, which used to be the only place that ran it. This is that operator step, once, on the wp site, pinned to the wp_db_version of the WordPress PF_SHA builds. Non-zero = it failed, and the job fails
  local APW STOK base rc dbv wv tbl=$PFD/tests/conformance/wp-db-versions.txt
  wv=$(sed -n 's/^WP_VERSION=\([0-9.]*\).*$/\1/p' "$PFD/runtime/build.sh" 2>/dev/null | head -1)
  dbv=$([ -n "$wv" ] && [ -f "$tbl" ] && awk -v v="$wv" '$1 == v && $2 ~ /^[1-9][0-9]+$/ {print $2; exit}' "$tbl")
  [ -n "$dbv" ] || { log "store db update: the wp_db_version of WordPress ${wv:-unreadable} is not in tests/conformance/wp-db-versions.txt"; jobfail "store db update: no wp_db_version for this WordPress"; return 1; }
  base=$(site_url "$SITE_STORE"); site_secrets "$SITE_STORE"
  ( ADMIN_PASSWORD="$APW" B="$base" EXPECT_DB_VERSION="$dbv"; export ADMIN_PASSWORD B EXPECT_DB_VERSION; cd "$PFD" && tmo 900 python3 -I $C/upgrade-check.py update ) > "$O/db-update.log" 2>&1
  rc=$?; log "store db update exit:$rc (expected db_version $dbv): $(db_update_note "$O/db-update.log")"
  [ $rc = 0 ] || jobfail "store db update exit $rc"
  return $rc
}
serial_reason() {  # serial_reason <serial-run.log>: the text of the LAST line that starts with `serial-flow: FAILED: ` (serial-flow.py prints a step, a status and words, never a value, #2116), cut to printable safe characters and 140 of them; empty when the log has no such line
  local l
  l=$(grep -a '^serial-flow: FAILED: ' "$1" 2>/dev/null | tail -n 1 | cut -c1-400) || l=""
  l=${l#serial-flow: FAILED: }
  printf '%s\n' "$l" | tr -c 'A-Za-z0-9 ._,:()=/\n-' ' ' | sed -E 's/:{2,}/:/g; s/[A-Za-z0-9_-]{32,}/(long)/g; s/ +/ /g; s/^ //; s/ $//' | cut -c1-140
}
serial_arm_run() {  # pq1210 #2101: the serial arm on the wp site (the preloaded store is ready, the admin password is the site's own); non-zero = it failed, and the job fails
  local APW STOK base rc why
  base=$(site_url "$SITE_STORE"); site_secrets "$SITE_STORE"
  SERIAL_WIN_START=$(date -u +%FT%TZ); log "arm serial window start $SERIAL_WIN_START (site $SITE_STORE, $SERIAL_ROUNDS rounds)"
  ( ADMIN_PASSWORD="$APW" B="$base"; export ADMIN_PASSWORD B; cd "$PFD" && tmo 1800 python3 -I $C/serial-flow.py --rounds "$SERIAL_ROUNDS" --out "$O/serial.csv.txt" ) > "$O/serial-run.log" 2>&1
  rc=$?; SERIAL_WIN_END=$(date -u +%FT%TZ); log "arm serial_exit:$rc window end $SERIAL_WIN_END"
  if [ $rc != 0 ]; then
    why=$(serial_reason "$O/serial-run.log")   # the one line serial-flow.py wrote to be safe (#2116, #2382); teardown purges serial-run.log, so it goes to the job log and the jobfail text now (#3164)
    [ -z "$why" ] || log "arm serial reason: $why"
    jobfail "arm serial exit $rc${why:+: $why}"
  fi
  [ -s "$O/serial.csv.txt" ] || jobfail "arm serial: no serial.csv"
  return $rc
}
cache_arm_run() {  # ab1210 #2154: cache_check.py, approach A part alone (A1 to A11, #2157), then one x-oc-stats header and the /_ocversions answer; non-zero = it failed, and the job fails
  local APW STOK base rc=0 l2=off lg=$O/cache-check.log.txt
  [ "${OBJECT_CACHE_L2:-}" != 1 ] || l2=on
  [ -f "$PFD/runtime/tests/cache_check_a.py" ] || { log "arm cache: $PF_SHA has no runtime/tests/cache_check_a.py (#2157 is not in this sha): the arm does not run"; jobfail "arm cache: no cache_check_a.py at this sha"; return 1; }
  base=$(site_url "$SITE_STORE"); site_secrets "$SITE_STORE"
  CACHE_WIN_START=$(date -u +%FT%TZ); log "arm cache window start $CACHE_WIN_START (site $SITE_STORE, L2 $l2)"
  ( ADMIN_PASSWORD="$APW" B="$base" SPIKE_TOKEN="$STOK" STRICT_SKIPS=1 CACHE_ARM_L2=$l2 CACHE_CHECK_ONLY_A=1; export ADMIN_PASSWORD B SPIKE_TOKEN STRICT_SKIPS CACHE_ARM_L2 CACHE_CHECK_ONLY_A
    cd "$PFD" && tmo 2400 python3 -I runtime/tests/cache_check.py ) > "$lg" 2>&1
  rc=$?; log "arm cache_check_exit:$rc"
  [ $rc = 0 ] || jobfail "arm cache exit $rc"
  # a check that never ran reads like a pass: the A part prints its arm line and a summary, and no line may say FAIL
  grep -q '^A arm: L2=' "$lg" && grep -Eq '^[0-9]+ of [0-9]+ passed' "$lg" || { jobfail "arm cache: the log has no A part (arm line or summary)"; rc=1; }
  ( ADMIN_PASSWORD="$APW" B="$base" SPIKE_TOKEN="$STOK"; export ADMIN_PASSWORD B SPIKE_TOKEN; cd "$PFD" && tmo 300 python3 -I tests/conformance/oc-evidence.py "$O/oc-evidence.json" ) > "$O/oc-evidence.log" 2>&1
  local ex=$?; log "arm cache oc_evidence_exit:$ex"; [ $ex = 0 ] || { jobfail "arm cache: oc-evidence exit $ex"; rc=1; }
  CACHE_WIN_END=$(date -u +%FT%TZ); log "arm cache window end $CACHE_WIN_END"
  return $rc
}
LATENCY_SITE_READY=""   # set by store_site_arms: the store site is up and its store is ready, so a latency number would be a number of a real store (the latency arm measures the store site on every job, pagefeather#3555)
latency_arm_run() {  # lt1218 #2996, TM-LT1218: the fixed anonymous GET profile, once, after the last suite arm: ALWAYS on the store site SITE_STORE, never on a compatibility site (wp, wc, wc-api; pagefeather#3555, Conrad: baseline compatibility checks are not latency checks). NOT a verdict arm: it never calls jobfail (MUST 22). What it did is a state line in latency.txt that COLLECT reads as its own code.
  local rc=0 f=$O/latency.txt st site woo
  rm -f "$f"
  # the site is ALWAYS the store site; WOO is always set, never left to the site: a tier that runs a wc suite (WooCommerce supported) is measured on its WooCommerce pages (WOO=1), every other tier on plain pages (WOO=0). The ARMS word picks the page set only, never the site
  site=$SITE_STORE; woo=0; ! want_arm wc || woo=1
  case " $ADDOK " in *" $SITE_STORE "*) ;; *) log "arm latency: the store site was not added, the arm does not run"; return 0;; esac
  [ -n "$LATENCY_SITE_READY" ] || { log "arm latency: the store was not ready, the arm does not run"; return 0; }
  LATENCY_WIN_START=$(date -u +%FT%TZ); log "arm latency window start $LATENCY_WIN_START (site $site, WOO=$woo)"
  tmo -k 30 900 env -i PATH="$PATH" python3 -I "$C/latency_arm.py" --kind "$SITE_KIND" --site "$site" --woo "$woo" --sub "$SUB" --out "$f" > "$O/latency-run.log" 2>&1
  rc=$?
  log "arm latency_exit:$rc window end $(date -u +%FT%TZ)"
  if [ $rc != 0 ] && ! grep -q '^state ' "$f" 2>/dev/null; then   # a kill (124, 137) leaves no word of its own: say why the missing cells are missing
    case $rc in 124|137) st=ARM_TIMEOUT;; *) st=ARM_FAILED;; esac
    echo "state $st" >> "$f"
  fi
  return 0
}
store_site_arms() {  # the arms on the store site once its store is ready: the db update, serial (a site no arm has touched), then the cache arm, then the latency prep; each logs its UTC window (pq1210 #2101). A store failure ends the store arms in a canary (#3376 per site) and is never a wp failure (pagefeather#3512)
  local lw=0   # a WC job's latency arm measures WOO=1 pages: the store needs a product to buy first (pagefeather#3555)
  ! { want_arm latency && want_arm wc; } || lw=1
  LATENCY_SITE_READY=1; [ $lw = 0 ] || LATENCY_SITE_READY=""
  if want_arm serial || want_arm cache || [ $lw = 1 ]; then store_db_update; store_stop && return 0; fi   # pagefeather#3447: the store's db_version first, so serial and cache see the dashboard, not upgrade.php (the prep logs in to wp-admin too)
  want_arm serial && serial_arm_run
  store_stop && return 0
  want_arm cache && cache_arm_run
  [ $lw = 0 ] || { store_stop && return 0; latency_store_prep && LATENCY_SITE_READY=1; }   # LAST: the prep makes products, so serial (a site no arm has touched) and cache run before it
  return 0
}
latency_store_prep() {  # pagefeather#3555: the latency tiers with WOO=1 need a purchasable, in-stock product with no stock limit, and the pinned sample store has none (docs/engineering/sample-store-into-throwaway-mysql.md, section 4). Run the load tool's own SETUP=1 prep ONCE on the store site (5 Load Mug products), then read back that products() finds one. A failure is a STORE failure (the store arms end in a canary, the wp and wc rows stand) and the latency arm does not run; the arm itself stays SETUP=0
  local APW STOK base rc n
  base=$(site_url "$SITE_STORE"); site_secrets "$SITE_STORE"
  ( ADMIN_PASSWORD="$APW" B="$base" SETUP=1 WOO=1 LEVELS=1 BUYERS=0 ADMINS=0 CLEANUP=0 LOAD_MODE=nocache; export ADMIN_PASSWORD B SETUP WOO LEVELS BUYERS ADMINS CLEANUP LOAD_MODE; cd "$PFD" && tmo 600 env SECONDS=2 python3 -I tests/load/load.py ) > "$O/latency-prep.log" 2>&1
  rc=$?
  if [ $rc != 0 ]; then log "latency prep: the SETUP=1 run exit $rc, no latency arm"; jobfail "latency prep: SETUP=1 exit $rc"; return 1; fi
  n=$( ( B="$base"; export B; cd "$PFD" && tmo 120 python3 -I -c 'import sys; sys.path.insert(0, "tests/load"); import load; print(len(load.products()))' ) 2>/dev/null | tail -n 1)
  case $n in ''|*[!0-9]*|0) log "latency prep: no product qualifies after SETUP=1, no latency arm"; jobfail "latency prep: no purchasable product after SETUP=1"; return 1;; esac
  log "latency prep: SETUP=1 done, $n products qualify"
  return 0
}
store_stop() {  # a canary ends the STORE arms at the first store failure (the per-site form of #3376); a round runs them all. The wp suite is never behind it (pagefeather#3512)
  canary_mode && [ -s "$ROOT/storefail.txt" ] || return 1
  log "canary fail-fast, the store arms end: $(tr '\n' ';' < "$ROOT/storefail.txt")"
  return 0
}
store_arm_run() {  # pagefeather#3512: the store site, ONE place for every arm that needs the real sample store (serial, cache, latency). Every failure in it goes to storefail.txt (STORE_CTX), so it never changes the wp row
  store_needed || return 0
  STORE_CTX=1
  if addsite "$SITE_STORE" "wp wc"; then
    if [ "$WP_STORE" = preloaded ] && az_box; then   # azure: the job made the store database itself, so no lead could preload it; the job loads the store here
      if load_sample "$SITE_STORE"; then store_site_arms; else log "store site: SAMPLE STORE NOT LOADED, STOP (no store arm on an empty store)"; fi
    elif [ "$WP_STORE" = preloaded ]; then   # a MySQL tier has no working loader at v0.3.0; the lead loaded the store on the laptop before the box (BL1203-LEAD, D-K1)
      SAMPLE_STATUS="store preloaded by the lead into $(cred MYSQL_DATABASE_STORE) (no loader ran; this job did not load it)"
      log "store site: $SAMPLE_STATUS"
      if preloaded_ready "$SITE_STORE"; then store_site_arms
      else log "store site: the preloaded store is not ready, STOP (no store arm)"; fi
    elif load_sample "$SITE_STORE"; then
      store_site_arms
    else
      log "store site: SAMPLE STORE NOT LOADED, STOP (no store arm on an empty store)"
    fi
  fi
  STORE_CTX=""
}
where_probe_run() {  # where_probe_run <before|after>, pagefeather#4939: where the job ran. Its own process with the wp site's operator token on stdin (never argv, never the environment: a process that suite code left can read that), and in no variable outside this function. It runs no suite code, goes to that site only, and never fails the job
  [ -n "${WHERE_ON:-}" ] || return 0
  local APW STOK; site_secrets "$SITE_WP"
  [ -n "$STOK" ] || return 0
  printf '%s\n' "$STOK" | tmo 90 python3 -I "$C/where_probe.py" --kind "$SITE_KIND" --site "$SITE_WP" --sub "$SUB" --phase "$1" --out "$ROOT/where.txt" || log "where probe $1: not measured"
  return 0
}
where_probe_first() {  # before the wp suite; it also arms the probe after the last arm
  WHERE_ON=1; where_probe_run before
}
wp_arm_run() {  # pagefeather#3512: the wp suite on a CLEAN WordPress: a database the build installed itself, no dump, no WooCommerce, no store step, no other arm. Its verdict is its own: nothing on the store site can reach it
  want_arm wp || return 0
  if ADD_WOO=0 addsite "$SITE_WP" wp; then
    where_probe_first
    WP_WIN_START=$(date -u +%FT%TZ); log "arm wp window start $WP_WIN_START"
    runarm wp "$SITE_WP" wp "SEED_NO_WOO=1"
    WP_WIN_END=$(date -u +%FT%TZ); log "arm wp window end $WP_WIN_END"
  fi
}
import_arm_run() {  # mr1214, pagefeather#2511: the WfP kind a `site import` route (deploy/wfp/README.md steps 1 to 4) on one plain kind a site; the verdict lines go to import-result.txt, names and codes only
  local s=$SITE_WP res=$O/import-result.txt line="" p tgz=$ROOT/import-content.tar.gz dump=$ROOT/import-source.sql want n code dry_rc up_rc imp_rc plain_rc origin
  : > "$res"
  IMPORT_WIN_START=$(date -u +%FT%TZ); log "arm import window start $IMPORT_WIN_START (site $s, kind a)"
  ADD_PLAIN=1 addsite "$s" plain || { echo "add: FAILED (the plain kind a site was not made)" >> "$res"; log "arm import: the plain site was not added, STOP"; return 1; }
  echo "add: ok (made with no IMPORT_*)" >> "$res"
  line=$(set -o pipefail; bash $C/prepare-content.sh "$ROOT/content-$s" wp wc | tail -1) || { jobfail "arm import: prepare-content failed"; return 1; }
  case $line in IMPORT_CONTENT=*) ;; *) jobfail "arm import: prepare-content gave no IMPORT_CONTENT= line"; return 1;; esac
  case $line in *[\;\$\`\&\|\<\>\(\)\\\"]*) jobfail "arm import: prepare-content line has a shell metacharacter"; return 1;; esac
  p=${line#IMPORT_CONTENT=}; p=${p%% *}
  tar czf "$tgz" -C "$(dirname "$p")" "$(basename "$p")" 2> "$O/import-tar.log" || { jobfail "arm import: the wp-content archive was not made"; return 1; }
  gzip -dc "$ROOT/sample-store.sql.gz" > "$dump" 2> "$O/import-dump.log" && [ -s "$dump" ] || { jobfail "arm import: the dump was not read from the fixture"; return 1; }
  # step 1: the dry run; on a first run it exits 1 (the theme and plugins are not in the build yet), so the code is recorded, never a failure
  ( mysql_env WP; stack_env && cd "$PFD" && DRY_RUN=1 DUMP=$dump CONTENT=$tgz A_LOAD_VIA=mysql WORK=$ROOT/import-dry tmo 1800 deploy/wfp/site import "$s" ) > "$O/import-dry.log" 2>&1
  dry_rc=$?; echo "dry run: rc $dry_rc (1 is expected on a first run)" >> "$res"; log "arm import dry_rc:$dry_rc"
  # step 3, the #2511 step: the update with the IMPORT_* of the line and REPLACE_INPUTS=1; rc 0 and no "NOT recorded" line
  # The line names pf-conformance-throwaway.php, so deploy/conformance.sh wants CONFORMANCE=on and THROWAWAY=1 and the always-pass Turnstile pair ($TS), and WOO_ACTIVE=1 puts WooCommerce into the build the sample store needs (the site was added with WOO_ACTIVE=0; mr1214 c15, 2026-12-16)
  ( mysql_env WP; eval "export $line $TS"; export CONFORMANCE=on THROWAWAY=1 OBSERVABILITY=1 BUILD=1 WOO_ACTIVE=1 REPLACE_INPUTS=1 POST_CHECK=0; stack_env && cd "$PFD" && tmo 3600 deploy/wfp/site update "$s" ) > "$O/import-update.log" 2>&1
  up_rc=$?; log "arm import update_rc:$up_rc"
  echo "update with IMPORT_* and REPLACE_INPUTS=1: rc $up_rc" >> "$res"
  # the store is empty until the import runs (WooCommerce is built in, not active in the DB), so the post-install check of THIS update cannot pass (c16, 2026-12-16): it is skipped on purpose and the skip is recorded; the plain update below keeps the check
  if grep -aq 'the post-install check is SKIPPED' "$O/import-update.log"; then echo "update: post-install check SKIPPED on purpose (POST_CHECK=0, the store is empty before the import)" >> "$res"; else echo "update: the skip line was NOT printed" >> "$res"; jobfail "arm import: the post-install skip line was not printed"; fi
  if grep -aq 'NOT recorded' "$O/import-update.log"; then echo "update: build inputs NOT recorded (the #2511 defect)" >> "$res"; jobfail "arm import: the update did not record its build inputs (#2511)"; else echo "update: no NOT recorded line" >> "$res"; fi
  [ "$up_rc" = 0 ] || jobfail "arm import: site update exit $up_rc"
  # step 4: the import
  ( mysql_env WP; stack_env && cd "$PFD" && DUMP=$dump CONTENT=$tgz A_LOAD_VIA=mysql WORK=$ROOT/import-work tmo 3600 deploy/wfp/site import "$s" ) > "$O/import-run.log" 2>&1
  imp_rc=$?; log "arm import import_rc:$imp_rc"; echo "site import: rc $imp_rc" >> "$res"
  [ "$imp_rc" = 0 ] || jobfail "arm import: site import exit $imp_rc"
  origin=$(site_url "$s")
  want=$(sed -n 's/^SAMPLE_STORE_PRODUCTS=//p' "$PFD/tests/fixtures/sample-store.env" 2>/dev/null | head -1); [ -n "$want" ] || want=2609
  n=$(curl -q -s -o /dev/null -D - -m 120 -A pf-box-import/1 "$origin/?rest_route=/wc/store/v1/products&per_page=1&nocache=$RANDOM" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-wp-total"{print $2}') || n=""
  code=$(curl -q -s -o /dev/null -m 120 -A pf-box-import/1 -w '%{http_code}' "$origin/") || code=000
  echo "store api products: ${n:-none} of $want; home: HTTP $code" >> "$res"
  [ "$n" = "$want" ] || jobfail "arm import: Store API products ${n:-none}, want $want"
  [ "$code" = 200 ] || jobfail "arm import: home answered HTTP $code"
  # step 5: a plain update (no inputs) is accepted only when the build inputs of the import were recorded
  # No inputs and no WOO_ACTIVE (the recorded inputs are used), but the recorded TURNSTILE_SECRET must come again (a required secret, #558) and the recorded mu-plugin names the conformance content
  ( mysql_env WP; eval "export $TS"; export CONFORMANCE=on THROWAWAY=1; stack_env && cd "$PFD" && tmo 3600 deploy/wfp/site update "$s" ) > "$O/import-plain-update.log" 2>&1
  plain_rc=$?; log "arm import plain_update_rc:$plain_rc"; echo "plain update after the import: rc $plain_rc" >> "$res"
  [ "$plain_rc" = 0 ] || jobfail "arm import: the plain update after the import exit $plain_rc"
  IMPORT_WIN_END=$(date -u +%FT%TZ); log "arm import window end $IMPORT_WIN_END"
}
az_provision || { log "azure databases could not be made: job FAILED (what was made is dropped by finalize)"; exit 22; }   # before any site is added; a no-op unless MYSQL_PROVIDER=azure on a MySQL tier
if want_arm upgrade; then upgrade_arm_run; job_verdict; exit 0; fi   # mr1214 #2547: the upgrade row runs no suite
if want_arm import; then import_arm_run; else
# ---- wp on $SITE_WP (a CLEAN WordPress, pagefeather#3512) ----
bash $C/vps-run.sh install wp "$ROOT/work-wp" > $O/install-wp.log 2>&1; rc=$?; log "install_wp_exit:$rc"; canary_install wp $rc wp
wp_arm_run
canary_gate
# ---- wc on $SITE_WC (fresh store) ----
bash $C/vps-run.sh install wc "$ROOT/work-wc" > $O/install-wc.log 2>&1; rc=$?; log "install_wc_exit:$rc"; canary_install wc $rc "wc wc-api"
if addsite "$SITE_WC" wc; then
  preseed "$SITE_WC" twentytwentythree
  runarm wc "$SITE_WC" wc "SEED_RESET_STORE=1" twentytwentythree
fi
canary_gate
# ---- wc-api on $SITE_WCAPI (its own fresh store, no reset: a reset after an hour of wc cost the row, #1676) ----
if addsite "$SITE_WCAPI" wc; then
  preseed "$SITE_WCAPI" twentytwentythree
  runarm wc-api "$SITE_WCAPI" wc-api "SEED_X=1" twentytwentythree
fi
canary_gate
# ---- the store site: serial, cache and latency; LAST, so a store failure can never stand in front of a suite row (pagefeather#3512) ----
store_arm_run
fi
want_arm latency && latency_arm_run   # lt1218: after the last suite arm, before the verdict; its own state, never a job failure
where_probe_run after   # pagefeather#4939: after the last arm; the sites are still up
job_verdict
# the EXIT trap removes the sites, then redacts, scans and tars (finalize above)
