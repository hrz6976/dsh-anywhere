package remotecore

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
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
	"golang.org/x/crypto/ssh"
)

type testSSHServer struct {
	ln          net.Listener
	fingerprint string
	keyType     string
}

func startTestSSHServer(t *testing.T, serverCfg *ssh.ServerConfig, directTarget string) *testSSHServer {
	t.Helper()
	_, hostPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostSigner, err := ssh.NewSignerFromKey(hostPriv)
	if err != nil {
		t.Fatal(err)
	}
	serverCfg.AddHostKey(hostSigner)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		for {
			raw, err := ln.Accept()
			if err != nil {
				return
			}
			go handleTestSSHConn(raw, serverCfg, directTarget)
		}
	}()

	return &testSSHServer{
		ln:          ln,
		fingerprint: ssh.FingerprintSHA256(hostSigner.PublicKey()),
		keyType:     hostSigner.PublicKey().Type(),
	}
}

func handleTestSSHConn(raw net.Conn, cfg *ssh.ServerConfig, directTarget string) {
	defer raw.Close()
	sc, chans, reqs, err := ssh.NewServerConn(raw, cfg)
	if err != nil {
		return
	}
	defer sc.Close()

	go func() {
		for req := range reqs {
			if req.Type == "keepalive@openssh.com" {
				_ = req.Reply(true, nil)
			} else if req.WantReply {
				_ = req.Reply(false, nil)
			}
		}
	}()

	for newCh := range chans {
		switch newCh.ChannelType() {
		case "session":
			ch, chReqs, err := newCh.Accept()
			if err != nil {
				continue
			}
			go func() {
				defer ch.Close()
				for req := range chReqs {
					if req.Type != "exec" {
						if req.WantReply {
							_ = req.Reply(false, nil)
						}
						continue
					}
					var payload struct{ Cmd string }
					_ = ssh.Unmarshal(req.Payload, &payload)
					_ = req.Reply(true, nil)
					switch payload.Cmd {
					case "echo ok":
						_, _ = io.WriteString(ch, "ok\n")
						_, _ = io.WriteString(ch.Stderr(), "warn\n")
						_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
					case "fail 7":
						_, _ = io.WriteString(ch.Stderr(), "boom\n")
						_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{7}))
					default:
						_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{1}))
					}
					return
				}
			}()
		case "direct-tcpip":
			if directTarget == "" {
				_ = newCh.Reject(ssh.Prohibited, "no direct target")
				continue
			}
			ch, _, err := newCh.Accept()
			if err != nil {
				continue
			}
			go func() {
				defer ch.Close()
				dst, err := net.Dial("tcp", directTarget)
				if err != nil {
					return
				}
				defer dst.Close()
				go func() { _, _ = io.Copy(dst, ch) }()
				_, _ = io.Copy(ch, dst)
			}()
		default:
			_ = newCh.Reject(ssh.UnknownChannelType, "unsupported")
		}
	}
}

func TestExtractCheckModeURL(t *testing.T) {
	banner := "To authenticate, visit:\n\thttps://login.tailscale.com/a/abc123def456.\nWaiting for approval..."
	got := ExtractCheckModeURL(banner)
	if got != "https://login.tailscale.com/a/abc123def456" {
		t.Fatalf("got %q", got)
	}
	if ExtractCheckModeURL("Welcome to Ubuntu") != "" {
		t.Fatal("expected empty check url")
	}
}

