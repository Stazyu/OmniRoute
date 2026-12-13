package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	fhttp "github.com/bogdanfinn/fhttp"
	"github.com/bogdanfinn/fhttp/http2"
	tls_client "github.com/bogdanfinn/tls-client"
	"github.com/bogdanfinn/tls-client/profiles"
	tls "github.com/bogdanfinn/utls"
)

type targetMeta struct {
	URL      string     `json:"url"`
	Method   string     `json:"method"`
	Headers  [][]string `json:"headers"`
	ProxyURL string     `json:"proxyUrl,omitempty"`
}

type bridgeResponseMeta struct {
	Status     int        `json:"status"`
	StatusText string     `json:"statusText"`
	Headers    [][]string `json:"headers"`
}

type bridgeErrorPayload struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

var opencodePseudoHeaderOrder = []string{":method", ":path", ":authority", ":scheme"}

var opencodeHeaderOrder = []string{
	"content-type",
	"authorization",
	"x-api-key",
	"anthropic-version",
	"user-agent",
	"x-opencode-client",
	"x-opencode-session",
	"x-opencode-session-id",
	"x-session-affinity",
	"x-session-id",
	"x-opencode-project",
	"accept",
	"traceparent",
	"b3",
}

// bunBoringSSLSpec returns a ClientHelloSpec matching Bun's BoringSSL handshake
// (17 cipher suites and 13 extensions in exact baseline order), matching the
// OpenCode CLI binary's TLS fingerprint.
func bunBoringSSLSpec() (tls.ClientHelloSpec, error) {
	ciphers := []uint16{
		tls.TLS_AES_128_GCM_SHA256,
		tls.TLS_AES_256_GCM_SHA384,
		tls.TLS_CHACHA20_POLY1305_SHA256,
		tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256,
		tls.TLS_ECDHE_RSA_WITH_AES_128_GCM_SHA256,
		tls.TLS_ECDHE_ECDSA_WITH_AES_256_GCM_SHA384,
		tls.TLS_ECDHE_RSA_WITH_AES_256_GCM_SHA384,
		tls.TLS_ECDHE_ECDSA_WITH_CHACHA20_POLY1305_SHA256,
		tls.TLS_ECDHE_RSA_WITH_CHACHA20_POLY1305_SHA256,
		tls.TLS_ECDHE_ECDSA_WITH_AES_128_CBC_SHA,
		tls.TLS_ECDHE_RSA_WITH_AES_128_CBC_SHA,
		tls.TLS_ECDHE_ECDSA_WITH_AES_256_CBC_SHA,
		tls.TLS_ECDHE_RSA_WITH_AES_256_CBC_SHA,
		tls.TLS_RSA_WITH_AES_128_GCM_SHA256,
		tls.TLS_RSA_WITH_AES_256_GCM_SHA384,
		tls.TLS_RSA_WITH_AES_128_CBC_SHA,
		tls.TLS_RSA_WITH_AES_256_CBC_SHA,
	}

	extensions := []tls.TLSExtension{
		&tls.SNIExtension{},
		&tls.ExtendedMasterSecretExtension{},
		&tls.RenegotiationInfoExtension{Renegotiation: tls.RenegotiateOnceAsClient},
		&tls.SupportedCurvesExtension{Curves: []tls.CurveID{
			tls.X25519,
			tls.CurveP256,
			tls.CurveP384,
			tls.CurveP521,
		}},
		&tls.SupportedPointsExtension{SupportedPoints: []byte{0}},
		&tls.SessionTicketExtension{},
		&tls.ALPNExtension{AlpnProtocols: []string{"h2", "http/1.1"}},
		&tls.StatusRequestExtension{},
		&tls.SignatureAlgorithmsExtension{SupportedSignatureAlgorithms: []tls.SignatureScheme{
			tls.ECDSAWithP256AndSHA256,
			tls.PSSWithSHA256,
			tls.PKCS1WithSHA256,
			tls.ECDSAWithP384AndSHA384,
			tls.PSSWithSHA384,
			tls.PKCS1WithSHA384,
			tls.PSSWithSHA512,
			tls.PKCS1WithSHA512,
		}},
		&tls.SCTExtension{},
		&tls.KeyShareExtension{KeyShares: []tls.KeyShare{
			{Group: tls.X25519},
		}},
		&tls.PSKKeyExchangeModesExtension{Modes: []uint8{tls.PskModeDHE}},
		&tls.SupportedVersionsExtension{Versions: []uint16{
			tls.VersionTLS13,
			tls.VersionTLS12,
		}},
	}

	return tls.ClientHelloSpec{
		CipherSuites:       ciphers,
		CompressionMethods: []uint8{0},
		Extensions:         extensions,
	}, nil
}

