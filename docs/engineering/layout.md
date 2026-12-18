# Repository layout inventory (epic #1841, step 1)

This page is step 1 of the layout epic ([#1841](https://github.com/skyphusion-labs/pagefeather/issues/1841)). It moves no file. It classes every top-level entry, every `deploy/*`, `tests/*` and `spikes/*` entry, and every `docs/*.md` and `docs/*/` entry, and it names the invocation paths checked for each. Measured at `origin/main` `df58682`. The later steps of the epic read this page.

Where a row says `dead?`, no caller was found on every path listed for it. That is a question for the lead, not a verdict. Nothing here is called dead.

Step 5 (the docs split) moved the docs this page names. Where a row below names a moved doc, the path is its new location; the measurement itself was taken at `df58682`, before the move.

## How to read the tables

- **Class:** `product` (it ships or it runs a deploy), `tooling` (measurement or repo upkeep), `research` (a spike kept for reference), `docs-guide`, `docs-engineering`, `docs-research`, or `dead?`.
- **Target:** the path under the #1841 layout (`runtime/`, `deploy/`, `tools/`, `tests/`, `research/`, `docs/guide/`, `docs/engineering/`, `docs/research/`). `stays` means the path does not change. A docs target names a directory; the file name does not change.
- **Invocation paths checked** lists what was found, by the categories below. A path that is absent from the cell had zero hits.
  - `CI: <workflow>:<job> L<line>+<n>`: the first matching line and the count of further matching lines in that job. `header` means lines outside any job (the trigger, `env:`, comments). Job ids are the keys under `jobs:`.
  - `scripts`: non-test code and shell that names the path. `tests`: test files that name it. `config`: tracked `.toml`, `.tf`, `.tftpl`, `.hcl`, `.json`, `.yml`, `.env`, `.txt`, `.tsv` and `.lock` files that name it. Wrangler routes, crons and Durable Object bindings, and terraform, are all in `config`. The `deploy/release` bundle builder is in `scripts`.
  - `links`: Markdown links that resolve to the path, and plain mentions of the full path. Root README, AGENTS, CONTRIBUTING, `docs/README.md`, the guide pages and the engineering index are named; other docs are counted.
  - A `~` before a name means the match is by file name only (a script that sources `$WFP/../x.sh` has no full path in it).
- The method is a string match, plus a resolver for relative Markdown links. A mention is not a caller; a reader must open the line before trusting a row. A path built in code from pieces (`os.path.join(ROOT, "spikes", "b2-wordpress")`, `../b2-wordpress`, `$APP/...`) is missed by the full-path match. The section "How many references move" counts those separately.

## Findings that change the plan

1. **The epic's tooling list is partly wrong.** `deploy/heap-probe.sh`, `deploy/fault-inject.sh`, `deploy/object-time.sh`, `deploy/db-query-timeout.sh`, `deploy/summarize.py` and `deploy/purge-budget` are on the deploy path. `deploy.sh`, `render-conf.sh` and `wfp/lib.sh` source or call them, and `purge-budget` is a Worker that `wfp/up.sh` deploys. Only `bench`, `box` and `results` are tooling or data by this evidence. Moving the six would break `source` lines. They stay in `deploy/`.
2. **`spikes/c1-woo-container` is not "not built or deployed".** `deploy.sh` accepts `VARIANT=c1` (line 104), `deploy/variants/c1.sh` deploys the directory, `deploy/import/c1.sh` imports into it, `deploy/terraform/c1.tf` provisions for it, and `ci.yml:ci` runs its tests (lines 737 to 745 and 936 to 937). The epic puts it in `research/`, and `docs/engineering/README.md` lists Approach C1 under History as "Retired (#214)", but the code still deploys it. That needs a ruling.
3. **The epic 363 is the total, not the outside count.** `git grep -lF 'spikes/b2-wordpress'` finds 363 files in all (the epic says 363 elsewhere): 178 are inside `spikes/b2-wordpress` and 185 are outside it. The plain grep also misses 26 more files that name the directory in pieces (list below).
4. **A path-keyed gate that would go quiet.** `opcache-build.yml` job `changes` (line 46) decides whether the heavy build runs with `grep -E '^(spikes/b2-wordpress/|deploy/deploy\.sh$|deploy/wr$|deploy/tools/|...)'`. After `git mv spikes/b2-wordpress runtime` that regex matches nothing, the build is skipped and the job still reports success (`opcache-build.yml:244` to `248` accept a skip). Nothing fails. The move PR must change that regex in the same commit and prove the build runs. The same quiet failure is in the `paths:` filters: `release-bundle.yml:20` and `:21` name `spikes/b2-wordpress/opcache-a.sh` and `build-id.sh`, and after the move a change to those two files no longer triggers that workflow. A `working-directory: spikes/b2-wordpress` step (38 lines, in ci.yml, opcache-build.yml and pagefeather-engine.yml) fails loud on a missing directory; `pagefeather-engine.yml:633` and `:634` also fail loud (`$lock does not exist`).
5. **A path list that would shrink without an error.** `deploy/tests/curl-q-test.sh:64` reads `git ls-files 'deploy' 'tests' 'spikes' '.github/workflows'`. A missing `spikes` pathspec is ignored by `git ls-files`, and `runtime` would be left out of the scan. Add `runtime` and `research` to that list in the same PR.
6. **`deploy/results` is an output directory.** `deploy/deploy.sh:479` and `deploy/variants/c1.sh:475` write new JSON files there. Moving it changes those two writers, or the next deploy recreates `deploy/results`.
7. **Two names clash.** The new top-level `tools/` and the existing `deploy/tools` (the pinned wrangler package for `deploy/wr`; `opcache-build.yml:46` keys on it too) are different things. `deploy/tools` stays.
8. **The old `index-js-map.md` page** was titled "Map of spikes/b2-wordpress/index.js" and named `spikes/b2-wordpress` on 28 lines. Step 3 rewrote it; later #2010 replaced it with `docs/engineering/engine-map.md` (pagefeather#1993) and deleted it.
9. **Docs not linked from the guide or the root README.** 14 top-level `docs/*.md` files (not counting the 7 "This page moved" stubs, which no page links) have no inbound link from the root README, `docs/README.md`, a guide page, AGENTS.md or CONTRIBUTING.md. The epic says 18; with the stubs the count is 21. Check one name: `git grep -nF 'NAME.md' -- README.md docs/README.md docs/guide AGENTS.md CONTRIBUTING.md` prints nothing for each file in question 7.
10. **A full-path match missed a live caller once.** `tests/upload` looked unreferenced until a search by file name found `tests/conformance/wasm-mib-read-test.py:153`, which builds the path in pieces and runs `upload_ceiling.py` (CI runs that test at `ci.yml:333`). Every `dead?` row was then re-checked by file name and by path pieces.

## Tables

### Top level

| Path | Class | Target | Invocation paths checked |
| --- | --- | --- | --- |
| `.github/` | tooling | `stays` | Read by GitHub in place. The workflows are the CI rows named throughout this file; the issue templates and the PR template are read by GitHub. Scripts that name `.github/workflows` as a path list: deploy/tests/curl-q-test.sh:64, deploy/release/tests/release-notices-test.sh, engine notices. **Note:** GitHub reads it in place. Its workflows are the CI rows below. |
| `.gitignore` | tooling | `stays` | CI: codeql.yml:analyze L73; tests: deploy/onboard/tests/onboard-test.mjs; links: only from deploy/onboard/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Repo config; stays at the root. |
| `ACCESSIBILITY.md` | docs-guide | `stays` | links: README.md **Note:** Root community file. |
| `AGENTS.md` | docs-engineering | `stays` | links: only from CLAUDE.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Root agent guide; the epic exit criteria say it describes the layout. Its `Spike config` section names `spikes/b2-wordpress/wrangler.toml`. |
| `CLAUDE.md` | docs-engineering | `stays` | links: docs/guide/onboarding.md **Note:** One-line pointer to AGENTS.md. |
| `CODE_OF_CONDUCT.md` | docs-guide | `stays` | links: CONTRIBUTING.md **Note:** Root community file. |
| `CONTRIBUTING.md` | docs-guide | `stays` | links: AGENTS.md, README.md; 2 other doc(s) **Note:** Root contributor guide; exit criteria say it describes the layout. |
| `LICENSE` | product | `stays` | scripts: engine/notices/SOURCE, engine/notices/lean-bundle/SOURCE.in, engine/notices/lean/SOURCE; tests: engine/tools/licenses-test.py; config: engine/licenses.tsv, engine/notices/LICENSES/compiler-rt.txt, engine/notices/LICENSES/libiconv.txt, engine/notices/LICENSES/libpng.txt (+3 more); links: CONTRIBUTING.md, README.md **Note:** Shipped in the bundle and the engine release. |
| `NOTICE` | product | `stays` | CI: ci.yml:ci L72+1; pagefeather-engine.yml:build L125; pagefeather-engine.yml:publish L614; release-bundle.yml:package L49+1; release-bundle.yml:publish L112+1; scripts: deploy/release/build-bundle.sh, deploy/release/package-notices.sh, engine/notices/lean-bundle/SOURCE.in, engine/tools/licenses.py, engine/tools/publish-lean.sh; tests: deploy/release/tests/bundle-notices-test.sh, deploy/release/tests/release-notices-test.sh (+3 more); config: engine/notices/LICENSES/compiler-rt.txt, engine/notices/LICENSES/libpng.txt; links: README.md; 3 other doc(s) **Note:** Shipped in the bundle and the engine release. |
| `README.md` | docs-guide | `stays` | CI: ci.yml:ci L974; scripts: deploy/deploy.sh, deploy/oneclick/vendor/provision/server-config.mjs, deploy/provision/cli.mjs, deploy/provision/server-config.mjs, deploy/release/build-bundle.sh (+3 more); tests: deploy/onboard/tests/preflight-test.mjs, deploy/release/tests/bundle-manifest-test.mjs (+5 more); config: docs/results-raw/bl1203/appa-repeat/conditions.txt, docs/results-raw/bl1203/appa/conditions.txt, docs/results-raw/bl1203/bdosql-repeat/conditions.txt, docs/results-raw/bl1203/bdosql/conditions.txt (+3 more); links: AGENTS.md, CONTRIBUTING.md, docs/guide/cost.md, docs/guide/limits.md, docs/guide/operator.md; 6 other doc(s) **Note:** Root product page; tests/ci/readme_conformance.py checks a generated block in it (ci.yml:ci). |
| `SECURITY.md` | docs-guide | `stays` | config: .github/ISSUE_TEMPLATE/bug.yml, .github/ISSUE_TEMPLATE/config.yml; links: CONTRIBUTING.md **Note:** GitHub reads it from the root. |
| `VERSION` | product | `stays` | CI: m1-mysql-schema.yml:schema L50; release-bundle.yml:header L12+1; scripts: deploy/release/build-bundle.sh, spikes/b2-wordpress/php/hyperdrive-db.php, spikes/b2-wordpress/php/hyperdrive-mysqli.php, spikes/b2-wordpress/sql-import.js; tests: deploy/import/tests/sqlimport-endpoint.mjs, deploy/import/tests/sqlimport-prefix.mjs (+5 more); config: tests/a2/results/probe-20261106T003222Z.json, tests/a2/results/probe-20261106T003249Z.json, tests/a2/results/probe-20261106T003532Z.json; links: only from deploy/release/README.md, docs/research/approach-a2.md, docs/engineering/releasing.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Release input: ci.yml, release-bundle.yml and deploy scripts read it. |
| `deploy/` | product | `deploy/` | Aggregate row. Every entry is in the deploy table below. **Note:** Mixed; see the deploy table. Product by default, with the tooling dirs named there. |
| `docs/` | docs-engineering | `docs/` | Aggregate row. Every entry is in the docs table below. **Note:** Mixed; see the docs table. |
| `engine/` | product | `engine/` | CI: ci.yml:ci, codeql.yml:analyze, opcache-build.yml:opcache-build-run and every job of pagefeather-engine.yml (its `paths:` filter is engine/** and itself). Release: deploy/release/build-bundle.sh and engine/tools/publish-lean.sh. **Note:** The PHP wasm build; the epic keeps it in place. |
| `site/` | docs-guide | `stays` | Referenced only by `site/assets/logo.svg` in README.md (the logo img). `site` is too common a word to string-match; this row was checked with `git grep -n "site/assets"` and `git grep -n "site/README"`. **Note:** Holds only a README and `assets/logo.svg`; the root README.md shows that logo. |
| `spikes/` | research | `removed` | Aggregate row. Every entry is in the spikes table below. **Note:** Four entries plus a README; see the spikes table. The directory is gone at the end of the epic. |
| `tests/` | product | `tests/` | Aggregate row. Every entry is in the tests table below. **Note:** Tests of the product; see the tests table. |

### deploy/

| Path | Class | Target | Invocation paths checked |
| --- | --- | --- | --- |
| `deploy/README.md` | docs-engineering | `stays` | CI: ci.yml:ci L919; scripts: deploy/deploy.sh, deploy/email-sending.sh, deploy/variants/c1.sh, spikes/c1-woo-container/worker.js; links: README.md, docs/engineering/README.md, docs/guide/README.md, docs/guide/cost.md, docs/guide/limits.md, docs/guide/start-here-mysql.md (+1); 1 other doc(s) **Note:** The deploy reference; AGENTS.md and the root README link it. |
| `deploy/a-cron.mjs` | product | `stays` | scripts: ~deploy/wfp/kind-a.sh, ~spikes/b2-wordpress/a-purge.mjs, ~spikes/b2-wordpress/index.js; tests: ~spikes/b2-wordpress/tests/a-cron-off.test.mjs, ~spikes/b2-wordpress/tests/a-cron-wiring.test.mjs (+5 more); config: ~spikes/b2-wordpress/wrangler.toml |
| `deploy/a-settings.sh` | product | `stays` | CI: ci.yml:ci L90; scripts: deploy/a-cron.mjs, deploy/deploy.sh, deploy/lib/memory-reuse.sh, deploy/lib/remote-packs.sh, deploy/oneclick/vendor/provision/wp-site-config.mjs (+8 more); tests: deploy/provision/tests/a-cache-inputs-test.mjs, deploy/tests/a-remote-test.sh (+18 more); links: only from deploy/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index |
| `deploy/bench/` | tooling | `tools/bench` | links: only from docs/results.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Zero hits in:** CI workflow, script caller, test caller, wrangler/terraform/config; no route, cron or Durable Object binding names it (every tracked .toml and .tf is in the config scan); not in the release bundle (deploy/release/* scanned with the scripts); also re-checked by each file name and by path pieces such as `"tests", "tx"`: zero. **Note:** dead? by the rule (no caller). It is a manual LAMP baseline rig; its README documents the manual run and docs/results.md row "LAMP baseline" cites it as the config. Not a caller. Workflow lines naming `woo.py` mean spikes/b2-wordpress/tests/woo.py, a name collision. **Ruled:** to tools/bench (ruling 2). |
| `deploy/box/` | tooling | `tools/box` | CI: ci.yml:ci L759+1; tests: tests/conformance/box-job-test.sh, tests/load/ps-load-job.sh (+1 more); config: docs/results-raw/bl1203/appa-repeat/conditions.txt, docs/results-raw/bl1203/appa/conditions.txt, docs/results-raw/bl1203/bdosql-repeat/conditions.txt, docs/results-raw/bl1203/bdosql/conditions.txt (+1 more); links: only from docs/engineering/conformance.md, docs/results-raw/bl1203/README.md, docs/results.md (+1 more); none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Measurement box runner for conformance (tests/conformance/box-job.sh calls it; ci.yml:ci runs its tests). |
| `deploy/conformance.sh` | product | `stays` | scripts: deploy/wfp/lib.sh, deploy/wfp/site, deploy/wfp/site.sh, deploy/wfp/up.sh, ~deploy/deploy.sh (+1 more); tests: deploy/tests/conformance-test.sh, deploy/wfp/tests/conformance-early-test.sh (+2 more); links: only from docs/engineering/conformance.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Sourced by deploy.sh and wfp/lib.sh: it refuses conformance content on a live site. It is a guard, not a tool. |
| `deploy/db-query-timeout.sh` | product | `stays` | scripts: ~deploy/a-settings.sh, ~deploy/render-conf.sh, ~deploy/wfp/kind-a.sh **Note:** The epic lists it for tools/. It is sourced by a-settings.sh, render-conf.sh and called from wfp/kind-a.sh, so it is on the deploy path. Stays. |
| `deploy/deploy-upload.sh` | product | `stays` | scripts: ~deploy/deploy.sh; tests: deploy/tests/serving-version-test.sh, ~deploy/tests/deploy-url-test.sh (+1 more) |
| `deploy/deploy-url.sh` | product | `stays` | scripts: deploy/deploy.sh; tests: deploy/tests/deploy-url-test.sh, ~deploy/tests/serving-version-test.sh |
| `deploy/deploy.sh` | product | `stays` | CI: deploy-workers.yml:header L19; deploy-workers.yml:deploy L153; ci.yml:ci L90+1; scripts: deploy/a-settings.sh, deploy/conformance.sh, deploy/deploy-upload.sh, deploy/deploy-url.sh, deploy/fault-inject.sh (+51 more); tests: deploy/tests/a-remote-test.sh, deploy/tests/a-settings-test.sh (+54 more); config: deploy/tests/a-render/bench-overflow.toml, deploy/tests/a-render/bench.toml, ~deploy/terraform/main.tf, ~deploy/terraform/versions.tf (+3 more); links: AGENTS.md, docs/engineering/README.md, docs/guide/README.md, docs/guide/framework.md, docs/guide/onboarding.md, docs/guide/plugins-and-themes.md (+2); 22 other doc(s) **Note:** The top-level deploy script; AGENTS.md and deploy-workers.yml name it. |
| `deploy/destroy.sh` | product | `stays` | CI: ci.yml:ci L918; scripts: deploy/lib/custom-domain.sh, deploy/lib/gone-wait.sh, deploy/wfp/down.sh, ~deploy/tf-backend.sh, ~deploy/variants/c1-destroy.sh (+4 more); tests: deploy/tests/destroy-test.sh, deploy/wfp/tests/gone-wait-test.sh (+6 more); config: ~deploy/terraform/c1.tf, ~deploy/terraform/variables.tf; links: docs/guide/start-here-mysql.md, docs/guide/start-here.md; 5 other doc(s) |
| `deploy/doctor` | product | `stays` | CI: ci.yml:ci L119+2; scripts: deploy/doctor-lib/doctor.py, deploy/doctor-lib/site-check.sh, deploy/oneclick/vendor/provision/site-check.mjs, deploy/provision/cli.mjs, deploy/provision/site-check.mjs (+3 more); tests: deploy/doctor-lib/tests/doctor-test.py, deploy/doctor-lib/tests/site-check-test.sh (+4 more); links: docs/guide/framework.md; 3 other doc(s) **Note:** Operator command. |
| `deploy/doctor-lib/` | product | `stays` | CI: ci.yml:ci L124+3; scripts: deploy/doctor, deploy/oneclick/vendor/provision/site-check.mjs, deploy/provision/site-check.mjs; tests: deploy/provision/tests/site-check-test.mjs, tests/plugins/pc1202-s2/pc1202-s2-prep.sh (+3 more); config: tests/plugins/pc-events-fixtures/events-ok.json; links: only from deploy/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index |
| `deploy/email-sending.sh` | product | `stays` | links: only from deploy/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Zero hits in:** CI workflow, script caller, test caller, wrangler/terraform/config; no route, cron or Durable Object binding names it (every tracked .toml and .tf is in the config scan); not in the release bundle (deploy/release/* scanned with the scripts); also re-checked by each file name and by path pieces such as `"tests", "tx"`: zero. **Note:** dead? by the rule. deploy/README.md line 145 documents it as an operator command; that is a doc mention, not a caller. **Ruled:** stays in deploy/, a documented operator command (ruling 2). |
| `deploy/fault-inject.sh` | product | `stays` | scripts: deploy/conformance.sh, deploy/heap-probe.sh, deploy/render-conf.sh, deploy/wfp/lib.sh, deploy/wfp/site (+4 more); tests: deploy/tests/fault-inject-test.sh **Note:** The epic lists it for tools/. It is sourced by deploy.sh and render-conf.sh and used by wfp/lib.sh and wfp/site.sh. A guard on the deploy path. Stays. |
| `deploy/heap-probe.sh` | product | `stays` | scripts: deploy/wfp/lib.sh, deploy/wfp/site_settings.py, spikes/b2-wordpress/index.js; tests: deploy/tests/heap-probe-test.sh, deploy/wfp/tests/render-test.sh; links: only from deploy/wfp/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** The epic lists it for tools/. It is sourced by wfp/lib.sh (HEAP_PROBE flag guard). Stays. |
| `deploy/import/` | product | `stays` | CI: ci.yml:ci L44+6; m1-mysql-schema.yml:header L11; m1-mysql-schema.yml:schema L55+2; scripts: deploy/import.sh, deploy/wfp/build_inputs.py, deploy/wfp/r2_temp.py, deploy/wfp/snapshot.py, spikes/b2-wordpress/build.sh (+5 more); tests: deploy/wfp/tests/r2-temp-test.sh, tests/conformance/prepare-content-test.sh (+1 more); links: docs/guide/onboarding.md, docs/guide/plugins-and-themes.md; 4 other doc(s) |
| `deploy/import.sh` | product | `stays` | CI: ci.yml:ci L284; scripts: deploy/import/c1.sh, deploy/import/content.sh, deploy/import/mysql-login.sh, deploy/import/mysql.sh, deploy/import/remote-export.sh (+11 more); tests: tests/a/id-zero.sh, tests/fixtures/sample-store-source.sh (+5 more); links: only from deploy/README.md, deploy/import/README.md, deploy/wfp/README.md (+5 more); none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index |
| `deploy/install.sh` | product | `stays` | scripts: deploy/deploy.sh, deploy/wfp/site.sh; tests: deploy/tests/install-retry-test.sh, ~deploy/tests/activate-installed-test.sh |
| `deploy/lib/` | product | `stays` | scripts: deploy/a-settings.sh, deploy/deploy.sh, deploy/destroy.sh, deploy/oneclick/vendor/provision/wp-site-config.mjs, deploy/provision/wp-site-config.mjs (+5 more); tests: deploy/provision/tests/memory-reuse-provision-test.mjs, deploy/tests/a-remote-test.sh (+9 more); config: deploy/terraform/variables.tf; links: only from deploy/README.md, deploy/wfp/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index |
| `deploy/live-sites/` | product | `stays` | CI: ci.yml:ci L88; deploy-workers.yml:header L19; deploy-workers.yml:deploy L97+4; scripts: deploy/conformance.sh, deploy/deploy.sh, deploy/fault-inject.sh, deploy/heap-probe.sh, deploy/observability.sh (+2 more); tests: deploy/tests/conformance-test.sh, deploy/tests/fault-inject-test.sh (+8 more); links: only from deploy/README.md, deploy/wfp/README.md, deploy/wfp/live-sites/README.md (+1 more); none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Env files for the live sites that deploy-workers.yml deploys. |
| `deploy/mysql/` | product | `stays` | scripts: deploy/deploy.sh, deploy/destroy.sh, deploy/onboard/hyperdrive.mjs, deploy/onboard/onboard.mjs, deploy/render-conf.sh (+1 more); tests: deploy/tests/a-render-test.sh, deploy/tests/destroy-test.sh (+1 more); config: deploy/terraform/main.tf, deploy/terraform/variables.tf, tests/ssh-source/main.tf; links: docs/guide/start-here-mysql.md; 5 other doc(s) **Note:** Terraform module for MYSQL=vultr, used by deploy.sh and destroy.sh. |
| `deploy/object-time.sh` | product | `stays` | scripts: deploy/oneclick/vendor/provision/wp-site-config.mjs, deploy/provision/wp-site-config.mjs, deploy/render-conf.sh, ~deploy/deploy.sh, ~deploy/wfp/lib.sh; tests: deploy/provision/tests/object-time-test.mjs; links: only from deploy/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** The epic lists it for tools/. It is sourced by deploy.sh and render-conf.sh. Stays. |
| `deploy/observability.sh` | product | `stays` | scripts: deploy/deploy.sh, deploy/render-conf.sh, ~deploy/wfp/lib.sh; tests: deploy/tests/observability-test.sh, deploy/tests/serving-version-test.sh (+12 more); links: only from deploy/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index |
| `deploy/onboard/` | product | `stays` | CI: ci.yml:ci L943+3; scripts: .gitignore, deploy/lib/apply-retry.sh, deploy/lib/provider.sh, deploy/oneclick/vendor/provision/provider-caps.mjs, deploy/provision/cli.mjs (+5 more); tests: deploy/provision/tests/provision-test.mjs, deploy/tests/derive-doors-test.sh (+1 more); links: README.md, docs/README.md, docs/guide/limits.md, docs/guide/onboarding.md; 3 other doc(s) |
| `deploy/oneclick/` | product | `stays` | CI: ci.yml:ci L887+3; deploy-oneclick.yml:header L3+3; deploy-oneclick.yml:deploy L76+3; scripts: deploy/oneclick-live/live.mjs; tests: deploy/oneclick-live/tests/live-test.mjs, deploy/provision/tests/measurement-flags-test.mjs (+4 more); links: only from deploy/oneclick-live/README.md, deploy/provision/HARDENING.md, deploy/provision/README.md (+3 more); none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** A Worker; deploy-oneclick.yml deploys it. |
| `deploy/oneclick-live/` | product | `stays` | CI: ci.yml:ci L891; deploy-oneclick.yml:deploy L79+3; links: only from deploy/oneclick/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index |
| `deploy/page-cache-ttl.sh` | product | `stays` | scripts: deploy/wfp/lib.sh, ~deploy/deploy.sh, ~deploy/render-conf.sh; tests: ~deploy/tests/page-cache-ttl-test.sh |
| `deploy/pdf-invoice.sh` | product | `stays` | scripts: deploy/oneclick/vendor/provision/wp-site-config.mjs, deploy/provision/wp-site-config.mjs, deploy/wfp/lib.sh, ~deploy/deploy.sh, ~deploy/render-conf.sh; tests: ~deploy/tests/pdf-invoice-wiring-test.sh, ~deploy/tests/serving-version-test.sh |
| `deploy/product-site/` | product | `stays` | CI: ci.yml:ci L803+2 **Note:** The pagefeather.com redirect ruleset (CR #1460). ci.yml:ci runs its two node tests. redirect-com.sh has no workflow caller; deploy/product-site/README.md documents it as a by-hand run under a CR. |
| `deploy/provision/` | product | `stays` | CI: ci.yml:ci L855+31; deploy-oneclick.yml:header L25+1; deploy-workers.yml:header L8+1; deploy-workers.yml:deploy L75+4; scripts: deploy/a-settings.sh, deploy/deploy.sh, deploy/lib/lazy-arena.sh, deploy/lib/provider.sh, deploy/onboard/hyperdrive.mjs (+10 more); tests: deploy/oneclick/tests/admin-test.mjs, deploy/oneclick/tests/vendor-check.mjs (+10 more); config: deploy/oneclick/wrangler.toml; links: docs/README.md, docs/guide/README.md, docs/guide/byo-domain.md, docs/guide/framework.md, docs/guide/onboarding.md, docs/guide/operator.md (+1); 16 other doc(s) |
| `deploy/purge-budget/` | product | `stays` | CI: ci.yml:ci L389+2; scripts: deploy/wfp/bindings.py, deploy/wfp/lib.sh, spikes/b2-wordpress/purge-budget-client.mjs; links: only from deploy/wfp/README.md, docs/research/approach-a-purge.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** The epic lists it for tools/. It is a Worker plus Durable Object that up.sh deploys through wfp/lib.sh (pf-purge-budget). Product. Stays. |
| `deploy/release/` | product | `stays` | CI: ci.yml:ci L68+5; release-bundle.yml:header L16; release-bundle.yml:package L46+4; release-bundle.yml:publish L111+5; scripts: deploy/oneclick/sync-vendor.sh, deploy/provision/local-packs.mjs, engine/tools/publish-lean.sh; tests: deploy/oneclick/tests/vendor-check.mjs, deploy/provision/tests/server-config-test.mjs (+2 more); links: docs/guide/onboarding.md; 4 other doc(s) **Note:** The release bundle builder; release-bundle.yml runs it. |
| `deploy/render-conf.sh` | product | `stays` | scripts: deploy/lib/remote-packs.sh, deploy/object-time.sh, deploy/onboard/derive.mjs, deploy/oneclick/vendor/provision/server-config.mjs, deploy/provision/server-config.mjs (+17 more); tests: deploy/provision/tests/wp-site-config-test.mjs, deploy/tests/a-render-test.sh (+18 more); config: ~deploy/wfp/terraform/site/main.tf; links: only from deploy/wfp/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index |
| `deploy/results/` | tooling | `stays` | scripts: deploy/deploy.sh, deploy/variants/c1.sh; tests: tests/load/c1_arm.py, tests/load/c1_pull.sh (+1 more); links: only from deploy/README.md, docs/research/approach-a2.md, docs/research/approach-c1.md (+3 more); none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** 41 measurement JSON files. deploy.sh:479 and variants/c1.sh:475 WRITE new files here, so a move changes those two writers. **Ruled:** stays in deploy/; its writers are deploy.sh and c1.sh (ruling 4). |
| `deploy/summarize.py` | product | `stays` | scripts: ~deploy/deploy.sh, ~deploy/variants/c1.sh; tests: ~tests/wfp/dosql.sh **Note:** The epic lists it for tools/. deploy.sh:489 and variants/c1.sh:492 call it on every deploy. Stays. |
| `deploy/terraform/` | product | `stays` | CI: ci.yml:ci L920+2; scripts: deploy/deploy.sh, deploy/import/c1.sh, deploy/onboard/hyperdrive.mjs, deploy/oneclick/vendor/provision/cf.mjs, deploy/provision/cf.mjs (+3 more); tests: deploy/tests/destroy-test.sh, deploy/tests/lib.sh (+6 more); config: tests/a2/terraform/main.tf, tests/wfp/terraform/main.tf; links: docs/guide/operator.md, docs/guide/start-here-mysql.md, docs/guide/start-here.md; 7 other doc(s) |
| `deploy/tests/` | product | `stays` | CI: ci.yml:ci L85+37; deploy-oneclick.yml:deploy L80; deploy-workers.yml:header L16; deploy-workers.yml:deploy L80; scripts: deploy/a-settings.sh, deploy/conformance.sh, deploy/destroy.sh, deploy/fault-inject.sh, deploy/heap-probe.sh (+12 more); tests: deploy/doctor-lib/tests/site-check-mutations.sh, deploy/provision/tests/lazy-arena-test.mjs (+2 more); links: only from deploy/README.md, deploy/wfp/README.md, docs/results.md (+1 more); none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Tests of deploy/; stays beside its subject. The epic does not move it. |
| `deploy/tf-backend.sh` | product | `stays` | scripts: deploy/destroy.sh, deploy/import/c1.sh, ~deploy/deploy.sh, ~deploy/import.sh; tests: tests/conformance/box-job.sh, tests/fixtures/sample-store-source.sh (+2 more); links: only from deploy/README.md, deploy/import/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index |
| `deploy/tools/` | product | `stays` | CI: ci.yml:ci L133; opcache-build.yml:changes L46; scripts: deploy/deploy-upload.sh, deploy/wfp/lib.sh, deploy/wr; tests: deploy/oneclick/tests/button-test.mjs, deploy/tests/wrangler-pin-test.sh (+1 more); links: only from deploy/wfp/README.md, docs/research/admin-memory-matrix.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Holds package.json and the lock for the pinned wrangler that deploy/wr runs. It is product. Its name clashes with the new top-level `tools/`. |
| `deploy/variants/` | product | `stays` | CI: ci.yml:ci L747+8; scripts: deploy/deploy.sh, deploy/oneclick/vendor/provision/provision.mjs, deploy/page-cache-ttl.sh, deploy/provision/provision.mjs, deploy/wfp/r2_temp.py (+3 more); tests: deploy/tests/page-cache-ttl-test.sh, deploy/wfp/tests/r2-temp-test.sh (+1 more); links: only from deploy/README.md, deploy/import/README.md, docs/research/approach-c1.md (+1 more); none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** c1-*.sh and c1-bootwatch.py serve VARIANT=c1; r2-empty.sh is used by destroy.sh. See the spikes/c1-woo-container row for the open call. |
| `deploy/wfp/` | product | `stays` | CI: ci.yml:ci L59+81; deploy-workers.yml:header L10+2; deploy-workers.yml:deploy L77+2; snapshot-freshness.yml:header L4+2; snapshot-freshness.yml:fresh L35+1; state-bucket-check.yml:header L3+1; state-bucket-check.yml:state-bucket L27; scripts: deploy/a-settings.sh, deploy/box/presign.py, deploy/conformance.sh, deploy/db-query-timeout.sh, deploy/deploy-upload.sh (+57 more); tests: deploy/box/tests/box-test.py, deploy/import/tests/media-mint-test.sh (+55 more); config: deploy/oneclick/wrangler.toml, deploy/purge-budget/wrangler.template.toml, deploy/tests/render-golden/goldens/ggc-shape/render_user.toml, deploy/tests/render-golden/goldens/mail/render_user.toml (+15 more); links: AGENTS.md, docs/README.md, docs/guide/README.md, docs/guide/byo-domain.md, docs/guide/cost.md, docs/guide/framework.md (+5); 30 other doc(s) **Note:** Workers for Platforms path. Sub-entries not split here; step 6 should check cache-probe, cross-probe, cross.py, cross.sh, measure-activation.sh and results. |
| `deploy/wr` | product | `stays` | CI: ci.yml:ci L132+2; deploy-oneclick.yml:header L11; deploy-workers.yml:header L15; opcache-build.yml:header L5; opcache-build.yml:changes L46; opcache-build.yml:opcache-build-run L67; pagefeather-engine.yml:lean-gates L239; scripts: deploy/destroy.sh, deploy/email-sending.sh, deploy/provision/cli.mjs, deploy/wfp/lib.sh, deploy/wfp/obs_settings.py (+6 more); tests: deploy/tests/wr-redact-test.sh, deploy/tests/wrangler-pin-test.sh (+7 more); config: deploy/tools/package.json; links: docs/guide/start-here-mysql.md; 6 other doc(s) **Note:** The pinned wrangler wrapper; ci.yml, opcache-build.yml, deploy-workers.yml and pagefeather-engine.yml run it. |
| `deploy/zone/` | product | `stays` | CI: ci.yml:ci L733+3; scripts: spikes/b2-wordpress/index.js, spikes/b2-wordpress/php/zone-cache-purge.php; config: spikes/b2-wordpress/wrangler.toml; links: docs/README.md, docs/guide/framework.md; 3 other doc(s) |

### tests/

| Path | Class | Target | Invocation paths checked |
| --- | --- | --- | --- |
| `tests/a/` | product | `stays` | CI: ci.yml:ci L197+2; scripts: deploy/summarize.py, deploy/wfp/state-audit.py, spikes/b2-wordpress/php/hyperdrive-literals.php, spikes/c1-woo-container/php/query-count.php; tests: deploy/tests/tf-lock-platforms-test.sh; config: deploy/terraform/main.tf, deploy/terraform/variables.tf, spikes/b2-wordpress/wrangler.toml, tests/ssh-source/main.tf; links: only from deploy/README.md, deploy/import/README.md, deploy/wfp/README.md (+4 more); none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Approach A tests and a terraform root. |
| `tests/a2/` | product | `stays` | scripts: spikes/b2-wordpress/index.js, spikes/b2-wordpress/php/hyperdrive-db.php, spikes/b2-wordpress/php/hyperdrive-sql-mode.php; tests: deploy/tests/tf-lock-platforms-test.sh, spikes/b2-wordpress/tests/mysql-lean-bridge.test.mjs; links: only from docs/research/approach-a2.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Only the terraform root is reached (tf-lock ROOTS). The other scripts here (conflict-repro.py, destroy-probe.sh, opcache-diag.sh, plugin-suite.sh, probe.sh) have no caller found. |
| `tests/ci/` | tooling | `stays` | CI: approval-at-head.yml:header L1+1; ci.yml:ci L62+10; workflow-lint.yml:header L9+3; workflow-lint.yml:workflow-lint L39+1; links: only from docs/engineering/engine-map.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** The repo gate scripts (doc_links.py, no-em-en-dash-test.sh and others). ci.yml runs them; workflow-lint.yml has them in its `paths:` filter. |
| `tests/conformance/` | product | `stays` | CI: ci.yml:ci L313+16; scripts: deploy/conformance.sh, spikes/b2-wordpress/operator-headers.mjs, spikes/b2-wordpress/run.sh; tests: deploy/tests/conformance-marker-test.sh, deploy/tests/conformance-test.sh (+3 more); config: docs/results-raw/bl1203/appa-repeat/conditions.txt, docs/results-raw/bl1203/appa/conditions.txt, docs/results-raw/bl1203/bdosql-repeat/conditions.txt, docs/results-raw/bl1203/bdosql/conditions.txt (+1 more); links: docs/guide/onboarding.md; 6 other doc(s) |
| `tests/do/` | product | `stays` | tests: deploy/tests/tf-lock-platforms-test.sh; config: deploy/terraform/variables.tf, spikes/b2-wordpress/wrangler.toml; links: only from deploy/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Only the terraform root is reached (tf-lock ROOTS). `probe` has no caller found. |
| `tests/fixtures/` | product | `stays` | CI: ci.yml:ci L297+10; opcache-build.yml:opcache-build-run L216; scripts: deploy/import.sh, deploy/import/mysql-login.sh; tests: deploy/tests/tf-lock-platforms-test.sh, spikes/b2-wordpress/tests/dialect-test.php (+13 more); links: docs/guide/framework.md, docs/guide/from-lamp.md; 3 other doc(s) |
| `tests/http/` | research | `research/` | tests: tests/tx/tx_check.py; links: only from docs/research/approach-b.md, docs/results.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Zero hits in:** CI workflow, script caller, wrangler/terraform/config; no route, cron or Durable Object binding names it (every tracked .toml and .tf is in the config scan); not in the release bundle (deploy/release/* scanned with the scripts); also re-checked by each file name and by path pieces such as `"tests", "tx"`: zero. **Note:** dead? by the rule. Only tests/tx/tx_check.py names it, and tx is itself dead?. Cited as a measured command in docs/results.md row 71. **Ruled:** to research/ (ruling 2). |
| `tests/load/` | tooling | `stays` | CI: ci.yml:ci L394+21; scripts: deploy/provision/cli.mjs, spikes/b2-wordpress/page-stamp.mjs, spikes/b2-wordpress/php/object-cache.php, spikes/b2-wordpress/php/theme-json-cache.php; tests: tests/a2/conflict-repro.py; links: docs/guide/limits.md; 12 other doc(s) **Note:** Load and measurement harness; ci.yml:ci runs its unit tests. The epic does not move it. |
| `tests/plugins/` | product | `stays` | CI: ci.yml:ci L292+9; scripts: deploy/import.sh, spikes/b2-wordpress/build.sh, spikes/b2-wordpress/content-id.py, spikes/b2-wordpress/plugin-suite.sh, spikes/c1-woo-container/build.sh (+1 more); tests: deploy/box/tests/box-test.py, deploy/tests/inputs-after-success-test.sh (+4 more); config: tests/conformance/plugins.txt, tests/conformance/themes-wp.txt, tests/conformance/themes.txt; links: docs/guide/plugins-and-themes.md; 10 other doc(s) |
| `tests/ssh-source/` | product | `stays` | tests: deploy/tests/tf-lock-platforms-test.sh; links: only from deploy/README.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** A terraform root and manual check for the CR #141 tunnel MySQL source. It is reached only by the tf-lock gate (deploy/tests/tf-lock-platforms-test.sh:15 in ci.yml:ci) and deploy/README.md:188. No workflow runs check.sh. Weak: the lead may prefer dead? or research. |
| `tests/tx/` | research | `research/` | links: only from docs/research/approach-b.md, docs/results.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Zero hits in:** CI workflow, script caller, test caller, wrangler/terraform/config; no route, cron or Durable Object binding names it (every tracked .toml and .tf is in the config scan); not in the release bundle (deploy/release/* scanned with the scripts); also re-checked by each file name and by path pieces such as `"tests", "tx"`: zero. **Note:** dead? by the rule. Cited as a measured command in docs/research/approach-b.md:599 and docs/results.md rows 71, 74, 77. **Ruled:** to research/ (ruling 2). |
| `tests/upload/` | product | `stays` | links: only from docs/research/approach-b.md, docs/results.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** Reached by CI: ci.yml:ci line 333 runs tests/conformance/wasm-mib-read-test.py, which runs tests/upload/upload_ceiling.py (line 153 builds the path in pieces, so the full-path match missed it; found by file name). Not the same as the `tests/upload-*` names in the engine workflow, which resolve under `spikes/b2-wordpress/tests` through working-directory. |
| `tests/wfp/` | product | `stays` | CI: ci.yml:ci L290+1; tests: deploy/tests/tf-lock-platforms-test.sh; config: tests/plugins/seo.txt; links: only from docs/research/design-434-admin-memory.md, docs/results.md, docs/research/wfp.md (+5 more); none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** ci.yml:ci runs two of its tests. It also holds a terraform root. |

### spikes/

| Path | Class | Target | Invocation paths checked |
| --- | --- | --- | --- |
| `spikes/README.md` | docs-engineering | `research/README.md` | links: docs/README.md **Note:** Index of the spikes; the epic keeps a redirect line in research/README.md. |
| `spikes/b1-boot/` | research | `research/b1-boot` | CI: ci.yml:ci L48; links: CONTRIBUTING.md; 1 other doc(s) **Note:** Booted PHP wasm in a Worker (approach B step 1). ci.yml:ci only syntax-checks index.js (JS syntax step, line 48). |
| `spikes/b2-wordpress/` | product | `runtime/` | CI: ci.yml:header L10; ci.yml:ci L41+232; ci.yml:coverage L1092+2; deploy-workers.yml:deploy L81; m1-mysql-schema.yml:header L3; m1-mysql-schema.yml:schema L36; opcache-build.yml:changes L46; opcache-build.yml:opcache-build-run L72+8 (+6 more); scripts: deploy/a-cron.mjs, deploy/a-settings.sh, deploy/db-query-timeout.sh, deploy/deploy.sh, deploy/doctor-lib/facts.py (+42 more); tests: deploy/import/tests/dbmove-volume-test.py, deploy/import/tests/run.sh (+42 more); config: deploy/terraform/variables.tf, deploy/tests/a-render/bench-overflow.toml, deploy/tests/a-render/bench.toml, docs/results-raw/bl1203/appa-repeat/conditions.txt (+7 more); links: AGENTS.md, CONTRIBUTING.md, README.md, docs/engineering/README.md, docs/guide/framework.md, docs/guide/limits.md (+1); 32 other doc(s) **Note:** THE PRODUCTION ENGINE for every tier (approach A, WfP kind a, b-dosql). Not research. engine/ stays the PHP wasm build. |
| `spikes/c1-woo-container/` | research | `research/c1-woo-container` | CI: ci.yml:ci L48+8; scripts: deploy/import.sh, deploy/variants/c1-config.sh, deploy/variants/c1.sh; tests: deploy/import/tests/run.sh, tests/load/c1_stats.py; config: deploy/terraform/c1.tf; links: only from deploy/README.md, deploy/import/README.md, docs/research/approach-c1.md (+1 more); none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Note:** OPEN CALL. The epic says research. But deploy.sh accepts VARIANT=c1 and deploy/variants/c1.sh deploys this directory, and ci.yml:ci runs its tests. It has live callers; it is not "not built or deployed". **Ruled:** ruling 1; its research README says VARIANT=c1 still deploys it and it is retired (#214). |
| `spikes/wp-cli-1258/` | research | `research/wp-cli-1258` | links: only from docs/research/spikes/wp-cli-1258.md; none from the root README, AGENTS, CONTRIBUTING, any guide page or the engineering index **Zero hits in:** CI workflow, script caller, test caller, wrangler/terraform/config; no route, cron or Durable Object binding names it (every tracked .toml and .tf is in the config scan); not in the release bundle (deploy/release/* scanned with the scripts); also re-checked by each file name and by path pieces such as `"tests", "tx"`: zero. **Note:** dead? by the rule: no caller on any path; only doc links. It is a local harness (its README: it does not deploy). docs/research/spikes/wp-cli-1258.md is its write-up. **Ruled:** ruling 2. |

### docs/

| Path | Class | Target | Invocation paths checked |
| --- | --- | --- | --- |
| `docs/README.md` | docs-guide | `stays` | links: AGENTS.md, CONTRIBUTING.md, README.md, docs/engineering/README.md, docs/guide/README.md; 5 other doc(s) **Note:** The docs map. |
| `docs/research/admin-memory-matrix.md` | docs-research | `docs/research/` | scripts: spikes/b2-wordpress/file-trace.sh, spikes/b2-wordpress/object-deadline.mjs; tests: tests/load/data/admin-matrix-2026-11-14/tools/admin-round.py; links: CONTRIBUTING.md, docs/engineering/README.md, docs/guide/from-lamp.md, docs/guide/limits.md; 2 other doc(s) |
| `docs/research/approach-a-objectcache.md` | docs-research | `docs/research/` | scripts: spikes/b2-wordpress/index.js; links: docs/engineering/README.md; 1 other doc(s) |
| `docs/research/approach-a-overflow.md` | docs-research | `docs/research/` | scripts: deploy/a-settings.sh; links: docs/engineering/README.md; 2 other doc(s) |
| `docs/research/approach-a-overview.md` | docs-research | `docs/research/` | links: docs/engineering/README.md, docs/guide/cost.md, docs/guide/onboarding.md, docs/guide/start-here-mysql.md; 7 other doc(s) **Note:** Guide pages link it (guide/cost.md, guide/onboarding.md, guide/start-here-mysql.md); those links need rewriting. |
| `docs/research/approach-a-purge.md` | docs-research | `docs/research/` | links: docs/guide/start-here.md; 1 other doc(s) |
| `docs/research/approach-a.md` | docs-research | `docs/research/` | scripts: deploy/onboard/onboard.mjs, spikes/b2-wordpress/php/hyperdrive-literals.php; tests: tests/a/literals-test.php; config: deploy/mysql/main.tf, deploy/terraform/variables.tf; links: docs/engineering/README.md, docs/guide/limits.md, docs/guide/onboarding.md, docs/guide/start-here-mysql.md; 8 other doc(s) |
| `docs/research/approach-a2.md` | docs-research | `docs/research/` | scripts: deploy/onboard/hyperdrive.mjs, deploy/onboard/onboard.mjs, spikes/b2-wordpress/sql-import.js; links: docs/engineering/README.md, docs/guide/cost.md, docs/guide/onboarding.md; 6 other doc(s) |
| `docs/research/approach-b.md` | docs-research | `docs/research/` | scripts: spikes/b2-wordpress/e2e.sh, spikes/b2-wordpress/index.js, spikes/b2-wordpress/object-deadline.mjs, spikes/b2-wordpress/page-copy.mjs, spikes/b2-wordpress/php/real-transactions.php (+1 more); config: spikes/b2-wordpress/wrangler.toml, tests/a/terraform/variables.tf; links: docs/engineering/README.md; 8 other doc(s) |
| `docs/research/approach-c-checkout.md` | docs-research | `docs/research/` | links: docs/engineering/README.md; 1 other doc(s) **Note:** #1812 covers the WooCheckout Container path this describes; the lead decides with that issue. |
| `docs/research/approach-c1.md` | docs-research | `docs/research/` | scripts: deploy/variants/c1.sh, spikes/c1-woo-container/container/stats.php, spikes/c1-woo-container/container/warm.php, spikes/c1-woo-container/php/c1-queue.php, spikes/c1-woo-container/worker.js; tests: tests/load/c1_arm.py; config: deploy/terraform/c1.tf, deploy/terraform/variables.tf, spikes/b2-wordpress/wrangler.toml; links: docs/engineering/README.md, docs/guide/framework.md; 6 other doc(s) **Note:** docs/engineering/README.md lists it under History as retired (#214); see the spikes/c1-woo-container row. |
| `docs/research/async-email-durable-retry.md` | docs-research | `docs/research/` | links: docs/engineering/README.md, docs/guide/framework.md; 1 other doc(s) |
| `docs/byo-domain.md` | docs-guide | `stays` | no inbound reference found **Note:** Stub ("This page moved") of docs/guide/byo-domain.md. **Ruled:** stub kept (ruling 5). |
| `docs/engineering/conformance.md` | docs-engineering | `docs/engineering/` | tests: tests/conformance/redact-test.py, tests/conformance/redact.py; config: docs/results-raw/bl1203/appa-repeat/conditions.txt, docs/results-raw/bl1203/appa/conditions.txt, docs/results-raw/bl1203/bdosql-repeat/conditions.txt, docs/results-raw/bl1203/bdosql/conditions.txt (+1 more); links: AGENTS.md, docs/README.md, docs/engineering/README.md; 2 other doc(s) **Note:** AGENTS.md links it. |
| `docs/research/design-394-admin-lever.md` | docs-research | `docs/research/` | scripts: spikes/b2-wordpress/opcache-split.py; links: docs/engineering/README.md |
| `docs/research/design-394-bundle-out-of-memory.md` | docs-research | `docs/research/` | scripts: spikes/b2-wordpress/file-trace.mjs; tests: spikes/b2-wordpress/tests/measure394.py; links: docs/engineering/README.md, docs/guide/limits.md; 2 other doc(s) |
| `docs/design-401/` | docs-research | `docs/research/` | scripts: deploy/oneclick/ui.mjs **Note:** Holds admin-mockup.html only. deploy/oneclick/ui.mjs:2 names docs/research/design-401/admin-mockup.html in a comment, so a move edits that comment. |
| `docs/research/design-401-one-click.md` | docs-research | `docs/research/` | links: docs/engineering/README.md; 1 other doc(s) |
| `docs/research/design-407-plugin-persistence.md` | docs-research | `docs/research/` | links: docs/engineering/README.md |
| `docs/research/design-434-admin-memory.md` | docs-research | `docs/research/` | links: docs/engineering/README.md |
| `docs/research/design-479-move-to-hyperdrive.md` | docs-research | `docs/research/` | links: docs/engineering/README.md |
| `docs/engineering/` | docs-engineering | `stays` | links: README.md; 1 other doc(s) **Note:** Landing page and the index.js map. The old index.js map was replaced by engine-map.md. |
| `docs/framework.md` | docs-guide | `stays` | no inbound reference found **Note:** Stub of docs/guide/framework.md. **Ruled:** stub kept (ruling 5). |
| `docs/from-lamp-to-wfp.md` | docs-guide | `stays` | no inbound reference found **Note:** Stub of docs/guide/from-lamp.md. **Ruled:** stub kept (ruling 5). |
| `docs/guide/` | docs-guide | `stays` | scripts: deploy/lib/apply-retry.sh, deploy/onboard/preflight.mjs, deploy/oneclick/vendor/provision/wp-site-config.mjs, deploy/provision/cli.mjs, deploy/provision/preflight.mjs (+3 more); tests: tests/ci/doc_links_test.py; config: deploy/onboard/tools.json, docs/results-raw/bl1203/appa-repeat/conditions.txt, docs/results-raw/bl1203/appa/conditions.txt, docs/results-raw/bl1203/bdosql-repeat/conditions.txt (+3 more); links: AGENTS.md, CONTRIBUTING.md, README.md; 6 other doc(s) |
| `docs/known-limitations.md` | docs-guide | `stays` | no inbound reference found **Note:** Stub of docs/guide/limits.md. **Ruled:** stub kept (ruling 5). |
| `docs/engineering/limits-engineering.md` | docs-engineering | `docs/engineering/` | links: docs/README.md, docs/engineering/README.md, docs/guide/limits.md; 1 other doc(s) **Note:** Linked from docs/README.md as an engineering pointer. |
| `docs/research/load-152.md` | docs-research | `docs/research/` | config: deploy/live-sites/woocap.env; links: README.md, docs/engineering/README.md |
| `docs/research/m0-394-file-trace.md` | docs-research | `docs/research/` | links: docs/engineering/README.md |
| `docs/onboarding.md` | docs-guide | `stays` | no inbound reference found **Note:** Stub of docs/guide/onboarding.md. **Ruled:** stub kept (ruling 5). |
| `docs/research/opcache-remote-563.md` | docs-research | `docs/research/` | links: docs/engineering/README.md; 2 other doc(s) |
| `docs/research/opcache-shm-610.md` | docs-research | `docs/research/` | links: docs/engineering/README.md |
| `docs/operator.md` | docs-guide | `stays` | no inbound reference found **Note:** Stub of docs/guide/operator.md. **Ruled:** stub kept (ruling 5). |
| `docs/research/perf-dosql.md` | docs-research | `docs/research/` | scripts: spikes/b2-wordpress/index.js, spikes/b2-wordpress/object-error.mjs, spikes/b2-wordpress/perf-headers.mjs, spikes/b2-wordpress/php/object-cache.php, spikes/b2-wordpress/php/rest-route-cache.php; tests: spikes/b2-wordpress/tests/object-error.test.mjs, tests/load/cache_coherence.py (+1 more); links: docs/engineering/README.md, docs/guide/README.md, docs/guide/framework.md, docs/guide/start-here.md; 6 other doc(s) |
| `docs/plan-limits.md` | docs-guide | `stays` | no inbound reference found **Note:** Stub of docs/guide/cost.md. **Ruled:** stub kept (ruling 5). |
| `docs/engineering/plugins.md` | docs-engineering | `docs/engineering/` | links: CONTRIBUTING.md, docs/engineering/README.md, docs/guide/from-lamp.md, docs/guide/limits.md; 5 other doc(s) **Note:** The plugin suite; CONTRIBUTING.md links it. |
| `docs/engineering/prior-art.md` | docs-engineering | `docs/engineering/` | scripts: spikes/b2-wordpress/index.js, spikes/b2-wordpress/php/http-bridge.php, spikes/b2-wordpress/php/hyperdrive-db.php, spikes/b2-wordpress/php/hyperdrive-literals.php, spikes/b2-wordpress/php/hyperdrive-mysqli.php (+1 more); links: AGENTS.md, CONTRIBUTING.md, docs/README.md, docs/engineering/README.md; 7 other doc(s) **Note:** AGENTS.md, CONTRIBUTING.md and docs/README.md name it. |
| `docs/research/reference-wfp.md` | docs-research | `docs/research/` | links: docs/engineering/README.md; 1 other doc(s) |
| `docs/engineering/releasing.md` | docs-engineering | `docs/engineering/` | CI: release-bundle.yml:header L12; scripts: deploy/release/build-bundle.sh; config: spikes/b2-wordpress/engine.lock; links: CONTRIBUTING.md; 1 other doc(s) **Note:** CONTRIBUTING.md and deploy/release/README.md link it; release-bundle.yml names it. |
| `docs/research/request-frames-352.md` | docs-research | `docs/research/` | links: docs/engineering/README.md; 1 other doc(s) |
| `docs/results-raw/` | docs-engineering | `stays` | tests: tests/ci/readme_conformance.py, tests/ci/readme_conformance_test.py; links: README.md; 1 other doc(s) **Note:** Raw evidence for docs/results.md rows; stays with results.md. |
| `docs/results.md` | docs-engineering | `stays` | CI: ci.yml:ci L969+1; scripts: deploy/doctor-lib/site-check.sh, deploy/oneclick/sites.mjs, deploy/oneclick/vendor/provision/server-config.mjs, deploy/oneclick/vendor/provision/site-check.mjs, deploy/provision/server-config.mjs (+5 more); tests: tests/ci/readme_conformance.py, tests/ci/readme_conformance_test.py (+1 more); config: .github/ISSUE_TEMPLATE/measure-or-results.yml, docs/results-raw/bl1203/appa-repeat/conditions.txt, docs/results-raw/bl1203/appa/conditions.txt, docs/results-raw/bl1203/bdosql-repeat/conditions.txt (+4 more); links: AGENTS.md, CONTRIBUTING.md, README.md, docs/README.md, docs/engineering/README.md, docs/guide/framework.md (+2); 25 other doc(s) **Note:** The epic keeps it at docs/results.md. |
| `docs/research/site-remote-569.md` | docs-research | `docs/research/` | links: docs/engineering/README.md, docs/guide/from-lamp.md; 1 other doc(s) |
| `docs/spikes/` | docs-research | `docs/research/` | no inbound reference found **Note:** Holds wp-cli-1258.md, the write-up of the spike classed dead? above. |
| `docs/guide/support-matrix.md` | docs-guide | `docs/guide/` | scripts: spikes/b2-wordpress/block-css-keep.py, spikes/b2-wordpress/php/app-password-headroom.php; tests: tests/conformance/matrix.py; config: tests/conformance/areas.txt, tests/conformance/exclude/wc-api.txt; links: docs/README.md, docs/engineering/README.md; 2 other doc(s) **Note:** docs/README.md lists it under the easy path. |
| `docs/guide/vectorize-search.md` | docs-guide | `docs/guide/` | scripts: deploy/oneclick/vendor/provision/wp-site-config.mjs, deploy/provision/wp-site-config.mjs; links: docs/engineering/README.md, docs/guide/framework.md; 1 other doc(s) **Note:** Add-on page; guide/framework.md links it. |
| `docs/research/wfp.md` | docs-research | `docs/research/` | scripts: deploy/oneclick/vendor/wfp-dispatcher/worker.js, deploy/wfp/cache-probe/worker.js, deploy/wfp/check.py, deploy/wfp/cross.py, deploy/wfp/dispatcher/worker.js (+3 more); tests: tests/wfp/run.sh, tests/wfp/user-container/Dockerfile; config: deploy/wfp/terraform/site/main.tf; links: docs/engineering/README.md, docs/guide/operator.md; 4 other doc(s) **Note:** A "verification spike" write-up, but guide/operator.md and deploy/wfp/README.md link it. |

Sub-entries are not inventoried except where a row says so. `deploy/wfp` holds cache-probe, cross-probe, cross.py, cross.sh, measure-activation.sh and a results directory that look like measurement tooling; step 6 should class them before it moves anything.

## How many references move

All counts are files, at `df58682`, and exclude this page. Each command is the exact one run.

### The engine

```sh
git grep -lF 'spikes/b2-wordpress' -- . ':!docs/engineering/layout.md' | wc -l   # 363
git grep -lF 'spikes/b2-wordpress' -- . ':!docs/engineering/layout.md' | grep -v '^spikes/b2-wordpress/' | wc -l   # 185 outside the directory
git grep -lF 'b2-wordpress' -- . ':!docs/engineering/layout.md' | wc -l   # 389
git grep -lF 'spikes/' -- . ':!docs/engineering/layout.md' | wc -l   # 382 for spikes/ overall, 192 of them outside spikes/
```

Files that name `b2-wordpress` but not `spikes/b2-wordpress` (26), found with `git grep -lF b2-wordpress` minus `git grep -lF spikes/b2-wordpress` (sorted lists compared with `comm -13`). They build the path in pieces or use `../b2-wordpress`. The move must rewrite them too:

```
deploy/import/tests/count-verify-test.py
deploy/import/tests/test_user_agent.py
deploy/wfp/tests/obs-settings-test.py
spikes/b2-wordpress/package-lock.json
spikes/b2-wordpress/package.json
spikes/b2-wordpress/wrangler.toml
spikes/c1-woo-container/README.md
spikes/c1-woo-container/tests/operator-headers-c1.test.mjs
spikes/c1-woo-container/worker.js
spikes/README.md
spikes/wp-cli-1258/measure.py
spikes/wp-cli-1258/probe-engine.mjs
tests/a/bench.py
tests/a/plugins-off.py
tests/conformance/wasm-mib-read-test.py
tests/http/http_bridge_check.py
tests/load/admin-timing.py
tests/load/cache_coherence.py
tests/load/editor-peak-ab.py
tests/load/parallel_reads.py
tests/load/perf.py
tests/load/purge_pressure.py
tests/load/readback_rounds.py
tests/load/reuse_run.py
tests/load/route_cache_check.py
tests/tx/tx_check.py
```

### The other spikes

| Path | Files naming it | Command |
| --- | --- | --- |
| `spikes/b1-boot` | 3 | `git grep -lF 'spikes/b1-boot' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `spikes/c1-woo-container` | 22 | `git grep -lF 'spikes/c1-woo-container' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `spikes/wp-cli-1258` | 3 | `git grep -lF 'spikes/wp-cli-1258' -- . ':!docs/engineering/layout.md' \| wc -l` |

### Tooling dirs named by the epic, and the verdict

| Path | Files naming it | Verdict | Command |
| --- | --- | --- | --- |
| `deploy/bench` | 1 | moves (tools/bench) | `git grep -lF 'deploy/bench' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `deploy/box` | 17 | moves | `git grep -lF 'deploy/box' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `deploy/results` | 11 | stays (ruling 4) | `git grep -lF 'deploy/results' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `deploy/purge-budget` | 11 | stays (sourced or called on the deploy path) | `git grep -lF 'deploy/purge-budget' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `deploy/heap-probe.sh` | 6 (by file name only: 6) | stays (sourced or called on the deploy path) | `git grep -lF 'deploy/heap-probe.sh' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `deploy/fault-inject.sh` | 10 (by file name only: 10) | stays (sourced or called on the deploy path) | `git grep -lF 'deploy/fault-inject.sh' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `deploy/object-time.sh` | 6 (by file name only: 7) | stays (sourced or called on the deploy path) | `git grep -lF 'deploy/object-time.sh' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `deploy/db-query-timeout.sh` | 0 (by file name only: 3) | stays (sourced or called on the deploy path) | `git grep -lF 'deploy/db-query-timeout.sh' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `deploy/summarize.py` | 3 (by file name only: 4) | stays (sourced or called on the deploy path) | `git grep -lF 'deploy/summarize.py' -- . ':!docs/engineering/layout.md' \| wc -l` |

### Docs classed `docs-research`

Each count is the number of files that name the doc. The pattern is the file name with a boundary in front (so `wfp.md` does not match `reference-wfp.md`); a directory uses its full path.

| File | Files naming it | Command |
| --- | --- | --- |
| `docs/research/admin-memory-matrix.md` | 9 | `git grep -lE '(^\|[^A-Za-z0-9_.-])admin-memory-matrix\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/approach-a-objectcache.md` | 3 | `git grep -lE '(^\|[^A-Za-z0-9_.-])approach-a-objectcache\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/approach-a-overflow.md` | 4 | `git grep -lE '(^\|[^A-Za-z0-9_.-])approach-a-overflow\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/approach-a-overview.md` | 11 | `git grep -lE '(^\|[^A-Za-z0-9_.-])approach-a-overview\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/approach-a-purge.md` | 2 | `git grep -lE '(^\|[^A-Za-z0-9_.-])approach-a-purge\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/approach-a.md` | 17 | `git grep -lE '(^\|[^A-Za-z0-9_.-])approach-a\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/approach-a2.md` | 12 | `git grep -lE '(^\|[^A-Za-z0-9_.-])approach-a2\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/approach-b.md` | 19 | `git grep -lE '(^\|[^A-Za-z0-9_.-])approach-b\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/approach-c-checkout.md` | 2 | `git grep -lE '(^\|[^A-Za-z0-9_.-])approach-c-checkout\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/approach-c1.md` | 17 | `git grep -lE '(^\|[^A-Za-z0-9_.-])approach-c1\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/async-email-durable-retry.md` | 3 | `git grep -lE '(^\|[^A-Za-z0-9_.-])async-email-durable-retry\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/design-394-admin-lever.md` | 3 | `git grep -lE '(^\|[^A-Za-z0-9_.-])design-394-admin-lever\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/design-394-bundle-out-of-memory.md` | 6 | `git grep -lE '(^\|[^A-Za-z0-9_.-])design-394-bundle-out-of-memory\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/design-401` | 1 | `git grep -lF 'docs/design-401' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/design-401-one-click.md` | 2 | `git grep -lE '(^\|[^A-Za-z0-9_.-])design-401-one-click\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/design-407-plugin-persistence.md` | 1 | `git grep -lE '(^\|[^A-Za-z0-9_.-])design-407-plugin-persistence\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/design-434-admin-memory.md` | 1 | `git grep -lE '(^\|[^A-Za-z0-9_.-])design-434-admin-memory\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/design-479-move-to-hyperdrive.md` | 1 | `git grep -lE '(^\|[^A-Za-z0-9_.-])design-479-move-to-hyperdrive\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/load-152.md` | 3 | `git grep -lE '(^\|[^A-Za-z0-9_.-])load-152\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/m0-394-file-trace.md` | 1 | `git grep -lE '(^\|[^A-Za-z0-9_.-])m0-394-file-trace\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/opcache-remote-563.md` | 3 | `git grep -lE '(^\|[^A-Za-z0-9_.-])opcache-remote-563\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/opcache-shm-610.md` | 1 | `git grep -lE '(^\|[^A-Za-z0-9_.-])opcache-shm-610\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/perf-dosql.md` | 19 | `git grep -lE '(^\|[^A-Za-z0-9_.-])perf-dosql\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/reference-wfp.md` | 2 | `git grep -lE '(^\|[^A-Za-z0-9_.-])reference-wfp\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/request-frames-352.md` | 2 | `git grep -lE '(^\|[^A-Za-z0-9_.-])request-frames-352\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/site-remote-569.md` | 3 | `git grep -lE '(^\|[^A-Za-z0-9_.-])site-remote-569\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/spikes` | 0 | `git grep -lF 'docs/spikes' -- . ':!docs/engineering/layout.md' \| wc -l` |
| `docs/research/wfp.md` | 17 | `git grep -lE '(^\|[^A-Za-z0-9_.-])wfp\.md' -- . ':!docs/engineering/layout.md' \| wc -l` |

## Workflow lines that name a path that will move

The moving set is: `spikes/` (all of it), `deploy/bench`, `deploy/box`, `tests/tx`, `tests/http`, and every doc classed `docs-research` or targeted at `docs/engineering/` or `docs/guide/` above. Command: `grep -nE '(^|[^A-Za-z0-9_./-])(spikes/|(deploy/bench|deploy/box|deploy/results|tests/tx|tests/http|docs/admin-memory-matrix\.md|docs/approach-a-objectcache\.md|docs/approach-a-overflow\.md|docs/approach-a-overview\.md|docs/approach-a-purge\.md|docs/approach-a\.md|docs/approach-a2\.md|docs/approach-b\.md|docs/approach-c-checkout\.md|docs/approach-c1\.md|docs/async-email-durable-retry\.md|docs/conformance\.md|docs/design-394-admin-lever\.md|docs/design-394-bundle-out-of-memory\.md|docs/design-401|docs/design-401-one-click\.md|docs/design-407-plugin-persistence\.md|docs/design-434-admin-memory\.md|docs/design-479-move-to-hyperdrive\.md|docs/limits-engineering\.md|docs/load-152\.md|docs/m0-394-file-trace\.md|docs/opcache-remote-563\.md|docs/opcache-shm-610\.md|docs/perf-dosql\.md|docs/plugins\.md|docs/prior-art\.md|docs/reference-wfp\.md|docs/releasing\.md|docs/request-frames-352\.md|docs/site-remote-569\.md|docs/spikes|docs/support-matrix\.md|docs/vectorize-search\.md|docs/wfp\.md)([^A-Za-z0-9_.-]|\.([^A-Za-z0-9_]|$)|$))' .github/workflows/*.yml`. The match is boundary-aware, so `tests/http` does not match `spikes/b2-wordpress/tests/http-allow.test.mjs`.

Total: 284 lines in 6 workflow files (`deploy/results` is in the pattern but stays; it has 0 workflow lines. The command above prints the same 284 lines). By kind: 12 comment, 1 path-regex gate, 2 paths: filter, 231 run/with/env, 38 working-directory.

Lines that are not plain `run:` text, and so can change meaning or stop a gate, are the ones to read first:

| Line | Matches | Kind |
| --- | --- | --- |
| `ci.yml:511` | `spikes/` | working-directory |
| `ci.yml:986` | `spikes/` | working-directory |
| `ci.yml:999` | `spikes/` | working-directory |
| `ci.yml:1007` | `spikes/` | working-directory |
| `ci.yml:1014` | `spikes/` | working-directory |
| `ci.yml:1024` | `spikes/` | working-directory |
| `ci.yml:1028` | `spikes/` | working-directory |
| `ci.yml:1032` | `spikes/` | working-directory |
| `ci.yml:1038` | `spikes/` | working-directory |
| `ci.yml:1043` | `spikes/` | working-directory |
| `ci.yml:1048` | `spikes/` | working-directory |
| `ci.yml:1053` | `spikes/` | working-directory |
| `ci.yml:1056` | `spikes/` | working-directory |
| `ci.yml:1059` | `spikes/` | working-directory |
| `opcache-build.yml:46` | `spikes/` | path-regex gate |
| `opcache-build.yml:72` | `spikes/` | working-directory |
| `opcache-build.yml:95` | `spikes/` | working-directory |
| `opcache-build.yml:105` | `spikes/` | working-directory |
| `opcache-build.yml:150` | `spikes/` | working-directory |
| `opcache-build.yml:170` | `spikes/` | working-directory |
| `opcache-build.yml:220` | `spikes/` | working-directory |
| `pagefeather-engine.yml:220` | `spikes/` | working-directory |
| `pagefeather-engine.yml:243` | `spikes/` | working-directory |
| `pagefeather-engine.yml:266` | `spikes/` | working-directory |
| `pagefeather-engine.yml:276` | `spikes/` | working-directory |
| `pagefeather-engine.yml:299` | `spikes/` | working-directory |
| `pagefeather-engine.yml:309` | `spikes/` | working-directory |
| `pagefeather-engine.yml:322` | `spikes/` | working-directory |
| `pagefeather-engine.yml:353` | `spikes/` | working-directory |
| `pagefeather-engine.yml:362` | `spikes/` | working-directory |
| `pagefeather-engine.yml:422` | `spikes/` | working-directory |
| `pagefeather-engine.yml:445` | `spikes/` | working-directory |
| `pagefeather-engine.yml:454` | `spikes/` | working-directory |
| `pagefeather-engine.yml:473` | `spikes/` | working-directory |
| `pagefeather-engine.yml:492` | `spikes/` | working-directory |
| `pagefeather-engine.yml:500` | `spikes/` | working-directory |
| `pagefeather-engine.yml:512` | `spikes/` | working-directory |
| `pagefeather-engine.yml:531` | `spikes/` | working-directory |
| `pagefeather-engine.yml:577` | `spikes/` | working-directory |
| `release-bundle.yml:20` | `spikes/` | paths: filter |
| `release-bundle.yml:21` | `spikes/` | paths: filter |

Every line:

#### `.github/workflows/ci.yml`: 247 line(s) (9 comment, 224 run/with/env, 14 working-directory)

- `spikes/`: ci.yml:10, ci.yml:41, ci.yml:42, ci.yml:44, ci.yml:48, ci.yml:59, ci.yml:117, ci.yml:149, ci.yml:152, ci.yml:156, ci.yml:157, ci.yml:158, ci.yml:159, ci.yml:160, ci.yml:161, ci.yml:162, ci.yml:163, ci.yml:167, ci.yml:171, ci.yml:173, ci.yml:175, ci.yml:180, ci.yml:182, ci.yml:187, ci.yml:189, ci.yml:194, ci.yml:195, ci.yml:199, ci.yml:201, ci.yml:204, ci.yml:205, ci.yml:207, ci.yml:210, ci.yml:211, ci.yml:214, ci.yml:215, ci.yml:216, ci.yml:217, ci.yml:218, ci.yml:219, ci.yml:220, ci.yml:221, ci.yml:222, ci.yml:223, ci.yml:224, ci.yml:225, ci.yml:226, ci.yml:227, ci.yml:228, ci.yml:229, ci.yml:232, ci.yml:234, ci.yml:236, ci.yml:240, ci.yml:242, ci.yml:245, ci.yml:247, ci.yml:249, ci.yml:252, ci.yml:254, ci.yml:256, ci.yml:259, ci.yml:260, ci.yml:262, ci.yml:264, ci.yml:266, ci.yml:274, ci.yml:279, ci.yml:337, ci.yml:339, ci.yml:342, ci.yml:343, ci.yml:344, ci.yml:345, ci.yml:346, ci.yml:347, ci.yml:348, ci.yml:351, ci.yml:365, ci.yml:367, ci.yml:369, ci.yml:371, ci.yml:373, ci.yml:376, ci.yml:377, ci.yml:379, ci.yml:381, ci.yml:382, ci.yml:384, ci.yml:386, ci.yml:390, ci.yml:391, ci.yml:399, ci.yml:400, ci.yml:404, ci.yml:407, ci.yml:412, ci.yml:415, ci.yml:417, ci.yml:419, ci.yml:421, ci.yml:423, ci.yml:425, ci.yml:428, ci.yml:429, ci.yml:430, ci.yml:432, ci.yml:434, ci.yml:436, ci.yml:438, ci.yml:440, ci.yml:442, ci.yml:444, ci.yml:446, ci.yml:448, ci.yml:450, ci.yml:452, ci.yml:454, ci.yml:457, ci.yml:458, ci.yml:460, ci.yml:462, ci.yml:464, ci.yml:467, ci.yml:469, ci.yml:507, ci.yml:511, ci.yml:514, ci.yml:516, ci.yml:518, ci.yml:520, ci.yml:522, ci.yml:524, ci.yml:526, ci.yml:528, ci.yml:532, ci.yml:534, ci.yml:536, ci.yml:538, ci.yml:540, ci.yml:542, ci.yml:544, ci.yml:546, ci.yml:548, ci.yml:550, ci.yml:552, ci.yml:554, ci.yml:556, ci.yml:559, ci.yml:562, ci.yml:565, ci.yml:569, ci.yml:571, ci.yml:573, ci.yml:575, ci.yml:577, ci.yml:579, ci.yml:583, ci.yml:585, ci.yml:589, ci.yml:594, ci.yml:599, ci.yml:601, ci.yml:603, ci.yml:605, ci.yml:607, ci.yml:609, ci.yml:611, ci.yml:613, ci.yml:615, ci.yml:617, ci.yml:619, ci.yml:621, ci.yml:625, ci.yml:627, ci.yml:629, ci.yml:633, ci.yml:634, ci.yml:638, ci.yml:639, ci.yml:641, ci.yml:643, ci.yml:646, ci.yml:648, ci.yml:651, ci.yml:653, ci.yml:656, ci.yml:659, ci.yml:662, ci.yml:665, ci.yml:670, ci.yml:673, ci.yml:675, ci.yml:677, ci.yml:679, ci.yml:681, ci.yml:683, ci.yml:685, ci.yml:687, ci.yml:691, ci.yml:693, ci.yml:695, ci.yml:697, ci.yml:699, ci.yml:701, ci.yml:704, ci.yml:706, ci.yml:708, ci.yml:709, ci.yml:737, ci.yml:738, ci.yml:740, ci.yml:741, ci.yml:743, ci.yml:745, ci.yml:828, ci.yml:829, ci.yml:830, ci.yml:831, ci.yml:832, ci.yml:833, ci.yml:834, ci.yml:835, ci.yml:836, ci.yml:837, ci.yml:838, ci.yml:936, ci.yml:937, ci.yml:986, ci.yml:995, ci.yml:999, ci.yml:1007, ci.yml:1014, ci.yml:1024, ci.yml:1028, ci.yml:1032, ci.yml:1038, ci.yml:1043, ci.yml:1048, ci.yml:1053, ci.yml:1056, ci.yml:1059, ci.yml:1092, ci.yml:1093, ci.yml:1095
- `deploy/box`: ci.yml:759, ci.yml:764

#### `.github/workflows/deploy-workers.yml`: 1 line(s) (1 run/with/env)

- `spikes/`: deploy-workers.yml:81

#### `.github/workflows/m1-mysql-schema.yml`: 2 line(s) (1 comment, 1 run/with/env)

- `spikes/`: m1-mysql-schema.yml:3, m1-mysql-schema.yml:36

#### `.github/workflows/opcache-build.yml`: 10 line(s) (1 path-regex gate, 3 run/with/env, 6 working-directory)

- `spikes/`: opcache-build.yml:46, opcache-build.yml:72, opcache-build.yml:95, opcache-build.yml:105, opcache-build.yml:150, opcache-build.yml:170, opcache-build.yml:210, opcache-build.yml:211, opcache-build.yml:212, opcache-build.yml:220

#### `.github/workflows/pagefeather-engine.yml`: 21 line(s) (1 comment, 2 run/with/env, 18 working-directory)

- `spikes/`: pagefeather-engine.yml:220, pagefeather-engine.yml:243, pagefeather-engine.yml:266, pagefeather-engine.yml:276, pagefeather-engine.yml:299, pagefeather-engine.yml:309, pagefeather-engine.yml:322, pagefeather-engine.yml:353, pagefeather-engine.yml:362, pagefeather-engine.yml:422, pagefeather-engine.yml:445, pagefeather-engine.yml:454, pagefeather-engine.yml:473, pagefeather-engine.yml:492, pagefeather-engine.yml:500, pagefeather-engine.yml:512, pagefeather-engine.yml:531, pagefeather-engine.yml:577, pagefeather-engine.yml:613, pagefeather-engine.yml:633, pagefeather-engine.yml:634

#### `.github/workflows/release-bundle.yml`: 3 line(s) (1 comment, 2 paths: filter)

- `docs/engineering/releasing.md`: release-bundle.yml:12
- `spikes/`: release-bundle.yml:20, release-bundle.yml:21

## Questions for the lead

1. **`spikes/c1-woo-container`:** research (the epic) or product (the callers above)? If research, `VARIANT=c1`, `deploy/variants/c1*.sh`, `deploy/import/c1.sh` and `deploy/terraform/c1.tf` are research too, and `deploy.sh` line 104 must refuse `c1`.
2. **`dead?` rows, for the lead to rule:** `deploy/bench`, `deploy/email-sending.sh`, `tests/http`, `tests/tx`, `tests/upload`, `spikes/wp-cli-1258`. Each row lists what was checked. `tests/tx` and `tests/http` are cited as measured commands in docs/results.md, which the epic keeps; a results row is a record, not a caller.
3. **`tests/ssh-source`, `tests/a2`, `tests/do`:** only their terraform roots are reached (the tf-lock gate). The other files in `tests/a2` and `tests/do` have no caller found. Keep, or delete the unreached files?
4. **Tooling that stays in `deploy/`:** confirm finding 1 (heap-probe, fault-inject, object-time, db-query-timeout, summarize, purge-budget).
5. **The seven old-path stubs** in `docs/` (byo-domain, framework, from-lamp-to-wfp, onboarding, operator, plan-limits, known-limitations) have no inbound link. They keep external links alive; `tests/ci/doc_links.py` checks their targets. Keep or delete?
6. **Docs for the guide or engineering that the epic table does not name:** `docs/guide/support-matrix.md`, `docs/guide/vectorize-search.md` (to `docs/guide/`); `docs/engineering/conformance.md`, `docs/engineering/limits-engineering.md`, `docs/engineering/plugins.md`, `docs/engineering/prior-art.md`, `docs/engineering/releasing.md` (to `docs/engineering/`). The calls follow who links them.
7. **Top-level docs with no link from the guide or root README** (not stubs; 14): `approach-a-objectcache.md`, `approach-a-overflow.md`, `approach-b.md`, `approach-c-checkout.md`, `design-394-admin-lever.md`, `design-401-one-click.md`, `design-407-plugin-persistence.md`, `design-434-admin-memory.md`, `design-479-move-to-hyperdrive.md`, `m0-394-file-trace.md`, `opcache-remote-563.md`, `opcache-shm-610.md`, `reference-wfp.md`, `request-frames-352.md`.

## Lead rulings (ly1207, 2026-12-07)

1. **c1-woo-container** goes to `research/c1-woo-container`. Its research README must say plainly that `VARIANT=c1` still deploys it and that it is retired (#214). Retiring the deploy path and the live prod container apps `wp-woo-c1-store` and `wp-woo-c1b-store` is a separate prove-dead item for backlog #1805, not this epic. `deploy/variants/c1*`, `deploy/import/c1.sh` and `deploy/terraform/c1.tf` stay where they are.
2. **No deletions in this epic beyond #1812.** `deploy/bench` goes to `tools/bench`. `deploy/email-sending.sh` stays in `deploy/`, because a documented operator command is an entry point. `tests/tx` and `tests/http` go to `research/`, because results rows cite them as measured commands. `spikes/wp-cli-1258` goes to `research/wp-cli-1258`.
3. **`tests/ssh-source`, `tests/a2` and `tests/do`** stay in `tests/`, unchanged.
4. **Finding 1 is confirmed:** the six stay in `deploy/`. `deploy/box` goes to `tools/box`. `deploy/results` stays in `deploy/` (its writers are `deploy.sh` and `c1.sh`). Step 6 is bench and box only.
5. **Keep the seven stubs.**
6. **Accepted as proposed** (the docs targets in question 6).
7. **The 14 unlinked docs** go to `docs/research/`.
8. **Step 3 rewrites `index-js-map.md`,** because #1320 uses it. (#2010 later replaced that page with `engine-map.md`.)

## Checks run for this page

- `python3 -I tests/ci/doc_links.py .` (the repo docs link check, `ci.yml:ci` line 968).
- `tests/ci/no-em-en-dash-test.sh` (`ci.yml:ci` line 958) and `grep -nP '[\x{2013}\x{2014}]'` on this file.
- `gitleaks detect --no-banner --log-opts origin/main..HEAD`.
