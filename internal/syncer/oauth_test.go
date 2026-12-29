package syncer

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestManagedOAuth(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	var refreshes atomic.Int32
	var redirect, challenge string
	mux := http.NewServeMux()
	server := httptest.NewTLSServer(mux)
	defer server.Close()
	mux.HandleFunc("GET /.well-known/oauth-authorization-server", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprintf(w, `{"issuer":"%[1]s","authorization_endpoint":"%[1]s/auth","registration_endpoint":"%[1]s/register","token_endpoint":"%[1]s/token"}`, server.URL)
	})
	mux.HandleFunc("POST /register", func(w http.ResponseWriter, r *http.Request) {
		var reg struct {
			Redirects []string `json:"redirect_uris"`
			Auth      string   `json:"token_endpoint_auth_method"`
		}
		if json.NewDecoder(r.Body).Decode(&reg) != nil || reg.Auth != "none" || len(reg.Redirects) != 1 || !strings.HasPrefix(reg.Redirects[0], "http://127.0.0.1:") {
			t.Error("invalid registration")
			return
		}
		redirect = reg.Redirects[0]
		_, _ = fmt.Fprint(w, `{"client_id":"public"}`)
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		if r.PostFormValue("client_id") != "public" || r.PostFormValue("resource") != server.URL {
			t.Error("wrong client or resource")
		}
		switch r.PostFormValue("grant_type") {
		case "authorization_code":
			verifier := r.PostFormValue("code_verifier")
			sum := sha256.Sum256([]byte(verifier))
			if len(verifier) < 43 || base64.RawURLEncoding.EncodeToString(sum[:]) != challenge || r.PostFormValue("code") != "good" || r.PostFormValue("redirect_uri") != redirect {
				t.Error("invalid code exchange")
			}
			_, _ = fmt.Fprint(w, `{"access_token":"oauth:first","refresh_token":"first","expires_in":900}`)
		case "refresh_token":
			refreshes.Add(1)
			if r.PostFormValue("refresh_token") != "first" {
				t.Error("wrong refresh token")
			}
			_, _ = fmt.Fprint(w, `{"access_token":"oauth:next","refresh_token":"rotated","expires_in":900}`)
		default:
			t.Error("unexpected grant")
		}
	})
	mux.HandleFunc("GET /api/v1/me", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer oauth:first" || r.Header.Get("Cf-Access-Token") != "" {
			t.Error("wrong login credentials")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{"email":"me@example.org"}`)
	})
	mux.HandleFunc("GET /api/v1/search", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer oauth:next" {
			t.Error("wrong refreshed credentials")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{}`)
	})
	config := Config{URL: server.URL, Device: "test", Token: "old.jwt.token"}
	if err := config.Save(dir); err != nil {
		t.Fatal(err)
	}
	newClient := func() *Client {
		c, err := config.Client(dir)
		if err != nil {
			t.Fatal(err)
		}
		c.HTTP.Transport = server.Client().Transport
		return c
	}
	c := newClient()
	_, err := c.Login(ctx, func(target string) {
		u, err := url.Parse(target)
		if err != nil {
			t.Fatal(err)
		}
		q := u.Query()
		if q.Get("state") == "" || q.Get("resource") != server.URL || q.Get("redirect_uri") != redirect || q.Get("code_challenge_method") != "S256" {
			t.Fatal("invalid authorization request")
		}
		challenge = q.Get("code_challenge")
		for _, tc := range []struct {
			query  string
			status int
		}{{"?code=bad&state=wrong", 400}, {"?code=good&state=" + q.Get("state"), 200}} {
			res, err := http.Get(redirect + tc.query)
			if err != nil {
				t.Fatal(err)
			}
			_ = res.Body.Close()
			if res.StatusCode != tc.status {
				t.Fatalf("callback: %d", res.StatusCode)
			}
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	if err = c.SaveLogin(config.Device); err != nil {
		t.Fatal(err)
	}
	config, err = LoadConfig(dir)
	if err != nil || config.Token != "" || config.OAuth == nil || config.OAuth.RefreshToken != "first" || !config.OAuth.ExpiresAt.After(time.Now()) {
		t.Fatal("login not persisted")
	}
	config.OAuth.ExpiresAt = time.Now()
	if err = config.Save(dir); err != nil {
		t.Fatal(err)
	}
	// Both processes loaded the same expired credentials before either refreshed.
	var wg sync.WaitGroup
	for range 2 {
		client := newClient()
		wg.Go(func() {
			if _, err := client.Get(ctx, "/api/v1/search"); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	saved, err := LoadConfig(dir)
	if err != nil || refreshes.Load() != 1 || saved.OAuth.RefreshToken != "rotated" || saved.Device != "test" {
		t.Fatal("refresh rotation failed")
	}
}

func TestRefreshFailure(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "secret response", http.StatusBadRequest)
	}))
	defer server.Close()
	dir := t.TempDir()
	config := Config{URL: server.URL, OAuth: &OAuth{TokenURL: server.URL + "/token", RefreshToken: "original"}}
	if err := config.Save(dir); err != nil {
		t.Fatal(err)
	}
	c, _ := config.Client(dir)
	c.HTTP.Transport = server.Client().Transport
	_, err := c.Get(t.Context(), "/api/v1/me")
	if !errors.Is(err, ErrAuthentication) || strings.Contains(err.Error(), "secret") || !strings.Contains(err.Error(), "login") {
		t.Fatalf("unexpected error: %v", err)
	}
	saved, err := LoadConfig(dir)
	if err != nil || saved.OAuth.RefreshToken != "original" {
		t.Fatal("lost credentials")
	}
}