// newOpencodeClientProfile builds a ClientProfile configured with Bun's BoringSSL
// TLS ClientHello and HTTP/2 settings.
func newOpencodeClientProfile() profiles.ClientProfile {
	return profiles.NewClientProfile(
		tls.ClientHelloID{
			Client:      "bun",
			Version:     "1.4.2",
			SpecFactory: bunBoringSSLSpec,
		},
		map[http2.SettingID]uint32{
			http2.SettingHeaderTableSize:      65536,
			http2.SettingEnablePush:           0,
			http2.SettingMaxConcurrentStreams: 1000,
			http2.SettingInitialWindowSize:    6291456,
			http2.SettingMaxFrameSize:         16384,
			http2.SettingMaxHeaderListSize:    262144,
		},
		[]http2.SettingID{
			http2.SettingHeaderTableSize,
			http2.SettingEnablePush,
			http2.SettingMaxConcurrentStreams,
			http2.SettingInitialWindowSize,
			http2.SettingMaxFrameSize,
			http2.SettingMaxHeaderListSize,
		},
		opencodePseudoHeaderOrder,
		15663105,
		nil,
		nil,
		0,
		false,
		nil,
		nil,
		0,
		nil,
		false,
	)
}

const maxPooledClients = 64

type stealthPool struct {
	mu      sync.Mutex
	clients map[string]tls_client.HttpClient
	order   []string
	factory func(proxyURL string) (tls_client.HttpClient, error)
}

func newStealthPool() *stealthPool {
	return &stealthPool{
		clients: make(map[string]tls_client.HttpClient),
		factory: buildStealthClient,
	}
}

func normalizeProxyURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("invalid proxy url: %w", err)
	}
	scheme := strings.ToLower(parsed.Scheme)
	switch scheme {
	case "http", "https", "socks5", "socks5h":
	default:
		return "", fmt.Errorf("unsupported proxy scheme: %s", parsed.Scheme)
	}
	if parsed.RawQuery != "" {
		q := parsed.Query()
		q.Del("family")
		parsed.RawQuery = q.Encode()
	}
	return strings.TrimRight(parsed.String(), "/"), nil
}

func buildStealthClient(proxyURL string) (tls_client.HttpClient, error) {
	options := []tls_client.HttpClientOption{
		tls_client.WithTimeoutSeconds(180),
		tls_client.WithClientProfile(newOpencodeClientProfile()),
		tls_client.WithNotFollowRedirects(),
	}
	if proxyURL != "" {
		options = append(options, tls_client.WithProxyUrl(proxyURL))
	}
	client, err := tls_client.NewHttpClient(tls_client.NewNoopLogger(), options...)
	if err != nil {
		return nil, fmt.Errorf("build stealth TLS client: %w", err)
	}
	return client, nil
}

func (p *stealthPool) get(rawProxyURL string) (tls_client.HttpClient, error) {
	key, err := normalizeProxyURL(rawProxyURL)
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if client, ok := p.clients[key]; ok {
		return client, nil
	}
	client, err := p.factory(key)
	if err != nil {
		return nil, err
	}
	p.clients[key] = client
	p.order = append(p.order, key)
	for len(p.order) > maxPooledClients {
		oldest := p.order[0]
		p.order = p.order[1:]
		if evicted, ok := p.clients[oldest]; ok {
			evicted.CloseIdleConnections()
			delete(p.clients, oldest)
		}
	}
	return client, nil
}

