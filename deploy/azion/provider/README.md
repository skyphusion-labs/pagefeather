# Azion API v6 Terraform provider

This provider manages the Azion Function, Application, Deployment, Release
and Workload used by one Pagefeather site. The Workload uses an
Azion-generated hostname. The named Environment must already exist and use
the single-version policy. Database storage, gateway credentials, routes on
customer domains and billing stay with the stack operator.

Use Go and Terraform with the Terraform Plugin Framework. Build the local
provider and set a development override in a private CLI config.

```sh
go build -o "$scratch/bin/terraform-provider-azionv6" .
```

Set the override for `skyphusion.org/pagefeather/azionv6` to the absolute path
to `$scratch/bin`. Set `TF_CLI_CONFIG_FILE` to that CLI config and
`AZION_API_TOKEN` in the provider process. Terraform's development override
allows `plan` and `apply` to use the local binary.

```hcl
terraform {
  required_providers {
    azionv6 = {
      source = "skyphusion.org/pagefeather/azionv6"
    }
  }
}

resource "azionv6_site" "staging" {
  name          = "pf-azion-staging-example"
  environment   = "Production"
  source_path   = "${path.module}/site.mjs"
  source_sha256 = filesha256("${path.module}/site.mjs")
}
```

Use a unique name. The source digest pins the version checked by Terraform.
Updates build a new Function version and activate a new Release on the same
Workload. Reads check ownership of all four resources and the active Release.
Destroy checks names before removing the Workload, Deployment, Application
and Function in that order. Keep the Terraform state to operate the same
resources. The state records IDs, names and the source digest. The provider
reads the token from its process environment.

Run `go test ./...` to check identifier encoding, ownership and error handling.

The provider generates a distinct Function name for each
create. It keeps that name in state. If Azion accepts the Function creation
but the response is lost, the provider looks for an exact match before
continuing. If it cannot establish the result, the diagnostic names the
Function to inspect. State from earlier builds still uses its original
Function name.
