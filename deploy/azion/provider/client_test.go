package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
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

func TestCreateRecoversFunctionWhenResponseIsLost(t *testing.T) {
	var mu sync.Mutex
	var name string
	var posts, deletes, lookups int
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		switch {
		case req.URL.Path == "/environments":
			_, _ = w.Write([]byte(`{"results":[{"id":"e1","name":"production","deployment_policy":"single_version"}]}`))
		case req.Method == "POST" && req.URL.Path == functions:
			var body map[string]string
			if err := json.NewDecoder(req.Body).Decode(&body); err != nil {
				t.Error(err)
				return
			}
			name = body["name"]
			posts++
			// The control plane accepted the create, but the client never sees the response.
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			_ = conn.Close()
		case req.Method == "GET" && req.URL.Path == functions:
			lookups++
			if lookups == 1 {
				// The accepted create has not reached the list endpoint yet.
				_, _ = w.Write([]byte(`{"results":[]}`))
				return
			}
			if req.URL.Query().Get("name") != name {
				t.Error("lookup did not use the generated Function name")
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"results": []map[string]any{
				{"id": 14, "name": name + "-other", "version_id": 1},
				{"id": 15, "name": name, "version_id": 1},
			}})
		case req.Method == "GET" && req.URL.Path == functions+"/15" && deletes == 0:
			_ = json.NewEncoder(w).Encode(map[string]any{"data": map[string]any{"id": 15, "name": name}})
		case req.Method == "DELETE" && req.URL.Path == functions+"/15":
			deletes++
			w.WriteHeader(http.StatusNoContent)
		default:
			http.NotFound(w, req)
		}
	}))
	defer server.Close()
	r := siteResource{api: &client{base: server.URL, token: "unit-fixture", http: server.Client()}}
	state := siteModel{Name: types.StringValue("pf-fixture"), Environment: types.StringValue("production")}
	if err := r.create(context.Background(), &state, "code"); err == nil {
		t.Fatal("the stub did not refuse the build")
	}
	mu.Lock()
	seenPosts, seenName := posts, name
	mu.Unlock()
	if seenPosts != 1 || state.Function.ValueString() != "15" || seenName == state.Name.ValueString() {
		t.Fatalf("lost Function create was not recovered: posts=%d, id=%v, name=%q", seenPosts, state.Function, seenName)
	}
	err := r.cleanup(context.Background(), state)
	mu.Lock()
	seenDeletes := deletes
	mu.Unlock()
	if err != nil || seenDeletes != 1 {
		t.Fatalf("cleanup of recovered Function: %v, deletes=%d", err, seenDeletes)
	}
}

func TestRecoveryRefusesUncertainOwnership(t *testing.T) {
	for label, reply := range map[string]string{
		"duplicate": `{"results":[{"id":1,"name":"wanted"},{"id":2,"name":"wanted"}]}`,
		"partial":   `{"total_pages":2,"results":[{"id":1,"name":"wanted"}]}`,
		"invalid":   `{"results":[{"id":"../x","name":"wanted"}]}`,
	} {
		t.Run(label, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.Method != "GET" || req.URL.Path != functions || req.URL.Query().Get("name") != "wanted" {
					t.Error("unexpected recovery request")
				}
				_, _ = w.Write([]byte(reply))
			}))
			defer server.Close()
			r := siteResource{api: &client{base: server.URL, token: "unit-fixture", http: server.Client()}}
			if item, err := r.recoverFunction(context.Background(), "wanted"); err == nil || item.ID != "" {
				t.Fatal("uncertain ownership returned a usable Function")
			}
		})
	}
}
