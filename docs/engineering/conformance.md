# Conformance runs: WordPress's and WooCommerce's own test suites (#759)

The support matrix (#759) comes from running the projects' own test suites against a site on each tier. Those suites
need content that no real site may carry, so a deploy that carries it is for a throwaway only.

## A conformance round (#2758)

A round is one dispatch and one results PR. A person dispatches the `conformance-start` workflow with a merged `main` sha, a mode and optional kinds. START (`.github/workflows/conformance-start.yml`) makes the boxes and a signed run record in R2, and dispatches COLLECT. COLLECT (`.github/workflows/conformance-collect.yml`) runs until the round is closed: it deletes each box token and reads 404, fetches and scans the output, scores it, tears the box down with a read-back, and opens the results PR through a GitHub App that holds no cloud secret. The code is in `tests/conformance/round/` (its README lists each file). The steps, the inputs, the secrets, the refusal codes and the lead's duty while a round is open are in the [runbook](../runbooks/conformance.md). No script on a laptop, no broker process and no queue is part of a round.

The [round results](../results.md) include canaries `cq5a23` on main `3d4f4236` (2026-12-20) and `cq61u7` on `d273d4ba` (2026-12-21). Each result covers the named build, tier and test arms. A canary does not qualify a release.

## The content and the gate (#764)

`tests/conformance/prepare-content.sh` (#763) builds the content and prints the build line. It is the one source:
WooCommerce Cleanup (`GET wc-cleanup/v1/reset` deletes every order, product, coupon, term and media file and truncates
tables), the WooCommerce e2e test helper (sets and deletes options over REST), Gutenberg's test plugins and themes,
and the throwaway marker mu-plugin `pf-conformance-throwaway.php`. Both upstream suites also delete all posts.

`deploy/conformance.sh` keys on that **content**, never on a flag, so it cannot reach a site by a path that skips the
check. The content is present when any of these holds:

- `IMPORT_MU_PLUGINS` names `pf-conformance-throwaway.php`;
- `IMPORT_PLUGINS` names `woocommerce-cleanup`, `woocommerce-e2e-test-helper` or `gutenberg-test-plugins`;
- `SUITE` or `THEME_SUITE` points into `tests/conformance/` (the conformance-only pins);
- `IMPORT_CONTENT` is a `wp-content` that holds `mu-plugins/pf-conformance-throwaway.php`, whatever `IMPORT_*` says.

When `CONFORMANCE=on`, the build installs `tests/conformance/php/pf-conformance-throwaway.php` into the site, over any copy `IMPORT_CONTENT` brought in. A marker fix reaches a redeploy without preparing the content again (#1427).

With the content, a deploy needs `CONFORMANCE=on` (the run states that it carries this content: a deploy-time
statement only, never rendered or recorded), `THROWAWAY=1`, and a named site that is not live (neither `deploy/live-sites/<name>.env`
nor `deploy/wfp/live-sites/<name>`; ggc and ggc-test are refused). It is checked, before any step, at the entry of
`deploy/deploy.sh` and of every Workers for Platforms command (`site add`, `site update`, each site of `update --all`,
`site.sh up`, `up.sh`). A `site update` checks again on the site's **recorded** build inputs, which can carry the
content, and `render_user` checks as the last guard.

## A run

1. **Build and deploy:** the throwaway with `prepare-content.sh`'s line, `CONFORMANCE=on THROWAWAY=1`, and these settings:
   - `TURNSTILE_LOGIN` must be `off`. The suite login post has no token.
   - `TURNSTILE_LOSTPASSWORD` must be `off`. The suite lost-password posts cannot complete the challenge.
   - `TURNSTILE_SITEKEY` must be `1x00000000000000000000AA`. That is the always-pass test site key.
   - `TURNSTILE_SECRET` must be `1x0000000000000000000000000000000AA`. That is the always-pass test secret.
   - Do not set `TURNSTILE_WOO` or `TURNSTILE_COMMENTS` to `off`. Those gates stay on.
   - The deploy refuses any other site key or secret. A real site key stops classic checkout (#940).
   - `WOO_EXTRAS` must NOT be `off`: it forces `woocommerce_allow_tracking` off, which the WooCommerce suite needs on.
   - `HTTP_ALLOW_HOSTS` must be `.wordpress.org,.woocommerce.com,.gravatar.com,cldup.com`: the default list plus `cldup.com`.
     Gutenberg's `specs/editor/blocks/image.spec.js` "should upload external image to media library only when the toolbar
     button is clicked" sideloads `https://cldup.com/...` on the server. The default list refuses it (`POST /wp/v2/media`
     500, "host not in HTTP_ALLOW_HOSTS: cldup.com", cf759hw 2026-11-22). This is operator install config, as a real
     operator who wants external image sideload sets it (the lead's ruling, #759). The default still refuses it.
2. **Seed** (it also activates the two WooCommerce test plugins the line copied in; Gutenberg's stay inactive): `B=<site> ADMIN_PASSWORD=<the workspace's> python3 -I tests/conformance/seed.py <out>` (#775). It owns all
   setup and checks each item. `<out>/creds.env` (mode 600, `export` lines) holds the admin's account password, which
   is an application password (one value passes both the login form and Basic, #762), and the customer's.
   For each request of the customer step, the seed records the status, the time, a short error code and what was read
   back as words (`new`, `old`, `other`, `none`); a write that does not answer 2xx fails the check. A wrong name is
   read two more times, and the check still judges the first read. A failed box job streams this as two lines after
   the failed check names (#4818). The cause of the one wrong name in #4818 is not known.
   The output holds only closed shapes: an error code of lowercase words, a known role, a count or a fixed word from an
   engine header. Any other value is `other`. For the two writes (create or update, then name), the second line adds
   `write_dbfail` and `write_loss` when an answer had them. `write_dbfail=-,1` means that one SQL statement failed in
   the name write (WordPress can then answer 200). `0` means that the engine counted no failed statement.
   On a fresh WooCommerce throwaway, run the first seed without `SEED_RESET_STORE` to activate the cleanup plugin.
   Reuse that seed output directory on the next run so the seed can read the new admin password from `creds.env`.
   For the wc suite (and wc-api on a store that already ran a suite), reseed with `SEED_RESET_STORE=1`; the box job runs wc-api on its own fresh site and does not reset (#1676): the seed first restores Basic auth (a new
   application password), then resets the store (`GET wc-cleanup/v1/reset` with that password, as upstream's
   "reset" project does), only on a marked throwaway, before any content step, and records it in `seed.json`.
   As soon as that reset answers, success or failure, the seed revokes the application password it just minted
   (`DELETE /wp/v2/users/<id>/application-passwords/<uuid>`). If the revoke fails, the seed stops and says so.
   A wp run's revoke-all spec leaves the form login working and Basic dead (#1151). The reset does not send the
   password from creds.env. Without the reset the store keeps every product of earlier runs, and the shop page
   differs from stock.
   For the gb suite, seed with `SEED_RESET_GLOBAL_STYLES=1` and the site's `SPIKE_TOKEN` (#1401): on a marked
   throwaway only, the seed calls `POST pf-conformance/v1/reset-global-styles` (the marker mu-plugin), which deletes
   every user global-styles post with its revisions. The route needs the throwaway (only the marker registers it) AND
   the spike token (the Worker passes the seed's `x-pf-conformance-reset: 1` to PHP only with a valid `x-spike-token`)
   AND an admin; anything less is refused and deletes nothing. The seed refuses the flag without `SPIKE_TOKEN`. A fresh wp-env has none, and Gutenberg's style revision specs count them; core REST cannot
   delete them. The seed checks that 0 posts and 0 revisions are left, and records it as `global_styles_reset` in
   `seed.json`. Without it, `site-editor/user-global-styles-revisions.spec.js` depends on how many gb runs the site
   has had (44 revisions on `cf759hw`, 3 of 3 failing). A site deployed before this route existed answers 404, and the
   seed fails, naming the redeploy.
3. **Run:** `. <out>/creds.env`, then `runner.py prepare` (it checks the seed and never writes), then the suite
   (`tests/conformance/vps-run.sh`). Each run asserts that the auth setup really logged in (`runner.py check-state`).
4. **The REST routes:** `tests/conformance/routes.py` (#779) over the site's own index, with `WP_PASSWORD`.
5. **Reseed** between the API half and the browser half: `seed.py <out>` again, with `ADMIN_PASSWORD` unset.
   **Reseed after every wp run, too.** The wp suite's "revoke all the application passwords" spec revokes the seed's
   application password, so Basic auth answers 401 until the next seed (measured 2026-11-20 on `cf759p`: a REST upload
   got 401 right after a wp run). The account password still matches it, so the next seed logs in through the form.
   That seed mints a new application password before the store reset, and revokes it as soon as the reset answers (#1151).
6. **A WordPress-only site** (no WooCommerce, e.g. a Workers Free tier): seed with `SEED_NO_WOO=1`. The seed then skips the
   WooCommerce items and names each one as skipped in `seed.json`; it fails if the site does have `wc/v3`. Run wp and gb only.

## Credentials in collected files (#1291)

A failing request's dump prints the site's Basic credentials. The WooCommerce suite's Axios errors print the full URL, and Playwright's error context prints the request headers. Two shapes:
- URL userinfo: `https://admin:<password>@<host>/...`
- an `Authorization: Basic <token>` (or `Bearer`) header, in any quoting.

They are throwaway admin application passwords. Even so, nothing that carries them may leave the box:
- **`vps-run.sh collect` redacts** the collected text files and the run's `report.json` in place before it archives them (`tests/conformance/redact.py`). The password becomes `***` (`admin:***@`, `Basic ***`). If the redact fails, collect STOPs and archives nothing.
- **A box or laptop script redacts its own run log** before uploading or sharing it: `tests/conformance/vps-run.sh redact <log>`.
- **`trace.zip` files stay on the laptop.** A trace records request headers, `Authorization` among them, and a zip cannot be redacted without rewriting it. So `traces-*.tgz` and extracted traces never go into an artifact, an issue, a PR or a results row. Only their findings do: a status, a time, an x-pf-call, a ray.

Check before you share a file: `grep -cE '://[^/ :@]+:[^@ /*]+@|[Aa]uthorization["'"'"']?[[:space:]]*[:=][[:space:]]*["'"'"']?[[:space:]]*(Basic|Bearer)[[:space:]]+[A-Za-z0-9+/=._~-]{4,}' <file>` must print 0. Never print the matches themselves. A WordPress auth cookie is a credential too (a dead admin cookie was in the first push of #1573): `grep -cE 'wordpress_(logged_in|sec)_[0-9a-f]{16,}=[^*;[:space:]]|wp-settings(-time)?-[0-9]+=[^*;[:space:]]' <file>` must print 0; `redact.py` redacts the value of every Cookie and Set-Cookie pair, and `tests/conformance/redact-test.py` holds a scanner that goes red on a leaked cookie and green on the redacted text. For a `.gz`, scan `gzip -dc <file> | grep ...`.

## Browsers on Cloudflare Browser Run

`PF_BROWSER=browser-run` runs a suite's browsers on Cloudflare Browser Run (hosted Chromium over CDP) instead of on the
runner machine. `vps-run.sh` preloads `tests/conformance/pf-browser-run.cjs`, which turns `chromium.launch` into
`connectOverCDP`. Set `PF_BROWSER_RUN_ACCOUNT` (the account id) and `PF_BROWSER_RUN_TOKEN_FILE` (a mode 600 file with a
Browser Run token; the token is never printed). `PF_WORKERS` sets the worker count there; the default is 1, and locally it is
always 1.

- Chromium only: firefox and webkit are refused.
- The remote Chromium is a different build from the pinned local one. Each worker logs `@event browser-run` with its
  version. A row says which browser ran, and a Browser Run row is never mixed with a local one.
- Launch options cannot reach a remote browser (`connectOverCDP` attaches to one that is already running). Each worker's
  `@event browser-run` line names the options the suite passed (`dropped_launch_options`, and `dropped_args` for flags).
  At the pins: the wp and gb suites pass only `headless` (and gb's webkit project, refused here); wc passes
  `channel: 'chromium'`, so locally wc runs Chrome for Testing in new headless mode, while on Browser Run it is
  Cloudflare's Chromium. No suite passes `args` (no `--disable-web-security` or similar). Context options (viewport,
  locale, `ignoreHTTPSErrors`, `reducedMotion`, `strictSelectors`) are per context and still apply.
- **The browser reports a capability it lacks (#3661).** Browser Run reports `navigator.deviceMemory = 2`. WordPress 7.2
  turns the client-side media pipeline off at 2 or less (`wp-includes/js/dist/upload-media.js:634` at 7.2.0:
  `"deviceMemory" in navigator && navigator.deviceMemory <= 2`), and the upload then goes through the classic
  `async-upload.php`. Twenty client-side upload specs (`media-new-`, `media-library-` and `media-modal-client-side-upload`)
  need the pipeline, so on Browser Run without the override they fail at their first REST assertion.
  `pf-browser-run.cjs` therefore adds an init script to every new context that makes `deviceMemory` read 8, and each
  launch logs one `@event browser_override {"deviceMemory":8,"reason":"wp upload-media.js:634 gate"}`. The specs then run the
  path a user with more than 2 GB of RAM gets. The browser says it has memory it does not have; the server under test is
  unchanged. Measured 2026-12-20 on a b-dosql site, Chromium 159: local Chrome for Testing 159.0.8154.6 reports
  `deviceMemory` 8, Browser Run 159.0.8154.107 reports 2, and both are cross-origin isolated with the
  `Document-Isolation-Policy` header, so isolation is not the cause. The stock WordPress baseline (`wp-stock-baseline`, 118
  of 118) ran on `ubuntu-latest` with that local Chrome for Testing 159.0.8154.6, not on Browser Run, so it never met this
  gate. `tests/conformance/browser-run.test.mjs` fails if the override is removed.
- **A popup reaches the test after its `domcontentloaded` (#4941).** Without this, a popup page that is slow to answer
  fails on Browser Run: `expect(popup).toHaveURL` stops with
  `TypeError: Cannot read properties of null (reading 'href')`. Measured 2026-12-29 with no Pagefeather and no WordPress
  (a test Worker, Playwright 1.61.1, Browser Run Chrome 159.0.8154.112): 3 of 3 pass at 0 ms delay, 2 of 3 at 300 ms,
  0 of 5 at 1000 ms, 0 of 5 at 1500 ms and 0 of 2 at 4000 ms. Local Chrome passed 14 of 15 (the one fail had no popup
  event). In a second run at 1000 ms, 5 of 5 pass when the test first waits for `domcontentloaded`, and 0 of 5 do not.
  So `pf-browser-run.cjs` makes `page.waitForEvent('popup')` wait for it, for 10 s at most, and each launch logs one
  `@event browser_override {"popupWaitsFor":"domcontentloaded","limitMs":10000,...}`. The wait never fails: a popup that
  closes or still loads at the limit goes to the test, and the test's own checks decide. It covers pages from
  `context.newPage()` and `browser.newPage()` and their popups. It does not change `page.on('popup')` or
  `context.waitForEvent('page')`. On local Chrome 159 the same wait returns at once, because the popup still holds its first empty
  document, so only a Browser Run run shows the effect (measured 2026-12-29).
- The baseline of this instrument (`cf759p`, the wp suite, 2026-11-20; [results.md](../results.md) row "Browser Run
  baseline"): Browser Run at 1 worker 18 of 18, local at 1 worker 17 of 18 (the one difference a #1022 memory reset on
  the site, not the browser), Browser Run at 4 workers 15 of 18 (interference). Browser Run is the default suite
  browser for wp and wc, at one worker per site.
- Browser Run is not valid for the Gutenberg keyboard and clipboard specs. On `cf759hw` (2026-11-21, [results.md](../results.md)
  row "gb Browser Run") those specs fail on Browser Run and pass on a local browser. The cause is not identified. Gutenberg
  runs go on a Linux box with local Chrome. The full `cf759a` Browser Run gb row is unclassified for this reason (#1201).
- A remote browser reaches public URLs only: a workers.dev throwaway, yes; a local wp-env baseline, no.
- One worker per site. The wp and gb specs share the site's state: `requestUtils.deleteAllPosts()` runs before each test,
  and the posts have fixed titles. Measured on `cf759p`, 2026-11-20: 4 workers gave 15 of 18 (two posts with one title, a
  post already trashed by another worker) against 18 of 18 with 1. Run more suites on more sites at once for speed, never
  more workers on one site.

## Where a recorded run goes (#2993)

A hand-recorded run is one new file, `docs/results/runs/<issue>-<slug>.md`. It holds one `## ` section (the heading names `#<issue>`), the prose, and the table of rows in the same six columns as [results.md](../results.md). `tests/ci/readme_conformance.py` reads those rows the same way as the rows of `docs/results.md`, so a run file feeds the README table. Do not add a section to `docs/results.md`; it is the history, and `tests/ci/results_runs.py` fails a new one. Keep no index of the run files. The conformance round's COLLECT job still appends its table rows to `docs/results.md` (TM-CA1216 MUST 24); that path is unchanged.

## Two more box-job kinds for sprint mr1214 (Part of #2548)

- `SITE_KIND=paid-dosql` is b-dosql on Workers Paid (the "Paid DO" tier of `vps-run.sh`, `PF_TIER="Paid DO"`): `deploy/deploy.sh VARIANT=b-dosql`, a standalone Worker with the Durable Object SQLite, no MySQL, state in R2 like approach A, no WfP stack names. `SITE_KIND=b-dosql` stays the WfP tier. The rc1212 rows ran only the WfP one (b13); the Paid DO rows of sb1120 (#759) were run by hand. The wp arm loads the sample store with `load-sample-store.sh SITE_SOURCE=deploy`; `WP_STORE=preloaded` is refused. Not run live yet: the first run is the proof.
- `ARMS=import` (tier `a` only, the only arm of its job) is the WfP kind a `site import` route (`deploy/wfp/README.md` steps 1 to 4) for pagefeather#2511: a plain kind a site, the dry run (rc recorded), `site update` with `IMPORT_*` and `REPLACE_INPUTS=1` (must exit 0 with no "NOT recorded" line), `site import` with `A_LOAD_VIA=mysql`, the Store API product count and the home page, then a plain `site update`. The verdicts are in `import-result.txt`. The source is the sample store dump and the `prepare-content.sh` wp-content, not a stock WordPress site. Its token budget is one 5400 s bound plus 7200 s. Not run live yet.

## Does a site keep its uploads? (media_probe.py)

What the wp row measures (pagefeather#3512): baseline WordPress compatibility, on a CLEAN WordPress. The box installs a fresh database for it (`SEED_NO_WOO=1`, no dump, no WooCommerce data), and no serial, cache or latency arm and no store load ever runs on that site. The sample store, the db update, `serial`, `cache` and `latency` run on a separate STORE site (the latency arm measures it on every tier, never a compatibility site: pagefeather#3555), after the suite arms; a failure there is its own row (`STORE_FAILED`, exit 26) and never marks the wp row failed. Published latency numbers stay store numbers.

The wp suite's only media spec tests a FAILED upload, so it passes with or without durable media (measured on `cf759f`,
2026-11-20: 18 of 18 with no R2 binding). `tests/conformance/media_probe.py` is the instrument for "uploads persist":

    B=<site> WP_USERNAME=... WP_PASSWORD=... python3 -I tests/conformance/media_probe.py <out.json> [--wait 90] [--keep]

It uploads a PNG it makes itself over REST (201). It GETs the full file (the same bytes) and each generated size (200,
an image type) on fresh connections. It waits, GETs a page, reads every file again, then deletes the attachment and
expects the full file to answer 404. An isolate's identity cannot be seen from outside: the wait and fresh connections
are the instrument, and the report says so. A row that says media works names this probe as its instrument.

## Upstream notes for the matrix

- **WooCommerce Cleanup's reset prints a database error on every database:** it runs
  `DELETE FROM wp_woocommerce_tax_classes`, a table WooCommerce has not created since 3.7 (`wc_tax_rate_classes`). The
  reset goes on and answers 200, and its `TRUNCATE TABLE` works on our SQLite (measured locally, 2026-11-16).
- **Upstream's `image-01.png` is a JPEG,** so WordPress stores it as `image-01.jpg`, on stock too. Match it by stem.

## The WfP b-dosql run on one throwaway box (`box-job.sh`, #1593)

`tests/conformance/box-job.sh` is the job script of one `tools/box/box.py create <run> box-job.sh --creds` box (Ubuntu 24.04, `vhp-8c-16gb-amd`; set `PF_SHA`; creds: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `BROWSER_RUN_TOKEN`). It builds three WfP b-dosql conformance sites, runs wp on the sample store, wc on its own fresh store and wc-api on its own fresh store (no store reset: a reset after an hour of wc lost the row three runs running, #1676), all on Browser Run at 1 worker, then removes all three sites. Four things the first run of it taught (hb1202):
- the box needs `php-sqlite3` (the sample store import) and `php-mbstring php-xml php-curl php-zip php-gd php-intl php-bcmath php-mysql` (the wc `composer install` fails on a lock-file mismatch without them);
- the wp build names `wp wc` (`prepare-content.sh <dir> wp wc`), or the wp seed refuses: the WooCommerce test plugins are not in the build;
- on a FRESH store, `SEED_RESET_STORE=1` calls `wc-cleanup/v1/reset` before the seed activates `woocommerce-cleanup`, and it answers 404. The job runs a seed with no reset first (`preseed`). That is a different condition from a bare seed with a reset: say which one a row used;
- seed directories are named per label and site, so a second arm on the same site seeds from its newest login.

Recording ([#4715](https://github.com/skyphusion-labs/pagefeather/issues/4715)). `RECORDING=off`, set at the top of the job script text, runs the suite arms with no trace, no screenshot and no video. The default, `on`, keeps upstream's own settings. A round cannot set it: it is not one of the job inputs. Each arm states the setting in `conditions.txt` and in its `report-<arm>.json` (`config.metadata.pfRecording`). Limit: a spec file that sets its own recording with `test.use` would still record; the box ships no trace, screenshot or video either way.

Repeat runs ([#4732](https://github.com/skyphusion-labs/pagefeather/issues/4732)). After a suite arm (`wp`, `wc`, `wc-api`) whose test total is right, the box runs its failed tests again while the site of the arm still exists. First comes the counted run, with recording off and no retries. It is one Playwright command for each selected name, in sorted order, and each command runs the test 5 times. A command gets the `file:line` of the test and an anchored pattern of its title (`PF_NAME_GREP`), because a loop puts many names on one line. Each title character of the pattern is an escape, and the pattern goes as an env value, not as a command word. For `wc` the setup project and the login check run one time, before the first name. Then one more command runs all the selected tests one time with recording on. It gives no count, and its traces stay on the box. The box writes `repeats-<arm>.json`, which holds test names, whole numbers and words from fixed lists. It writes the file after the counted run and again after the recorded run, so a job that stops between them keeps the counts. The evidence word is `ran` only when the recorded run ended and left a report. Before the runs, the box removes the files of an earlier job on the same root. The first report of the arm does not change. The limits are constants: 20 names for one arm; 600 s for one `wp` name and 720 s for one `wc` or `wc-api` name (6 test timeouts of the pinned suite: 100 s and 120 s, so 5 runs that each use the full timeout leave 20 s or 24 s for the setup and the worker restart of each run; a test that sets a longer timeout, or a slower setup, reads `short`); 3600 s for the whole counted run; 900 s for the recorded run; 600 s from a cap to the KILL; 300 s for each prepare step; and 80 s for each read of a report. The job budget and the token life include the longest these can take, 6540 s for each suite arm. A name without 5 runs reads as not repeated, with a reason: `short` for a name that a time limit cut, and `not-started` for a name whose command never started. A name that more than one test has reads `ambiguous` and does not run. A repeat runs only the selected tests, so a test that needs an earlier test of its file can fail for that reason. The store is not seeded again between runs. Before each of these commands the box runs the prepare step again. For `wp`, that prepare does not check the editor welcome guide, and its log says so: the global setup of the pinned WordPress suite resets the editor preferences at the start of every run. The prepare of the first run still checks it. If a repeat prepare refuses for any other reason, that command does not start, and the job log says `run not started: prepare refused (exit 90)`. The name baseline of the tree on the box can only skip a known name. It never adds a count. A box with a site kind that has no tier word skips no name. Before the outputs are redacted, the box masks the names of `repeats-<arm>.json` (`repeats.py mask`, under the time limit of a parse): it runs the masks of `redact.py` over the first report in memory and takes each name from that masked report, so a name in both files is the same, also when a mask needs two titles. `redact.py` then reads each entry of `repeats-<arm>.json` again, as one line of escaped text. In two cases it masked more there than in the report: a user and password pair of `curl` or `wget` in quotes, and a `curl` or `wget` word in a suite title with a user flag in the test title. Each case now gives one name in both files ([#3375](https://github.com/skyphusion-labs/pagefeather/issues/3375)); a test holds each case and shows no password in either file. The file has one entry on each line. The step then masks the plain form of each name too, part by part between the `>` separators, because a mask over JSON text can stop at a JSON escape that the plain name does not have ([#4770](https://github.com/skyphusion-labs/pagefeather/issues/4770)); when that masks more, the name differs from the name in the report, and the verdict gets no count for it. A name that the mask makes two times is written one time, with no count (`ambiguous`), and the other is counted `unreadable`. The mask step runs each pattern of `redact.py` over the whole first report, with 80 s for each repeats file. The time of `redact_text` grows with the length of the text ([#3375](https://github.com/skyphusion-labs/pagefeather/issues/3375)): on a laptop, a made text of 400 kB with words of 1000 characters took 0.3 s, and the largest committed report (1.1 MB) took 1.1 s. A made report near the 4 MiB read cap (390 failed tests, 3.7 MB) is slower: on a laptop one `repeats.py mask` of it took 3 s with plain error texts and 16 s with a `curl` pair, a cookie and a password in the error lines. The time on a box is not measured. When the step needs more than 80 s, the job ships only `STOP.txt`. These 80 s are not in the 6540 s of a suite arm; the step runs in finalize, inside the 7,200 s for installs, adds and finalize. The result note of an arm in the job log gets the same masks on each failed name, joined as the spec file, the suites and the title ([#4806](https://github.com/skyphusion-labs/pagefeather/issues/4806)), before the file is taken off again and the rest is changed and cut; when the values to mask cannot be read, the note gives the number of failed tests and no name.

Failure summary, box side ([#4176](https://github.com/skyphusion-labs/pagefeather/issues/4176)). Before the outputs are redacted, the box writes `summary-<arm>.json` next to each `report-<arm>.json` (`summary_box.py`), also when the arm failed or the job stopped early. It comes from the first report of the arm, which is still raw at that point. For each failed test it holds the name, the error class, the line and column, the time and one filtered line of error text. It holds no trace, no report body and no request. Each name is the name in the redacted report. Two tests with one name after the masks give one entry, and the other one counts under `over`. A name that the final redaction would change (a suite title and a test title that look like a credential only when joined) is left out and counts under `over` too. So is a name that the masks would change when they read it alone, because the scan reads each name of the file decoded ([#5097](https://github.com/skyphusion-labs/pagefeather/issues/5097)). The step has 30 s for each arm, inside the 7,200 s for installs, adds and finalize. For an arm whose repeat step ran in this job, each entry also has one line for each failed first try of the counted run ([#4807](https://github.com/skyphusion-labs/pagefeather/issues/4807)): the run number, the error class, the line and the filtered line of error text, made the same way as the line of the first run. The raw reports of the repeats stay on the box. A name with no readable counted report has no line. After 10 s no counted report is read and no line is made; a report that is being read at that time is not cut. When the file with the lines is refused, it is made without them. `masked` counts the masks of these lines too, also of lines that are left out for size; the header of the committed file says so beside a figure over 0 ([#4821](https://github.com/skyphusion-labs/pagefeather/issues/4821)). The lines run inside the 30 s of the step: a step that passes them makes no file, so the summary of the first run is lost too. The margin was measured on a laptop only, not on a box. The line of the first run is from its last try, and a repeat has one try (no retries), so a test that fails in another way on its retry reads as another error. When it makes no file (an unreadable report, an error or the time limit), `finalize.log` has the word `summary-failed`, and no arm result or exit code changes. The word is not in `job.log` or the log stream, because COLLECT can show their last line as the cause of a failed box. COLLECT reads the file into one signed object for each box. Over the size cap, both leave out repeat lines before they leave out a section: the signed object leaves out all of them, and the committed file keeps the lines of each section that has room, smallest first ([#4835](https://github.com/skyphusion-labs/pagefeather/issues/4835)). When the signed object leaves them out, the verdict reads `no repeat error`. When only the committed file leaves them out, the verdict can read `same error` and that file has no line to check it against.

COLLECT and the repeat runs ([#4732](https://github.com/skyphusion-labs/pagefeather/issues/4732)). The verdict by test name uses the repeat results. COLLECT reads `repeats-<arm>.json` from the released outputs and takes a count only for a name that the signed first report of the same box and arm has, with 5 runs and 0 to 5 passes. Before the box is torn down, the counts go to one signed object for each box (`run/<run_id>/repeats-<stem>.json`, with its own signature domain and size cap). The 64 KiB state holds only whole numbers and words from fixed lists. A repeats file that is absent, refused, over its size cap, cut by a time limit or read in part, a box read after the round deadline, and a signed object that cannot be read all give no count, so each new or unstable name that needs one blocks. A known or by-design name never blocks. A repeats file that the broker scan did not release reads `scan-hold`. A failed write of the signed object costs the repeat counts of that box and not its suite result: the pass gives the code `REPEATS_WRITE`, and the names read `unread`. The reason words and the action for each are in [the runbook](../runbooks/conformance.md#the-verdict-by-test-name-4658-3662). For each counted name with fewer than 5 passes, the verdict compares the repeat lines with the line of the first run ([#4807](https://github.com/skyphusion-labs/pagefeather/issues/4807)) and writes one word. `same error`: each failed repeat has a line, and its class, line number and error text are those of the first run. `another error`: one line or more differs. `no repeat error`: no line differs, but a failed repeat has no line or an empty one. `no first error`: the box gave no error text for the first run. A missing line is never `same error`. A test timeout with no place in the spec file can read `same error` when the test hung at another step, because its first line is a fixed text of the test runner. A name with fewer than 5 runs (reason `short`) gets no word, also when the summary file has lines of its failed repeats. The word changes no verdict: the summary sets these words only, and never the verdict word, a name list or the blocking count. Limits: the text is one filtered line of at most 140 characters, so two errors that differ only further on, or only in a masked part, read the same, and an error with a changing part (an id, a count) reads as another. The 5 repeats of a name run on one used site, so 5 failures can be one lasting state counted 5 times. The first failure stays in the report, also when 5 of 5 repeats passed. The report states, for each suite arm, the recording setting of the normal arm run (`on`, `off` or `unknown`) as the box wrote it in `conditions.txt`. It is `unknown` when the line is absent, has another shape or gives two words. That word is the statement of the box; COLLECT does not prove it. A count comes only from a file that states recording off. Limit: this has not run in a live round yet.

What leaves the box (RV-1629 and RV-1629b, TM-WC1202 T14, #1630). `box-job.sh` logs to `/root/job.raw` and writes every step file to `/root/stage`, both outside `/root/out`, and nothing reaches `box.log`. `/root/out` is EMPTY until the end, so a job that dies any way (SIGKILL, a SIGTERM inside finalize) ships nothing; the gate does not depend on the trap. The EXIT trap runs on every exit, a stop included. It reads every sensitive terraform output of each added site (`admin_password`, `spike_token`, `snapshot_token`, `invoice_token`, `wp_salt`) twice: right after a `site add` that exits 0 and each time an arm reads the site (while the per-run token is fresh), and again at finalize, whatever step failed. A site that was added (or that an arm read from) and has fewer than 5 outputs registered at finalize is a STOP: "not readable" is not "not there". If its removal fails as well, `STOP.txt` says `LIVE SITE LEFT UP` and names the site. Then it removes both sites (each removal has a time limit, `BOX_REMOVE_TIMEOUT`, 900 s), then runs `redact.py --values-file --enforce` on the stage:
- every known secret VALUE is masked in these forms: raw, URL-encoded, JSON-escaped, and base64 at all 3 byte alignments (standard and urlsafe, no padding). The 3 alignments find the value inside ANY longer base64 string, so `user:value` (the Basic shape) is masked for any user name. The values are the 2 tokens, the 5 site outputs of every added site, and every secret-named value of every `creds.env`. `scan.py gather --need` stops the run if a token is not in the environment (an empty values file must not ship);
- a shape rule masks `password: '<v>'`, `"password":"<v>"`, `admin_password=<v>`, `consumer_key=<v>`, `token: <v>` (#1630). A pattern is never the gate;
- the names of a `repeats-<arm>.json` or `summary-<arm>.json` file are escaped text, so the scan also decodes each name and searches it for the known values (the whole name) and for the shapes (each part between the `>` separators). A file with a name that cannot be decoded is a finding (`name-not-decoded`), and a finding stops the whole job: the box ships only `STOP.txt` ([#4770](https://github.com/skyphusion-labs/pagefeather/issues/4770), [#5097](https://github.com/skyphusion-labs/pagefeather/issues/5097));
- a `report-<arm>.json` is JSON, and a shape can stop at an escape that the plain string does not have. So `redact.py` also masks each string with an escape in its decoded form, and the scan searches that form. They find the strings by their quotes and do not parse the file, so a report that was cut is read too. A string that cannot be decoded is a finding (`name-not-decoded`). The names in the failure summary and the repeat counts come from the report after these masks. Limit: a key in one string with its value in another string is not seen. Time on a laptop: a made report of 3.8 MB with 7,216 different strings of error text took 6.7 s for the masks over the text and 10.7 s with the decoded strings ([#5097](https://github.com/skyphusion-labs/pagefeather/issues/5097));
- an ALLOWLIST: only `.log`, `.json` and `.txt` regular text files leave. A trace zip, HAR, storage state, video, screenshot, unknown type, symlink (to a file or a directory), FIFO or socket is deleted, because redact cannot scan it;
- `scan.py check` then runs a positive control (one planted canary per class, each must be found, the clean file must not) and the scan. A control that misses a canary exits 3. The tar is extracted and scanned again. The tar is extracted, the extracted copy is scanned, and `/root/out` is filled ONLY from that copy (new files, never the stage inodes), then the stage is emptied: a process that still holds a step log open writes into a file that is no longer in `/root/out` (RV-1629c). A stale stage or `out` from an earlier run on the same root is emptied at the start of the job.
Limits, stated: the scan shares its code with the redactor, so only `check`'s control sees a class the redactor does not know (keep `check` and the tar scan together). A value cut short (the job script cuts the build id at 160 characters and a fatal line at 300) or split over two lines is not masked. A secret the job does not know (a session cookie a test makes, a key a seed makes before it writes `creds.env`) is covered only by the shape rules, and these miss `'password' => 'v'`, `[password] => v` and a cookie JSON object (parked, #1630). `box.py create` takes `BOX_OUTPUTS="out.tgz STOP.txt"` for what the laptop fetches; every file in `/root/out` is a copy of a file the last scan read, so any of them may be named, but the tar is the one thing to fetch. A process the job left running can still write to the stage; that output is never shipped. The `cron_interval_ms` line of `conditions.txt` is read back from each site's deploy record (`site_settings.py get`) and the engine default is read from `index.js` at the tested sha; the read-back is unexercised against a real site until the run.
Any failure deletes the stage, leaves only `STOP.txt` in `/root/out`, leaves `STOP.txt` and exits 20 or more. `PF_SHA` must hold `scan.py`, `redact.py` and `token-expiry.py` (the job refuses otherwise), and must be 40 hex characters. Site names are `SITE_WP`, `SITE_WC` and `SITE_WCAPI` (defaults `${SITE_TAG}a`, `${SITE_TAG}b`, `${SITE_TAG}c`; `SITE_TAG` defaults to `bl1203`); they are Terraform workspaces in a shared state, so a rerun at another sha needs other names. Tests: `redact-test.py`, `scan-test.py`, `scan.py control`, `box-job-test.sh` (the whole trap path with canaries in every encoding; a kill with SIGKILL mid-body and SIGTERM mid-finalize; and one mutant run per gate, each of which must leak or go red).

Grants and limits. The Cloudflare token must be per run, short lived, and hold only what the job needs (#1327); it is deleted at teardown. The R2 key derived from it has the token's R2 grant, so with `WFP_STATE=r2` it reaches the shared state bucket. Everything the job installs runs as root with the token in its environment. The token must outlive the run: three arms at their 36,000 s limit plus 7,200 s for installs, adds and finalize. `token-expiry.py` reads `expires_on` from `tokens/verify` and the job refuses to start (exit 18) if the token expires sooner; if the answer has no readable expiry the job goes on and logs `NOT READABLE`, and nothing then confirms the token outlives the run. Not covered: a secret in a form not listed (a hash, a split value, base64 wrapped at 76 columns or with `\n` inside a JSON string, base64 of base64, hex), a secret shorter than 6 characters (refused, not masked), and the Node install, which is `curl | bash` with no pin (parked, RV-1629 N4).

The job writes `conditions.txt` beside its outputs so a rerun can be compared with hb1202c (T12): the sha, the job script's sha256, tests expected, unexpected, skipped and flaky per arm, the cron interval as set, whether a preseed ran, `login_attempts` of each seed log, and how many times each event name occurs in the engine source at that sha (0 means renamed or gone). A lower count from fewer tests, a longer cron interval, a preseed, a renamed event or a later login attempt is not a fix.

## The upgrade row (`ARMS=upgrade`, #2547)

A site that an older release built, upgraded to the release under test. `box-job.sh` with `ARMS=upgrade` (alone; no `WP_STORE`) is one box and one site, on any tier (`SITE_KIND` b-dosql, a, approach-a): a second clone at `UPGRADE_FROM_SHA` (default: the newest stable `v*` tag below `PF_SHA`, no `-rc` tag, read in the job's clone after it is made and read back as 40 hex; a 40-hex value the job names wins; never `PF_SHA`; pagefeather#3165, #3166) builds the site with the same inputs as any arm, `tests/conformance/upgrade-check.py seed` adds 3 posts, 2 pages, 2 users, 2 media and a WooCommerce product and reads back the counts, `db_version` and the front and product pages, then `PF_SHA` is deployed over the site (approach A: the same `deploy.sh` run on the same state; kind a and b-dosql: `deploy/wfp/site update`), then `upgrade-check.py check` loads wp-admin (a site behind the code redirects to `upgrade.php`; the check runs step 1 as an administrator's first load does) and compares. The job is refused before any API call (exit 26, `STOP.txt`) when no tag can be read, the old release is `PF_SHA`, or a WordPress version is not in the table. When the old release and `PF_SHA` build the same WordPress the check runs in mode `same` (`EXPECT_DB_MODE`): `db_version` must stay equal to the expected number and a move fails (`db-version-same`); otherwise mode `moved`: it must move to the expected number (`db-version-moved`). `upgrade-check.py` refuses to run without both `EXPECT_DB_VERSION` and `EXPECT_DB_MODE`. It fails on any of: `db_version` unchanged, `db_version` not `UPGRADE_DB_VERSION` (default: the `wp_db_version` of the WordPress that `PF_SHA` builds, read from `tests/conformance/wp-db-versions.txt` by the `WP_VERSION` of `runtime/build.sh`; a version the table does not list is refused, never guessed), a post, page, user, media or product count that differs, or a front or product page that is not 200. `db_version` is read from wp-admin/options.php; a page that does not show it is "could not measure" and fails. When the seed or the check fails, the job log gets one line with the names of the failed checks. For `login` and `rest-nonce` the line also gives the HTTP status (0 for no answer). The line says so when the file is missing or cannot be read (#4937). Evidence: `upgrade-before.json`, `upgrade-after.json`, `upgrade-seed.log`, `upgrade-check.log`, `upgrade-deploy.log`. The arm time bound is 3600 s in the token budget (`token-budget` of the preflight models it). The test `tests/conformance/upgrade-check-test.py` runs the check against a stub WordPress and shows each guard red on its own defect.

When the upgrade deploy fails, the box log line is `upgrade_deploy_exit:<rc> site=<name> class=<word>`, and the job FAILED line carries the short sha and the same word (#4108). No log text reaches either line. The words: `data-import` (a rollback's data restore failed, read first), `engine-refused` (`deploy/wfp/site update` refused another engine), `engine-pin-unreadable` (the job could not read a pin and ran no update), `build-not-live`, `unreachable`, `home-check`, `upload`, `build-failed`, `install`, or a word of the site add classes ("Add class words" below). `upgrade_log_class` in `box-job.sh` reads the fixed stop lines of `deploy/deploy.sh`, `deploy/wfp/site` and `deploy/wfp/lib.sh`; `box-job-test.sh` fails when a script no longer prints one.

### The line of a failed site add (#4185, #4787)

The add log stays on the box, and the box is removed. So the box log line carries the cause as fixed words: `site add <site> failed (exit N) class=C step=S secs=T`, then `http=NNN reason=R` when the add stopped in the site wait, then `class1=C` when a first attempt failed too. The job writes it at once and again in the `job FAILED:` line. No log text, host, id or URL reaches it. COLLECT puts this item first in the issue line, so the cut to 120 characters does not take it, and writes the class and the step into the results row. A line that COLLECT took from the box log stream gives the row no words.

Add class words: `grants-404`, `grants-5xx`, `grants-other`, `grants-job`, `ocv-status`, `ocv-install`, `ocv-readback`, `upload`, `redact`, `unreachable`, `install`, `build-failed`, `post-check`, `incomplete`, `refused`, `terraform`, `wrangler`, `mysql`, `timeout`, `empty`, `other`.

Add step words: `none`, `build`, `data-plane`, `user-upload`, `dispatcher`, `site-wait`, `grants-guard`, `install`, `measure`, `artifact`, `site-check`.

Add reason words: `no-site`, `not-deployed`, `bad-entry`, `dispatch`, `moving`, `edge-error`, `none`, `other`.

The class comes from the fixed stop lines of `deploy/wfp/site`, `deploy/wfp/site.sh`, `deploy/wfp/lib.sh`, `deploy/deploy.sh`, `deploy/lib/tf-init.sh` and `deploy/lib/apply-retry.sh`, read from the start of a line; the last one wins. A grants guard line or a versions table line is read first. If there is none, it comes from the last line of the log (`wrangler`, `mysql`, `timeout`, `other`). The step is the last header that the add printed. These stay `other`, and the step says where they happened: a refused input of `deploy.sh`, a Terraform apply error, a failed settings or artifact read, and an unexpected shell stop. The job's scripts and the old release's scripts (the upgrade kinds) print the same lines.

Limit: the add log also holds text from others (a tool, the site). When none of our stop lines comes after it, such text can pick the class or the step. It can never put its own text on the line.

On a Workers for Platforms tier (`a`, `b-dosql`) the upgrade compares `LEAN_WASM_SHA256` and `LEAN_JS_SHA256` of `runtime/engine.lock` at the old release and at the commit under test. When they differ, it runs `deploy/wfp/site update` with `ENGINE_UPGRADE=1` and logs that it did. When they are equal, the variable is not set (#4702).

Limits: the old site is built as a conformance throwaway (the same content and flags as every box job: `CONFORMANCE=on THROWAWAY=1`, the WooCommerce test plugins), not as a user's `deploy.sh` run; the content is a few rows, not a real site; the old clone gets the content the new tree's `prepare-content.sh` builds (pins of `PF_SHA`); the row reads through the site, so a database that answers wrongly to both reads reads green. Times per row (not measured, estimates): approach A about 60 min, kind a about 60 min, b-dosql about 45 min each, plus about 25 min to start and finish.

## The offline preflight (#2546): it runs and passes before any window opens

A conformance round (#2506) mints no token and starts no box until the preflight exits 0 for every job planned for the round. In a round, START runs it (`run_preflight` in `tests/conformance/round/start.py`): it builds the plan, the lanes and the kinds in the job from repo constants, and runs `tests/conformance/preflight.sh --plan <plan.json>` in a child process. By hand, run `bash tests/conformance/preflight.sh --plan <plan.json>`. It runs with NO network and NO credentials (its shells get a scrubbed environment, and its fake `curl` accepts only a token it made itself). It exits 1 and names each failed check. On a pass it writes `preflight-receipt.json` beside the plan; the broker library refuses to start a box without a receipt that matches its own inputs (TM-MR1214 MUST 21). A job, a lane, a cap or a fixture list that changes after the preflight needs a new preflight. The receipt (format 2) also binds the lead's `lanes.json`, each lane's `kinds.json` and every broker source file by sha256 (the plan's `lead_files` names the two lead files); a change to any of them after the preflight refuses the broker start.

The plan (`tests/conformance/preflight/plan.example.json`) names the round, the lanes it uses by their `lanes.json` letter (`p`, `w`) with the token life, retries and the sprint database host, the lead's `lead_files`, the fixture inventory, and each job: its lane, its box (`<lane prefix>bNN`), and either `inputs` (put in front of `tests/conformance/box-job.sh`) or `script` (the job text). Per job it runs:

| check | what it finds | rc1212 defect |
|---|---|---|
| `shell-syntax` | `bash -n` under `/bin/bash` (macOS: bash 3.2) | |
| `shellcheck` | warnings and up | |
| `locals-clobber` | a function's local that a function it calls assigns (bash scopes locals dynamically). A callee that sets a caller's local on purpose says so in the comment on its definition line | b05 |
| `dry-run` | the job runs to the end of finalize against fakes (Cloudflare API, R2, sites, Azure MySQL, the broker's credential hand-out); exit 0, and every evidence file the named arms promise is in the shipped output | b05 (evidence lost) |
| `token-budget` | the job's time budget against the token life, MUST 7's 24 h cap (#2450), and MUST 14 (3 h, longer only with a stated `token_life_reason`) | b09 |
| `fixtures` | every fixture object the job names (the sample store of `tests/fixtures/sample-store.env`, any `sample-store/...` literal, the job's `fixtures`) is in the plan's inventory | b10 |
| `owned-names`, `lane-prefix` | every name the job or the fakes create or delete is owned by the box (MUST 4); a default stack name (`wp-wfp`, `wp-on-cf-tfstate`) is not | |
| `no-pf-mysql-test` | no job, plan entry, credential or shipped file names `pf-mysql-test` (also URL-encoded), and `MYSQL_HOST` is the exact sprint host | |
| `zone-vars` | no `WFP_ZONE_ID`, `WFP_SAAS_*`, `WFP_CUSTOM_DOMAIN` or `SHARED_DISPATCHER` unless the job is a serial `zone_kind` | |
| `no-network` | the fakes were never asked for something they do not model | |
| `broker-caps` | per lane: the highest box number plus retries, and the box count plus retries, are within the cap; the parallel caps fit the free Hyperdrive configs. The cap counts the HIGHEST reserved number, so a lane that starts at `b14` needs a cap of 14 or more | the `MAX_BOXES` refusal of b14 |

The lanes, accounts, prefixes and caps are the broker's own (#2562, MUST 21): the preflight reads `lanes.json` with `parallel.read_lanes` (START makes it from `tests/conformance/broker/config.py`; a by-hand run supplies its own file), takes each lane's full account id, prefix, `max_boxes` and `parallel` from it (a plan that names an account, a prefix or a cap is refused), and checks the caps with `parallel.check_caps` and `parallel.check_hyperdrive_room` (`broker.other_users_hyperdrive` in the plan is required: the count of Hyperdrive configs the baseline holds). A lane `mysql_host` in the plan must be one of the exact hosts of `parallel.SPRINT_AZURE_HOSTS` (`parallel.host_ok`, MUST 17); the plan does not pick the sprint host. Before it writes the receipt it runs the broker's own `parallel.verify_receipt` for every lane of the plan against the bytes it hashed (check `broker-accepts-receipt`), so a receipt the broker would refuse is never written. The remaining rules (`owned`, the live server check, the token life) are still an interim reading of TM-MR1214 in ONE file, `tests/conformance/preflight/broker_adapter.py`; the receipt records which it used. Receipt format 2 holds exactly `parallel.RECEIPT_KEYS`: `receipt_format` (2), `round`, `jobs`, `boxes`, `kinds`, `lanes` (`{letter: {account (32 hex), prefix, retries}}`), `caps` (`{lanes: {letter: {max_boxes, parallel}}}`), `broker_path`, `lanes_sha256`, `caps_sha256`, `fixtures_sha256`, `rules`, `rules_sha256`, `preflight_sha256`, `box_job_sha256`, `broker_sha256`, `lanes_file_sha256` and `kinds_sha256`.

**What a green preflight does not show.** The fakes answer what `box-job.sh` asked for when they were written, not what Cloudflare, R2, Azure or the box's Ubuntu answer. The fixture inventory is a list (`FIXTURE_OBJECTS` in `tests/conformance/round/kinds.py` for a round), so the preflight proves the job names an object on that list, not that the bucket still holds it. The caps are the numbers in `lanes.json`, which the broker library installs from the same file; they are not a read of the live account. The broker self-check (`broker-accepts-receipt`) gives `parallel.verify_receipt` the same lane object and the same bytes that made the receipt, so it proves the format, keys, digest, box stems, single-use boxes and cap arithmetic, not that the broker reads the same `lanes.json` and `kinds.json`: the START run decides that. Receipt format 2 does not record `token_ttl_s`, a lane `mysql_host` or `other_users_hyperdrive` (the broker owns `RECEIPT_KEYS`); the preflight judged them, the receipt does not hold them. A defect that only the real network, a package mirror or a real Playwright run shows is found in the window, as before. Tests: `python3 -I tests/conformance/preflight-test.py` (one red case per seeded rc1212 defect and per MUST 21 line, a green case, the receipt).

## Where a round ran (#4939)

A results PR can create `docs/results/where/<tag>.md`. It shows for each tier, beside the values of the last pinned round: the region of the test box, the location part of `cf-ray` and the `cf-placement` header before and after the browser suite, and the milliseconds for each query (p50 and p90).

- p50 and p90 come from probe requests before and after the browser suite, not from the requests of the suite. The probe (`tests/conformance/where_probe.py`) sends 10 uncached requests of the home page of the wp site each time, after one warm-up request.
- Only a probe request with 10 or more queries counts. The file states how many there were, and how many of them p50 and p90 are made from. It says so when a number is fewer than 10.
- A probe that reads 0 ms gives no millisecond value. With SQLite in the object (b-dosql) the clock of the object does not move during a query, so 64 queries read 0 ms. That is not a measurement. Such a site reads `not measured` for p50 and p90. Its probe count still shows.
- A value that cannot be read shows `not measured`. These values do not change a verdict, the end of a box or an exit code.
- The probe gets the operator token of the wp site on stdin, not in argv or the environment. It sends it to that site only, follows no redirect, and runs no suite code. Code that runs as root on the box can still read the memory of a process.
- The first probe sends 11 home page requests before the suite starts. Thus the first suite request meets a warm runtime.
- Suite code can write on the box. Only lines of the exact probe shape go into the record, so a forged line can change a number here, and nothing else. A value that the artifact check refuses is dropped, and the round keeps its rows, its verdict and its results PR.
- A round that writes no results PR writes no file. The values stay in the round state.

## Latency run files (#2995)

The load-test numbers of a round live in `docs/results/latency/<tag>.md`, one file per run, in one strict form. The form, the ranges and the refusals are in [latency-rows.md](latency-rows.md).
