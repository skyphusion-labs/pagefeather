# Aurora MySQL for experimental edge targets

This experiment asks which experimental edge targets can use the same private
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
