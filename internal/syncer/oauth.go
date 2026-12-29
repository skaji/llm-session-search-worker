package syncer

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// OAuth stores the public client registration and credentials for one Worker.
type OAuth struct {
	ClientID       string    `json:"client_id"`
	TokenURL       string    `json:"token_url"`
	AccessToken    string    `json:"access_token"`
	RefreshToken   string    `json:"refresh_token"`
	ExpiresAt      time.Time `json:"expires_at"`
	GrantExpiresAt int64     `json:"grant_expires_at,omitempty"`
}

type metadata struct {
	Issuer        string `json:"issuer"`
	Authorization string `json:"authorization_endpoint"`
	Registration  string `json:"registration_endpoint"`
	Token         string `json:"token_endpoint"`
}

func (c *Client) oauthRequest(ctx context.Context, endpoint, contentType string, body io.Reader, result any) error {
	method := http.MethodGet
	if body != nil {
		method = http.MethodPost
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, body)
	if err != nil || req.URL.Scheme != "https" || req.URL.Host == "" || req.URL.User != nil {
		return errors.New("invalid OAuth endpoint")
	}
	if body != nil {
		req.Header.Set("Content-Type", contentType)
	}
	req.Header.Set("Accept", "application/json")
	res, err := c.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = res.Body.Close() }()
	// Never include response bodies in errors: they can contain credentials.
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		if res.StatusCode == 400 || res.StatusCode == 401 || res.StatusCode == 403 {
			return fmt.Errorf("%w: OAuth HTTP %d; run login", ErrAuthentication, res.StatusCode)
		}
		return fmt.Errorf("OAuth HTTP %d", res.StatusCode)
	}
	if json.NewDecoder(io.LimitReader(res.Body, 64<<10)).Decode(result) != nil {
		return errors.New("invalid OAuth response")
	}
	return nil
}

func (c *Client) exchange(ctx context.Context, o OAuth, form url.Values) (OAuth, error) {
	form.Set("resource", c.Base)
	form.Set("client_id", o.ClientID)
	var response struct {
		Access          string `json:"access_token"`
		Refresh         string `json:"refresh_token"`
		Lifetime        int64  `json:"expires_in"`
		RefreshLifetime int64  `json:"refresh_token_expires_in"`
	}
	now := time.Now()
	if err := c.oauthRequest(ctx, o.TokenURL, "application/x-www-form-urlencoded", strings.NewReader(form.Encode()), &response); err != nil {
		return OAuth{}, err
	}
	if response.Refresh != "" {
		o.RefreshToken = response.Refresh
	}
	if response.Access == "" || o.RefreshToken == "" || response.Lifetime <= 0 {
		return OAuth{}, errors.New("missing OAuth credentials or expiry; run login")
	}
	o.AccessToken = response.Access
	o.ExpiresAt = now.Add(time.Duration(response.Lifetime) * time.Second)
	if response.RefreshLifetime > 0 {
		o.GrantExpiresAt = now.Unix() + response.RefreshLifetime
	}
	return o, nil
}