func (p *stealthPool) closeAll() {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, client := range p.clients {
		client.CloseIdleConnections()
	}
	p.clients = make(map[string]tls_client.HttpClient)
	p.order = nil
}

func generateTraceHeaders() (traceparent, b3 string) {
	var traceID [16]byte
	var spanID [8]byte
	var parentSpanID [8]byte
	_, _ = rand.Read(traceID[:])
	_, _ = rand.Read(spanID[:])
	_, _ = rand.Read(parentSpanID[:])
	tHex := hex.EncodeToString(traceID[:])
	sHex := hex.EncodeToString(spanID[:])
	pHex := hex.EncodeToString(parentSpanID[:])
	return fmt.Sprintf("00-%s-%s-01", tHex, sHex), fmt.Sprintf("%s-%s-1-%s", tHex, sHex, pHex)
}

func classifyBridgeError(err error) bridgeErrorPayload {
	if errors.Is(err, context.Canceled) {
		return bridgeErrorPayload{Code: "ERR_ABORTED", Message: "Request aborted"}
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return bridgeErrorPayload{Code: "ETIMEDOUT", Message: "Request timed out"}
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return bridgeErrorPayload{Code: "ETIMEDOUT", Message: err.Error()}
	}
	msg := err.Error()
	lower := strings.ToLower(msg)
	switch {
	case strings.Contains(lower, "connection refused"):
		return bridgeErrorPayload{Code: "ECONNREFUSED", Message: msg}
	case strings.Contains(lower, "no such host"):
		return bridgeErrorPayload{Code: "ENOTFOUND", Message: msg}
	case strings.Contains(lower, "connection reset"):
		return bridgeErrorPayload{Code: "ECONNRESET", Message: msg}
	case strings.Contains(lower, "x509:") || strings.Contains(lower, "tls:"):
		return bridgeErrorPayload{Code: "ERR_TLS_CERT", Message: msg}
	default:
		return bridgeErrorPayload{Code: "ERR_NETWORK", Message: msg}
	}
}

func writeBridgeError(w http.ResponseWriter, status int, payload bridgeErrorPayload) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func applyTargetHeaders(dst fhttp.Header, pairs [][]string) {
	seen := make(map[string]bool, len(pairs))
	for _, pair := range pairs {
		if len(pair) != 2 {
			continue
		}
		k, v := pair[0], pair[1]
		lower := strings.ToLower(k)
		switch lower {
		case "host", "content-length", "transfer-encoding", "connection":
			continue
		}
		dst.Set(k, v)
		seen[lower] = true
	}
	if !seen["traceparent"] || !seen["b3"] {
		tp, b3 := generateTraceHeaders()
		if !seen["traceparent"] {
			dst.Set("traceparent", tp)
		}
		if !seen["b3"] {
			dst.Set("b3", b3)
		}
	}
	dst[fhttp.HeaderOrderKey] = opencodeHeaderOrder
}

