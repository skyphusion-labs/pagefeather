# cold-start

**The question.** When a visitor meets a site that has no running PHP, where does the time go, and which change removes the most of it: fewer pack fetches, fewer PHP starts, or a PHP start from a saved memory image?

This is a research track. It changes no product code. It is a method, written on 2027-01-01 before any result exists. There are no results here yet. Each result will go to `docs/results/runs/<issue>-<slug>.md`.

Code references are to `main` at `9cfd80cfb`.

Four labels are used below:

- **Rule**: fixed before the first sample. It is not loosened after a result is seen.
- **Method correction**: the first draft of the method would have measured the wrong thing. The correction does not change a pass or stop number.
- **Decided**: the maintainer chose this on 2027-01-01, before the first sample. It is now a rule.
- **Open decision**: the maintainer must choose. The step that depends on it does not run before that.

## Words

| Word | Meaning here |
| --- | --- |
| Approach A | PHP in a Worker, with MySQL through Hyperdrive |
| b-dosql | PHP and SQLite in one Durable Object |
| Pack | A file of compiled PHP scripts that the engine fetches when a page needs it |
| Cold | The request had to start PHP. The perf line says `boot` is 1 |
| Warm | The request used a PHP that was already running. `boot` is 0 |
| Memory reset | Cloudflare ended an isolate because it passed its memory limit |

## What is known, and what is not

