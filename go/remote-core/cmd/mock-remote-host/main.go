// Mock remote SSH + loopback `dsh web` server for Playwright E2E tests.
// Prints a single JSON object `{sshPort, httpPort, fingerprint, keyType}` to stdout.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"

	"github.com/gorilla/websocket"
	"golang.org/x/crypto/ssh"
)

const (
	testUser        = "alice"
	testPassword    = "e2e-ssh-password"
	testLaunchToken = "e2e-launch-token"
	testCookieName  = "dsh-auth-e2e"
	testCookieValue = "v1.e2e-ok"
)

func main() {
	httpLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	defer httpLn.Close()
	httpPort := httpLn.Addr().(*net.TCPAddr).Port
	expectedHost := net.JoinHostPort("127.0.0.1", strconv.Itoa(httpPort))

	upgrader := websocket.Upgrader{
		CheckOrigin: func(r *http.Request) bool { return true },
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.Host != expectedHost {
			http.Error(w, "bad host: "+r.Host, http.StatusForbidden)
			return
		}
		if r.Header.Get("Origin") != "" || r.Header.Get("Sec-Fetch-Site") != "" {
			http.Error(w, "forbidden browser header", http.StatusForbidden)
			return
		}
		if r.URL.Path == "/" && r.URL.Query().Get("token") == testLaunchToken {
			http.SetCookie(w, &http.Cookie{
				Name:     testCookieName,
				Value:    testCookieValue,
				Path:     "/",
				HttpOnly: true,
			})
			w.Header().Set("Location", "./")
			w.WriteHeader(http.StatusSeeOther)
			return
		}
		c, err := r.Cookie(testCookieName)
		if err != nil || c.Value != testCookieValue {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}

		switch r.URL.Path {
		case "/":
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			_, _ = io.WriteString(w, `<!doctype html><html><head>
<style id="remote-e2e-style">.remote-e2e-marker { color: green; }</style>
<script>
window.__REMOTE_INLINE_MARKER__ = 'ok';
window.__DSH_BOOT__ = { mode: 'remote-e2e' };
window.__ModuleLoader__ = {
  loaded: [],
  load(entry) { this.loaded.push(entry && entry.id ? entry.id : 'unknown'); },
  create() {
    return {
      entries: {
        async start() {}
      }
    };
  }
};
</script>
<script src="plugins/mock-remote-plugin.js"></script>
</head><body></body></html>`)
		case "/plugins/mock-remote-plugin.js":
			w.Header().Set("Content-Type", "text/javascript; charset=utf-8")
			_, _ = io.WriteString(w, "window.__REMOTE_PLUGIN_SCRIPT_RAN__ = true;\n")
		case "/api/echo":
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Header().Set("X-Remote-Echo", "1")
			_, _ = w.Write(body)
		case "/api/remote.mux":
			ws, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer ws.Close()
			for {
				mt, data, err := ws.ReadMessage()
				if err != nil {
					return
				}
				if err := ws.WriteMessage(mt, append([]byte("mux:"), data...)); err != nil {
					return
				}
			}
		default:
			http.NotFound(w, r)
		}
	})

	httpSrv := &http.Server{Handler: mux}
	go func() { _ = httpSrv.Serve(httpLn) }()
	defer httpSrv.Close()

	_, hostPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	hostSigner, err := ssh.NewSignerFromKey(hostPriv)
	if err != nil {
		panic(err)
	}
	sshCfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			if c.User() == testUser && string(pass) == testPassword {
				return nil, nil
			}
			return nil, fmt.Errorf("invalid credentials")
		},
	}
	sshCfg.AddHostKey(hostSigner)

	sshLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		panic(err)
	}
	defer sshLn.Close()
	sshPort := sshLn.Addr().(*net.TCPAddr).Port

	go func() {
		for {
			raw, err := sshLn.Accept()
			if err != nil {
				return
			}
			go handleSSH(raw, sshCfg, expectedHost)
		}
	}()

	info := map[string]any{
		"sshPort":     sshPort,
		"httpPort":    httpPort,
		"fingerprint": ssh.FingerprintSHA256(hostSigner.PublicKey()),
		"keyType":     hostSigner.PublicKey().Type(),
	}
	enc, _ := json.Marshal(info)
	fmt.Println(string(enc))

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh
}

func handleSSH(raw net.Conn, cfg *ssh.ServerConfig, httpAddr string) {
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
					_ = req.Reply(true, nil)
					var exec struct{ Command string }
					if ssh.Unmarshal(req.Payload, &exec) == nil && exec.Command == "cd '/srv/demo project' && pwd -P" {
						_, _ = io.WriteString(ch, "/srv/demo project\n")
						_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
						return
					}
					// Answer RemoteDshBootstrap probe with a reusable managed instance pointing at our loopback server.
					_, _ = fmt.Fprintf(ch,
						"DSHAPP home /home/alice\nDSHAPP alive 4242\nDSHAPP samecmd\nDSHAPP url dsh web: http://%s/?token=%s\n",
						httpAddr, testLaunchToken,
					)
					_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
					return
				}
			}()
		case "direct-tcpip":
			var payload struct {
				DestAddr string
				DestPort uint32
				OrigAddr string
				OrigPort uint32
			}
			if err := ssh.Unmarshal(newCh.ExtraData(), &payload); err != nil {
				_ = newCh.Reject(ssh.Prohibited, "bad payload")
				continue
			}
			target := net.JoinHostPort(payload.DestAddr, strconv.Itoa(int(payload.DestPort)))
			if target != httpAddr {
				_ = newCh.Reject(ssh.Prohibited, "only pinned loopback allowed")
				continue
			}
			ch, _, err := newCh.Accept()
			if err != nil {
				continue
			}
			go func() {
				defer ch.Close()
				dst, err := net.Dial("tcp", target)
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
