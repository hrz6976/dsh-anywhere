// Test-only loopback SSH fixture. Never pass client input to a local shell.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/signal"
	"syscall"

	"golang.org/x/crypto/ssh"
)

const (
	testUser     = "alice"
	testPassword = "e2e-ssh-password"
)

func main() {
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

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	<-sigCh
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
					if exec.Command == "cd '/srv/demo project' && ls -A" {
						_, _ = io.WriteString(ch, "demo.txt\n")
						_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
						return
					}
					_, _ = io.WriteString(ch.Stderr(), "Unsupported fixture command")
					_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{1}))
					return
				}
			}()
		default:
			_ = newCh.Reject(ssh.UnknownChannelType, "only SSH sessions are supported")
		}
	}
}
