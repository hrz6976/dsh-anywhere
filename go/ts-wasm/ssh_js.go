//go:build js && wasm

package main

import (
	"context"
	"errors"
	"fmt"
	"syscall/js"
	"time"
)

// jsSSHConnect(cfg, callbacks?) -> Promise<{ connId, hostKeyType, hostKeyFingerprint }>
func (n *tsNode) jsSSHConnect(args []js.Value) js.Value {
	if len(args) < 1 {
		return makePromise(func() (any, error) { return nil, errors.New("sshConnect expects config object") })
	}
	jsCfg := args[0]
	var callbacks js.Value
	if len(args) >= 2 {
		callbacks = args[1]
	}

	cfg := SSHConnectConfig{
		Host:                jsStringProp(jsCfg, "host", ""),
		Port:                jsIntProp(jsCfg, "port", 22),
		Username:            jsStringProp(jsCfg, "username", ""),
		AuthMethod:          jsStringProp(jsCfg, "authMethod", "tailscale"),
		Password:            jsStringProp(jsCfg, "password", ""),
		PrivateKeyPEM:       jsStringProp(jsCfg, "privateKeyPem", ""),
		Passphrase:          jsStringProp(jsCfg, "passphrase", ""),
		ExpectedFingerprint: jsStringProp(jsCfg, "expectedFingerprint", ""),
		ConnectTimeout:      time.Duration(jsIntProp(jsCfg, "connectTimeoutMs", 20_000)) * time.Millisecond,
		CheckModeTimeout:    time.Duration(jsIntProp(jsCfg, "checkModeTimeoutMs", 300_000)) * time.Millisecond,
	}

	if !callbacks.IsUndefined() && !callbacks.IsNull() {
		if verifyFn := callbacks.Get("onVerifyHostKey"); verifyFn.Type() == js.TypeFunction {
			cfg.OnVerifyHostKey = func(info HostKeyInfo) (bool, error) {
				p := verifyFn.Invoke(map[string]any{
					"host":        info.Host,
					"port":        info.Port,
					"keyType":     info.KeyType,
					"fingerprint": info.Fingerprint,
				})
				if p.Type() == js.TypeBoolean {
					return p.Bool(), nil
				}
				val, err := awaitJSPromise(p)
				if err != nil {
					return false, err
				}
				return val.Truthy(), nil
			}
		}
		if bannerFn := callbacks.Get("onBanner"); bannerFn.Type() == js.TypeFunction {
			cfg.OnBanner = func(banner, checkURL string) {
				bannerFn.Invoke(banner, checkURL)
			}
		}
	}

	return makePromise(func() (any, error) {
		conn, err := DialSSH(context.Background(), n.dialer.UserDial, cfg)
		if err != nil {
			return nil, err
		}
		n.mu.Lock()
		if n.closed {
			n.mu.Unlock()
			_ = conn.Close()
			return nil, errors.New("tailscale node closed")
		}
		n.nextSSHID++
		id := n.nextSSHID
		n.sshConns[id] = conn
		n.mu.Unlock()

		return map[string]any{
			"connId":             id,
			"hostKeyType":        conn.HostKeyType,
			"hostKeyFingerprint": conn.HostKeyFingerprint,
		}, nil
	})
}

func (n *tsNode) getSSHConn(id int) (*SSHConn, error) {
	n.mu.Lock()
	c := n.sshConns[id]
	n.mu.Unlock()
	if c == nil {
		return nil, fmt.Errorf("unknown ssh connection %d", id)
	}
	return c, nil
}

// jsSSHExec(connId, command, timeoutMs?) -> Promise<{ stdout, stderr, exitCode }>
func (n *tsNode) jsSSHExec(args []js.Value) js.Value {
	if len(args) < 2 {
		return makePromise(func() (any, error) { return nil, errors.New("sshExec expects (connId, command, timeoutMs?)") })
	}
	connID := args[0].Int()
	command := args[1].String()
	timeoutMs := 60_000
	if len(args) >= 3 && args[2].Type() == js.TypeNumber && args[2].Int() > 0 {
		timeoutMs = args[2].Int()
	}

	return makePromise(func() (any, error) {
		conn, err := n.getSSHConn(connID)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMs)*time.Millisecond)
		defer cancel()
		res, err := conn.Exec(ctx, command)
		if err != nil {
			return nil, err
		}
		return map[string]any{
			"stdout":   res.Stdout,
			"stderr":   res.Stderr,
			"exitCode": res.ExitCode,
		}, nil
	})
}

// jsSSHPing(connId, timeoutMs?) -> Promise<boolean>
func (n *tsNode) jsSSHPing(args []js.Value) js.Value {
	if len(args) < 1 {
		return makePromise(func() (any, error) { return nil, errors.New("sshPing expects (connId, timeoutMs?)") })
	}
	connID := args[0].Int()
	timeoutMs := 10_000
	if len(args) >= 2 && args[1].Type() == js.TypeNumber && args[1].Int() > 0 {
		timeoutMs = args[1].Int()
	}
	return makePromise(func() (any, error) {
		conn, err := n.getSSHConn(connID)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeoutMs)*time.Millisecond)
		defer cancel()
		if err := conn.Ping(ctx); err != nil {
			return nil, err
		}
		return true, nil
	})
}

// jsSSHOpenHTTPSession(connId, remotePort, token) -> Promise<{ sessionId }>
func (n *tsNode) jsSSHOpenHTTPSession(args []js.Value) js.Value {
	if len(args) < 2 {
		return makePromise(func() (any, error) {
			return nil, errors.New("sshOpenHttpSession expects (connId, remotePort, token?)")
		})
	}
	connID := args[0].Int()
	remotePort := args[1].Int()
	token := ""
	if len(args) >= 3 && args[2].Type() == js.TypeString {
		token = args[2].String()
	}

	return makePromise(func() (any, error) {
		conn, err := n.getSSHConn(connID)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		sess, err := NewPinnedLoopbackHTTPSession(ctx, conn.DialContext, remotePort, token)
		if err != nil {
			return nil, err
		}
		conn.TrackSession(sess)

		n.mu.Lock()
		if n.closed {
			n.mu.Unlock()
			sess.Close()
			return nil, errors.New("tailscale node closed")
		}
		n.nextHTTPID++
		id := n.nextHTTPID
		n.httpSessions[id] = sess
		n.mu.Unlock()

		return map[string]any{"sessionId": id}, nil
	})
}

// jsSSHClose(connId) -> void
func (n *tsNode) jsSSHClose(args []js.Value) any {
	if len(args) < 1 {
		return nil
	}
	connID := args[0].Int()
	n.mu.Lock()
	conn := n.sshConns[connID]
	delete(n.sshConns, connID)
	n.mu.Unlock()
	if conn != nil {
		go func() {
			_ = conn.Close()
		}()
	}
	return nil
}
