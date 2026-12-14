package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
)

func TestPublicOnly(t *testing.T) {
	for _, addr := range []string{"127.0.0.1", "0.0.0.0", "::1", "169.254.169.254", "192.168.1.1",
		"10.1.1.1", "172.16.0.1", "100.64.0.1", "224.0.0.1", "fe80::1", "fc00::2",
		"::ffff:192.168.0.1", "64:ff9b::7f00:1", "198.18.0.2"} {
		if publicIP(netip.MustParseAddr(addr)) {
			t.Errorf("admitted %s", addr)
		}
	}
	for _, addr := range []string{"1.1.1.1", "2606:4700:4700::1111", "64:ff9b::101:101"} {
		if !publicIP(netip.MustParseAddr(addr)) {
			t.Errorf("rejected %s", addr)
		}
	}
	for _, host := range []string{"localhost", "router.LOCAL.", "127.0.0.1", "printer", "fe80::2%en0"} {
		if _, err := dialPublic(t.Context(), host, 443); !errors.Is(err, errBlocked) {
			t.Errorf("expected to deny %s: %v", host, err)
		}
	}
	for _, port := range []uint16{0, 25, 465, 587} {
		if _, err := dialPublic(t.Context(), "example.com", port); !errors.Is(err, errBlocked) {
			t.Errorf("expected to deny port %d", port)
		}
	}
}

func TestWisp(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	stopped := make(chan struct{})
	dial := func(ctx context.Context, host string, port uint16) (net.Conn, error) {
		if host == "pending.test" {
			<-ctx.Done()
			close(stopped)
			return nil, ctx.Err()
		}
		if host != "echo.test" || port != 443 {
			return nil, errBlocked
		}
		a, b := net.Pipe()
		go func() { defer b.Close(); io.Copy(b, b) }()
		return a, nil
	}
	server := httptest.NewUnstartedServer(nil)
	server.Config.Handler = appHandler(t.TempDir(), server.Listener.Addr().String(), "testsecret", dial)
	server.Start()
	defer server.Close()
	endpoint := strings.Replace(server.URL, "http", "ws", 1) + relayPath
	open := func(origin string, cookie string) (*websocket.Conn, int) {
		headers := http.Header{"Origin": {origin}, "Cookie": {cookie}}
		ws, res, err := websocket.Dial(ctx, endpoint, &websocket.DialOptions{HTTPHeader: headers})
		if res == nil {
			t.Fatal(err)
		}
		return ws, res.StatusCode
	}
	for _, tc := range [][2]string{{server.URL, ""}, {server.URL, "DSHRelay=stale"},
		{"https://other.test", "DSHRelay=testsecret"}, {"", "DSHRelay=testsecret"}} {
		if _, status := open(tc[0], tc[1]); status != http.StatusForbidden {
			t.Fatalf("unauthorized upgrade returned %d", status)
		}
	}
	req, _ := http.NewRequestWithContext(ctx, "GET", server.URL+"/", nil)
	req.Header.Set("X-DSH-Launch", "testsecret")
	res, err := server.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	res.Body.Close()
	cookies := res.Cookies()
	if len(cookies) != 1 || !cookies[0].HttpOnly || cookies[0].Path != relayPath || cookies[0].SameSite != http.SameSiteStrictMode {
		t.Fatalf("unexpected relay cookie: %v", cookies)
	}
	ws, status := open(server.URL, cookies[0].Name+"="+cookies[0].Value)
	if status != 101 {
		t.Fatalf("upgrade: %d", status)
	}
	defer ws.CloseNow()
	read := func() []byte {
		kind, buf, err := ws.Read(ctx)
		if err != nil || kind != websocket.MessageBinary || len(buf) < 6 {
			t.Fatalf("read %x: %v", buf, err)
		}
		return buf
	}
	write := func(kind byte, id uint32, payload []byte) {
		p := append(packet(kind, id, 0), payload...)
		if err := ws.Write(ctx, websocket.MessageBinary, p); err != nil {
			t.Fatal(err)
		}
	}
	if p := read(); !bytes.Equal(p, []byte{resume, 0, 0, 0, 0, window, 0, 0, 0}) {
		t.Fatalf("handshake: %x", p)
	}
	write(connect, 1, append([]byte{1, 187, 1}, "pending.test"...))
	write(data, 1, []byte("queued before connect"))
	write(connect, 2, append([]byte{1, 187, 1}, "echo.test"...))
	for round := 0; round < 3; round++ {
		for i := range window {
			write(data, 2, []byte{byte(i)})
		}
		count := 0
		replenished := false
		for count < window || !replenished {
			p := read()
			if binary.LittleEndian.Uint32(p[1:]) != 2 {
				t.Fatalf("wrong stream: %x", p)
			}
			switch p[0] {
			case data:
				if p[5] != byte(count) {
					t.Fatal("out of order")
				}
				count++
			case resume:
				if binary.LittleEndian.Uint32(p[5:]) != window {
					t.Fatal("incorrect credit")
				}
				replenished = true
			default:
				t.Fatalf("unexpected: %x", p)
			}
		}
	}
	write(closeID, 1, []byte{2})
	select {
	case <-stopped:
	case <-ctx.Done():
		t.Fatal("pending dial was not cancelled")
	}
	for _, payload := range [][]byte{append([]byte{2, 187, 1}, "udp.test"...), append([]byte{1, 187, 1}, "blocked.test"...)} {
		write(connect, 3, payload)
		if p := read(); !bytes.Equal(p, []byte{closeID, 3, 0, 0, 0, 0x48}) {
			t.Fatalf("reject: %x", p)
		}
	}
	write(closeID, 2, []byte{2})
}
