# Experimental Azion CLI

The npm command runs the staging installer from a trusted
Pagefeather checkout. Use Azion API v6 with an existing Production
environment and generated hostnames. Pagefeather's supported
deployments use Cloudflare primitives. Run the staging installer on macOS or
Linux with Python 3.11 or later. Native seed preparation also needs PHP.

Prepare a private run directory with mode 700. Follow the
[staging guide](../../research/azion-edge/STAGING.md) to create
`site.json`, seed WordPress, and build `bundle/site.mjs`. Use PDO SQLite
with a native SQLite seed, or a dedicated MySQL schema over Hyperdrive.
Keep the seed configuration and an existing MySQL backup before updating.

Store the Azion and Cloudflare tokens in separate owner-only files. The
Cloudflare token needs access to the staging account's Workers. It also
needs R2 access if you enable uploads. The MySQL schema, Hyperdrive
binding, and asset deployment must already exist. They remain independent
of the Azion release.

```sh
npx pagefeather azion add "$run" --source "$checkout" \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
npx pagefeather azion status "$run" --source "$checkout"
npx pagefeather azion check "$run" --source "$checkout"
```

`status` checks that the gateway still requires authentication and serves
the recorded revision. `check` exercises admin login, publishing, media,
cron, mail capture, and the theme cache. A WooCommerce run also creates
a private test checkout using bank transfer. These checks create fixture
data. Allow up to 19 minutes for the first scheduled check on a fresh
deployment. The [Cloudflare scheduler](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
can spend up to 15 minutes propagating the trigger. Established sites
use a six-minute check. Regular staging mail stays in capture.

## Update and rollback

Keep the run directory for the life of the site. The update records the
old and new releases before activation and confirms the new revision at
the gateway. After an interrupted update, retry it with the same bundle.
A rollback activates the recorded earlier release and confirms its
revision. Rollback changes the application release. The database and
uploads retain their current contents. Run one release operation per
site at a time, including operations in Azion Console.

```sh
npx pagefeather azion update "$run" --source "$checkout" --bundle "$next_bundle" \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
npx pagefeather azion rollback "$run" --source "$checkout" --azion-token-file "$azion_token"
npx pagefeather azion backup "$sqlite_run" --source "$checkout" --out "$snapshot"
```

The backup command verifies a standalone SQLite snapshot before writing
it. Use the managed database backup workflow for MySQL. See the
[staging limits](../../research/azion-edge/STAGING.md) for snapshot and
upload size limits.

## Remove a run

```sh
npx pagefeather azion remove "$run" --source "$checkout" --keep-data \
  --azion-token-file "$azion_token" --cloudflare-token-file "$cloudflare_token"
```

Removal checks the recorded gateway binding and Azion resource names.
It deletes the gateway, its schedule, and the Azion workload resources.
The operations and database Workers, SQLite data, asset Worker, media
bucket, backups, and managed MySQL resources remain. The
[teardown guide](../../research/azion-edge/STAGING.md#remove-a-staging-site)
covers those resources separately.