func TestDialSSH_PasswordKeyTOFUExecPingAndBanner(t *testing.T) {
	clientPub, clientPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sshClientPub, err := ssh.NewPublicKey(clientPub)
	if err != nil {
		t.Fatal(err)
	}
	pemBlock, err := ssh.MarshalPrivateKey(clientPriv, "")
	if err != nil {
		t.Fatal(err)
	}
	clientPEM := string(pem.EncodeToMemory(pemBlock))

	serverCfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			if c.User() == "alice" && string(pass) == "pw123" {
				return nil, nil
			}
			return nil, fmt.Errorf("bad password")
		},
		PublicKeyCallback: func(c ssh.ConnMetadata, key ssh.PublicKey) (*ssh.Permissions, error) {
			if c.User() == "alice" && string(key.Marshal()) == string(sshClientPub.Marshal()) {
				return nil, nil
			}
			return nil, fmt.Errorf("bad key")
		},
		BannerCallback: func(c ssh.ConnMetadata) string {
			return "Check mode required: https://login.tailscale.com/a/check999\n"
		},
	}

	srv := startTestSSHServer(t, serverCfg, "")
	var dialer net.Dialer
	localDial := func(ctx context.Context, network, _ string) (net.Conn, error) {
		return dialer.DialContext(ctx, "tcp", srv.ln.Addr().String())
	}

	// 1. TOFU reject fails closed.
	_, err = DialSSH(context.Background(), localDial, SSHConnectConfig{
		Host:       "100.64.0.10",
		Port:       2222,
		Username:   "alice",
		AuthMethod: "password",
		Password:   "pw123",
		OnVerifyHostKey: func(info HostKeyInfo) (bool, error) {
			if info.Fingerprint != srv.fingerprint {
				t.Errorf("unexpected fingerprint %s", info.Fingerprint)
			}
			return false, nil
		},
	})
	if err == nil || !strings.Contains(err.Error(), "rejected") {
		t.Fatalf("expected user rejection, got %v", err)
	}

	// 2. Pinned fingerprint mismatch fails closed.
	_, err = DialSSH(context.Background(), localDial, SSHConnectConfig{
		Host:                "100.64.0.10",
		Port:                2222,
		Username:            "alice",
		AuthMethod:          "password",
		Password:            "pw123",
		ExpectedFingerprint: "SHA256:wrongfingerprint",
	})
	if err == nil || !strings.Contains(err.Error(), "mismatch") {
		t.Fatalf("expected mismatch error, got %v", err)
	}

	// 3. Private key auth + pinned fingerprint + banner URL + exec + ping.
	var gotCheckURL string
	conn, err := DialSSH(context.Background(), localDial, SSHConnectConfig{
		Host:                "100.64.0.10",
		Port:                2222,
		Username:            "alice",
		AuthMethod:          "privateKey",
		PrivateKeyPEM:       clientPEM,
		ExpectedFingerprint: srv.fingerprint,
		OnBanner: func(_ string, checkURL string) {
			gotCheckURL = checkURL
		},
	})
	if err != nil {
		t.Fatalf("DialSSH privateKey: %v", err)
	}
	defer conn.Close()

	if gotCheckURL != "https://login.tailscale.com/a/check999" {
		t.Fatalf("expected banner check URL, got %q", gotCheckURL)
	}
	if conn.HostKeyFingerprint != srv.fingerprint || conn.HostKeyType != srv.keyType {
		t.Fatalf("recorded host key mismatch: %s %s", conn.HostKeyType, conn.HostKeyFingerprint)
	}

	res, err := conn.Exec(context.Background(), "echo ok")
	if err != nil {
		t.Fatalf("Exec echo ok: %v", err)
	}
	if res.ExitCode != 0 || res.Stdout != "ok\n" || res.Stderr != "warn\n" {
		t.Fatalf("unexpected Exec result: %+v", res)
	}

	res, err = conn.Exec(context.Background(), "fail 7")
	if err != nil {
		t.Fatalf("Exec fail 7: %v", err)
	}
	if res.ExitCode != 7 || res.Stderr != "boom\n" {
		t.Fatalf("unexpected non-zero Exec result: %+v", res)
	}

	if err := conn.Ping(context.Background()); err != nil {
		t.Fatalf("Ping: %v", err)
	}
}

func TestDialSSH_TailscaleAuthRejectsNonTailnetIP(t *testing.T) {
	serverCfg := &ssh.ServerConfig{NoClientAuth: true}
	srv := startTestSSHServer(t, serverCfg, "")
	var dialer net.Dialer
	localDial := func(ctx context.Context, network, _ string) (net.Conn, error) {
		return dialer.DialContext(ctx, "tcp", srv.ln.Addr().String())
	}

	_, err := DialSSH(context.Background(), localDial, SSHConnectConfig{
		Host:       "127.0.0.1",
		Port:       22,
		Username:   "alice",
		AuthMethod: "tailscale",
	})
	if err == nil || !strings.Contains(err.Error(), "not a tailnet IP") {
		t.Fatalf("expected non-tailnet IP refusal, got %v", err)
	}
}

func TestDialSSH_WebSocketOverDirectTCPIP(t *testing.T) {
	upgrader := websocket.Upgrader{CheckOrigin: func(r *http.Request) bool { return true }}
	httpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := upgrader.Upgrade(w, r, nil)
		if err != nil {
			return
		}
		defer ws.Close()
		mt, data, err := ws.ReadMessage()
		if err != nil {
			return
		}
		_ = ws.WriteMessage(mt, append([]byte("ssh-ws:"), data...))
	}))
	defer httpSrv.Close()

	u, _ := url.Parse(httpSrv.URL)
	httpPort, _ := strconv.Atoi(u.Port())

	sshSrv := startTestSSHServer(t, &ssh.ServerConfig{NoClientAuth: true}, httpSrv.Listener.Addr().String())
	var dialer net.Dialer
	localDial := func(ctx context.Context, network, _ string) (net.Conn, error) {
		return dialer.DialContext(ctx, "tcp", sshSrv.ln.Addr().String())
	}

	conn, err := DialSSH(context.Background(), localDial, SSHConnectConfig{
		Host:                "127.0.0.1",
		Port:                2222,
		Username:            "alice",
		AuthMethod:          "password",
		Password:            "",
		ExpectedFingerprint: sshSrv.fingerprint,
	})
	if err != nil {
		t.Fatalf("DialSSH: %v", err)
	}
	defer conn.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	sess, err := NewPinnedLoopbackHTTPSession(ctx, conn.DialContext, httpPort, "")
	if err != nil {
		t.Fatalf("NewPinnedLoopbackHTTPSession: %v", err)
	}
	defer sess.Close()

	_, ws, err := sess.OpenWebSocket(ctx, "/api/remote.mux", nil, nil, nil)
	if err != nil {
		t.Fatalf("OpenWebSocket over SSH direct-tcpip: %v", err)
	}
	if err := ws.Send(websocket.TextMessage, []byte("hello")); err != nil {
		t.Fatalf("Send: %v", err)
	}
	_, msg, err := ws.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	if string(msg) != "ssh-ws:hello" {
		t.Fatalf("unexpected message: %q", string(msg))
	}
}
