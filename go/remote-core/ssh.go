package remotecore

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"
)

var (
	tsCGNAT = netip.MustParsePrefix("100.64.0.0/10")
	tsULA   = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
)

// IsTailscaleIP reports whether ip falls within Tailscale's CGNAT (100.64.0.0/10)
// or Tailscale IPv6 ULA (fd7a:115c:a1e0::/48) range.
func IsTailscaleIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	return tsCGNAT.Contains(ip) || tsULA.Contains(ip)
}

// HostKeyInfo describes a remote SSH server's host key for TOFU verification or audit.
type HostKeyInfo struct {
	Host        string `json:"host"`
	Port        int    `json:"port"`
	KeyType     string `json:"keyType"`
	Fingerprint string `json:"fingerprint"`
}

// SSHConnectConfig configures DialSSH.
type SSHConnectConfig struct {
	Host                string
	Port                int
	Username            string
	AuthMethod          string // "tailscale", "password", "privateKey"
	Password            string
	PrivateKeyPEM       string
	Passphrase          string
	ExpectedFingerprint string
	ConnectTimeout      time.Duration
	CheckModeTimeout    time.Duration
	// IsTailscaleRemote overrides the check guarding AuthMethod == "tailscale".
	// When nil, Tailscale SSH requires port == 22 and IsTailscaleIP(remote).
	IsTailscaleRemote func(remote net.Addr, port int) bool
	OnVerifyHostKey   func(info HostKeyInfo) (bool, error)
	OnBanner          func(banner string, checkURL string)
}

// ExecResult holds stdout, stderr, and exit code from a non-interactive SSH exec.
type ExecResult struct {
	Stdout   string `json:"stdout"`
	Stderr   string `json:"stderr"`
	ExitCode int    `json:"exitCode"`
}

// SSHConn wraps an authenticated ssh.Client and any bound loopback HTTPSessions.
type SSHConn struct {
	Client             *ssh.Client
	HostKeyType        string
	HostKeyFingerprint string

	mu       sync.Mutex
	closed   bool
	sessions []*HTTPSession
}

var checkURLPattern = regexp.MustCompile(`https://[^\s"'<>]+`)

// ExtractCheckModeURL extracts the first https:// URL from a Tailscale SSH check-mode banner.
func ExtractCheckModeURL(banner string) string {
	m := checkURLPattern.FindString(banner)
	return strings.TrimRight(m, ".,;)")
}

