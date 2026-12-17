package main

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

var (
	identifier = regexp.MustCompile("^[A-Za-z0-9-]{1,80}$")
	siteName   = regexp.MustCompile("^pf-[a-z0-9][a-z0-9-]{2,58}$")
	domainName = regexp.MustCompile("^[a-z0-9-]+\\.azion\\.run$")
)

type siteResource struct{ api *client }

type siteModel struct {
	ID                 types.String `tfsdk:"id"`
	Name               types.String `tfsdk:"name"`
	Environment        types.String `tfsdk:"environment"`
	SourcePath         types.String `tfsdk:"source_path"`
	SourceHash         types.String `tfsdk:"source_sha256"`
	Domain             types.String `tfsdk:"domain"`
	Function           types.String `tfsdk:"function_id"`
	FunctionName       types.String `tfsdk:"function_name"`
	FunctionVersion    types.String `tfsdk:"function_version"`
	Application        types.String `tfsdk:"application_id"`
	ApplicationVersion types.String `tfsdk:"application_version"`
	Deployment         types.String `tfsdk:"deployment_id"`
	Release            types.String `tfsdk:"release_id"`
}

func (*siteResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_site"
}

func (*siteResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	immutable := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	stable := schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}}
	resp.Schema = schema.Schema{
		Description: "One Function, Application, Deployment and generated workload, with an explicitly activated release.",
		Attributes: map[string]schema.Attribute{
			"name":                schema.StringAttribute{Required: true, PlanModifiers: immutable, Description: "Unique pf- name for the managed resources."},
			"environment":         schema.StringAttribute{Required: true, PlanModifiers: immutable, Description: "Name of an existing single_version environment."},
			"source_path":         schema.StringAttribute{Required: true, Description: "Path to the local Function source. Keep secrets in the provider's secret stores."},
			"source_sha256":       schema.StringAttribute{Required: true, Description: "Expected file SHA-256. Use filesha256 in configuration."},
			"id":                  stable,
			"domain":              stable,
			"function_id":         stable,
			"function_name":       stable,
			"function_version":    schema.StringAttribute{Computed: true},
			"application_id":      stable,
			"application_version": stable,
			"deployment_id":       stable,
			"release_id":          schema.StringAttribute{Computed: true},
		},
	}
}

func (r *siteResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	if req.ProviderData == nil {
		return
	}
	api, ok := req.ProviderData.(*client)
	if !ok {
		resp.Diagnostics.AddError("Invalid Azion client", "The provider did not supply its API client.")
		return
	}
	r.api = api
}

func source(plan siteModel) (string, error) {
	if !siteName.MatchString(plan.Name.ValueString()) {
		return "", errors.New("use a unique pf- name of 6 to 62 characters")
	}
	file, err := os.Stat(plan.SourcePath.ValueString())
	if err != nil {
		return "", err
	}
	if !file.Mode().IsRegular() || file.Size() < 1 || file.Size() > 20<<20 {
		return "", errors.New("function source needs a regular file between 1 byte and 20 MiB")
	}
	data, err := os.ReadFile(plan.SourcePath.ValueString())
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != plan.SourceHash.ValueString() {
		return "", errors.New("source_sha256 does not match the file")
	}
	return string(data), nil
}

func (r *siteResource) environment(ctx context.Context, name string) (record, error) {
	raw, err := r.api.request(ctx, "GET", "/environments", nil)
	if err != nil {
		return record{}, err
	}
	var list struct {
		Results []record `json:"results"`
	}
	if err := json.Unmarshal(raw, &list); err != nil {
		return record{}, err
	}
	for _, env := range list.Results {
		if env.Name == name && env.ID != "" && env.Policy == "single_version" {
			return env, nil
		}
	}
	return record{}, errors.New("the named single_version environment was not found")
}

func (r *siteResource) release(ctx context.Context, s *siteModel) error {
	base := deployments + "/" + s.Deployment.ValueString() + "/releases"
	resources := []object{
		{"resource_type": "application", "resource_id": id(s.Application.ValueString()), "version_id": id(s.ApplicationVersion.ValueString())},
		{"resource_type": "function", "resource_id": id(s.Function.ValueString()), "version_id": id(s.FunctionVersion.ValueString())},
	}
	created, err := r.api.item(ctx, "POST", base, object{"resources": resources})
	if err != nil {
		return err
	}
	if created.ID == "" {
		return errors.New("release response had no id")
	}
	path := base + "/" + string(created.ID)
	if err := r.api.build(ctx, path, true); err != nil {
		return err
	}
	if _, err := r.api.request(ctx, "POST", path+"/activate", object{}); err != nil {
		return err
	}
	if err := r.api.wait(ctx, path, func(v record) string { return v.Role }, "ACTIVE"); err != nil {
		return err
	}
	s.Release = types.StringValue(string(created.ID))
	return nil
}

func generatedDomain(item record, deployment string) (string, error) {
	for _, binding := range item.Bindings {
		if string(binding.Deployment) != deployment {
			continue
		}
		for _, domain := range binding.Domains {
			if domainName.MatchString(domain.Domain) {
				return domain.Domain, nil
			}
		}
	}
	return "", errors.New("the expected Azion-generated workload domain is absent")
}

