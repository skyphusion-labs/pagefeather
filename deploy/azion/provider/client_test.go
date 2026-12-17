package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/types"
)

func TestIdentifiersKeepTheirAPIShape(t *testing.T) {
	for _, input := range []string{`116910`, `"AGAX3INH"`} {
		var resourceID id
		if err := json.Unmarshal([]byte(input), &resourceID); err != nil {
			t.Fatal(err)
		}
		data, err := json.Marshal(resourceID)
		if err != nil || string(data) != input {
			t.Fatalf("%s became %s (%v)", input, data, err)
		}
	}
	var resourceID id
	if err := json.Unmarshal([]byte(`"../other"`), &resourceID); err == nil {
		t.Fatal("accepted a path as a resource ID")
	}
}

func TestCleanupRefusesAnUnownedWorkload(t *testing.T) {
	var deletes int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if req.Method == "DELETE" {
			deletes++
		}
		_, _ = w.Write([]byte(`{"data":{"id":15,"name":"pf-other-site"}}`))
	}))
	defer server.Close()
	r := siteResource{api: &client{base: server.URL, token: "unit-fixture", http: server.Client()}}
	state := siteModel{ID: types.StringValue("15"), Name: types.StringValue("pf-expected")}
	err := r.cleanup(context.Background(), state)
	if err == nil || !strings.Contains(err.Error(), "different name") || deletes != 0 {
		t.Fatalf("unexpected cleanup: %v, DELETE calls=%d", err, deletes)
	}
}

func TestProviderErrorOmitsEchoedSource(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.WriteHeader(400)
		_, _ = w.Write([]byte(`{"errors":[{"code":10105,"detail":"echoed fixture source"}]}`))
	}))
	defer server.Close()
	c := client{base: server.URL, token: "unit-fixture", http: server.Client()}
	_, err := c.request(context.Background(), "POST", "/workspace/functions", nil)
	if err == nil || !strings.Contains(err.Error(), "10105") || strings.Contains(err.Error(), "echoed fixture source") {
		t.Fatalf("unexpected provider error: %v", err)
	}
}
