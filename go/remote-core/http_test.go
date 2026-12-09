package remotecore

import (
	"context"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func TestPinnedLoopbackHTTPSession_TokenCookieHostAndWS(t *testing.T) {
	upgrader := websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool { return true },
	}

	var expectedHost string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != expectedHost {
			http.Error(w, "bad host: "+r.Host, http.StatusForbidden)
			return
		}
		if r.Header.Get("Origin") != "" {
			http.Error(w, "origin not allowed", http.StatusForbidden)
			return
		}
		if r.Header.Get("Sec-Fetch-Site") != "" {
			http.Error(w, "sec-fetch not allowed", http.StatusForbidden)
			return
		}

		switch r.URL.Path {
		case "/":
			if r.URL.Query().Get("token") == "secret-launch-token" {
				http.SetCookie(w, &http.Cookie{
					Name:     "dsh-auth-test",
					Value:    "v1.ok",
					Path:     "/",
					HttpOnly: true,
				})
				w.Header().Set("Location", "./")
				w.WriteHeader(http.StatusSeeOther)
				return
			}
			c, err := r.Cookie("dsh-auth-test")
			if err != nil || c.Value != "v1.ok" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			_, _ = io.WriteString(w, "<html>ok</html>")

		case "/api/echo":
			c, err := r.Cookie("dsh-auth-test")
			if err != nil || c.Value != "v1.ok" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("X-Echo", string(body))
			_, _ = w.Write(body)

		case "/api/redirect-external":
			http.Redirect(w, r, "https://evil.example.com/steal", http.StatusFound)

		case "/api/remote.mux":
			c, err := r.Cookie("dsh-auth-test")
			if err != nil || c.Value != "v1.ok" {
				http.Error(w, "unauthorized", http.StatusUnauthorized)
				return
			}
			ws, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer ws.Close()
			mt, data, err := ws.ReadMessage()
			if err != nil {
				return
			}
			_ = ws.WriteMessage(mt, append([]byte("mux:"), data...))
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	u, err := url.Parse(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(u.Port())
	if err != nil {
		t.Fatal(err)
	}
	expectedHost = net.JoinHostPort("127.0.0.1", strconv.Itoa(port))

	var dialer net.Dialer
	sshDial := func(ctx context.Context, network, addr string) (net.Conn, error) {
		if addr != expectedHost {
			t.Errorf("expected pinned dial addr %s, got %s", expectedHost, addr)
		}
		return dialer.DialContext(ctx, "tcp", srv.Listener.Addr().String())
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	sess, err := NewPinnedLoopbackHTTPSession(ctx, sshDial, port, "secret-launch-token")
	if err != nil {
		t.Fatalf("NewPinnedLoopbackHTTPSession: %v", err)
	}
	defer sess.Close()

	// 1. Authenticated POST with stripped Origin & Sec-Fetch-* and forced Host.
	resp, err := sess.DoFetch(ctx, FetchRequest{
		Method: http.MethodPost,
		URL:    "api/echo",
		Headers: [][2]string{
			{"Origin", "https://dsh-anywhere.example"},
			{"Sec-Fetch-Site", "cross-site"},
			{"Host", "spoofed.example"},
			{"Content-Type", "text/plain"},
		},
		Body: strings.NewReader("hello-dsh"),
	})
	if err != nil {
		t.Fatalf("DoFetch POST: %v", err)
	}
	gotBody, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.Status != 200 || string(gotBody) != "hello-dsh" {
		t.Fatalf("unexpected POST response: status=%d body=%q", resp.Status, string(gotBody))
	}

	// 2. Cross-host redirect must be blocked when redirect=follow.
	_, err = sess.DoFetch(ctx, FetchRequest{
		Method:   http.MethodGet,
		URL:      "/api/redirect-external",
		Redirect: "follow",
	})
	if err == nil || !strings.Contains(err.Error(), "blocked cross-host redirect") {
		t.Fatalf("expected cross-host redirect rejection, got %v", err)
	}

	// 3. Manual redirect returns 302 untouched.
	resp, err = sess.DoFetch(ctx, FetchRequest{
		Method:   http.MethodGet,
		URL:      "/api/redirect-external",
		Redirect: "manual",
	})
	if err != nil {
		t.Fatalf("manual redirect failed: %v", err)
	}
	resp.Body.Close()
	if resp.Status != http.StatusFound {
		t.Fatalf("expected 302, got %d", resp.Status)
	}

	// 4. WebSocket /api/remote.mux inherits auth cookie + Host header and omits Origin.
	wsID, ws, err := sess.OpenWebSocket(ctx, "/api/remote.mux", nil, [][2]string{
		{"Origin", "https://should-be-stripped.example"},
	}, nil)
	if err != nil {
		t.Fatalf("OpenWebSocket: %v", err)
	}
	if err := ws.Send(websocket.TextMessage, []byte("ping")); err != nil {
		t.Fatalf("ws send: %v", err)
	}
	_, msg, err := ws.ReadMessage()
	if err != nil {
		t.Fatalf("ws read: %v", err)
	}
	if string(msg) != "mux:ping" {
		t.Fatalf("unexpected ws message: %q", string(msg))
	}
	sess.ForgetWebSocket(wsID)
	_ = ws.Close()
}

func TestWSConn_PreservesStrictFIFOOrdering(t *testing.T) {
	const count = 200
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	gotCh := make(chan []string, 1)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		received := make([]string, 0, count)
		for len(received) < count {
			_, data, err := ws.ReadMessage()
			if err != nil {
				break
			}
			received = append(received, string(data))
		}
		gotCh <- received
	}))
	defer srv.Close()

	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())

	var dialer net.Dialer
	sshDial := func(ctx context.Context, network, _ string) (net.Conn, error) {
		return dialer.DialContext(ctx, "tcp", srv.Listener.Addr().String())
	}

	sess, err := NewPinnedLoopbackHTTPSession(context.Background(), sshDial, port, "")
	if err != nil {
		t.Fatal(err)
	}
	defer sess.Close()

	_, ws, err := sess.OpenWebSocket(context.Background(), "/api/remote.mux", nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < count; i++ {
		if err := ws.Send(websocket.TextMessage, []byte(fmt.Sprintf("msg-%04d", i))); err != nil {
			t.Fatalf("Send %d: %v", i, err)
		}
	}
	ws.CloseWithCode(websocket.CloseNormalClosure, "done")

	select {
	case received := <-gotCh:
		if len(received) != count {
			t.Fatalf("expected %d messages, got %d", count, len(received))
		}
		for i, got := range received {
			want := fmt.Sprintf("msg-%04d", i)
			if got != want {
				t.Fatalf("out-of-order frame at index %d: got %q want %q", i, got, want)
			}
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for ordered frames")
	}
}

func TestPinnedLoopbackHTTPSession_CloseAbortsActiveWebSocket(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				return
			}
		}
	}))
	defer srv.Close()

	u, _ := url.Parse(srv.URL)
	port, _ := strconv.Atoi(u.Port())

	var dialer net.Dialer
	sshDial := func(ctx context.Context, network, _ string) (net.Conn, error) {
		return dialer.DialContext(ctx, "tcp", srv.Listener.Addr().String())
	}

	sess, err := NewPinnedLoopbackHTTPSession(context.Background(), sshDial, port, "")
	if err != nil {
		t.Fatal(err)
	}
	_, ws, err := sess.OpenWebSocket(context.Background(), "/api/remote.mux", nil, nil, nil)
	if err != nil {
		t.Fatal(err)
	}

	readDone := make(chan error, 1)
	go func() {
		_, _, err := ws.ReadMessage()
		readDone <- err
	}()

	sess.Close()
	select {
	case err := <-readDone:
		if err == nil {
			t.Fatal("expected read error after session close")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("active websocket was not closed by HTTPSession.Close()")
	}
}
