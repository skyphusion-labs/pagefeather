# Onboarding Phase 1: provider choice to a ready Hyperdrive config

Issue #240. For "approach A" (WordPress in a Worker, external managed MySQL
reached through Hyperdrive; see `docs/research/approach-a.md` and `docs/research/approach-a2.md`).

An end user chooses a database PROVIDER. This step sets up that provider's
backing where needed, creates a Hyperdrive config (caching disabled) pointing at
it, and prints the config id. That id feeds Phase 2:

    node deploy/provision/cli.mjs add --kind a <name> --hyperdrive <id> [--placement <aws|gcp|azure>:<region>]

`--placement` may be left out only for a PlanetScale origin whose region the CLI knows; it derives it.

This is ONE step with ONE output contract. It does not build or deploy a Worker.

## Usage

    node deploy/onboard/onboard.mjs <provider> --name <config-name> [--out FILE] [--dry-run]

- `<provider>` (required, no default): `aws`, `azure`, `external`, `gcp`, `planetscale` or `vultr`. The tool never picks one for you. `azure` is the recommended host: a shared Azure MySQL server with one database and one least-privilege user for each site. `planetscale` is supported but slower: one Cloudflare bill, no triggers, so the versions cache is off and a page runs about twice the queries (#2083).
- `--host <server>.mysql.database.azure.com`: the Azure server (azure only; the same as `AZ_MYSQL_HOST`; the flag wins). There is no default server.
- `--placement azure:<region>`: the Azure region of the server (azure only; the same as `PLACEMENT`; the flag wins). **Required for azure** (#2367): the region is not in the host name, so it cannot be derived. It is checked with the same pattern as `PLACEMENT` elsewhere (`host`, `smart`, or `<aws|gcp|azure>:<region>`). With none, or a bad value, the run exits 2 before any request, secret or database, also with `--dry-run`. It is written to the `--out` file as `PLACEMENT=...`.
- `--name`: the Hyperdrive config name (lower case, digits, hyphens, 1 to 40).
  May also be given as `ONBOARD_NAME`. `--name` and `--out` need a value: a missing one, or one that starts with `--`
  (such as `--out --tls-upgrade`), exits 2 before anything runs, so a flag is never taken as the value and lost (pagefeather#3121).
- `--out FILE`: also write `HYPERDRIVE_ID=...`, `SQL_MODE=...`, `PROVIDER=...` (and `PLACEMENT=...` for `planetscale` (derived from the region) and `azure` (from `--placement`), and `PS_ORG=...`, `PS_DATABASE=...` and `MADE_BY=onboard` for the database it made: `site remove` can then offer to delete it, #1749; for `azure`, `AZ_DATABASE=...`, `AZ_USER=...` and `MADE_BY=onboard` for the database and user it made, #2306) to FILE, for Phase 2
  (`deploy/wfp/site add`, `ONBOARD_ENV=FILE`) to READ. May also be given as `ONBOARD_OUT`. The file holds
  no secret. It is made with exclusive create (an existing file, a symlink or a path that is not a regular file is
  refused) and mode 600 from the first byte, and each value is checked as it is written. Phase 2 PARSES it
  (`deploy/wfp/adopt_env.py`); never `source` it. Delete it after `site add`. The name `onboard.env` is in `.gitignore`.
- `--dry-run`: print the plan (no secrets, no API calls, no spend) and exit.
- `--tls-upgrade` (azure or planetscale, with `HYPERDRIVE_ID`): upgrade an EXISTING config to TLS mode `VERIFY_IDENTITY` with the provider's vendored CA. It PATCHes only the `mtls` setting and reads it back; it makes no database or user. For azure the env form `AZ_TLS_UPGRADE=1` also works; for planetscale only the flag does (a left-over `AZ_TLS_UPGRADE=1` with `planetscale` is refused).

Output on stdout is one JSON object. Progress goes to stderr. No secret value is
ever printed or written.

### Always needed

    CLOUDFLARE_API_TOKEN    a token that can create Hyperdrive configs (and, for
                            planetscale, call the PlanetScale integration; for
                            azure and planetscale, also Account: SSL and
                            Certificates, Write, for the CA certificate)
    CLOUDFLARE_ACCOUNT_ID   the Cloudflare account (or ACCOUNT_ID). OPTIONAL: when it is
                            not set, it is derived from the token (see below).

These come from the environment. Account id is never hard-coded (IaC rule).
Export `CLOUDFLARE_API_TOKEN` from your local secrets store before you run.

**Derived, not asked for (psi1205, #1745).** When `CLOUDFLARE_ACCOUNT_ID` (or `ACCOUNT_ID`) is not set, onboard lists
the accounts the token can see (`GET /accounts`) and uses the one, when there is exactly one. Several accounts, or none,
is a STOP that lists the ids and names (several) or says so (none): set `CLOUDFLARE_ACCOUNT_ID` to the one to use. A
token with only `Hyperdrive Write` or only `Hyperdrive PlanetScale Setup` can list its one account (measured
2026-12-05). The value is printed (`derived: CLOUDFLARE_ACCOUNT_ID=...`) before anything is created. A value you set
always wins.

## The contract handed to Phase 2

Every run prints, and `--out` stores:

- `HYPERDRIVE_ID`: the Hyperdrive config id.
- `SQL_MODE`: `ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION` for
  `planetscale`, EMPTY for the others.
- `PROVIDER` (in the `--out` file): the provider name. Phase 2 derives from it, in one table
  (`deploy/provision/provider-caps.mjs`): the mode above, and `OBJECT_CACHE_VERSIONS=0` for `planetscale`
  (Vitess has no triggers; with the flag on, no page is edge-cached).

`SQL_MODE`, when set, is what Phase 2 passes as `HYPERDRIVE_SQL_MODE` so each
statement carries the mode on a strict server that will not keep a session `SET`
(`docs/research/approach-a2.md`, result 2). It is empty for Azure and Vultr because those
servers are relaxed at the server instead (for Azure, once, in Terraform: `deploy/azure-mysql`).

Caching is DISABLED on every provider. Hyperdrive's default query cache (60 s,
not invalidated on writes) serves stale WordPress reads; the a2 measurements
deploy with it off.

## Providers

### aws and gcp

Use `node deploy/onboard/onboard.mjs aws --name wp-site --out /path/onboard.env` for an existing RDS MySQL instance or Aurora MySQL writer. Use `gcp` for a Cloud SQL MySQL instance. Both read the inputs in the [AWS and Cloud SQL setup](../README.md#aws-and-google-cloud-mysql-origins). They make one Hyperdrive config with query caching off. Take the output file to `deploy/wfp/site add` with `ONBOARD_ENV`. The file contains no database password. The database and user stay under the operator's control.

### external

A MySQL the user already has. Public SSL host, or a Cloudflare Tunnel behind
Access (CR #141, no public port, no SSL on the box).

    MYSQL_HOST, MYSQL_USER, MYSQL_PASSWORD, MYSQL_DATABASE   required
    MYSQL_PORT                                               default 3306
    MYSQL_ACCESS_CLIENT_ID, MYSQL_ACCESS_CLIENT_SECRET       both set => tunnel origin

    node deploy/onboard/onboard.mjs external --name wp-acme

### azure (a shared Azure MySQL server, one database and one user for each site)

The server is made once, with Terraform, in [`deploy/azure-mysql`](../azure-mysql/README.md). It holds the server settings (TLS, `sql_mode`,
`log_bin_trust_function_creators`, the firewall). This step makes no server setting. It makes, for ONE site:

1. A database and a user on the server, with `deploy/azure-mysql/site_db.py create`, using the admin login. The user has rights on
   that database only, `REQUIRE SSL`, and no `GRANT OPTION`. The user name is random.
2. A read-back: `SHOW GRANTS FOR` the new user, judged by `deploy/wfp/grants_check.py --azure`. A refusal drops what was just made and
   no credential is written.
3. A Hyperdrive config (caching off, TLS mode `VERIFY_IDENTITY` with the DigiCert Global Root G2 CA certificate) whose origin is that site user and nothing else. The CA certificate is found by fingerprint and reused, or uploaded once as `pagefeather-azure-digicert-g2`; the token needs SSL and Certificates, Write; the CA cannot be deleted once used. Details, and what to do if Azure changes its root: [deploy/azure-mysql, TLS to Hyperdrive](../azure-mysql/README.md#tls-to-hyperdrive-measured-pagefeather2371). With `HYPERDRIVE_ID` an existing config is not changed; one line says if it lacks `VERIFY_IDENTITY`.
   The order matters: the CA step runs first, so a token without the permission stops before the database is made. The admin login is never in the config, the
   Worker, the `--out` file or a log. The credential file that `site_db.py` writes is in a private directory and is removed.

The admin login stays on your machine. It goes only to the `site_db.py` child process.

    AZ_MYSQL_HOST                          required, or --host: <server>.mysql.database.azure.com (exact suffix; no default)
    PLACEMENT                              required, or --placement: azure:<region> (the region of the server; written to --out)
    AZ_MYSQL_ADMIN_USER                    required, the admin login (never given to a site)
    AZ_MYSQL_ADMIN_PASSWORD                required (export from your local secrets store)
    AZ_MYSQL_SSL_CA                        optional, a CA file for the client of site_db.py. With none, site_db.py uses the DigiCert Global Root G2
                                           PEM vendored in deploy/onboard/azure-ca.mjs (the same root the Hyperdrive step uploads), still with
                                           --ssl-mode=VERIFY_IDENTITY. The client never falls back to a weaker mode. (Why not the system bundle, as `deploy/import/mysql-login.sh` does for an unknown host: the Azure chain root is known, so the client trusts that one root and not every public CA; and the CA file is then the same on macOS and Linux.)
    PF_MYSQL_BIN                           optional, the mysql client to run (default: mysql on PATH)
    AZ_CONNECTION_LIMIT                    optional, the new config's origin_connection_limit, 5 to 100 (default 60, from
                                           deploy/onboard/site-connections.mjs). The site user gets this plus 10 as MAX_USER_CONNECTIONS.
                                           Any other value stops the run before any request (#2583)
    HYPERDRIVE_ID                          reuse an existing config, do NOT create; nothing is made on the server

The database name is the config name with only lower case letters and digits (`wp-site` gives `wpsite`; a name that starts with a digit gets `pf`
first). It must fit `^[a-z][a-z0-9]{2,31}$`, or the run stops. `AZ_MYSQL_USER`, `AZ_MYSQL_PASSWORD`, `AZ_MYSQL_DATABASE`, `AZ_RESOURCE_GROUP`
and `AZ_SERVER_NAME` are not read any more.

    node deploy/onboard/onboard.mjs azure --name wp-acme --host srv1.mysql.database.azure.com --placement azure:westus2 --out /path/onboard.env
    node deploy/onboard/onboard.mjs azure --name wp-acme --placement azure:westus2 --dry-run      # prints the plan; no request, no command
    node deploy/onboard/onboard.mjs azure --check                       # offline: host, admin login set, python3, the mysql client, site_db.py

Limits:

- Your machine must be allowed through the server firewall while the MySQL client runs (see `deploy/azure-mysql/README.md`, "Admin access"). This step does not add or remove the rule.
- A real run needs the `mysql` client on PATH (or `PF_MYSQL_BIN`): Ubuntu `sudo apt-get install -y mysql-client`, macOS `brew install mysql-client` and put it on your PATH as brew says. `--check` fails when it is missing; a run without it stops at the first client call, before anything is made, naming the package (pagefeather#2428).
- The checkout uses `python3` and `site_db.py`. The npm package can run the same operation from an empty directory with the MySQL client. It checks the new user's grants, TLS requirement, and connection cap before creating Hyperdrive. See [the npm package requirements](../../docs/guide/limits.md#the-npm-package-npx-pagefeather).
- If Cloudflare clearly refuses the new Hyperdrive configuration, onboarding tries to drop the new database and user and verify their removal. If the API result is uncertain, it keeps them and reports what to check.
- Not measured on a live Azure server yet: the admin login's rights, `CREATE TRIGGER` for the site user, and Hyperdrive under the server firewall. The CR for the test server records them.
- Rotation uses `site_db.py rotate` (`ALTER USER`), never a new user name: a trigger runs as the user that made it.

### planetscale (supported: one Cloudflare bill, but slower)

Not the default: no provider is. It has no triggers, so `OBJECT_CACHE_VERSIONS` is off and a page runs about twice the queries (pagefeather#2083).

**Preflight (#1742, #1746).** `node deploy/onboard/onboard.mjs planetscale --check` runs only the preflight, creates
nothing, and exits 0 only if every check passes. It reports ALL failures in one run, each with its fix and the
guide anchor `docs/guide/onboarding.md#get-planetscale-through-cloudflare`. It checks: the local tools and version
floors in [`tools.json`](tools.json) (the one list; it prints the tool, the version found, the floor, and the
macOS Homebrew and Debian/Ubuntu install lines, and installs nothing); `pscale` logged in or both
`PLANETSCALE_SERVICE_TOKEN_ID` and `PLANETSCALE_SERVICE_TOKEN` set; `PSCALE_ORG` visible; the Cloudflare token
verifies and can list Hyperdrive configs; and `createDatabaseSignature` answers (it only signs a payload for a later
`pscale database create`; that asking for it creates nothing is measured: the config list and the database list were identical before and after four calls, pagefeather#1742 comment 7442019038, 2026-12-05). The
Cloudflare token must be printable ASCII with no leading or embedded whitespace. Trailing spaces, tabs and line breaks are allowed.
Preflight refuses a malformed token before any request and keeps its value hidden. A real `onboard planetscale` run does the same before it creates anything, limited to
the tools onboard itself needs (`node`, `pscale`), and calls `createDatabaseSignature` once, in the create step. The
version probes run with `PATH`, `HOME` and `LANG` only, with no credential in their environment. The headless signature path is
undocumented by the vendors: if it fails, the line names that step and points to the dashboard flow.

One PlanetScale database per site (`PS_DB_NAME`). The database is the isolation boundary, so
the grants guard (a user reaches only its own `MYSQL_DATABASE`) keeps its meaning. Do not share
one database between sites with table prefixes.

CF-billed PlanetScale (Vitess MySQL, one Cloudflare bill). The step asks
Cloudflare for a database signature, pipes it to `pscale database create
--cloudflare-billing`, makes a branch password, and creates a Hyperdrive config
to the DIRECT region host. The branch password is made with `--role admin`, passed by name (WordPress runs DDL, and only
admin may on PlanetScale; an admin login can drop the database's tables). It goes to Hyperdrive and is on no disk.
`pscale` must be authenticated first (`pscale auth login`). This backend REQUIRES `SQL_MODE` (Vitess is strict).

    PSCALE_ORG          default: the one organization `pscale org list` shows (psi1205, #1745). None, or more
                        than one, is a STOP that lists them: set PSCALE_ORG to the one to use.
                        Works under a service token with no access grants (measured 2026-12-05).
    PS_DB_NAME          default: the --name value. It is checked against PlanetScale's name rules (lower case
                        letters, digits, underscore and hyphen; 1 to 63; starts and ends with a letter or digit)
                        BEFORE any request; a name PlanetScale would refuse stops the run.
    PLACEMENT           default: from the PlanetScale region, through the table in `derive.mjs` (region slug to
                        `<cloud>:<region>`, read 2026-12-05 from PlanetScale's region list; `us-east` gives
                        `aws:us-east-1`). A region not in the table is a STOP: set PLACEMENT yourself. It is
                        written to the `--out` file for `site add` to read.
    PS_REGION           default us-east (AWS us-east-1; was us-west before ps1204)
    PS_CLUSTER_SIZE     default PS-10  (a paid plan; see Cost)
    PS_PASSWORD_NAME    default hyperdrive
    PS_DIRECT_HOST      default <PS_REGION>.connect.psdb.cloud. It must be exactly <label>.connect.psdb.cloud
                        (one label; the same rule as --tls-upgrade, PS_HOST_RE in hyperdrive.mjs), else the run
                        exits 2 before any request, also with --dry-run (pagefeather#3112). When its label is a
                        region in the table (deploy/onboard/derive.mjs), it must be the PS_REGION in effect (the
                        us-east default included), else the run exits 2 before any request: the database, the host
                        and PLACEMENT name one region (pagefeather#3119). Other labels are not compared.
    HYPERDRIVE_ID       only with --tls-upgrade (below). Set without the flag, the run exits 2 before any request
                        or pscale call, also with --dry-run, and names the flag: without it the run would make a
                        new database, which bills from creation (pagefeather#3111). Set but EMPTY
                        (HYPERDRIVE_ID=) is refused the same way, exit 2, never read as unset (pagefeather#3121).

The anycast "optimized" host `aws.connect.psdb.cloud` is about 27 ms per query
slower through Hyperdrive (`docs/research/approach-a2.md`, result 1); the step REFUSES it. Every refusal of the create
host (not in plain form, the anycast host, not `<label>.connect.psdb.cloud`, a region label that is not `PS_REGION`)
exits 2 before any request, also with `--dry-run` (pagefeather#3123). The Worker placement
next to the direct host is derived from the region (`PLACEMENT`, above; `aws:us-east-1` for `us-east`). The measurement used a PlanetScale organization in `us-east` with `PS-10` on 2026-12-04.

Every derived value is printed to stderr (`derived: NAME=value (why)`) before anything is created, and an explicit
variable still wins. So the whole PlanetScale path asks for the Cloudflare token, a PlanetScale login (or service
token) and a site name:

    export CLOUDFLARE_API_TOKEN=...
    export PLANETSCALE_SERVICE_TOKEN_ID=... PLANETSCALE_SERVICE_TOKEN=...   # or pscale auth login
    node deploy/onboard/onboard.mjs planetscale --check
    node deploy/onboard/onboard.mjs planetscale --name my-store --out onboard.env
    KIND=a ONBOARD_ENV=onboard.env deploy/wfp/site add my-store

`--check` derives the account, the organization and the placement the same way and reports them (it needs no
`PSCALE_ORG`, and no `CLOUDFLARE_ACCOUNT_ID`, when one of each is visible). `site add` takes `PLACEMENT` from the
onboard file when the run sets none (its own `PLACEMENT` wins), and derives the account from the token the same way
when `ACCOUNT_ID` and `CLOUDFLARE_ACCOUNT_ID` are both unset (more than one account stops and lists them).
Vitess schema-propagation lag: a WordPress install or plugin activation may need
a re-run.

    node deploy/onboard/onboard.mjs planetscale --name wp-a2 --out build/a2.onboard.env

#### PlanetScale TLS: ISRG Root X1 with VERIFY_IDENTITY (pagefeather#3103)

Without an `mtls` block, Hyperdrive checks the server's chain but NOT its host name (measured on Azure, pagefeather#2371). A
new PlanetScale config is made with `mtls { ca_certificate_id, sslmode: VERIFY_IDENTITY }`. The CA is ISRG Root X1, vendored
in [`ps-ca.mjs`](ps-ca.mjs) and pinned by SHA-256
`96:BC:EC:06:26:49:76:F3:74:60:77:9A:CF:28:C5:A7:CF:E8:A3:C0:AA:E1:1A:8F:FC:EE:05:C0:BD:DF:08:C6` (the tests assert it). The
account's CA certificates are listed and one whose single certificate has that fingerprint is reused, whatever its name;
else the PEM is uploaded once as `pagefeather-isrg-root-x1`. This happens BEFORE the signature and `pscale database create`,
so a token without Account: SSL and Certificates, Write stops before a billed database exists. A CA a config has used cannot
be deleted.

Measured 2026-12-18 on throwaway Hyperdrive configs to `us-east.connect.psdb.cloud` (ggc#119, ggc PR #120): X1 with
`VERIFY_IDENTITY` connects; the DigiCert Global Root G2 CA is refused; the bare IP address is refused (the name is checked).
Only the `us-east` direct host was measured.

To upgrade an existing PlanetScale config (made before this, with `mtls {}`):

    HYPERDRIVE_ID=<id> node deploy/onboard/onboard.mjs planetscale --name <config-name> --tls-upgrade [--dry-run]

The origin host must be exactly `<label>.connect.psdb.cloud` (lower case, one label), or it is refused before any write. It is
a no-op when the config already has `VERIFY_IDENTITY` with the X1 CA. The flag is required: `HYPERDRIVE_ID` without
`--tls-upgrade` exits 2 before any request (pagefeather#3111).

`PLACEMENT` in the result and the `--out` file comes from the existing config's host: its region label through the table in
`derive.mjs` (`eu-west.connect.psdb.cloud` gives `aws:eu-west-1`), not from the `us-east` default (pagefeather#3112). The
config is read before any upload or PATCH, so a `PS_REGION` other than the host's label, or a `<cloud>:<region>` `PLACEMENT`
other than the host's, stops the run with nothing changed. `PLACEMENT=host` or `smart` names no region and is kept. A host
label that is not in the table (a custom name) needs `PLACEMENT`. `PS_REGION` and `PLACEMENT` that name two places stop before
any request. A `--dry-run` cannot read the host, so its plan shows the explicit placement, or says it is read at run time. Nothing is made on PlanetScale, and the `--out` file
has no `PS_ORG`, `PS_DATABASE` or `MADE_BY`, so a later `site remove` deletes no database.

**Limit: X1 is reached only through cross-signs.** Read 2026-12-18 with
`openssl s_client -connect us-east.connect.psdb.cloud:3306 -starttls mysql -showcerts`, the server sends:
leaf (`CN=aws.connect.psdb.cloud`) issued by Let's Encrypt `YE1`; `YE1` issued by `ISRG Root YE`; `ISRG Root YE` cross-signed
by `ISRG Root X2`; `ISRG Root X2` cross-signed by `ISRG Root X1`. So X1 validates the chain only while PlanetScale serves those
two cross-signs. If PlanetScale stops sending them (Let's Encrypt retires a cross-sign, or PlanetScale trims the chain or
changes CA), the chain stops reaching X1 and Hyperdrive refuses the origin: every site on such a config fails to connect.
The fix is then a new vendored root in `ps-ca.mjs` (with its pinned hash and tests) and `--tls-upgrade` on each config. Run
the command above and read the last `i:` line to learn the NAME of the root. That output is not authenticated, so never vendor
a certificate from it: take the root from a system bundle (`/etc/ssl/cert.pem`) or the CA's own site, and compare its SHA-256
with the value the CA publishes.

Then add the site by ADOPTING the config this step made: `ONBOARD_ENV=build/a2.onboard.env KIND=a
deploy/wfp/site add <name>` (the placement is in the file). No `MYSQL_USER` or `MYSQL_PASSWORD` is needed: the login stays inside Hyperdrive. The
steps are in [docs/guide/onboarding.md](../../docs/guide/onboarding.md#planetscale-for-a-new-site).

### vultr

A self-managed MariaDB box, provisioned by the existing `deploy/mysql`
Terraform (Vultr instance, a firewall group open on 3306 to Cloudflare's ranges
only, a Cloudflare DNS record, MariaDB with REQUIRE SSL via cloud-init). Then a
Hyperdrive config to the host.

    VULTR_API_KEY       required (export from your local secrets store)
    MYSQL_ZONE_ID       required (skyphusion.org = 3b58b52bd324332fb56b3ab685588c76)
    MYSQL_HOST          required (the db hostname in that zone, e.g.
                        mysql-acme.skyphusion.org)
    MYSQL_REGION        default ord (Chicago)
    MYSQL_PLAN          default vc2-2c-4gb

`deploy/mysql`'s own default plan is `vc2-1c-2gb`; this step defaults LARGER
because `vc2-1c-2gb` was flaky under heavy concurrent load this session. A
`vc2-1c` plan is allowed but warns. Terraform state is one workspace per config
name, local by default.

    node deploy/onboard/onboard.mjs vultr --name wp-acme

## What it does NOT do

- Build or deploy a Worker (Phase 2).
- Enable Hyperdrive query caching (always disabled).
- Mint a Cloudflare token (operator supplies one).
- Create a config for `azure` when `HYPERDRIVE_ID` is set (it reuses, and makes nothing on the server).
- Set any server parameter on Azure (Terraform does, once).

## Cost

- `external` and `azure`-reuse: free (a Hyperdrive config is free).
- `azure`-create: free config and free database and user; the Azure server (`deploy/azure-mysql`) is a paid resource that all sites share.
- `planetscale`: `PS-10` is a paid plan (about $39 a month, measured for
  `wp-on-cf-a2`), on the single Cloudflare bill.
- No provider is the default. Azure is the recommended host; PlanetScale is supported but slower. Do not pitch a VPS MySQL box.
  The `vultr` provider remains for measured tests only.

## Tests

    node deploy/onboard/tests/hyperdrive-test.mjs
    node deploy/onboard/tests/onboard-test.mjs
    node deploy/onboard/tests/preflight-test.mjs
    bash deploy/onboard/tests/onboard-mutations.sh   # CI runs it (ci-rest-b2)

`onboard-mutations.sh` breaks each `onboard planetscale` spend and TLS-upgrade guard in a copy (the #3111 and #3121
`HYPERDRIVE_ID` refusals, the `--name`/`--out` value rule, the create host checks of #3112 and #3119, the upgrade
`PS_REGION` and moved-host checks, the `psUpgradePlacement` host check) and fails unless `onboard-test.mjs` goes red for
every one (pagefeather#3122).

All are offline: a fake CF fetch and a fake CLI runner drive every provider
path, so no network, no `az`, no `pscale`, no `terraform`, no spend. They assert
the CF request shape, caching always disabled, the SQL_MODE contract, the Azure
reuse branch, the Azure per-site user (the admin login is in no origin and no out file), the PlanetScale direct-host guard, the
vendored CA pins (G2 for Azure, X1 for PlanetScale) and the TLS upgrade of each, the Vultr small-plan warning,
and that a password never reaches a log or stdout. CI runs both.

## Live check (operator, once)

The only seam the unit tests cannot cover is the real CF Hyperdrive API and the real Azure server. The lead runs it on the test server under
a CR: `site_db.py create` with the admin login, then `onboard azure`, then a read of the config (caching disabled, user is the site
user), then the teardown by `site_db.py drop` and a DELETE of the config. Not yet measured; see the CR for #2306.