| Question | State before this work |
| --- | --- |
| Experiment 1, approach A with WooCommerce | Partly answered, and the two answers point different ways (#1169). In November, CPU was about 78% of a boot request, and about 86% of the time that a boot adds to a warm one. In December, on another build, database wait was 56.5% and packs were 33.6% of the boot request, and CPU was not measured |
| Experiment 1, approach A with plain WordPress | Partly answered. A boot costs 1.1 to 1.2 s of CPU at the median (#2549). The whole cold request is split only for the uncached guest page, with 20 samples per cell, as the largest shares at p95 (for example CPU 64%, database 17%). Pack wait has no number |
| Experiment 1, b-dosql with plain WordPress | Not answered |
| Experiment 1b | Not answered on hosted Workers Paid. One local run showed no gain (#3176) |
| Experiment 2a | Not answered for the main object on `main` |
| Experiment 2b | Not answered. An earlier keep-warm trial ran while memory resets ended PHP (#394) |
| Experiment 3 | No earlier attempt was found |

Related work that owns a part of this: #394 (why PHP ends), #1570 (hot set), #2151 (approach A boot target), #4664 (latency budget).

`boot-split.py` prints the split that the perf lines already in the repository can give. It reads files only:

```
python3 research/cold-start/boot-split.py .
```

Its "PHP start" is `bootPh`, which leaves out most CPU, so its share is a lower limit. It cannot show CPU, timings on current `main`, plain WordPress, or the phases of a b-dosql start.

## Order

1. Experiments 1 and 2a. Their results go to the maintainer before anything is built for a later step.
2. Experiment 1b.
3. Experiment 2b.
4. Experiment 3, one gate at a time: 3a, then 3b, then 3c.

## Open decisions

Each one is explained in its own section.

| Decision | It blocks |
| --- | --- |
| Which kind of cold decides 1b, and if both pages must pass | Experiment 1b |
| The alarm of arm 2, and one more arm for the flag | Experiment 2b |

## Rules for every run

1. Every experimental feature is off in every arm, except the one thing that the arm tests. Each run lists the settings that it read back from the deployed version.
2. Log capture starts before the first sample and stays on to the end. To start or stop `wrangler tail` can replace a site's objects, and that makes cold starts of its own (#5175).
3. One change per arm. Both arms have the same build, database placement, data and client. The arms alternate.
4. Every attempt stays in the data: failures, retries and resets too. A change that is faster and fails more is a fail.
5. A page that answers 200 after a retry still counts its failed attempt. The run records `x-isolate-retry`, `x-isolate-reset` and the platform text "Durable Object's isolate exceeded its memory limit and was reset." A count of `boot` = 1 lines alone misses them, because a start that dies writes no line.
6. Sites are throwaway sites on `workers.dev`. They are removed by exact name. The account lists are compared before and after.
7. Each number is a median with its sample count, the middle half and the worst value. Each result says what it cannot show. 36 samples are too few for a firm 95th percentile.
8. No other build, test or agent runs on the client machine during a timed run. No other load run uses the same Cloudflare account during a hosted run. If one starts, stop. That cell is void.
9. A three-sample trial checks the tools first. A pilot then sizes the run. The numbers of both are thrown away.
10. A cell that is not finished when its time slot ends is thrown away. Finished cells are kept. A page and kind is never split across slots.
11. Every sample, cold or warm, opens a new connection. If not, connection setup looks like a cost of a cold page.
12. Each cell reports how many samples joined to Cloudflare's log. An earlier run with `wrangler tail` joined 121 of 180. Samples that do not join stay in the client times. Under 90% joined, the cell has no split.

## Kinds of cold

Each sample has one label. Kinds are never pooled.

| Kind | How it is made | It counts only if |
| --- | --- | --- |
| New isolate (both approaches) | Upload a new version with a new nonce | `boot` is 1, the isolate id is new, and the answer or its log line carries the new nonce |
| Quiet object (b-dosql) | Leave the site alone for 30 s | `boot` is 1, the isolate id is the same, the isolate age counter is near 0, and there is no recycle or reset marker |
| Planned eviction (b-dosql) | `POST /_evict` | Not used for a result. The next start can take over cleaned memory from the old one (`runtime/evict.mjs`), and a quiet site does not do that |

For each quiet-object sample, record `memLive` and `retiredMem`. They are in the perf line only when the memory ledger is on, and the deploy tool refuses `MEM_LEDGER` for b-dosql. So send `x-mem-ledger: 1` with the operator token on every sample. The ledger costs some CPU, so warm and cold samples and both copies all send it.

Method corrections for a new isolate:

- The normal deploy tool calls `/_install` and `/_activate`. Both start PHP before the first sample. So use it one time, to set up the site. After that, each new-isolate sample comes from a plain version upload. "The order of steps for one site" below has the full order.
- Cloudflare can delay a code update on a Durable Object by up to 300 s. Accept a sample only after the new nonce is read back.
- The product does not report a nonce today. That needs a small test-only change, kept in this folder.

## Experiment 1: where does a cold page's time go?

**Hypothesis.** PHP start is under 15% of a cold page on both approaches. On approach A the rest is script loading and database wait. On b-dosql it is mostly pack fetches.

**Cells, in this order.**

1. b-dosql, plain WordPress
2. Approach A, WooCommerce
3. Approach A, plain WordPress
4. b-dosql, WooCommerce

**Decided.** Cell 2 is measured. It is not replaced by a citation of #1169. The two answers in #1169 come from different builds, and the later one has no CPU figure.

**Pages.** The front page, `wp-admin/` and `edit.php`. The WooCommerce cells add `admin.php`. The front page is a guest request with a unique `nocache` value, so no page cache answers it. Admin pages use one login, made before the samples, and keep its cookie. Requests for other files, such as `favicon.ico`, are not samples.

**Sample.** At least 36 cold of each kind and 200 warm, per page and copy. The noise limit below says how the cold number is set.

**Control.** The same pages warm, and a second, unchanged copy of the site with the same sample size. The two copies alternate.

**Size.** At 36 cold samples, one copy of all four cells needs 504 uploads (14 pages x 36). Two copies need 1,008. The quiet samples add 2.1 hours of waiting per copy. The pilot, the start-only samples and a larger cold number add to this. So the experiment runs one cell at a time. Cell 1 needs 216 uploads for both copies, and 72 more for the start-only page. Both copies of a page run in the same slot, so a change between slots cannot look like a difference between copies.

**How the gap is split.**

**Method correction.** The first draft asked for named parts but did not say which parts, or how to add them. This is the definition.

The total is the client's time, because the server's own clock misses part of a cold request. Each request is split first, in this order:

| Part | Approach A | b-dosql |
| --- | --- | --- |
| 1. Network and platform | Client total minus Cloudflare's wall time | Client total minus the outer Worker's wall time |
| 2. Hop and object start | None | The outer Worker's wall time minus the object's wall time |
| 3. Database wait | `dbMs` | None. SQLite runs inside the object, and `dbMs` reads 0. Its time is inside CPU and has no number of its own |
| 4. Pack wait | Time with a pack fetch open and no database statement open | Time with a pack fetch open |
| 5. CPU | Cloudflare's CPU time, limited to what parts 1 to 4 leave | The object's CPU only, with the same limit. Part 2 already holds the outer Worker's CPU, which is shown beside it |
| 6. The rest | Always shown, never given a name | The same |

Then, for cold and for warm, take the mean of each part over the requests in the 40th to 60th percentile band of the total. `tests/load/attrib.py` does this too, so that the shares add up. A part's gap is its cold mean minus its warm mean. The explained share is the gap of parts 1 to 5, divided by the gap of the total. The medians of the totals are reported beside it.

Checks on the split:

- The CPU limit can hide a mistake, because CPU fills whatever is left. So report CPU before and after the limit. If the parts before the limit add up to more than 110% of the gap, the split is not valid, and the cell does not pass.
- Report the explained share with and without part 1, because part 1 is itself a remainder.
- Report how many requests have a client total below Cloudflare's wall time. That wall time may include work after the response. Do not turn a negative part into 0 without saying so.
- Both invocations of a b-dosql request must be joined, or the sample is not split.
- The perf line must be in the same object invocation as the request's first line, or the sample is not joined. In the first trial, 1 of 60 samples had it in another invocation, and the CPU of the first one alone was about half of that of the other samples (#5346).

**Pack wait and the one added timer.** Use the existing fields first. Until the timer exists, pack wait stays in the rest. Add the timer only if the pass rule is missed without it. It is the only timer that may be added. It gives an upper limit, because the engine reads packs ahead and CPU can run while a fetch is open. `rfMs` adds up fetches that overlap. It can be longer than the whole request, so it is never used as a part.

**Testing the hypothesis.** The parts do not separate PHP start from script loading. Both are mostly CPU, and no timer separates them. `bootPh` does not solve this. It is the wall time between I/O points (`runtime/boot-phases.mjs`), so it leaves out most CPU, on both approaches. In the earlier `rc1212` b11 set its median total is 202 ms, all of it in the `init` phase, where the first pack fetches happen, and WebAssembly start reads 0. So `bootPh` is a lower limit. A share over 15% can reject the hypothesis. A share under 15% cannot confirm it.

**Decided.** To test the 15%, there is one more kind of sample: a cold request that starts PHP and runs no WordPress, with its client time and Cloudflare's CPU. It gets 36 samples per copy for each approach. It is a new isolate each time, and it is reported beside the split.

On b-dosql the object's clock also moves only at I/O, such as a pack fetch. A cold request's start and PHP times hold the fetch waits and leave out most CPU. The pack wait timer still works there, because a fetch moves the clock.

**Tools.** They are in this folder and are tested offline. They have not run on a hosted site yet, so a three-sample trial comes first (rule 9). Split the trial too: it shows if the join to Cloudflare's log works. A trial never passes.

| File | What it does |
| --- | --- |
| `entry-b.mjs`, `entry-a.mjs`, `wrap.mjs` | The product's own entry with each invocation marked: which upload answered (the nonce), and the request number in its isolate. They add one header and one log line to a request that carries `x-perf-id` and the operator token, and nothing to other requests. Use them on a throwaway site only |
| `copies.py` | Reads the copy check: how far apart six identical copies are, and if it lasts. Files only |
| `runner.mjs config` | Copies a rendered deploy config and points `main` at the test entry. Files only |
| `runner.mjs plan` | Prints the uploads, samples and waiting time of a cell |
| `runner.mjs run` | Takes the samples of one page, both copies and all kinds, in one slot. It works on sites that exist, and it creates and deletes none |
| `split.py logs` | Exports Cloudflare's CPU and wall time and a few log lines of each request. It keeps no URL, header or other text |
| `split.py split` | Joins, splits and checks one page by the rules below |
| `split.py pilot` | Sets the cold number from the pilot |

How the tools apply the rules, fixed before any result:

- The order of steps for one site:
  1. Run the deploy tool one time, with `OBSERVABILITY=full`, `THROWAWAY=1` and the `VARIANT` of the cell: `b-dosql`, or `a` for approach A. Always name it, because the default is `b-do`, which is in no cell, and `runner.mjs config` does not see the difference. The tool sets up the site and turns its logs on.
  2. Run `runner.mjs config` on the rendered config. Write the output to `runtime/wrangler.deploy.<name>-entry.toml`, because `runner.mjs config` refuses other names.
  3. Deploy that config with `deploy/wr`, with the operator token as the secret `SPIKE_TOKEN`. Use the same token for all copies.
  4. Set the same admin password on all copies with `POST /_admin-password`. Try again until it works, because an object can keep the old code for some minutes.
  5. Start the runner. Each new-isolate sample is then a new value of `COLD_NONCE`. This does not call `/_install` or `/_activate`, and the log settings stay on.
- Deploy each site with `OBSERVABILITY=full` and `THROWAWAY=1` (`deploy/observability.sh`). The runner refuses a site without full invocation logs, and `OBSERVABILITY=1` is not enough: it leaves the invocation logs off.
- Each site URL must be on the `workers.dev` subdomain of the named account. The runner reads the subdomain from Cloudflare and checks this before the first request, because each request carries the operator token.
- A quiet sample does not count when the request before it failed, or had a recycle or reset marker.
- A new nonce is a new value of the secret `COLD_NONCE`. Cloudflare makes a new version of the same code for it, so there is no rebuild. The runner asks for the sampled page until the new nonce answers. On b-dosql the object must carry it, because PHP runs there. The outer Worker can still be the version before, which has the same code. Until the new nonce answers, a failed answer only means wait, and it stays in the data.
- A new-isolate sample is also the first request that its PHP isolate got. On b-dosql the outer Worker can be older than that by some requests. `outerWarm` counts those samples.
- A warm sample has `boot` 0, and on b-dosql the same isolate as the request before it.
- A request that Cloudflare or the gateway retried is not a sample, because its time holds two attempts. It stays in the data and in the counts, and the runner makes a new cold start for the sample. If only the log shows the second run, the split leaves that sample out, and the page cannot pass. Resets that a retry hid are counted from the log.
- The run stops, and the cell is thrown away, after 5 failed requests in a row, after 3 tries for one cold sample, when a new version does not answer within 330 s, when the old version still answers after that time, when a site does not stay warm, when the client's load average is 8 or more, at the end of the time slot, when an answer carries no proof, or when the settings changed during the run.
- The run file lists the settings read back from the deployed version. The list holds the plain variables, the placement, the limits, the names of the bindings and the compatibility date. Both copies must have the same ones, apart from a copy's own site name. A text value is compared in full, but, apart from the location, it is listed only as set.
- Each copy must pass the 80% rule on its own, against its own warm samples. The cold and the warm noise limits must hold too.
- The difference between two medians is the gap divided by the smaller one. The table below uses the same definition.
- The start-only page is `/wp-content/index.php`. It is a PHP file with only a comment, so PHP starts through the normal path and WordPress does not load. The answer must be empty. It runs once per approach, in cells 1 and 2, with 36 samples on each copy.
- The WooCommerce page is `admin.php?page=wc-admin`, with the setup wizard already skipped.

`tests/` holds the offline tests. The bundle test needs `npm ci` in `deploy/tools`.

**Noise limit.** The medians of the two unchanged copies differ by 10% or less, for each page and kind.

At 36 samples this limit will often fail when nothing is wrong. Random draws from earlier approach A server times (the `rc1212` b11 set, 3,000 draws per page, from 31 to 121 requests in each pool) show how often two equal copies differ by more than 10%:

| Page | Cold, 36 samples | Warm, 36 samples | Cold, 100 samples | Warm, 100 samples |
| --- | --- | --- | --- | --- |
| Front page | 26% | 57% | 8% | 37% |
| `edit.php` | 17% | 40% | 4% | 20% |
| `admin.php` | 29% | 55% | 9% | 35% |

Those requests ran under load, so a quiet site may vary less.

**Decided.** The limit stays at 10%. Each page and copy gets 200 warm samples. The cold number comes from a pilot, and is never below 36.

How the pilot sets it: take 20 cold samples of each kind on the front page of one copy. Draw two sets from them at random, 3,000 times, at 36, 72 and 108 samples. Use the smallest size where the two medians differ by more than 10% in at most 5% of the draws. If 108 is not enough, stop and ask the maintainer. The pilot's samples are not used in a result. 20 samples give only a rough view of the spread.

**Pass.** Named parts explain at least 80% of the gap.

**Stop.** Two rounds over the noise limit, or still under 80% after the one added timer.

**On a fail.** Write up what was measured, and drop Experiment 3.

**What it cannot show.** It does not show behaviour under load, other regions, or other database hosts. The database share depends on the host, so each approach A result names its host.

### Copy check before the pilot

**Why.** In the first hosted trial, two identical copies were 24% to 52% apart on the cold WordPress pages, always in the same direction (#5346). More samples do not make a difference smaller when it belongs to the copy. The pilot uses one copy, so it cannot see it. This check comes before the pilot. It does not change the noise limit. The maintainer decides what follows from it.

**Questions.** How far apart are identical copies? Does the same copy stay slow some hours later?

**Method.** Six copies of cell 1 (b-dosql, plain WordPress), from one build, with the same settings. Front page only. Two rounds, at least 4 hours apart, on the same sites. Each round is six runs of `runner.mjs` with `--purpose trial`. Round 1 uses these pairs in this order: 1-2, 3-4, 5-6, 4-1, 6-3, 2-5. Round 2 uses the same pairs in the reverse order. So in each round a copy is in two runs, with two different partners. It is listed first in one of them, because the copy listed first opens the run. In the first trial, copy 1 was always listed first. One request at a time.

**Sample.** In each round, 6 new-isolate, 6 quiet-object and 6 warm samples per copy, 3 in each run.

**Reading, decided before the first sample.** `copies.py` does it, for client time and for CPU time. The CPU time of the two cold kinds is the main number.

- How far apart: the median of each copy and of each of its runs, the widest difference, and how many of the 15 pairs are more than 10% apart.
- The copies differ if random labels spread the mean ranks of the copies as much as the real labels do in under 5% of 10,000 draws. It uses the median of each run, not each sample, because samples of one run are close in time. It uses the 4 runs of a copy from both rounds. The same number for each round is shown, but two runs per copy are few, so a high number there does not show that the copies are equal.
- The difference lasts if at least two thirds of the pairs that are more than 10% apart in round 1 are so again in round 2, with the same copy slower. With fewer than 5 such pairs in round 1 there is no answer. One slow copy alone makes 5 pairs.
- The rank correlation of the copy medians between the rounds is shown, but it decides nothing. Copies of equal speed have a random order, so it is often low when one slow copy stays slow.
- A run that stops is thrown away and done again one time, in its place in the order. If it stops again, the round has no result. A sample that ran twice or does not join its logs is left out and counted. A run with fewer than 2 samples of a kind left on a copy gives no result.

**What it cannot show.** The cause. Nothing in the logs names the machine. Six copies give only a rough view of how common a slow copy is. If only one copy is slow in each round, it is the same one by chance in 1 of 6 cases, so "lasts" on 5 pairs is weak. It says nothing about WooCommerce or approach A.

## Experiment 1b: fewer pack fetches on b-dosql

**Hypothesis.** Packs served from the object's own storage make cold pages faster on Workers Paid.

**Arms.** `PACK_STORE=on` and `PACK_STORE=off`, same build. Set both by hand and read them back, because the deploy tool turns the store on when it cannot read the account's plan.

**Sample.** 36 cold pages per arm, plain WordPress, front page and `edit.php`.

**Method correction.** The store is filled per build and per page. Keep the build id fixed. Load each page once to fill the store and report that load separately. A counted sample in the `on` arm has read packs from the store (`psHit` is above 0), has written none (`psPut` is 0) and has read no bad one (`psBad` is 0). Without the `psHit` check, a store that does nothing would pass. A `pack-store` log line with `off` voids the sample. Report the fetch count (`rfN`) for both arms. A nonce is a setting, not part of the build, so read the build id back after each upload.

**Pass.** The cold median falls by at least 25%, with no added memory resets or failed pages.

**Open decision.** The pass rule does not say which kind of cold it means, or if both pages must pass. The proposal: 36 samples of each kind, the quiet-object median falls by at least 25% on both pages, and the new-isolate median is not worse on either.

**Stop.** An arm has two more memory resets than its control.

**On a fail.** Leave the Paid default alone. Then weigh a hot set (#1570).

**What it cannot show.** The store removes fetches. It does not remove the work to read, check and unpack a pack again. Zero failures in 36 samples only says that the true rate is probably under about 8%.

## Experiment 2a: how soon does a quiet site lose PHP?

Only b-dosql, and only its main object.

**Hypothesis.** A plain site loses PHP after 15 s of quiet, and its isolate after about two minutes.

**Method.** Load a page, wait, and load it again. The gaps are 3, 8, 15, 30, 60, 120 and 300 s, in random order, across identical sites. Record `boot`, the isolate id, the runtime serial (`rt`) and memory. The result is warm or cold, not a time.

**Arms.** The background cron alarm as shipped, and pushed out past the longest gap with `CRON_INTERVAL_MS`.

**Method correction.** The shipped alarm is not a steady 60 s. On an idle site it slows to 120, 240 and then 300 s (`runtime/cron-idle.mjs`). A request pulls a slowed alarm back to the normal interval (`runtime/index/object-request.mjs`), so each measured page starts that schedule again. Log every alarm, and whether it started PHP. Report each gap with the alarms that fell inside it.

**Method correction.** `boot` is 0 also when PHP was lost and an alarm started it again. So a gap is **warm** only if `boot` is 0 and both the isolate id and `rt` are the same as before the gap. Any other result is "PHP lost". Gaps where an alarm started PHP again are also counted on their own. Every rule below uses this meaning.

**Sample.** 10 per gap per arm.

**Control.** The 3 s gap stays warm at least 9 times in 10. If not, something other than quiet ends PHP, and #394 comes first.

**Go on to 2b if** at least half of the 60 s gaps end cold.

**Drop 2b if** at least 9 in 10 of the 60 s and the 300 s gaps stay warm. Quiet is then not the cause, and the work goes to #394.

**In between:** double the sample once, then decide.

**Decided.** The shipped arm decides, because that is what a site has. After one doubling, go on to 2b if at least half of the 60 s gaps end cold. If not, drop 2b.

**Tools.** They are in this folder and are tested offline. They have not run on a hosted site yet, so a trial of 3 samples for each gap comes first (rule 9).

| File | What it does |
| --- | --- |
| `entry-b.mjs`, `wrap.mjs` | As in Experiment 1. Each mark also names the object and the build. Each alarm of the object writes one log line before its work |
| `gaps.mjs plan` | Prints the pages and the time of a run. With 2 sites in each arm, a result takes about 48 minutes |
| `gaps.mjs run` | Takes the samples of both arms in one slot. It works on sites that exist. It creates, changes and deletes none |
| `gaps.py logs` | Exports the marked pages, the alarms and the starts of PHP from Cloudflare's log. It also keeps how each invocation ended. It keeps no URL, header or other text |
| `gaps.py judge` | Puts the alarms into the gaps and applies the rules above. It gives no decision when the log cannot be read |

How the tools apply the rules, fixed before any result:

- The shipped arm has no `CRON_INTERVAL_MS`, or the default of 60000. The pushed-out arm has 86400000, the longest that the product takes. Any other setting that differs between the sites is refused. Deploy with `OBSERVABILITY=full` and `THROWAWAY=1`, as in Experiment 1.
- All sites run side by side, so both arms meet the same hour. This takes the place of arms that alternate. A site and its partner in the other arm take the gaps in the same order. Each round holds every gap once, in an order drawn from a seed that the run file keeps.
- The page is the front page, with a new `nocache` value each time. The page after one gap is also the page before the next one.
- A gap runs from the last byte of one answer to the start of the next request. Work that the site does after its answer makes the real quiet time a little shorter.
- A gap starts only from a good page. If that page failed, was retried, or ended PHP itself (`x-runtime-recycled`), the runner loads another one first, 5 s later after a failure. After 3 pages that answered and still cannot start a gap, the run stops. If each of them ended PHP itself, that goes to #394.
- These gaps are no samples, because they were not a quiet gap of that length: another request reached the object (its request number shows this), or the client woke more than 1 s late. They stay in the data and the judge lists them. The runner tries a gap 3 times at most, and then the run stops.
- Every other answer that is not warm is "PHP lost", also a failed or retried page and a page that gave no answer. The judge says how each one was lost: PHP only, the isolate too, a retry, a failure, or no answer. No answer can also be a fault of the client's network. So if the decision would change with those gaps counted as warm, the judge gives none.
- The control must hold in both arms. This is the stricter reading of the rule.
- An alarm is inside a gap when its log line is between the start of the page before and the start of the page after, both in Cloudflare's log. So the client's clock does not matter, and an alarm during the first page counts as inside. Only alarms of the same object count.
- An alarm started PHP when the log has the product's `boot` line under the request id of that alarm. The judge also counts the alarms that Cloudflare did not end as `ok`, by outcome, so a memory reset in an alarm is named. Memory resets on pages that are no sample are counted on their own.
- The judge gives no decision if under 90% of the gaps of one length and arm join to the log, if under 90% of the starts that pages report are in the log (or a gap was lost and no page reports a start), or if the log shows an alarm in under 90% of the shipped arm's 120 s and 300 s gaps. A request sets that alarm at most 60 s ahead, so those gaps hold one unless the alarm or the log does not work.
- An alarm in the pushed-out arm is possible, because the site can set one for other work. The judge names those gaps, and also counts the gaps without an alarm.
- The one doubling is a second run on the same sites, with the same build and settings. The judge takes it only after a first run that asks for it, and decides on both together. It tells the sites apart by their object, so sites that were deleted and made again are refused.
- The run stops, and is thrown away, after 5 failed requests in a row on one site, when the client's load average is 8 or more, at the end of the time slot, when an answer carries no proof, when another version, build or object answers, or when the settings changed.

**What it cannot show.** 10 gaps give a rough share only. If 5 of 10 end cold, the true share can be anywhere from about 2 to 8 in 10. It shows when PHP is gone, and not the cause. It tests one plain site at one time of day, with no visitors.

## Experiment 2b: hold PHP in memory

Runs only if 2a says so. Only b-dosql, and only its main object.

**Hypothesis.** An object that always has work pending keeps PHP warm through 15 minutes of quiet.

**Arms.**

1. As shipped.
2. A pending timer plus a 60 s alarm.
3. The compatibility flag `durable_object_io_tasks_prevent_eviction`, plus a timer renewed in under 15 minutes.

**Open decision.** Arm 2 cannot use the shipped alarm, because that alarm slows down. Either set `CRON_IDLE_GATE=off`, and then the ticks run the background cron work, or add a test-only alarm that does not start PHP. No deploy tool writes `CRON_IDLE_GATE` today, so the first choice also needs the setting added by hand and read back.

**Open decision.** Arm 3 changes two things. To follow the one-change rule it needs one more arm: the flag on, with no timer.

**Method correction.** The flag must be set where the deploy tool writes flags (`deploy/render-conf.sh`). A flag in `runtime/wrangler.toml` does not reach a deployed site. Read it back from the deployed version. Run the full test suite with the flag on.

**Sample.** 20 gaps of 900 s per arm, then one 24 hour soak on the better arm.

**Pass.** At least 90% warm after 900 s, in the meaning of 2a, no more memory resets or failed writes than the control, and a measured bill within 20% of this table.

| Objects held all month | Extra per month, if nothing else uses the allowance |
| --- | --- |
| 1 | $0 |
| 2 to 4 | $12.50 |
| 5 to 7 | $25.00 |

One object held for 30 days uses 331,776 GB-seconds. Workers Paid includes 400,000 a month per account, then bills in steps of 1,000,000 at $12.50 ([prices](https://developers.cloudflare.com/durable-objects/platform/pricing/), read 2027-01-01). Alarms and storage writes are extra.

**Stop.** Two more memory resets than the control, or a bill over the agreed cap.

**On a fail.** Drop holding. Do not tune it further.

## Experiment 3: start from a memory image

Runs only if Experiment 1 passes. Gate 3b runs only if 3a passes, and 3c only if 3b passes. If a gate fails, drop the image and record why.

**Hypothesis.** To restore an image taken after WordPress's scripts are loaded at least halves a cold front page.

### 3a. Offline

Warm the engine with no real secret and no real database. Take the image between requests. Restore it into a new instance. Serve the front page and `edit.php`.

- **Control.** The same engine, started normally.
- **Sample.** 100 restores.
- **Pass, all of it.** The output matches, apart from fields that always change. The engine contract tests pass. Planted fake secrets are not in the image. 100 restores give 100 different random values from each source. The compressed size is recorded and is at most 25 MiB.
- **Drop if** a planted secret or a repeated random value is still there after one fix.

Method corrections, from a reading of the engine source. Nothing has been run:

- PHP, OpenSSL and SQLite keep random state inside the memory that the image copies. Each needs its own reset after a restore.
- PHP keeps an open handle to its random device. After a restore that handle is stale, and WordPress can fall back to values made from the clock without an error. Test for it directly.
- Different values alone do not prove different state, because the clock also feeds them. Hold the clock equal in all restores, and include one restore with no reset that must fail the test.
- A file that holds a site's salts must not be in the compiled-script cache when the image is taken.

### 3b. Local Workers runtime

The same work as 3a, with the image fetched in pieces. Restore it, then serve the front page and `edit.php`. The output must still match a normal start.

- **Sample.** 30 restores and 30 normal starts.
- **Pass.** Peak memory is no higher than a normal start plus 8 MiB, and no start happens beside a retired memory.
- **Drop if** it needs a second full copy of the image in memory.
- **What it cannot show.** The local runtime does not enforce the 128 MiB limit. A pass does not show that the image survives on Cloudflare.

### 3c. Hosted

- **Arms.** Image on and off, same build, on an approach A WooCommerce store and a plain b-dosql site. Same pages and sample as Experiment 1, then a 30 minute mixed load.
- **Baseline.** The best result of 1b and 2b, not today's `main`.
- **Pass.** The cold front page median is at most half of the control, no other page is slower, and failed requests and lost writes are no higher.
- **Drop if** the front page is not halved after one round of tuning.

## Approvals

- The first hosted deploy needs one approval that names the account, the sites and the top cost.
- A new database server, or anything else that bills, needs its own approval.
- A result never changes a default. It goes to the maintainer as a proposal.
