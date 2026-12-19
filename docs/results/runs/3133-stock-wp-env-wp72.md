## #3133 stock wp-env at the WordPress 7.2 suite pin (sprint ca1216)

Run 2026-12-19 UTC (run `ca1216s72b`) from main `d0aa4f1f36be85ce82ed8149adc6facbde26e84e`. The job is `tools/box/jobs/cf1209-stock/job.sh` (sha256 `1a40267b8a4aa3735c671352542f64ad970bcbe0fb7ed26d0df6f584eb90c776`). It ran on a throwaway Vultr `vhf-3c-8gb` box in lax with no credentials. `tools/box/box.py` created, fetched and destroyed the box, and the destroy read back gone. No Pagefeather code ran: this is stock wp-env in Docker.

Why: the #2068 stock rows ran at WP 7.1.5 (wordpress-develop `984163c9`, 22 wp tests). The Pagefeather rows now run the WP 7.2 suite pin, so the stock reference must run it too. Until now the README compared a WP 7.2 column with a WP 7.1.5 reference.

Pins in this run (`docs/results-raw/ca1216s72/stock-wp/conditions.txt.gz`): wordpress-develop `790d8bafc313b3d151e7bb8f0e87749a56c2038e` (WP 7.2), woocommerce `67e007c3c4cca5725e056ddaaa2ed2fb0e282045` (the same as #2068), gutenberg `616b106293ce00eda335743991c001e58e8f3db3`. The exclude lists hash as in `docs/results-raw/ca1216s72/stock-wp/exclude-and-pins.txt.gz`. Node 24.24.0, Docker 29.1.3, PHP 8.3.6 on the box.

What is different from #2068:
- The wp suite at the 7.2 pin has 118 tests, not 22. Its WordPress column total is therefore not comparable with a row at another total, and the generated README block says so.
- wp ran on Playwright 1.65.1 with Chrome for Testing 159.0.8154.6. wc and wc-api ran on Playwright 1.61.1. The box held Chrome for Testing 149.0.7827.55 and 159.0.8154.6 (`chromium-wc.txt.gz`).

wc against #2068 stock wc, per test (the same 229 tests in both runs, read from `results-wc.json.gz` here and `docs/results-raw/cf1209/stock-wc/results-wc.json.gz`):
- 5 fail in both runs: cart/cart.spec.ts (blocks cart; classic cart; can undo product removal in classic cart), onboarding/add-product-task.spec.ts (displays options for different product types), settings/colour-picker-swatch-height.spec.ts (swatch height with the WP 7.0 body class).
- 6 pass in #2068 and fail now (new at WP 7.2): email-editor/email-editor-loads.spec.ts (Can edit and save content; Can preview in new tab; Can send test email), email-editor/email-editor-reset-template.spec.ts (Can reset a customized email template to default), email/editor-tracking-selectors.spec.ts (Check selectors for tracking events), product/product-tags-attributes.spec.ts (can see products showcase).
- 0 fail in #2068 and pass now.

wc-api: the same 3 tests fail as in #2068, all in api-tests/settings/settings-crud.test.ts (can retrieve all email settings options; can retrieve all tax settings options; can retrieve all settings groups).

These are the failures of stock itself. They are the SUITE class for any Pagefeather row that fails the same test. This run did not read the cause of the 6 new wc failures.

Scan: the box ran `tests/conformance/redact.py` and `scan.py check` (control ok, 30 files scanned, 0 findings, 0 value forms because the run held no credential). On the laptop, `python3 -I tests/conformance/scan.py check` ran over the unzipped copy of both folders before gzip: control ok, 25 files scanned, 0 with a finding, 0 value forms. A job.log copy with a planted token shape was flagged (`scan.py scan`, exit 1), so the scan can go red here.

| Id | Plan | Date (UTC) | Wrangler | Command | Result |
| --- | --- | --- | --- | --- | --- |
| #3133 stock wp | stock wp-env (Docker, WP 7.2), no Pagefeather | 2026-12-19 | n/a | Job `tools/box/jobs/cf1209-stock/job.sh` at main d0aa4f1f36be85ce82ed8149adc6facbde26e84e (PR #3138 fixed its wp total), run `ca1216s72b`, Playwright 1.65.1, Chrome for Testing 159.0.8154.6, 1 worker, 06:36:55Z to 06:44:58Z | **118 of 118 expected, 0 unexpected**, skipped 0. A new total: #2068 stock wp was 22 of 22 at WP 7.1.5. Raw: `docs/results-raw/ca1216s72/stock-wp/`. |
| #3133 stock wc | stock wp-env (Docker, WP 7.2), no Pagefeather | 2026-12-19 | n/a | As the stock wp row, Playwright 1.61.1, 06:45:52Z to 07:11:00Z | **218 of 229 expected, 11 unexpected**, skipped 0. #2068 stock wc was 224 of 229 (5 unexpected). The 5 of #2068 fail again; 6 are new at WP 7.2 (email-editor-loads x3, email-editor-reset-template x1, email/editor-tracking-selectors x1, product-tags-attributes "can see products showcase"). Raw: `docs/results-raw/ca1216s72/stock-wc/`. |
| #3133 stock wc-api | stock wp-env (Docker, WP 7.2), no Pagefeather | 2026-12-19 | n/a | As the stock wc row, `PF_TIER=Hyperdrive` (as #2068), 07:11:00Z to 07:13:13Z | **211 of 214 expected, 3 unexpected**, skipped 0. The same 3 settings-crud tests fail as in #2068. Raw: `docs/results-raw/ca1216s72/stock-wc/`. |