func newBridgeHandler(expectedToken string, pool *stealthPool) http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		token := r.Header.Get("X-Bridge-Token")
		if subtle.ConstantTimeCompare([]byte(token), []byte(expectedToken)) != 1 {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	})

	mux.HandleFunc("/fetch", func(w http.ResponseWriter, r *http.Request) {
		token := r.Header.Get("X-Bridge-Token")
		if subtle.ConstantTimeCompare([]byte(token), []byte(expectedToken)) != 1 {
			http.Error(w, "forbidden", http.StatusForbidden)
			return
		}
		if r.Method != http.MethodPost {
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}

		var meta targetMeta
		if err := json.Unmarshal([]byte(r.Header.Get("X-Target-Meta")), &meta); err != nil {
			writeBridgeError(w, http.StatusBadRequest, bridgeErrorPayload{
				Code:    "ERR_INVALID_META",
				Message: "Invalid X-Target-Meta JSON",
			})
			return
		}

		targetURL, err := url.Parse(meta.URL)
		if err != nil || (targetURL.Scheme != "http" && targetURL.Scheme != "https") || targetURL.Host == "" {
			writeBridgeError(w, http.StatusBadRequest, bridgeErrorPayload{
				Code:    "ERR_INVALID_URL",
				Message: "Target URL must be an absolute http(s) URL",
			})
			return
		}

		method := strings.ToUpper(strings.TrimSpace(meta.Method))
		if method == "" {
			method = http.MethodPost
		}

		client, err := pool.get(meta.ProxyURL)
		if err != nil {
			writeBridgeError(w, http.StatusBadGateway, bridgeErrorPayload{
				Code:    "ERR_PROXY_CONFIG",
				Message: err.Error(),
			})
			return
		}

		var bodyReader io.Reader
		if method != http.MethodGet && method != http.MethodHead && r.ContentLength != 0 {
			bodyReader = r.Body
		}

		upReq, err := fhttp.NewRequestWithContext(r.Context(), method, meta.URL, bodyReader)
		if err != nil {
			writeBridgeError(w, http.StatusBadRequest, bridgeErrorPayload{
				Code:    "ERR_INVALID_REQUEST",
				Message: err.Error(),
			})
			return
		}
		if bodyReader != nil && r.ContentLength > 0 {
			upReq.ContentLength = r.ContentLength
		}
		applyTargetHeaders(upReq.Header, meta.Headers)

		upResp, err := client.Do(upReq)
		if err != nil {
			writeBridgeError(w, http.StatusBadGateway, classifyBridgeError(err))
			return
		}
		defer upResp.Body.Close()

		respHeaders := make([][]string, 0, len(upResp.Header))
		for k, vals := range upResp.Header {
			for _, v := range vals {
				respHeaders = append(respHeaders, []string{k, v})
			}
		}

		metaJSON, err := json.Marshal(bridgeResponseMeta{
			Status:     upResp.StatusCode,
			StatusText: upResp.Status,
			Headers:    respHeaders,
		})
		if err != nil {
			writeBridgeError(w, http.StatusBadGateway, bridgeErrorPayload{
				Code:    "ERR_ENCODE_META",
				Message: err.Error(),
			})
			return
		}

		w.Header().Set("Content-Type", "application/octet-stream")
		w.WriteHeader(http.StatusOK)
		if _, err := w.Write(append(metaJSON, '\n')); err != nil {
			panic(http.ErrAbortHandler)
		}
		flusher, canFlush := w.(http.Flusher)
		if canFlush {
			flusher.Flush()
		}

		buf := make([]byte, 32*1024)
		for {
			n, readErr := upResp.Body.Read(buf)
			if n > 0 {
				if _, writeErr := w.Write(buf[:n]); writeErr != nil {
					panic(http.ErrAbortHandler)
				}
				if canFlush {
					flusher.Flush()
				}
			}
			if readErr == io.EOF {
				break
			}
			if readErr != nil {
				panic(http.ErrAbortHandler)
			}
		}
	})

	return mux
}

func main() {
	stdinReader := bufio.NewReader(os.Stdin)
	tokenLine, err := stdinReader.ReadString('\n')
	if err != nil && len(tokenLine) == 0 {
		fmt.Fprintln(os.Stderr, "missing bridge token on stdin")
		os.Exit(1)
	}
	token := strings.TrimSpace(tokenLine)
	if token == "" {
		fmt.Fprintln(os.Stderr, "empty bridge token")
		os.Exit(1)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Fprintf(os.Stderr, "listen failed: %v\n", err)
		os.Exit(1)
	}

	pool := newStealthPool()
	srv := &http.Server{
		Handler:           newBridgeHandler(token, pool),
		ReadHeaderTimeout: 30 * time.Second,
	}

	go func() {
		_, _ = io.Copy(io.Discard, stdinReader)
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		_ = srv.Shutdown(ctx)
		pool.closeAll()
		os.Exit(0)
	}()

	tcpAddr := ln.Addr().(*net.TCPAddr)
	readyPayload, _ := json.Marshal(map[string]int{"port": tcpAddr.Port})
	fmt.Println(string(readyPayload))

	if err := srv.Serve(ln); err != nil && !errors.Is(err, http.ErrServerClosed) {
		fmt.Fprintf(os.Stderr, "serve failed: %v\n", err)
		os.Exit(1)
	}
}
