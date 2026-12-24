# The client machine of the repeat (#4380)

A disposable Vultr machine with no inbound access runs the load of one window. It reads its work from a
presigned GET and writes its results to presigned PUTs on a dedicated temporary R2 bucket. Never point it
at conformance state. No R2 or Vultr API token goes to the guest.

## One machine for each window

The guest runs one job and stops. Six windows are six machines of the same pinned plan (vc2-4c-8gb, ord),
one at a time, the same for both arms. One long-lived machine would need a job queue in the guest and URLs
that live for hours. The cost is a few minutes of start and teardown in each window. `client.py` refuses to
start while another `s4-` machine exists.

## Configuration

Use a new private directory for each run. Keep the client config and the payload at mode 0600. The config
is a JSON object with vultr_key, endpoint, bucket, access_key, secret_key, optional session_token, and
expires (the expiry of the R2 credential in Unix seconds). Use the HTTPS R2 S3 endpoint of the account with
no trailing slash. The runner checks the credential life against the job duration plus 30 minutes, checks
that all seven R2 keys are absent, and verifies a test PUT, GET, DELETE and HEAD before it makes the VM.
Use a bucket-scoped temporary credential. Revoke and verify it separately after teardown.

## The job

The guest image is os_id 2284, `Ubuntu 24.04 LTS x64` in the public OS list of Vultr
(`GET https://api.vultr.com/v2/os`, no login, read 2026-12-23).

`client.py` uploads only the four files of `payload.py`, with a `config.json` that has exactly origin,
load_key and window.

`payload.py` packs `job.sh`, `warm.py`, the harness `../load.py` and the window client config (origin,
load key, window; it refuses a file that holds an operator token). `job.sh` warms the eight product reads
four times, then runs `load.py` as it is. The results are `warm.json` and `client.json` in
`output.tar.gz`. A quota answer touches `$PF_QUOTA_STOP` and exits 75. A warm read that is not 200 starts
no load and exits 1.

    python3 -IB payload.py --config "$D/client.config.json" --out "$D/payload.tar.gz"
    python3 -IB client.py run --config "$CONFIG" --ledger "$NEW" --payload "$D/payload.tar.gz" --seconds 900

The run command creates the ledger directory and needs a checkout of this repository: it uses the SigV4
presigner in `tests/conformance/round/r2.py`. The output is downloaded before teardown starts, so
`output.tar.gz` in the ledger directory is the sign that the load has ended. It saves ids.json, cpu.jsonl,
result.json and output.tar.gz. Check code, job_exit, sample completeness and
the actual application-level result. The guest measures /proc/stat deltas and
one-minute load. A quota stop exits 75. Failure exits 1. Treat an interrupted
run as incomplete. Never attach the whole directory to an issue.
Review the output archive before reading individual entries.

Destroy runs automatically, including on ordinary interrupts. It reads the exact
instance and firewall IDs and labels before deleting, checks the firewall has no
other instance, verifies both return 404 and no matching ID or label remains.
Result retrieval failure retains the output until a retry. If teardown or
download failed, rerun before R2 expiry with the original ledger.

    python3 -IB client.py destroy --config "$CONFIG" --ledger "$NEW"

A pending create means the API response was ambiguous. The error prints the label. Nothing is deleted by
label. The machine powers itself off at the deadline, but it stays in the account until the operator
removes it. Find it, and its firewall group, with this read-only command (not run against Vultr):

    python3 -I -c 'import json,sys,urllib.request
    key=json.load(open(sys.argv[1]))["vultr_key"]
    def get(path): return json.load(urllib.request.urlopen(urllib.request.Request("https://api.vultr.com/v2/"+path,headers={"Authorization":"Bearer "+key}),timeout=35))
    print([(x["id"],x["region"],x["plan"],x["status"]) for x in get("instances?label="+sys.argv[2])["instances"]])
    print([x["id"] for x in get("firewalls?per_page=500")["firewall_groups"] if x["description"]==sys.argv[2]+" sentinel"])' "$CONFIG" s4-LABEL

Check region `ord` and plan before you remove anything by its id. An expired credential requires a new scoped credential
for the same dedicated bucket. Confirm resources_absent and objects_absent in
ids.json before clearing local files. The dedicated bucket remains caller-owned.

## forced.py runs on the operator's machine

`forced.py` does not run on this client. It holds a table lock through a `mysql` client, so its machine
needs MySQL access and a database password. The operator's machine already has both and is already in the
database firewall. On the client it would need a new firewall rule for an address that exists only after the
machine starts, and a database password in the payload. So the firewall does not change and no database
credential leaves the operator's machine. Its requests are one or 24 at a time, which needs no 4 vCPU.

## Cleanup is reported

The instance is deleted on its exact id, label, region and plan. A wrong firewall group does not stop the
delete; it is reported after it, with exit 1. A delete that is refused, a resource or object that is still
there after a delete, an id that cannot be read and a label that does not match all exit 1. Every failure
of Vultr and of R2 is reported with its kind, id and label, or its object name. The firewall group stays
while the instance is not confirmed absent. The ledger then has no `resources_absent` or `objects_absent`
mark. Run `destroy` again.

The presigned URLs expire one minute after the client stops reading (deadline plus 300 s), so no write can
arrive later. If the instance is not confirmed absent before that time, run `destroy` again after it.

## Offline tests

    python3 -IB research/repeat-4380/client/test_client.py

Source: the Sprint 4 client of the failed run, adapted: the job, the payload builder, the exit status of a
failed cleanup with its tests, and the presigner imported from the tree in place of a copy.