// A generated name identifies this specific Function create, including when the
// POST succeeded but its response was lost. A list filter can return partial
// matches, so only an exact and unambiguous match can populate the owned ID.
func (r *siteResource) recoverFunction(ctx context.Context, name string) (record, error) {
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 45*time.Second)
	defer cancel()
	path := functions + "?page_size=100&name=" + url.QueryEscape(name)
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		var page struct {
			Results []record `json:"results"`
			Pages   int      `json:"total_pages"`
		}
		raw, err := r.api.request(ctx, "GET", path, nil)
		if err == nil {
			if err := json.Unmarshal(raw, &page); err != nil || page.Pages > 1 {
				return record{}, errors.New("Function create recovery did not return one valid page")
			}
			var found record
			for _, row := range page.Results {
				if row.Name != name {
					continue
				}
				if found.ID != "" || !identifier.MatchString(string(row.ID)) {
					return record{}, errors.New("Function create recovery returned an ambiguous or invalid ID")
				}
				found = row
			}
			if found.ID != "" {
				return found, nil
			}
		} else {
			var status httpError
			if errors.As(err, &status) && status.status < 500 && status.status != http.StatusTooManyRequests {
				return record{}, err
			}
		}
		select {
		case <-ctx.Done():
			return record{}, ctx.Err()
		case <-ticker.C:
		}
	}
}

func (r *siteResource) createFunction(ctx context.Context, s *siteModel, code string) (record, error) {
	name := s.Name.ValueString() + "-" + strings.ToLower(rand.Text())
	s.FunctionName = types.StringValue(name)
	item, err := r.api.item(ctx, "POST", functions, object{"name": name, "code": code})
	if err != nil || item.ID == "" {
		var status httpError
		if errors.As(err, &status) && status.status < 500 && status.status != http.StatusRequestTimeout {
			return record{}, err
		}
		item, err = r.recoverFunction(ctx, name)
		if err != nil {
			return record{}, fmt.Errorf("could not determine whether Function %s was created: %w", name, err)
		}
	}
	s.Function = types.StringValue(string(item.ID))
	s.FunctionVersion = types.StringValue(string(item.Version))
	if !identifier.MatchString(string(item.ID)) || !identifier.MatchString(string(item.Version)) {
		return record{}, errors.New("invalid function create response")
	}
	return item, nil
}

func (r *siteResource) create(ctx context.Context, s *siteModel, code string) error {
	name := s.Name.ValueString()
	env, err := r.environment(ctx, s.Environment.ValueString())
	if err != nil {
		return err
	}
	function, err := r.createFunction(ctx, s, code)
	if err != nil {
		return err
	}
	if err := r.api.build(ctx, functions+"/"+string(function.ID)+"/versions/"+string(function.Version), false); err != nil {
		return err
	}
	app, err := r.api.item(ctx, "POST", applications, object{"name": name})
	if err != nil {
		return err
	}
	s.Application = types.StringValue(string(app.ID))
	s.ApplicationVersion = types.StringValue(string(app.Version))
	if app.ID == "" || app.Version == "" {
		return errors.New("invalid application create response")
	}
	appVersion := applications + "/" + string(app.ID) + "/versions/" + string(app.Version)
	instance, err := r.api.item(ctx, "POST", appVersion+"/functions", object{"name": name, "function": function.ID, "args": object{}})
	if err != nil {
		return err
	}
	if instance.ID == "" {
		return errors.New("invalid function instance response")
	}
	_, err = r.api.request(ctx, "POST", appVersion+"/request_rules", object{
		"name":      name,
		"criteria":  [][]object{{{"variable": "${uri}", "conditional": "if", "operator": "starts_with", "argument": "/"}}},
		"behaviors": []object{{"type": "run_function", "attributes": object{"value": instance.ID}}},
	})
	if err != nil {
		return err
	}
	if err := r.api.build(ctx, appVersion, false); err != nil {
		return err
	}
	deployment, err := r.api.item(ctx, "POST", deployments, object{"name": name, "binding_policy": "STRICT", "deployment_policy": env.Policy})
	if err != nil {
		return err
	}
	s.Deployment = types.StringValue(string(deployment.ID))
	if deployment.ID == "" {
		return errors.New("invalid deployment response")
	}
	if err := r.release(ctx, s); err != nil {
		return err
	}
	workload, err := r.api.item(ctx, "POST", workloads, object{"name": name, "bindings": []object{{"environment_id": env.ID, "deployment_id": deployment.ID}}})
	if err != nil {
		return err
	}
	s.ID = types.StringValue(string(workload.ID))
	if workload.ID == "" {
		return errors.New("invalid workload response")
	}
	domain, err := generatedDomain(workload, string(deployment.ID))
	if err != nil {
		return err
	}
	s.Domain = types.StringValue(domain)
	return nil
}

type ownedResource struct {
	collection string
	id         types.String
	name       string
}

