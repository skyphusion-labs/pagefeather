package main

import (
	"context"
	"net/http"
	"os"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/hashicorp/terraform-plugin-framework/resource"
)

type azionProvider struct{}

func (*azionProvider) Metadata(_ context.Context, _ provider.MetadataRequest, resp *provider.MetadataResponse) {
	resp.TypeName = "azionv6"
	resp.Version = "0.1.0"
}

func (*azionProvider) Schema(_ context.Context, _ provider.SchemaRequest, resp *provider.SchemaResponse) {
	resp.Schema = schema.Schema{Description: "Manage an Azion API v6 site release on a generated workload domain. Reads AZION_API_TOKEN."}
}

func (*azionProvider) Configure(_ context.Context, _ provider.ConfigureRequest, resp *provider.ConfigureResponse) {
	token := os.Getenv("AZION_API_TOKEN")
	if token == "" {
		resp.Diagnostics.AddError("Azion token required", "Set AZION_API_TOKEN in the provider process environment.")
		return
	}
	resp.ResourceData = &client{
		base: "https://api.azion.com/v6", token: token,
		http: &http.Client{Timeout: 120 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
	}
}

func (*azionProvider) Resources(context.Context) []func() resource.Resource {
	return []func() resource.Resource{func() resource.Resource { return &siteResource{} }}
}

func (*azionProvider) DataSources(context.Context) []func() datasource.DataSource { return nil }

func main() {
	err := providerserver.Serve(context.Background(), func() provider.Provider { return &azionProvider{} },
		providerserver.ServeOpts{Address: "skyphusion.org/pagefeather/azionv6"})
	if err != nil {
		_, _ = os.Stderr.WriteString(err.Error() + "\n")
		os.Exit(1)
	}
}
