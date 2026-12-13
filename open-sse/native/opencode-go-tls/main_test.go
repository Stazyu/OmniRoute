package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	fhttp "github.com/bogdanfinn/fhttp"
)

func TestBunBoringSSLSpecShape(t *testing.T) {
	spec, err := bunBoringSSLSpec()
	if err != nil {
		t.Fatalf("bunBoringSSLSpec failed: %v", err)
	}
	if len(spec.CipherSuites) != 17 {
		t.Fatalf("expected 17 cipher suites, got %d", len(spec.CipherSuites))
	}
	if len(spec.Extensions) != 13 {
		t.Fatalf("expected 13 TLS extensions, got %d", len(spec.Extensions))
	}
	profile := newOpencodeClientProfile()
	if got := profile.GetClientHelloStr(); got != "bun-1.4.2" {
		t.Fatalf("expected profile client hello str bun-1.4.2, got %q", got)
	}
}

func TestApplyTargetHeadersPreservesOrderAndAddsTrace(t *testing.T) {
	hdr := make(fhttp.Header)
	applyTargetHeaders(hdr, [][]string{
		{"Content-Type", "application/json"},
		{"Authorization", "Bearer public"},
		{"User-Agent", "opencode/latest/2.5.1/cli"},
		{"Host", "spoofed.example"},
		{"Content-Length", "999"},
	})

	if hdr.Get("Host") != "" {
		t.Fatalf("expected Host header to be stripped")
	}
	if hdr.Get("Content-Length") != "" {
		t.Fatalf("expected Content-Length header to be stripped")
	}
	if got := hdr.Get("User-Agent"); got != "opencode/latest/2.5.1/cli" {
		t.Fatalf("unexpected User-Agent: %q", got)
	}
	if !strings.HasPrefix(hdr.Get("traceparent"), "00-") {
		t.Fatalf("expected synthesized traceparent, got %q", hdr.Get("traceparent"))
	}
	if hdr.Get("b3") == "" {
		t.Fatalf("expected synthesized b3 header")
	}
	if len(hdr[fhttp.HeaderOrderKey]) != len(opencodeHeaderOrder) {
		t.Fatalf("expected header order length %d, got %d", len(opencodeHeaderOrder), len(hdr[fhttp.HeaderOrderKey]))
	}
}

func TestNormalizeProxyURL(t *testing.T) {
	got, err := normalizeProxyURL("http://127.0.0.1:8080/?family=ipv4")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if got != "http://127.0.0.1:8080" {
		t.Fatalf("expected stripped family param, got %q", got)
	}
	if _, err := normalizeProxyURL("ftp://127.0.0.1:21"); err == nil {
		t.Fatalf("expected error for unsupported scheme")
	}
}

func TestBridgeHealthAndAuth(t *testing.T) {
	pool := newStealthPool()
	defer pool.closeAll()
	srv := httptest.NewServer(newBridgeHandler("secret-tok", pool))
	defer srv.Close()

	resp, err := http.Get(srv.URL + "/health")
	if err != nil {
		t.Fatalf("health request failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 without token, got %d", resp.StatusCode)
	}

	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/health", nil)
	req.Header.Set("X-Bridge-Token", "secret-tok")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("authed health request failed: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with valid token, got %d", resp.StatusCode)
	}
}

func TestBridgeFetchStreamsUpstreamSSE(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("User-Agent") != "opencode/latest/2.5.1/cli" {
			t.Errorf("unexpected upstream UA: %q", r.Header.Get("User-Agent"))
		}
		if r.Header.Get("traceparent") == "" || r.Header.Get("b3") == "" {
			t.Errorf("missing trace headers on upstream request")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("data: {\"ok\":true}\n\n"))
		_, _ = w.Write([]byte("data: [DONE]\n\n"))
	}))
	defer upstream.Close()

	pool := newStealthPool()
	defer pool.closeAll()
	bridge := httptest.NewServer(newBridgeHandler("tok-123", pool))
	defer bridge.Close()

	metaBytes, _ := json.Marshal(targetMeta{
		URL:    upstream.URL + "/inference/openai/v1/chat/completions",
		Method: "POST",
		Headers: [][]string{
			{"Content-Type", "application/json"},
			{"Authorization", "Bearer public"},
			{"User-Agent", "opencode/latest/2.5.1/cli"},
		},
	})
	req, _ := http.NewRequest(http.MethodPost, bridge.URL+"/fetch", bytes.NewReader([]byte(`{"stream":true}`)))
	req.Header.Set("X-Bridge-Token", "tok-123")
	req.Header.Set("X-Target-Meta", string(metaBytes))

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("bridge fetch failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected bridge 200, got %d", resp.StatusCode)
	}

	reader := bufio.NewReader(resp.Body)
	metaLine, err := reader.ReadBytes('\n')
	if err != nil {
		t.Fatalf("read meta line failed: %v", err)
	}
	var respMeta bridgeResponseMeta
	if err := json.Unmarshal(metaLine, &respMeta); err != nil {
		t.Fatalf("parse meta line failed: %v", err)
	}
	if respMeta.Status != http.StatusOK {
		t.Fatalf("expected upstream status 200, got %d", respMeta.Status)
	}
	body, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("read streamed body failed: %v", err)
	}
	if !strings.Contains(string(body), `data: {"ok":true}`) || !strings.Contains(string(body), "data: [DONE]") {
		t.Fatalf("unexpected streamed body: %q", string(body))
	}
}
