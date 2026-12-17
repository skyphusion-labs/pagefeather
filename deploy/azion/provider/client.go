package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const (
	functions    = "/workspace/functions"
	applications = "/workspace/applications"
	deployments  = "/deployments"
	workloads    = "/workspace/workloads"
)

type object map[string]any

type client struct {
	base, token string
	http        *http.Client
}

type httpError struct {
	status int
	codes  []int
}

func (e httpError) Error() string {
	return fmt.Sprintf("HTTP %d (Azion error codes %v)", e.status, e.codes)
}

func notFound(err error) bool {
	var e httpError
	return errors.As(err, &e) && e.status == http.StatusNotFound
}

func (c *client) request(ctx context.Context, method, path string, body any) (json.RawMessage, error) {
	var payload io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		payload = bytes.NewReader(data)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, payload)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Token "+c.token)
	req.Header.Set("Accept", "application/json")
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("%s %s: %w", method, path, err)
	}
	defer resp.Body.Close()
	var envelope struct {
		Data   json.RawMessage `json:"data"`
		Errors []struct {
			Code int `json:"code"`
		} `json:"errors"`
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		// Provider error details can echo request fields. Keep only status and codes.
		_ = json.Unmarshal(raw, &envelope)
		codes := make([]int, 0, len(envelope.Errors))
		for _, item := range envelope.Errors {
			codes = append(codes, item.Code)
		}
		return nil, fmt.Errorf("%s %s: %w", method, path, httpError{resp.StatusCode, codes})
	}
	if len(raw) == 0 {
		return nil, nil
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, fmt.Errorf("%s %s returned invalid JSON", method, path)
	}
	if envelope.Data == nil {
		return raw, nil
	}
	return envelope.Data, nil
}

type record struct {
	ID           id      `json:"id"`
	Name         string  `json:"name"`
	Code         *string `json:"code"`
	Version      id      `json:"version_id"`
	VersionState string  `json:"version_state"`
	State        string  `json:"state"`
	Role         string  `json:"traffic_role"`
	Policy       string  `json:"deployment_policy"`
	Bindings     []struct {
		Environment id `json:"environment_id"`
		Deployment  id `json:"deployment_id"`
		Domains     []struct {
			Domain string `json:"domain"`
		} `json:"domains"`
	} `json:"bindings"`
	Resources []struct {
		Type     string `json:"resource_type"`
		Resource id     `json:"resource_id"`
		Version  id     `json:"version_id"`
	} `json:"resources"`
}

type id string

func (i *id) UnmarshalJSON(data []byte) error {
	s := strings.Trim(string(data), "\"")
	if s == "null" {
		s = ""
	}
	if !identifier.MatchString(s) && s != "" {
		return errors.New("invalid resource identifier")
	}
	*i = id(s)
	return nil
}

func (i id) MarshalJSON() ([]byte, error) {
	s := string(i)
	if i != "" && strings.Trim(s, "0123456789") == "" {
		return []byte(s), nil
	}
	return json.Marshal(s)
}

func (c *client) item(ctx context.Context, method, path string, body any) (record, error) {
	var result record
	raw, err := c.request(ctx, method, path, body)
	if err != nil {
		return result, err
	}
	if len(raw) == 0 {
		return result, nil
	}
	if err = json.Unmarshal(raw, &result); err != nil {
		return result, fmt.Errorf("%s %s returned an invalid resource: %w", method, path, err)
	}
	return result, nil
}

func (c *client) wait(ctx context.Context, path string, status func(record) string, want string) error {
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	for {
		item, err := c.item(ctx, "GET", path, nil)
		if want == "absent" && notFound(err) {
			return nil
		}
		if err != nil {
			return err
		}
		state := status(item)
		if state == want {
			return nil
		}
		switch state {
		case "failed", "error", "invalid", "canceled", "cancelled":
			return fmt.Errorf("%s entered %s", path, state)
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("waiting for %s to be %s: %w", path, want, ctx.Err())
		case <-time.After(3 * time.Second):
		}
	}
}

func (c *client) build(ctx context.Context, path string, release bool) error {
	payload := object{"comment": "Terraform site release"}
	status := func(r record) string { return r.VersionState }
	if release {
		payload = object{}
		status = func(r record) string { return r.State }
	}
	if _, err := c.request(ctx, "POST", path+"/build", payload); err != nil {
		return err
	}
	return c.wait(ctx, path, status, "ready")
}
