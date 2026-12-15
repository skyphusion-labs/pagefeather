# Upstash for a Bunny site

This module can create a Redis cache for a Bunny WordPress site and manage
optional QStash schedules for its signed job endpoints. It works with both
database backends. The daily snapshot schedule requires SQLite.

Set `UPSTASH_EMAIL` and `UPSTASH_API_KEY` from your secret store before
running Terraform. Use private state. The provider stores Redis credentials
in state, including when the output is marked sensitive.

```hcl
module "bunny_upstash" {
  source    = "./deploy/bunny/terraform/upstash"
  site_name = "pf-edge-0123456789abcdef"

  qstash = {
    origin   = "https://example.bunny.run"
    backend  = "sqlite"
    snapshot = true
  }
}
```

Omit `qstash` on the initial apply to create Redis before the site exists.
Use the module directory directly as a Terraform root, or re-export
`site_name` and the sensitive `redis_environment` output in the calling
root. The Redis database is disposable. Pass `enable_redis = false` to
manage schedules by themselves.

The pinned provider uses the default QStash hostname for schedules. Upstash
routes that hostname to EU Central. Configure the Edge Script with
`QSTASH_REGION=eu-central-1` and the matching signing keys before adding the
schedules. The optional wake token must be from the same region.
[QStash regional URLs](https://upstash.com/docs/workflow/howto/multi-region)

To configure Redis and the QStash receiver, use the Upstash options on the
[site creation command](../../README.md). This example uses SQLite. The
QStash token file contains the EU Central publish token.

```sh
npx --yes "$package_spec" bunny add --kind sqlite "$run_dir" \
  --source "$source_dir" --bunny-key-file "$bunny_key_file" --assets "$assets_dir" \
  --terraform-upstash "$upstash_root" \
  --qstash-token-file "$qstash_token_file" --qstash-region eu-central-1 \
  --qstash-external-schedules
```

Pass `--snapshot` as well for a SQLite site that will receive snapshot
jobs. After the installer reports the Bunny origin, set `qstash` with
that origin and apply again. Terraform returns the IDs of its schedules
in `qstash_schedule_ids`. Use those IDs to check QStash delivery logs, and
check the site's signed-job heartbeat at `/_jobs/status` with the probe
token. Remove or pause Terraform-owned schedules before removing the site.

Choose one schedule owner per site. The Bunny installer can also manage
schedules when you omit `--qstash-external-schedules` and leave
`qstash` unset in Terraform. The [runtime configuration reference](../../../../research/bunny-edge/HANDOFF.md#configuration-and-fixture-install)
lists the settings for manual deployments.

The [live SQLite deployment results](../../../../docs/results.md#automated-bunny-edge-deployment)
record the Redis cache check, QStash post publication, and snapshot restore.
