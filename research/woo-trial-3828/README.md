# Hosted checkout trials (#3828)

Scripts for the trials of `tests/live/woo_checkout.py` on real Workers: one store for each case and one sink.
WooCommerce on b-dosql is experimental and unsupported.

A run takes these from the operator. No file in this folder names an account, a bucket or a box.

| Value | Meaning |
|---|---|
| `<commit>` | the `main` commit to build (40 hex characters) |
| `<harness>` | the `main` commit of this folder to run (40 hex characters) |
| `<prefix>` | starts every Worker name; new for each run; 5 to 20 lower case letters and digits |
| `<cases>` | a comma list from the table below; `plain1` is always in it |
| `<account>` | the test account, 8 or more characters of its id |
| `<run>` | the run name for `tools/box/box.py` and the results bucket |

| Case | Mode | Shoppers |
|---|---|---|
| `plain1` | plain | 1 |
| `cont10` | contention (5 units) | 10 |
| `plain10` | plain | 10 |
| `lost` | lost | 1 |
| `claimed` | claimed | 1 |
| `killb` | kill-before | 1 |
| `killa` | kill-after | 1 |
| `resg` | reserve-get | 1 |
| `resp` | reserve-post | 1 |
| `plain50` | plain | 50 |
| `plain100` | plain | 100 |

The cases run in the order of this table, whatever the order of `<cases>`. If `plain1` does not record correctness
`pass`, no other case starts. A quota stop ends all. A later correctness failure is recorded and not run again.

## Steps

The change request issue of a run has the account, the values above, the tokens, the times and the bucket.

1. Build in CI (workflow `woo-trial`, on `main` only). No build runs on the operator host.

   ```sh
   gh workflow run woo-trial.yml --ref main -f commit=<commit> -f prefix=<prefix>
   git clone <repo> <h> && git -C <h> checkout <harness>
   git clone <repo> <tree> && git -C <tree> checkout <commit>
   python3 -I <h>/research/woo-trial-3828/fetch.py --repo skyphusion-labs/pagefeather --run <run id> \
     --harness <harness> --commit <commit> --out <out> &&
   tar -xzf <out>/woo-runtime.tgz -C <tree> &&
   (cd <tree>/runtime && npm ci)
   ```

   `<harness>` is the head of `main` that the run used. `<out>` is a new empty directory.

   Use the artifact only through `fetch.py`. `npm ci` and `stores.py up` run the lock file and the code of the
   unpacked tree, and `up` has the stores token in its environment. `fetch.py` refuses unless GitHub says that the
   run is a manual run of this workflow on `main` at `<harness>`, for `<commit>`, and that the download has the
   digest recorded at the upload. The `.sha256` file in the artifact proves no origin. A pull request run names
   its artifact `woo-runtime-pr-<number>`.

   `<tree>` is the product that the stores run. `<h>` is the harness. Run every script below from `<h>`.

2. Prove the tokens and the bucket key, then make the sink and the stores.
   `CLOUDFLARE_API_TOKEN` is the stores token (Workers Scripts Edit, on the test account only) and `CLOUDFLARE_ACCOUNT_ID` is that account. The `BOX_R2_*` names hold the bucket key and the
   bucket name. `<state>` is a new private directory outside any checkout.

   Before the first write, record the output of both. `scope` must end with exit 0. It needs a refused
   Workers list of another account, a refused R2 bucket list and no account but this one in `GET /accounts`.
   The token sees the zones of its account (Workers Scripts Edit gives that list): each zone must be of this
   account, and its DNS records, Workers routes, settings and rulesets must be refused. `probe` proves the
   bucket key still works after the bucket setup token is revoked. `scope` reads a fixed sample: a token with
   other rights on the test account (for example KV, D1 or another zone part) can pass it.

   ```sh
   cd <h>
   python3 -I research/woo-trial-3828/stores.py scope --account <account> --other-account <id of another account>
   python3 -I research/woo-trial-3828/bucket.py probe <run>
   python3 -I research/woo-trial-3828/stores.py up --tree <tree> --state <state> \
     --account <account> --prefix <prefix> --cases <cases>
   ```

   `up` refuses if a Worker name on the account starts with the prefix already. It writes the case list into
   `<state>/box-creds.env`, so the box runs the cases that have a store.

3. Make the client box, with the job file pinned to the harness commit:

   ```sh
   sed "s/__TRIAL_SHA__/<harness>/" research/woo-trial-3828/box-job.sh > <state>/job.sh
   export BOX_OUTPUTS=results.tgz BOX_CREDS_FILE=<state>/box-creds.env
   python3 -I tools/box/box.py create <run> <state>/job.sh --creds &&
   python3 -I tools/box/box.py release <run> <state>/box-creds.env
   ```

4. Wait, fetch, then destroy. Give a wait that is longer than the window of the run.
   `wait` exits 0 (done), 1 (FAILED: also a stop by the stop rule or quota), 3 (timeout) or 2 (bad argument).
   The box is destroyed only after the results file is on disk.

   ```sh
   rc=0; python3 -I tools/box/box.py wait <run> --timeout 43200 || rc=$?
   case $rc in
     0|1) python3 -I tools/box/box.py fetch <run> <results dir> &&
          test -s <results dir>/out_results.tgz &&
          python3 -I tools/box/box.py destroy <run> ;;
     *) echo "wait exit $rc: the box is kept. Read: tools/box/box.py status <run>" ;;
   esac
   ```

   While it runs, the rows of the finished cases are in the results bucket at `box/<run>/progress.json`.
   `box.py status <run>` prints one line from it. `fetch` does not copy it; read it with:

   ```sh
   python3 -I research/woo-trial-3828/bucket.py progress <run> <results dir>/progress.json
   ```

   Only if you decide to give up the run (no results file, or a box that will not finish): read
   `progress.json` first, then `python3 -I tools/box/box.py destroy <run>`. This loses everything
   the box has not sent.

5. Search the results for every key in `<state>`. Nothing is published, and `<state>` is not deleted,
   until `key_hits` is 0. The command prints counts and file names only.

   ```sh
   python3 -I research/woo-trial-3828/stores.py leaks --state <state> --results <results dir>
   ```

   A file named as holding a workers.dev address: replace the account subdomain before any of it goes
   into a public page. The search finds each key as written. It does not find a base64 form, and it does
   not open a `.gz` file inside the results (#4513).

6. Remove the Workers by recorded name and version, then read back. Revoke the stores token.
   If a deploy failed in step 2, `remove` can refuse that Worker, because the ledger has no version of it. Read it by hand and delete it only when it is of this run.

   ```sh
   python3 -I research/woo-trial-3828/stores.py remove --state <state>
   python3 -I research/woo-trial-3828/stores.py check --state <state>
   ```

   `check` compares the Workers list (name and modified_on), the Durable Object namespaces and the
   Workers domains with the lists saved before the first create, and prints every difference.
   It names a list it could not read in `not_compared`.

7. Delete the bucket objects with the bucket key. Then delete the empty bucket with a new R2 token,
   read it back gone, and revoke that token and the bucket key. Prove a refused read with each.

   ```sh
   python3 -I research/woo-trial-3828/bucket.py empty <run>
   ```

`<state>` holds the trial keys. Delete it after the read-back and a `leaks` result with 0.
