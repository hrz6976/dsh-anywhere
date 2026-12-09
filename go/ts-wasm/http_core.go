package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
)

// DialFunc dials a network connection over Tailscale UserDial or an SSH tunnel.
type DialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// FetchRequest describes an HTTP request executed by an HTTPSession.
type FetchRequest struct {
	Method   string
	URL      string
	Headers  [][2]string
	Body     io.Reader
	Redirect string // "follow" (default), "manual", or "error"
}

// FetchResponse holds the response metadata and streaming body.
type FetchResponse struct {
	Status     int
	StatusText string
	URL        string
	Headers    [][2]string
	Body       io.ReadCloser
}

// HTTPSession owns an http.Client, CookieJar, optional pinned loopback target,
// and all active WebSocket connections so Close() tears everything down cleanly.
type HTTPSession struct {
	dial           DialFunc
	transport      *http.Transport
	jar            *cookiejar.Jar
	pinnedHost     string // e.g. "127.0.0.1:43210" for SSH loopback sessions
	pinnedDialAddr string // identical to pinnedHost when pinned

	mu     sync.Mutex
	closed bool
	wsMap  map[int]*websocket.Conn
	nextWS int
}

// NewDirectHTTPSession creates a general HTTP/HTTPS + WebSocket session backed
// by dial (e.g. Tailscale tsdial.Dialer.UserDial).
func NewDirectHTTPSession(dial DialFunc) *HTTPSession {
	jar, _ := cookiejar.New(nil)
	tr := &http.Transport{
		DialContext:           dial,
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          16,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
	return &HTTPSession{
		dial:      dial,
		transport: tr,
		jar:       jar,
		wsMap:     make(map[int]*websocket.Conn),
	}
}

// NewPinnedLoopbackHTTPSession creates an HTTP + WebSocket session pinned strictly
// to remote 127.0.0.1:<remotePort> over sshDial. When token is non-empty, it
// exchanges GET /?token=<token> (with Host: 127.0.0.1:<remotePort> and no Origin)
// to populate the session's CookieJar with dsh web's auth cookie.
func NewPinnedLoopbackHTTPSession(ctx context.Context, sshDial DialFunc, remotePort int, token string) (*HTTPSession, error) {
	if remotePort <= 0 || remotePort > 65535 {
		return nil, fmt.Errorf("invalid remote port %d", remotePort)
	}
	pinnedAddr := net.JoinHostPort("127.0.0.1", strconv.Itoa(remotePort))
	pinnedDial := func(dctx context.Context, network, _ string) (net.Conn, error) {
		return sshDial(dctx, "tcp", pinnedAddr)
	}
	jar, err := cookiejar.New(nil)
	if err != nil {
		return nil, err
	}
	tr := &http.Transport{
		DialContext:           pinnedDial,
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          16,
		IdleConnTimeout:       60 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}
	s := &HTTPSession{
		dial:           pinnedDial,
		transport:      tr,
		jar:            jar,
		pinnedHost:     pinnedAddr,
		pinnedDialAddr: pinnedAddr,
		wsMap:          make(map[int]*websocket.Conn),
	}

	if token != "" {
		if err := s.exchangeLaunchToken(ctx, token); err != nil {
			s.Close()
			return nil, err
		}
	}
	return s, nil
}

func (s *HTTPSession) exchangeLaunchToken(ctx context.Context, token string) error {
	loginURL := fmt.Sprintf("http://%s/?token=%s", s.pinnedHost, url.QueryEscape(token))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, loginURL, nil)
	if err != nil {
		return err
	}
	req.Host = s.pinnedHost
	client := &http.Client{
		Transport: s.transport,
		Jar:       s.jar,
		CheckRedirect: func(r *http.Request, via []*http.Request) error {
			// Stop after the 303 redirect that sets the dsh-auth-* cookie.
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return fmt.Errorf("token exchange failed: %w", err)
	}
	defer func() {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		resp.Body.Close()
	}()
	if resp.StatusCode >= 400 {
		return fmt.Errorf("token exchange rejected with HTTP %d", resp.StatusCode)
	}
	return nil
}

// DoFetch executes an HTTP request using this session's transport and CookieJar.
func (s *HTTPSession) DoFetch(ctx context.Context, freq FetchRequest) (*FetchResponse, error) {
	s.mu.Lock()
	closed := s.closed
	s.mu.Unlock()
	if closed {
		return nil, errors.New("http session closed")
	}

	method := freq.Method
	if method == "" {
		method = http.MethodGet
	}

	targetURL, err := s.resolveURL(freq.URL)
	if err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, method, targetURL, freq.Body)
	if err != nil {
		return nil, err
	}

	for _, kv := range freq.Headers {
		k, v := kv[0], kv[1]
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "" {
			continue
		}
		if s.pinnedHost != "" {
			// Enforce loopback authority and prevent browser Origin/Sec-Fetch leakage.
			if lk == "host" || lk == "origin" || strings.HasPrefix(lk, "sec-fetch-") {
				continue
			}
		} else if lk == "host" {
			req.Host = v
			continue
		}
		req.Header.Add(k, v)
	}
	if s.pinnedHost != "" {
		req.Host = s.pinnedHost
	}

	redirectMode := freq.Redirect
	if redirectMode == "" {
		redirectMode = "follow"
	}

	client := &http.Client{
		Transport: s.transport,
		Jar:       s.jar,
		CheckRedirect: func(nextReq *http.Request, via []*http.Request) error {
			switch redirectMode {
			case "manual":
				return http.ErrUseLastResponse
			case "error":
				return errors.New("redirects are disallowed (redirect=error)")
			default:
				if len(via) >= 20 {
					return errors.New("stopped after 20 redirects")
				}
				if s.pinnedHost != "" {
					if nextReq.URL.Scheme != "http" || nextReq.URL.Host != s.pinnedHost {
						return fmt.Errorf("blocked cross-host redirect to %s", nextReq.URL.String())
					}
					nextReq.Host = s.pinnedHost
					nextReq.Header.Del("Origin")
				}
				return nil
			}
		},
	}

	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}

	headers := make([][2]string, 0, len(resp.Header))
	for k, vals := range resp.Header {
		for _, v := range vals {
			headers = append(headers, [2]string{k, v})
		}
	}

	statusText := strings.TrimPrefix(resp.Status, strconv.Itoa(resp.StatusCode)+" ")
	finalURL := targetURL
	if resp.Request != nil && resp.Request.URL != nil {
		finalURL = resp.Request.URL.String()
	}

	return &FetchResponse{
		Status:     resp.StatusCode,
		StatusText: statusText,
		URL:        finalURL,
		Headers:    headers,
		Body:       resp.Body,
	}, nil
}

