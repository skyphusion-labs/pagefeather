# Check a harness before it writes (#2832)

Run `bash tests/prod-guard-test.sh` with Terraform on PATH. A new local
root can have no state. Only `--creating` permits that case. The guard
checks the local root and backend before it treats a failed state listing
as empty. This exception does not apply to R2.

Run `python3 -I tests/harness-guard-coverage-test.py` to check the writer
list and the pinned guard calls. The removal subshell in the npm box job
loads its second credential file before checking the account and site map.
For a deploy.sh sample store, the loader also compares the workspace
`account_id` with `ACCOUNT_ID` before it reads the site token or password.
A missing output or a different account stops the load.

The inventory covers literal Terraform apply and destroy commands in
shell scripts, including a single -chdir option. Commands assembled from
variables and other languages need separate review. Product deploy and
teardown scripts run outside the harness guard. The legacy scripts
`tests/a2/{probe,destroy-probe}.sh` and `tests/wfp/{run,dosql,destroy}.sh`
use separate fixtures (#2170). The test names these five exemptions
and checks that they still match. An exemption provides no account check.