// DialSSH opens an SSH connection over dial.
func DialSSH(ctx context.Context, dial DialFunc, cfg SSHConnectConfig) (*SSHConn, error) {
	if strings.TrimSpace(cfg.Host) == "" {
		return nil, errors.New("ssh host is required")
	}
	port := cfg.Port
	if port == 0 {
		port = 22
	}
	if port < 1 || port > 65535 {
		return nil, fmt.Errorf("invalid ssh port %d", port)
	}
	if strings.TrimSpace(cfg.Username) == "" {
		return nil, errors.New("ssh username is required")
	}

	connectTimeout := cfg.ConnectTimeout
	if connectTimeout <= 0 {
		connectTimeout = 20 * time.Second
	}
	checkModeTimeout := cfg.CheckModeTimeout
	if checkModeTimeout <= 0 {
		checkModeTimeout = 5 * time.Minute
	}

	authMethods, err := buildSSHAuthMethods(cfg)
	if err != nil {
		return nil, err
	}

	addr := net.JoinHostPort(cfg.Host, strconv.Itoa(port))
	dialCtx, dialCancel := context.WithTimeout(ctx, connectTimeout)
	defer dialCancel()

	rawConn, err := dial(dialCtx, "tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("ssh tcp dial %s: %w", addr, err)
	}

	// Set initial handshake deadline; extended automatically if Tailscale SSH
	// check-mode delivers an auth banner URL requiring interactive approval.
	_ = rawConn.SetDeadline(time.Now().Add(connectTimeout))

	checkTailscaleRemote := cfg.IsTailscaleRemote
	if checkTailscaleRemote == nil {
		checkTailscaleRemote = defaultIsTailscaleSSHRemote
	}

	var recordedKeyType, recordedFingerprint string
	hostKeyCallback := func(_ string, remote net.Addr, key ssh.PublicKey) error {
		keyType := key.Type()
		fp := ssh.FingerprintSHA256(key)
		recordedKeyType = keyType
		recordedFingerprint = fp

		if cfg.AuthMethod == "tailscale" {
			if !checkTailscaleRemote(remote, port) {
				return fmt.Errorf("tailscale ssh auth refused: remote %v (port %d) is not a tailnet IP on port 22", remote, port)
			}
			// Peer is WireGuard-authenticated on the tailnet; still record key for audit.
			return nil
		}

		if cfg.ExpectedFingerprint != "" {
			if fp != cfg.ExpectedFingerprint {
				return fmt.Errorf("ssh host key mismatch: expected %s, got %s (%s)", cfg.ExpectedFingerprint, fp, keyType)
			}
			return nil
		}

		if cfg.OnVerifyHostKey == nil {
			return fmt.Errorf("ssh host key %s (%s) requires verification", fp, keyType)
		}
		// Pause socket deadline while waiting for user TOFU confirmation.
		_ = rawConn.SetDeadline(time.Time{})
		ok, verifyErr := cfg.OnVerifyHostKey(HostKeyInfo{
			Host:        cfg.Host,
			Port:        port,
			KeyType:     keyType,
			Fingerprint: fp,
		})
		_ = rawConn.SetDeadline(time.Now().Add(connectTimeout))
		if verifyErr != nil {
			return verifyErr
		}
		if !ok {
			return errors.New("ssh host key rejected by user")
		}
		return nil
	}

	sshCfg := &ssh.ClientConfig{
		User:            cfg.Username,
		Auth:            authMethods,
		HostKeyCallback: hostKeyCallback,
		BannerCallback: func(message string) error {
			checkURL := ExtractCheckModeURL(message)
			if checkURL != "" {
				// Extend handshake deadline so the user can approve Tailscale SSH check mode.
				_ = rawConn.SetDeadline(time.Now().Add(checkModeTimeout))
			}
			if cfg.OnBanner != nil {
				cfg.OnBanner(message, checkURL)
			}
			return nil
		},
	}

	// Abort rawConn if caller's ctx cancels during handshake.
	stopCancel := context.AfterFunc(ctx, func() {
		_ = rawConn.Close()
	})
	cconn, chans, reqs, err := ssh.NewClientConn(rawConn, addr, sshCfg)
	stopCancel()
	if err != nil {
		_ = rawConn.Close()
		return nil, fmt.Errorf("ssh handshake %s: %w", addr, err)
	}
	// Clear handshake deadline once authenticated.
	_ = rawConn.SetDeadline(time.Time{})

	client := ssh.NewClient(cconn, chans, reqs)
	return &SSHConn{
		Client:             client,
		HostKeyType:        recordedKeyType,
		HostKeyFingerprint: recordedFingerprint,
	}, nil
}

func buildSSHAuthMethods(cfg SSHConnectConfig) ([]ssh.AuthMethod, error) {
	switch cfg.AuthMethod {
	case "tailscale", "":
		// Tailscale SSH uses "none" auth enforced by WireGuard identity + tailnet ACLs.
		return nil, nil
	case "password":
		pw := cfg.Password
		return []ssh.AuthMethod{
			ssh.Password(pw),
			ssh.KeyboardInteractive(func(_, _ string, questions []string, _ []bool) ([]string, error) {
				answers := make([]string, len(questions))
				for i := range questions {
					answers[i] = pw
				}
				return answers, nil
			}),
		}, nil
	case "privateKey":
		if strings.TrimSpace(cfg.PrivateKeyPEM) == "" {
			return nil, errors.New("private key PEM is required")
		}
		var (
			signer ssh.Signer
			err    error
		)
		if cfg.Passphrase != "" {
			signer, err = ssh.ParsePrivateKeyWithPassphrase([]byte(cfg.PrivateKeyPEM), []byte(cfg.Passphrase))
		} else {
			signer, err = ssh.ParsePrivateKey([]byte(cfg.PrivateKeyPEM))
		}
		if err != nil {
			return nil, fmt.Errorf("parse private key: %w", err)
		}
		return []ssh.AuthMethod{ssh.PublicKeys(signer)}, nil
	default:
		return nil, fmt.Errorf("unsupported ssh auth method %q", cfg.AuthMethod)
	}
}