func (s *HTTPSession) resolveURL(raw string) (string, error) {
	if s.pinnedHost == "" {
		u, err := url.Parse(raw)
		if err != nil {
			return "", err
		}
		if u.Scheme != "http" && u.Scheme != "https" {
			return "", fmt.Errorf("unsupported scheme %q", u.Scheme)
		}
		return u.String(), nil
	}

	// Pinned loopback session: accept relative paths or URLs and force http://127.0.0.1:<port>.
	base := &url.URL{Scheme: "http", Host: s.pinnedHost, Path: "/"}
	u, err := url.Parse(raw)
	if err != nil {
		return "", err
	}
	resolved := base.ResolveReference(u)
	resolved.Scheme = "http"
	resolved.Host = s.pinnedHost
	return resolved.String(), nil
}

// OpenWebSocket opens a pure-Go RFC 6455 WebSocket using gorilla/websocket over
// this session's DialFunc and CookieJar. Returns an opaque handle ID and the conn.
func (s *HTTPSession) OpenWebSocket(ctx context.Context, pathOrURL string, subprotocols []string, extraHeaders [][2]string) (int, *websocket.Conn, error) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return 0, nil, errors.New("http session closed")
	}
	s.mu.Unlock()

	wsURL, err := s.resolveWSURL(pathOrURL)
	if err != nil {
		return 0, nil, err
	}

	hdr := http.Header{}
	for _, kv := range extraHeaders {
		k, v := kv[0], kv[1]
		lk := strings.ToLower(strings.TrimSpace(k))
		if lk == "" || lk == "origin" || strings.HasPrefix(lk, "sec-fetch-") {
			continue
		}
		if s.pinnedHost != "" && lk == "host" {
			continue
		}
		hdr.Add(k, v)
	}
	if s.pinnedHost != "" {
		hdr.Set("Host", s.pinnedHost)
	}

	dialer := websocket.Dialer{
		NetDialContext:   s.dial,
		Jar:              s.jar,
		Subprotocols:     subprotocols,
		HandshakeTimeout: 20 * time.Second,
	}

	conn, resp, err := dialer.DialContext(ctx, wsURL, hdr)
	if resp != nil && resp.Body != nil {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
		resp.Body.Close()
	}
	if err != nil {
		if resp != nil {
			return 0, nil, fmt.Errorf("websocket dial failed (HTTP %d): %w", resp.StatusCode, err)
		}
		return 0, nil, err
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		_ = conn.Close()
		return 0, nil, errors.New("http session closed")
	}
	s.nextWS++
	id := s.nextWS
	s.wsMap[id] = conn
	s.mu.Unlock()

	return id, conn, nil
}

// ForgetWebSocket removes a WebSocket ID from the session registry after close.
func (s *HTTPSession) ForgetWebSocket(id int) {
	s.mu.Lock()
	delete(s.wsMap, id)
	s.mu.Unlock()
}

func (s *HTTPSession) resolveWSURL(raw string) (string, error) {
	if s.pinnedHost == "" {
		u, err := url.Parse(raw)
		if err != nil {
			return "", err
		}
		switch u.Scheme {
		case "http":
			u.Scheme = "ws"
		case "https":
			u.Scheme = "wss"
		case "ws", "wss":
		default:
			return "", fmt.Errorf("unsupported websocket scheme %q", u.Scheme)
		}
		return u.String(), nil
	}

	u, err := url.Parse(raw)
	if err != nil {
		return "", err
	}
	path := u.Path
	if path == "" {
		path = "/"
	} else if !strings.HasPrefix(path, "/") {
		path = "/" + path
	}
	out := &url.URL{
		Scheme:   "ws",
		Host:     s.pinnedHost,
		Path:     path,
		RawQuery: u.RawQuery,
	}
	return out.String(), nil
}

// Close closes idle HTTP connections and immediately tears down all open WebSockets.
func (s *HTTPSession) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	conns := make([]*websocket.Conn, 0, len(s.wsMap))
	for _, c := range s.wsMap {
		conns = append(conns, c)
	}
	clear(s.wsMap)
	s.mu.Unlock()

	s.transport.CloseIdleConnections()
	for _, c := range conns {
		_ = c.Close()
	}
}
