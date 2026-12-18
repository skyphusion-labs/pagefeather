# Aurora MySQL for Preview and Research edge targets

This experiment asks which Preview and Research edge targets can use the same private
Aurora MySQL database. Use only disposable resources and fixture data.
See [change request #2854](https://github.com/skyphusion-labs/pagefeather/issues/2854).

The CloudFormation template creates an isolated VPC, two database subnets, and
one Aurora MySQL 8.0-compatible Serverless v2 writer. Use two availability
zones in the deployment region that support this engine and instance class.
The writer has no public address. Its security group accepts MySQL from only
the dedicated connector security group. The RDS Data API accepts SQL over
HTTPS from a caller with the needed AWS permissions.

First prove an insert and read against the Data API. Then exercise each
provider from its deployed runtime. Record the connection path separately
from a provider's WordPress tests. The Data API check does not prove native
MySQL connectivity or WordPress support. Delete the stack when the run ends
and verify that its resources are gone.

The optional relay template is for a hosted connectivity probe. It accepts
only fixed insert and select requests on the fixture table. Pass a digest of
the bearer header and an expiry timestamp when creating the relay. Keep the
bearer outside source control. The Lambda role can make Data API calls
against only this cluster, using only the cluster's managed secret.

The router template connects the test WordPress deployments to the private
writer over the MySQL wire protocol. By default, its public listener accepts only the
listed source addresses. It requires client TLS and verifies the Aurora
writer's certificate. It prints the public test CA on the EC2 console
for the operator to pin in each client. The template adds no inbound
management port and keeps the database subnets private.
Its optional edge source parameters are for disposable connection controls.
Keep any addresses observed during diagnosis in the test evidence.

Use `router.json` for a native MySQL fixture. If the test uses Hyperdrive,
generate the template with its current IPv4 ranges before creating the
CloudFormation change set.

```sh
python3 research/aurora-edge/render-router.py --output "$scratch/router-hyperdrive.json"
```

The renderer leaves the previous output in place if the feed cannot be read
or validated.

## VM-free FastEdge MySQL fixture

The FastEdge [MySQL fixture](../wasi-edge/README.md#research-azure-mysql-and-terraform)
can use a Lambda Function URL backed by the Aurora Data API. Create a
separate MySQL user scoped to this fixture schema. Grant it `SELECT` on the
schema and `UPDATE` on its two fixture post tables. Store its credentials in
Secrets Manager. Keep the writer in its private subnets and enable the Data API.

Bundle the handler and render the CloudFormation template from the
repository root.

```sh
deploy/tools/node_modules/.bin/esbuild research/aurora-edge/fastedge-data-api.mjs \
  --bundle --platform=node --format=cjs --external:@aws-sdk/client-rds-data \
  --outfile="$scratch/relay.cjs"
python3 research/aurora-edge/render-data-api-relay.py \
  --bundle "$scratch/relay.cjs" --output "$scratch/relay.json"
```

Supply the cluster ARN, scoped credential ARN, fixture schema, expiry in
Unix seconds, and SHA-256 of the full `Bearer <token>` header to CloudFormation.
Acknowledge `CAPABILITY_IAM` for the function role. Use the stack's `Url`
output as the FastEdge bridge origin, with the trailing slash removed.
Keep the original token in an owner-only bridge config. The function
denies unauthenticated or expired requests and accepts only the fixture
query and transaction routes. The transaction uses one guarded InnoDB update
for the two fixture tables. A failed acknowledgment requires readback before
another write.

Run the [transaction smoke](../wasi-edge/mysql-transaction-smoke.py) with
`--aurora-data-api` to verify writes through a separate operator credential.
The connection JSON takes `region`, `resourceArn`, `secretArn`, and
`database`. Delete the function stack and scoped secret after the trial.

This path connects FastEdge to private Aurora without an EC2 router. It
serves the bounded WordPress fixture routes. Direct MySQL clients such as
Wasmer and Bunny use the database's TLS endpoint.

## Provider egress sources

Run `python3 deploy/lib/edge_egress.py SOURCE` from the repository root to
fetch a published list as JSON. Choose the source for the service that actually
makes the connection. These APIs are live and can change their lists.

| Source | Documented traffic |
| --- | --- |
| `bunny-cdn` | Bunny CDN requests to origins. See [Edge server IP addresses](https://bunny.net/docs/cdn/ip-addresses.md). |
| `cloudflare-hyperdrive` | Hyperdrive connections to external databases. See [Hyperdrive firewall and networking configuration](https://developers.cloudflare.com/hyperdrive/configuration/firewall-and-networking-configuration/). This is the database hop in the current Azion and FastEdge MySQL examples. |
| `azion-origin-shield` | Azion HTTP connectors using Origin Shield. See the [Origin Shield v6 API guide](https://www.azion.com/en/documentation/platform/connectors/origin-shield/origin-ip-acl-and-hmac/v6/). Pass `--azion-token-file` with a private token file. |
| `gcore-cdn` | Gcore CDN and Edge Proxy traffic to origins. See [Gcore Edge Proxy setup](https://github.com/G-Core/product-documentation/blob/main/edge-proxy/setup-and-configuration.mdx). |

## Public MySQL ingress for Wasmer and FastEdge tests

Our standard practice is to restrict database ingress to documented, stable
egress ranges. This disposable test is an exception because Wasmer and Gcore
FastEdge do not publish IP ranges for direct MySQL egress. Wasmer publishes [app and region settings](https://docs.wasmer.io/edge/configuration/).
Gcore's published ranges cover CDN and Edge Proxy origin traffic.

For a disposable direct MySQL test on either provider, set
`PublicMysqlIngress=true` on the router stack and acknowledge `CAPABILITY_IAM`
when creating the change set. This opens IPv4 TCP port 3306 on the
router to `0.0.0.0/0`. The Aurora writer remains private. Use a dedicated test
database user and verify the router hostname and pinned CA from the app.

The stack creates a [VPC flow log](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-ec2-flowlog.html)
before adding the rule. The log captures accepted and rejected network
traffic on the router subnet. The `RouterFlowLogGroup` output identifies the
CloudWatch log group, which has one-day retention. Use the source and
destination ports to find the MySQL connection. Flow records contain
connection metadata. A separate application request and database readback
confirm whether MySQL authentication and the write succeeded. Delete the
router stack after the run.

The current FastEdge MySQL stack uses Hyperdrive. Keep its published
allowlist when Hyperdrive makes the database connection.