func owned(s siteModel) []ownedResource {
	name := s.Name.ValueString()
	functionName := s.FunctionName.ValueString()
	if functionName == "" {
		functionName = name
	}
	return []ownedResource{{workloads, s.ID, name}, {deployments, s.Deployment, name},
		{applications, s.Application, name}, {functions, s.Function, functionName}}
}

func (r *siteResource) ownership(ctx context.Context, s siteModel) (record, error) {
	var workload record
	for _, entry := range owned(s) {
		if !identifier.MatchString(entry.id.ValueString()) {
			return workload, errors.New("state has an invalid resource ID")
		}
		item, err := r.api.item(ctx, "GET", entry.collection+"/"+entry.id.ValueString(), nil)
		if err != nil {
			return workload, err
		}
		if item.Name != entry.name {
			return workload, errors.New("resource name differs from Terraform state")
		}
		if entry.collection == workloads {
			workload = item
		}
	}
	return workload, nil
}

func (r *siteResource) cleanup(ctx context.Context, s siteModel) error {
	for _, entry := range owned(s) {
		if entry.id.ValueString() == "" {
			continue
		}
		if !identifier.MatchString(entry.id.ValueString()) {
			return errors.New("unsafe resource ID in state")
		}
		path := entry.collection + "/" + entry.id.ValueString()
		item, err := r.api.item(ctx, "GET", path, nil)
		if notFound(err) {
			continue
		}
		if err != nil {
			return err
		}
		if item.Name != entry.name {
			return fmt.Errorf("refusing to delete %s owned by a different name", path)
		}
		if _, err := r.api.request(ctx, "DELETE", path, nil); err != nil && !notFound(err) {
			return err
		}
		if err := r.api.wait(ctx, path, func(record) string { return "present" }, "absent"); err != nil {
			return err
		}
	}
	return nil
}

func (r *siteResource) readLive(ctx context.Context, s *siteModel) error {
	workload, err := r.ownership(ctx, *s)
	if err != nil {
		return err
	}
	domain, err := generatedDomain(workload, s.Deployment.ValueString())
	if err != nil {
		return err
	}
	s.Domain = types.StringValue(domain)
	if !identifier.MatchString(s.Release.ValueString()) {
		return errors.New("invalid release ID in state")
	}
	live, err := r.api.item(ctx, "GET", deployments+"/"+s.Deployment.ValueString()+"/releases/"+s.Release.ValueString(), nil)
	if err != nil {
		return err
	}
	if live.Role != "ACTIVE" {
		return errors.New("the tracked release is no longer active")
	}
	functionOK, applicationOK := false, false
	for _, entry := range live.Resources {
		switch entry.Type {
		case "function":
			functionOK = string(entry.Resource) == s.Function.ValueString() && string(entry.Version) == s.FunctionVersion.ValueString()
		case "application":
			applicationOK = string(entry.Resource) == s.Application.ValueString() && string(entry.Version) == s.ApplicationVersion.ValueString()
		}
	}
	if !functionOK || !applicationOK {
		return errors.New("the active release has different resource versions")
	}
	return nil
}

func (r *siteResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	var plan siteModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	code, err := source(plan)
	if err != nil {
		resp.Diagnostics.AddError("Invalid function source", err.Error())
		return
	}
	if err := r.create(ctx, &plan, code); err != nil {
		cleanupCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 4*time.Minute)
		defer cancel()
		if cleanupErr := r.cleanup(cleanupCtx, plan); cleanupErr != nil {
			resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
			resp.Diagnostics.AddError("Partial Azion resource cleanup", cleanupErr.Error())
		}
		resp.Diagnostics.AddError("Azion site create failed", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *siteResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	var state siteModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.readLive(ctx, &state); err != nil {
		resp.Diagnostics.AddError("Azion live release changed or is unavailable", err.Error())
		return
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *siteResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	var plan, state siteModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	code, err := source(plan)
	if err != nil {
		resp.Diagnostics.AddError("Invalid function source", err.Error())
		return
	}
	if err := r.readLive(ctx, &state); err != nil {
		resp.Diagnostics.AddError("Azion release preflight failed", err.Error())
		return
	}
	if plan.SourceHash != state.SourceHash {
		path := functions + "/" + state.Function.ValueString()
		draft, err := r.api.item(ctx, "PATCH", path, object{"code": code})
		if err == nil && draft.Version == "" {
			err = errors.New("draft response had no version ID")
		}
		if err == nil {
			err = r.api.build(ctx, path+"/versions/"+string(draft.Version), false)
		}
		if err == nil {
			next := state
			next.FunctionVersion = types.StringValue(string(draft.Version))
			err = r.release(ctx, &next)
			if err == nil {
				state = next
			}
		}
		if err != nil {
			resp.Diagnostics.AddError("Azion release update failed", err.Error())
			return
		}
	}
	state.SourcePath, state.SourceHash = plan.SourcePath, plan.SourceHash
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *siteResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	var state siteModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.cleanup(ctx, state); err != nil {
		resp.Diagnostics.AddError("Azion site delete failed", err.Error())
	}
}
