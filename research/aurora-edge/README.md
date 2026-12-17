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
