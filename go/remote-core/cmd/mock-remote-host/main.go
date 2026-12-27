// Test-only loopback SSH fixture. Never pass client input to a local shell.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/crypto/ssh"
)

const (
	testUser     = "alice"
	testPassword = "e2e-ssh-password"
)

var demo string

func main() {
	dir, err := os.MkdirTemp("", "dsh-ssh-*")
	if err != nil {
		panic(err)
	}
	defer os.RemoveAll(dir)
	demo = filepath.Join(dir, "demo.txt")
	if err = os.WriteFile(demo, []byte("original\n"), 0600); err != nil {
		panic(err)
	}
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
			go handleSSH(raw, sshCfg)
		}
	}()

	info := map[string]any{
		"sshPort":     sshPort,
		"fingerprint": ssh.FingerprintSHA256(hostSigner.PublicKey()),
		"keyType":     hostSigner.PublicKey().Type(),
	}
	enc, _ := json.Marshal(info)
	fmt.Println(string(enc))

	// go run launches a separate child. EOF also closes it if the runner exits.
	_, _ = io.Copy(io.Discard, os.Stdin)
}

func handleSSH(raw net.Conn, cfg *ssh.ServerConfig) {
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
					if req.Type == "pty-req" {
						_ = req.Reply(true, nil)
						continue
					}
					if req.Type != "exec" {
						if req.WantReply {
							_ = req.Reply(false, nil)
						}
						continue
					}
					_ = req.Reply(true, nil)
					var exec struct{ Command string }
					_ = ssh.Unmarshal(req.Payload, &exec)
					script, ok := strings.CutPrefix(exec.Command, "exec /bin/sh -c '")
					if !ok || !strings.HasSuffix(script, "'") {
						return
					}
					exec.Command = strings.NewReplacer("'\\''", "'", "'\\\\'", "\\").Replace(strings.TrimSuffix(script, "'"))
					const cwd = "cd '/srv/demo project' || exit 1\n"
					// Recognize the sandbox envelope, but never evaluate the submitted shell text.
					mode := "danger-full-access"
					if wrapped, ok := strings.CutPrefix(exec.Command, cwd+"set -- /bin/sh -c '"); ok {
						body, profile, _ := strings.Cut(wrapped, "'\n")
						if !strings.Contains(profile, "exec bwrap --ro-bind / /") {
							return
						}
						mode = "read-only"
						if strings.Contains(profile, `--bind "$PWD" "$PWD"`) {
							mode = "workspace-write"
						}
						exec.Command = cwd + strings.ReplaceAll(body, `'\''`, "'")
					}
					const root = cwd + "f='.'\n"
					const src = cwd + "f='./src'\n"
					const file = cwd + "f='./demo.txt'\n"
					const nested = cwd + `[ ! -L './src' ] && cd './src' || exit 1
f='./a'\''b.txt'
`
					const guard = `[ ! -L "$f" ] || exit 1
`
					const list = guard + `cd "$f" || exit 1
for f in * .[!.]* ..?*; do [ -L "$f" ] && continue; if [ -d "$f" ]; then printf "%s/\0" "$f"; elif [ -f "$f" ]; then printf "%s\0" "$f"; fi; done; :`
					const stat = guard + `if [ -d "$f" ]; then echo directory
elif [ -f "$f" ]; then stat -c '%s:%Y:%i' "$f" 2>/dev/null || stat -f '%z:%m:%i' "$f"
fi`
					const read = guard + `[ -f "$f" ] && [ -r "$f" ] || exit 1
tail -c +1 < "$f" | head -c 524288 | base64`
					switch exec.Command {
					case root + list:
						_, _ = io.WriteString(ch, "demo.txt\x00src/\x00")
					case src + list:
						_, _ = io.WriteString(ch, "a'b.txt\x00")
					case root + stat, src + stat:
						_, _ = io.WriteString(ch, "directory\n")
					case nested + stat:
						_, _ = io.WriteString(ch, "13:1:2\n")
					case file + stat:
						info, err := os.Stat(demo)
						if err != nil {
							return
						}
						_, _ = fmt.Fprintf(ch, "%d:1:1\n", info.Size())
					case nested + read:
						_, _ = io.WriteString(ch, base64.StdEncoding.EncodeToString([]byte("remote source")))
					case file + read:
						content, err := os.ReadFile(demo)
						if err != nil {
							return
						}
						_, _ = io.WriteString(ch, base64.StdEncoding.EncodeToString(content))
					case cwd + `exec "${SHELL:-/bin/sh}" -i`:
						go ssh.DiscardRequests(chReqs)
						_, _ = io.WriteString(ch, "PTY-ready\r\n")
						_, _ = io.Copy(ch, ch)
					case cwd + "wait-for-close":
						// A non-interactive client closes stdin immediately. Wait for the
						// SSH channel itself to close instead of returning an exit status.
						continue
					case cwd + `for f in * .[!.]* ..?*; do [ -d "$f" ] && [ ! -L "$f" ] && printf "%s\0" "$f"; done; :`:
						_, _ = io.WriteString(ch, "src\x00")
					case "cd '/srv/demo project/src' || exit 1\npwd -P":
						_, _ = io.WriteString(ch, "/srv/demo project/src\n")
					case cwd + "pwd -P":
						_, _ = io.WriteString(ch, "/srv/demo project\n")
					case cwd + "ls -A":
						_, _ = io.WriteString(ch, "demo.txt\n")
					case cwd + "echo alive; date":
						_, _ = io.WriteString(ch, "alive\n"+mode+"\n")
					case cwd + "echo denied > ../outside.txt", cwd + "printf '%s' 'changed' > 'demo.txt'":
						if mode == "read-only" || (mode == "workspace-write" && strings.Contains(exec.Command, "../outside.txt")) {
							_, _ = io.WriteString(ch.Stderr(), "Read-only file system")
							_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{1}))
							return
						}
						if err := os.WriteFile(demo, []byte("changed\n"), 0600); err != nil {
							return
						}
					case cwd + "sed -n '1,2000p' < 'demo.txt'", cwd + "cat demo.txt":
						content, err := os.ReadFile(demo)
						if err != nil {
							return
						}
						_, _ = ch.Write(content)
					case cwd + "git --no-pager diff --no-ext-diff HEAD -- .":
						content, err := os.ReadFile(demo)
						if err != nil {
							return
						}
						if string(content) != "original\n" {
							_, _ = io.WriteString(ch, "-original\n+"+string(content))
						}
					default:
						_, _ = io.WriteString(ch.Stderr(), "Unsupported fixture command")
						_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{1}))
						return
					}
					_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
					return
				}
			}()
		default:
			_ = newCh.Reject(ssh.UnknownChannelType, "only SSH sessions are supported")
		}
	}
}
