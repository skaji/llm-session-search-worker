package syncer

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"
)

func checkStatusBody(t *testing.T, r *http.Request) {
	t.Helper()
	var body map[string]any
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || len(body) != 1 || body["device"] != "mac" {
		t.Errorf("invalid status body: %v, %v", body, err)
	}
}

func TestReportStatus(t *testing.T) {
	calls := 0
	fail := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.URL.Path != "/api/v1/sync-status" {
			t.Errorf("unexpected path: %s", r.URL.Path)
		}
		checkStatusBody(t, r)
		if fail {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{}`))
	}))
	defer server.Close()
	client, _ := NewClient(server.URL)
	path := filepath.Join(t.TempDir(), "state.json")
	state, _ := LoadState(path, "scope")
	now := time.Date(2026, 12, 4, 0, 0, 0, 0, time.UTC)
	report := func(at time.Time) error { return ReportStatus(context.Background(), client, state, path, "mac", at) }
	if err := report(now); err != nil {
		t.Fatal(err)
	}
	state, _ = LoadState(path, "scope")
	if err := report(now.Add(23 * time.Hour)); err != nil || calls != 1 {
		t.Fatalf("early report: calls=%d, err=%v", calls, err)
	}
	fail = true
	if err := report(now.Add(24 * time.Hour)); err == nil {
		t.Fatal("expected failed report")
	}
	fail = false
	if err := report(now.Add(24 * time.Hour)); err != nil || calls != 3 {
		t.Fatalf("retry: calls=%d, err=%v", calls, err)
	}
	client.Token = "header." + base64.RawURLEncoding.EncodeToString([]byte(`{"exp":4102444800}`)) + ".signature"
	if err := report(now.Add(24*time.Hour + time.Minute)); err != nil || calls != 4 {
		t.Fatalf("changed token: calls=%d, err=%v", calls, err)
	}
}

func TestOAuthStatus(t *testing.T) {
	reports := 0
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		checkStatusBody(t, r)
		reports++
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("{}"))
	}))
	defer server.Close()
	dir := t.TempDir()
	now := time.Now()
	config := Config{URL: server.URL, OAuth: &OAuth{ClientID: "registered", AccessToken: "initial", ExpiresAt: now.Add(15 * time.Minute)}}
	c, _ := config.Client(dir)
	c.HTTP.Transport = server.Client().Transport
	state := &State{}
	report := func() {
		if err := ReportStatus(t.Context(), c, state, filepath.Join(dir, "state.json"), "mac", now); err != nil {
			t.Fatal(err)
		}
	}
	report()
	c.oauth.AccessToken = "refreshed"
	report()
	c.oauth.ClientID = "new-login"
	report()
	if reports != 2 {
		t.Fatalf("unexpected report count: %d", reports)
	}
}
