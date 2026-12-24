# Hosted checkout trials (#3828)

Operator steps for one window. The change request issue has the account, names, tokens, order, stop rule and times.
Every step below runs from a checkout of this branch at the commit the change request names.

1. Get the CI build of that commit (workflow `woo-trial-3828`, artifact `woo-runtime`). No build runs on the operator host.

   ```sh
   gh run download <run id> -n woo-runtime -D <new empty dir>
   (cd <that dir> && shasum -a 256 -c woo-runtime.tgz.sha256)
   git clone <repo> <tree> && git -C <tree> checkout <sha>
   tar -xzf <that dir>/woo-runtime.tgz -C <tree>
   (cd <tree>/runtime && npm ci)
   ```

2. Make the sink and the eleven stores. `CLOUDFLARE_API_TOKEN` is the trial token and
   `CLOUDFLARE_ACCOUNT_ID` is Paid Test.
   `<state>` is a new private directory outside any checkout.

   ```sh
   python3 -I <tree>/research/woo-trial-3828/stores.py up --tree <tree> --state <state>
   ```

3. Make the client box (`tools/box`, run name `woo1224`, outputs `results.tgz`), with the job file pinned:

   ```sh
   sed "s/__TRIAL_SHA__/<sha>/" research/woo-trial-3828/box-job.sh > <state>/job.sh
   export BOX_OUTPUTS=results.tgz BOX_CREDS_FILE=<state>/box-creds.env
   python3 -I tools/box/box.py create woo1224 <state>/job.sh --creds &&
   python3 -I tools/box/box.py release woo1224 <state>/box-creds.env
   ```

4. Wait, fetch, then destroy. The wait is 12 hours, longer than the 11 hour window.
   `wait` exits 0 (done), 1 (FAILED: also a stop by the stop rule or quota), 3 (timeout) or 2 (bad argument).
   The box is destroyed only after the results file is on disk.

   ```sh
   rc=0; python3 -I tools/box/box.py wait woo1224 --timeout 43200 || rc=$?
   case $rc in
     0|1) python3 -I tools/box/box.py fetch woo1224 <results dir> &&
          test -s <results dir>/out_results.tgz &&
          python3 -I tools/box/box.py destroy woo1224 ;;
     *) echo "wait exit $rc: the box is kept. Read: tools/box/box.py status woo1224" ;;
   esac
   ```

   While it runs, the rows of the finished cases are in the results bucket at `box/woo1224/progress.json`.
   `box.py status woo1224` prints one line from it. `fetch` does not copy it; read it with:

   ```sh
   <tree>/deploy/wr r2 object get pfwoo1224-box/box/woo1224/progress.json --file <results dir>/progress.json --remote
   ```

   Only if you decide to give up the run (no results file, or a box that will not finish): read
   `progress.json` first, then `python3 -I tools/box/box.py destroy woo1224`. This loses everything
   the box has not sent.

5. Remove the Workers by recorded name and version, then read back. Revoke the tokens.

   ```sh
   python3 -I <tree>/research/woo-trial-3828/stores.py remove --state <state>
   python3 -I <tree>/research/woo-trial-3828/stores.py check --state <state>
   ```

   `check` compares the Workers list (name and modified_on), the Durable Object namespaces and the
   Workers domains with the lists saved before the first create, and prints every difference.
   It names a list it could not read in `not_compared`.

`<state>` holds the trial keys. Delete it after the read-back.