func defaultIsTailscaleSSHRemote(remote net.Addr, port int) bool {
	if port != 22 || remote == nil {
		return false
	}
	host, _, err := net.SplitHostPort(remote.String())
	if err != nil {
		return false
	}
	ip, err := netip.ParseAddr(host)
	if err != nil {
		return false
	}
	return IsTailscaleIP(ip)
}

// Exec runs a non-interactive command over a new SSH session and collects stdout, stderr, and exit code.
func (c *SSHConn) Exec(ctx context.Context, command string) (*ExecResult, error) {
	sess, err := c.Client.NewSession()
	if err != nil {
		return nil, fmt.Errorf("ssh new session: %w", err)
	}
	defer sess.Close()

	var stdout, stderr bytes.Buffer
	sess.Stdout = &stdout
	sess.Stderr = &stderr

	stopCancel := context.AfterFunc(ctx, func() {
		_ = sess.Signal(ssh.SIGKILL)
		_ = sess.Close()
	})
	defer stopCancel()

	err = sess.Run(command)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		var exitErr *ssh.ExitError
		if errors.As(err, &exitErr) {
			return &ExecResult{
				Stdout:   stdout.String(),
				Stderr:   stderr.String(),
				ExitCode: exitErr.ExitStatus(),
			}, nil
		}
		return nil, fmt.Errorf("ssh exec: %w", err)
	}
	return &ExecResult{
		Stdout:   stdout.String(),
		Stderr:   stderr.String(),
		ExitCode: 0,
	}, nil
}

// Ping sends an OpenSSH keepalive global request bounded by ctx.
func (c *SSHConn) Ping(ctx context.Context) error {
	done := make(chan error, 1)
	go func() {
		_, _, err := c.Client.SendRequest("keepalive@openssh.com", true, nil)
		done <- err
	}()
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		return ctx.Err()
	}
}

// sshChanConn wraps an SSH direct-tcpip net.Conn so Set*Deadline calls succeed.
// golang.org/x/crypto/ssh's tcpChanConn returns "ssh: tcpChan: deadline not supported",
// which causes gorilla/websocket's Dialer.DialContext (which always sets and clears a
// handshake deadline) to abort before sending the HTTP upgrade request.
type sshChanConn struct {
	net.Conn
}

func (sshChanConn) SetDeadline(time.Time) error      { return nil }
func (sshChanConn) SetReadDeadline(time.Time) error  { return nil }
func (sshChanConn) SetWriteDeadline(time.Time) error { return nil }

// DialContext opens a direct-tcpip channel through the SSH connection.
func (c *SSHConn) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	type dialRes struct {
		conn net.Conn
		err  error
	}
	ch := make(chan dialRes, 1)
	go func() {
		conn, err := c.Client.Dial(network, addr)
		if conn != nil {
			conn = sshChanConn{conn}
		}
		ch <- dialRes{conn, err}
	}()
	select {
	case res := <-ch:
		return res.conn, res.err
	case <-ctx.Done():
		go func() {
			if res := <-ch; res.conn != nil {
				_ = res.conn.Close()
			}
		}()
		return nil, ctx.Err()
	}
}

// TrackSession registers a loopback HTTPSession so Close() tears it down with the SSH link.
func (c *SSHConn) TrackSession(s *HTTPSession) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		s.Close()
		return
	}
	c.sessions = append(c.sessions, s)
}

// Close closes all bound HTTP/WebSocket sessions and the underlying SSH client.
func (c *SSHConn) Close() error {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	sessions := c.sessions
	c.sessions = nil
	c.mu.Unlock()

	for _, s := range sessions {
		s.Close()
	}
	return c.Client.Close()
}
