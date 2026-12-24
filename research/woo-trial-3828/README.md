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

3. Make the client box (`tools/box`, outputs `results.tgz`), with the job file pinned:

   ```sh
   sed "s/__TRIAL_SHA__/<sha>/" research/woo-trial-3828/box-job.sh > <state>/job.sh
   export BOX_OUTPUTS=results.tgz BOX_CREDS_FILE=<state>/box-creds.env
   python3 -I tools/box/box.py create <run> <state>/job.sh --creds
   python3 -I tools/box/box.py release <run> <state>/box-creds.env
   python3 -I tools/box/box.py wait <run> --timeout 36000
   python3 -I tools/box/box.py fetch <run> <results dir>
   python3 -I tools/box/box.py destroy <run>
   ```

4. Remove the Workers by recorded name and version, then read back. Revoke the tokens.

   ```sh
   python3 -I <tree>/research/woo-trial-3828/stores.py remove --state <state>
   python3 -I <tree>/research/woo-trial-3828/stores.py check --state <state>
   ```

`<state>` holds the trial keys. Delete it after the read-back.
