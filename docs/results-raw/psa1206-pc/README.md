# Tier a (PlanetScale) rows of the 60 pc-top plugins, sprint psa1206 (#1726)

These are the redacted rows behind the "Tier a (PlanetScale)" column of the table in [docs/engineering/plugins.md](../../engineering/plugins.md#the-top-60-plugins-sprint-pc1202-2026-12-05). Epic #1741. Measured 2026-12-08 and 2026-12-09.

- `verdicts.tsv`: one line per plugin, the 60 rows of the column, with the run that produced it.
- `runs/rows-<run>.jsonl`: the rows of one box, as the job shipped them: the plugin rows and one `pc-known-bad` control row per plugin.
- `runs/conditions-<run>.txt`: the conditions file of that box, as shipped. Its line "vantage: Vultr lax box" is wrong: every box ran in `ewr` (see "Vantage").

**Result.** 60 plugins measured: 38 works, 19 degraded, 3 breaks (wordfence, duplicator, google-listings-and-ads). The 60 control rows all read "breaks", as they must. 120 rows over 13 boxes.

## Method

- **One site, one plugin at a time.** Every plugin ran on the same kind a throwaway site `pc1202a`: a WfP site with a PlanetScale database (us-east, PS-10) behind Hyperdrive, placement `aws:us-east-1`, with `OBJECT_CACHE_VERSIONS=0` (PlanetScale has no versions table and no triggers). The store (2609 products, 900 orders, one identity) was loaded from the laptop and read back through the Store API before each run. Each plugin is a bundle (WooCommerce base, the plugin, the known-bad fixture) deployed over the base build, measured, and followed by the control.
- **Box.** A Vultr box per range of plugins, driven by `deploy/box/box.py` and `tests/plugins/pc1202-s2/` at the sha below (the box tool moved to `tools/` on main after this run). Plan `vhf-3c-8gb`, region `ewr`. The job builds in an untrusted phase (2 h limit), then a trusted job deploys, measures and ships `out.tgz`.
- **Between boxes** the site was restored to the base build (below) and read back: doctor passed, front page 200, worker id equal to the base id.

## The three checks that a row counts

All rows pass all three. The sha is `95c7d08e83a48f0eb0b8f46d2b50066ba1827117`.

1. **The box PF_SHA.** The box script `pc1202-s2-prep.sh` checks out `PF_SHA` and refuses to go on if `git rev-parse HEAD` differs (exit 13). A box that fails does not reach "build done". The driver also refused to create a box when its clone was not at `PF_SHA`, and read back the five values it filled into the prep script.
2. **The driver clone.** `psa1206-pc` is at `95c7d08e83a48f0eb0b8f46d2b50066ba1827117` (`git rev-parse HEAD`). Its reflog shows it moved there on 2026-12-08 03:21 -0500 (08:21Z), before the first row (2026-12-08).
3. **The live id at each job start.** Every box recorded the id of the site before its first deploy: `95c7d08e83a4-a-e43d4cb15-hot-wooprimed` in all 13 conditions files (the first line of each).

## The base, and why it was re-baselined

- **Base id:** `95c7d08e83a4-a-e43d4cb15-hot-wooprimed` (engine `05e0fc4c`, the lean engine default since #1556; `-hot` is the segment `runtime/build-id.sh` adds for it).
- The site was first built as `aa6beb057237-a-e187d5fa1-wooprimed` (engine `0af657c0`). The first run at `95c7d08e` (`a1h1`) stopped at exit 40: the site update refused, because the recorded engine (`0af657c0`) differs from the engine of the run (`05e0fc4c`). The site is a throwaway, so it was re-baselined on 2026-12-08 (about 14:0xZ) with `REPLACE_INPUTS=1` and `DROP_SETTINGS=TURNSTILE_SECRET`: doctor passed, three guest HIT. The prep record of the store (`aprep.rec`, 2026-12-07T02:52:35Z) still cites `aa6beb05`; the store did not change.

## Vantage, plan and region

`vhf-3c-8gb`, region `ewr` (Vultr New Jersey), read back from the create response of each box. The conditions file says "Vultr lax box"; that text is hard-coded and wrong (#1898).

## The 10-plugin split

A box builds all its plugins in the untrusted phase, which has a 2 h limit (#1897). A batch of 20 did not fit: run `a1w` primed 16 of 20 and `a1y` primed 19 of 20, the second on a `vhf-8c-32gb` box, so a larger plan did not help. The batches were therefore split into boxes of 10 plugins or fewer, and the boxes were run one after another, creating the next box when the previous box's credentials were released.

| run | BATCH (pc-top line) | plugins | outcome |
| --- | --- | --- | --- |
| a1h5 | 8-14 | 8 to 14 | final 2026-12-08 17:35Z |
| a1h6 | 1-6 | 1 to 6 | final 18:33Z |
| a1h7 | 16-20 | 16 to 20 | final 19:21Z |
| a1h8 | 21-30 | 21 to 30 | final 20:56Z |
| a1h9 | 31-40 | 31 to 40 | final 23:12Z |
| j41 | 41-41 | 41 | final 2026-12-09 08:19Z |
| j43 | 43-50 | 43 to 50 | final 09:46Z |
| j51 | 51-60 | 51 only | plugin 51 bricked the site (exit 4); row kept |
| j54 | 53-60 | 53 to 60 | final 12:44Z |
| r52 | 52-52 | 52 | final 13:06Z (retry) |
| r7 | 7-7 | 7 | final 13:32Z (retry) |
| r15 | 15-15 | 15 | final 13:55Z (retry) |
| r42 | 42-42 | 42 | final 14:20Z (retry) |

A range must be contiguous (`untrusted.sh` takes `BATCH N-M`), so plugins 7, 15, 42 and 52 each ran in a box of their own.

## Edge cache not measured

On kind a, `OBSERVABILITY=1` (which the job needs to read Workers Observability logs) makes guest pages miss the edge cache, on the base build too (#1857, #1859). After each update the job reads the operator pages (they pass) and the guest pages (no HIT), writes "edge cache not measured" to the conditions file and goes on. This is a condition of the harness, not a verdict on a plugin: no plugin is marked degraded for it. **Limit: on kind a we could not measure whether a plugin breaks edge caching.**

## Row notes

- **7 akismet** was measured at 5.7.2. The zip was re-published upstream after the pin (the first box, `a1h3`, refused it: live sha `a098f4ed`, pin `e76d9ad6`). It was re-pinned on 2026-12-09 (#2046). Only the readme "Tested up to" line and the zip timestamps differ. The old zip came from the Wayback Machine and was compared in memory with `zipfile`, not extracted. The `r7` box had the new sha through an override after its `PF_SHA` check.
- **15 duplicate-page 4.5.9 and 42 wp-file-manager 8.0.7** were measured at the original pin. The versioned zip URL is 404 (measured 2026-12-08, twice, and on 2026-12-09); the unversioned zip (the fallback in `tests/plugins/fetch.sh`) reads the pinned sha.
- **51 google-listings-and-ads** bricked the site (exit 4). Its row is kept. The store was checked (the Store API read 2609 products) and the base build was restored (2026-12-09 10:06Z) before the next run.
- **52 woocommerce-payments** ran twice. The first run (`j53`, range 52-60) timed out after 180 s on `post-new.php` in the build's file trace (`file-trace: STOP: no answer ... within 180 s (curl -q exit 28)`), before any plugin step, so it is a harness timeout and not a plugin result. It passed on the retry (`r52`). The row is the retry.
- **Elementor (1) and jetpack (16)** break on the Azure column with a php-fatal and work here. The cause was not investigated.

## Every stop and decision

Rules (from the final run plan): a missed credentials window, the build limit, a refused fetch, exit 4 and any other stop each had a fixed action; all other stops were reported before any fix.

Before the final plan (all of these ended without a row for this table):
- `a1` and `a1r`: the job's token-age guard (exit 18), then a failure after the trap. Fixed by #1852 (PR #1854).
- `a1s`: the terraform secrets of `pc1202a` could not be read; its state was local. The lead moved it to the R2 state.
- `a1t`: the guest page-cache check failed after an update, because of `OBSERVABILITY=1`. Fixed by #1857 (PR #1858): the job now logs "edge cache not measured" and goes on. #1859 is the open question why observability stops the edge store.
- `a1u`: duplicate-post 4.7 was re-published upstream; re-pinned (PR #1864).
- `a1v`: the build id `-hot` segment was refused by the harness regexes. Fixed by #1877 (PR #1885).
- `a1w` and `a1y`: the 2 h build limit (#1897).
- `a1x`: created on a wrong plan by mistake and destroyed unreleased.

In the final plan:
- `a1h1` (1-10): exit 40, engine mismatch. Re-baselined (above).
- `a1h2` (11-20): destroyed unreleased, because it held plugin 15 and the pinned zip is 404. Plugins 15 and 42 were set aside (both zips 404), then measured later in the retry slot.
- `a1h3` (1-10): the fetch of plugin 7 was refused (zip sha mismatch). The pins of all 60 were checked: only 7 mismatched; 15 and 42 returned 404. Plugin 7 was dropped from the range and measured later as `r7`.
- `a1h4` (1-6): stop rc 34. The bindings check refused the Hyperdrive config because it was not named `wp-wfp-pc1202a`. The lead renamed the config; the #1787 path was not passed by the job (#1953).
- `a1h5` to `a1h9`: no stop. The site was restored to the base between boxes.
- `a1h10` (41): the box was created on 2026-12-08 21:59Z, but the driver was not started. The chain waited on a log file name that did not exist, so the base restore after `a1h9` did not run until 2026-12-09 08:10Z and the site stayed on the `a1h9` build in between (no job ran in that time). The box showed no marker after 10 h and was destroyed unreleased; the cause of the missing marker was not determined. Plugin 41 ran as `j41`.
- `j41`, `j43`: no stop. Base restored after each.
- `j51` (51-60): exit 4 on plugin 51 (see row notes). Store read back, base restored, rest re-run as 52-60.
- `j52` (52-60): the box stopped at its start: "creds.env lacks the key PC_ADMIN_PASSWORD_A", because the store-prep record file it was given (`aprep2`) was not written. No plugin ran.
- `j53` (52-60): build timeout at plugin 52 (see row notes). No plugin ran.
- `j54` (53-60): no stop. Plugin 52 and then 7, 15, 42 were retried alone (`r52`, `r7`, `r15`, `r42`), no stop; the base was checked after each.

## Limits

- One run per plugin; no repeat measurement.
- A feature step ran for 7 plugins only (3 ok, 4 fail); 53 are `not-run`.
- Edge caching is not measured (above).
- All 60 ran at one placement (`aws:us-east-1`) against one database, on one vantage.
- The causes of `ours-other` and `not classified` are not diagnosed; the tier a statement-failures are #1715.