// Login uses a loopback redirect and PKCE. Only replace a working login after
// the Worker confirms that the new identity is authorized.
func (c *Client) Login(ctx context.Context, open func(string)) ([]byte, error) {
	if c.Local {
		return c.Get(ctx, "/api/v1/me")
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	var m metadata
	if err := c.oauthRequest(ctx, c.Base+"/.well-known/oauth-authorization-server", "", nil, &m); err != nil {
		return nil, fmt.Errorf("OAuth discovery: %w", err)
	}
	issuer, err := url.Parse(m.Issuer)
	if err != nil || issuer.Scheme != "https" || issuer.Host == "" || issuer.User != nil {
		return nil, errors.New("invalid OAuth issuer")
	}
	for _, endpoint := range []string{m.Authorization, m.Registration, m.Token} {
		u, err := url.Parse(endpoint)
		if err != nil || u.Scheme != issuer.Scheme || u.Host != issuer.Host || u.User != nil {
			return nil, errors.New("invalid OAuth server metadata")
		}
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	defer func() { _ = listener.Close() }()
	redirect := "http://" + listener.Addr().String() + "/callback"
	registration, _ := json.Marshal(map[string]any{
		"client_name":                "llm-session-search-worker-sync",
		"redirect_uris":              []string{redirect},
		"grant_types":                []string{"authorization_code", "refresh_token"},
		"response_types":             []string{"code"},
		"token_endpoint_auth_method": "none",
	})
	var client struct {
		ID string `json:"client_id"`
	}
	if err = c.oauthRequest(ctx, m.Registration, "application/json", bytes.NewReader(registration), &client); err != nil {
		return nil, fmt.Errorf("OAuth registration: %w", err)
	}
	if client.ID == "" {
		return nil, errors.New("missing OAuth client ID")
	}
	verifier := rand.Text() + rand.Text()
	challenge := sha256.Sum256([]byte(verifier))
	state := rand.Text()
	params := url.Values{
		"client_id":             {client.ID},
		"redirect_uri":          {redirect},
		"response_type":         {"code"},
		"resource":              {c.Base},
		"state":                 {state},
		"code_challenge_method": {"S256"},
		"code_challenge":        {base64.RawURLEncoding.EncodeToString(challenge[:])},
	}
	code, err := waitForCode(ctx, listener, state, func() { open(m.Authorization + "?" + params.Encode()) })
	if err != nil {
		return nil, err
	}
	o, err := c.exchange(ctx, OAuth{ClientID: client.ID, TokenURL: m.Token}, url.Values{
		"grant_type":    {"authorization_code"},
		"code":          {code},
		"redirect_uri":  {redirect},
		"code_verifier": {verifier},
	})
	if err != nil {
		return nil, fmt.Errorf("OAuth exchange: %w", err)
	}
	candidate := *c
	candidate.oauth = &o
	candidate.Token = ""
	identity, err := candidate.Get(ctx, "/api/v1/me")
	if err != nil {
		return nil, err
	}
	*c = candidate
	return identity, nil
}

func waitForCode(ctx context.Context, l net.Listener, state string, open func()) (string, error) {
	codes := make(chan string, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("GET /callback", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if r.Host != l.Addr().String() || q.Get("state") != state {
			http.Error(w, "Invalid OAuth callback", http.StatusBadRequest)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "text/plain")
		_, _ = io.WriteString(w, "Return to the terminal to check the login result.")
		code := q.Get("code")
		if q.Has("error") {
			code = ""
		}
		select {
		case codes <- code:
		default:
		}
	})
	server := &http.Server{Handler: mux, ReadTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second}
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(l) }()
	defer func() { _ = server.Close() }()
	open()
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case err := <-failed:
		return "", err
	case code := <-codes:
		if code == "" {
			return "", errors.New("OAuth authorization denied")
		}
		shutdown, cancel := context.WithTimeout(ctx, time.Second)
		defer cancel()
		_ = server.Shutdown(shutdown)
		return code, nil
	}
}

func (c *Client) refresh(ctx context.Context) error {
	if c.oauth.ExpiresAt.After(time.Now().Add(30 * time.Second)) {
		return nil
	}
	return withConfigLock(c.dir, func() error {
		config, err := LoadConfig(c.dir)
		if err != nil {
			return err
		}
		if config.URL != c.Base || config.OAuth == nil || config.OAuth.RefreshToken == "" {
			return fmt.Errorf("%w: OAuth configuration changed or incomplete; run login", ErrAuthentication)
		}
		o := config.OAuth
		if !o.ExpiresAt.After(time.Now().Add(30 * time.Second)) {
			next, err := c.exchange(ctx, *o, url.Values{"grant_type": {"refresh_token"}, "refresh_token": {o.RefreshToken}})
			if err != nil {
				return fmt.Errorf("OAuth refresh: %w", err)
			}
			config.OAuth = &next
			if err = config.Save(c.dir); err != nil {
				return err
			}
		}
		c.oauth = config.OAuth
		return nil
	})
}
