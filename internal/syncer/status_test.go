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

func TestReportStatus(t *testing.T) {
	calls := 0
	fail := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls++
		if r.URL.Path != "/api/v1/sync-status" {
			t.Errorf("unexpected path: %s", r.URL.Path)
		}
		var body struct {
			Device    string `json:"device"`
			ExpiresAt *int64 `json:"expires_at"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil || body.Device != "mac" {
			t.Errorf("invalid body: %+v, %v", body, err)
		}
		if calls == 4 && (body.ExpiresAt == nil || *body.ExpiresAt != 4102444800) {
			t.Errorf("incorrect expiry: %v", body.ExpiresAt)
		}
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
