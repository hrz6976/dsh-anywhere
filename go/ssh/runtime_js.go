//go:build js && wasm

package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"sync"
	"syscall/js"
	"time"

	remotecore "dsh-browser/remote-core"
)

type sshRuntime struct {
	dial remotecore.DialFunc

	mu        sync.Mutex
	closed    bool
	sshConns  map[int]*remotecore.SSHConn
	nextSSHID int
	funcs     funcPool
}

func createSSHRuntime(bridge js.Value) *sshRuntime {
	return &sshRuntime{
		dial:     makeJSDialer(bridge),
		sshConns: make(map[int]*remotecore.SSHConn),
	}
}

func (r *sshRuntime) jsObject() map[string]any {
	return map[string]any{
		"sshConnect": r.funcs.add(func(_ js.Value, args []js.Value) any {
			return r.jsSSHConnect(args)
		}),
		"sshExec": r.funcs.add(func(_ js.Value, args []js.Value) any {
			return r.jsSSHExec(args)
		}),
		"sshPing": r.funcs.add(func(_ js.Value, args []js.Value) any {
			return r.jsSSHPing(args)
		}),
		"terminal": r.funcs.add(func(_ js.Value, args []js.Value) any {
			return r.terminal(args)
		}),
		"sshClose": r.funcs.add(func(_ js.Value, args []js.Value) any {
			return r.jsSSHClose(args)
		}),
		"close": r.funcs.add(func(_ js.Value, _ []js.Value) any {
			r.close()
			return nil
		}),
	}
}

func (r *sshRuntime) getSSHConn(id int) (*remotecore.SSHConn, error) {
	r.mu.Lock()
	c := r.sshConns[id]
	r.mu.Unlock()
	if c == nil {
		return nil, fmt.Errorf("unknown ssh connection %d", id)
	}
	return c, nil
}

func (r *sshRuntime) jsSSHConnect(args []js.Value) js.Value {
	if len(args) < 1 {
		return makePromise(func() (any, error) { return nil, errors.New("sshConnect expects config object") })
	}
	jsCfg := args[0]
	var callbacks js.Value
	if len(args) >= 2 {
		callbacks = args[1]
	}

	allowTailscaleAuth := jsBoolProp(jsCfg, "allowTailscaleAuth", false)

	cfg := remotecore.SSHConnectConfig{
		Host:                jsStringProp(jsCfg, "host", ""),
		Port:                jsIntProp(jsCfg, "port", 22),
		Username:            jsStringProp(jsCfg, "username", ""),
		AuthMethod:          jsStringProp(jsCfg, "authMethod", "password"),
		Password:            jsStringProp(jsCfg, "password", ""),
		PrivateKeyPEM:       jsStringProp(jsCfg, "privateKeyPem", ""),
		Passphrase:          jsStringProp(jsCfg, "passphrase", ""),
		ExpectedFingerprint: jsStringProp(jsCfg, "expectedFingerprint", ""),
		ConnectTimeout:      time.Duration(jsIntProp(jsCfg, "connectTimeoutMs", 20_000)) * time.Millisecond,
		CheckModeTimeout:    time.Duration(jsIntProp(jsCfg, "checkModeTimeoutMs", 300_000)) * time.Millisecond,
		IsTailscaleRemote: func(remote net.Addr, port int) bool {
			if !allowTailscaleAuth || port != 22 || remote == nil {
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
			return remotecore.IsTailscaleIP(ip)
		},
	}

	if !callbacks.IsUndefined() && !callbacks.IsNull() {
		if verifyFn := callbacks.Get("onVerifyHostKey"); verifyFn.Type() == js.TypeFunction {
			cfg.OnVerifyHostKey = func(info remotecore.HostKeyInfo) (bool, error) {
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
		conn, err := remotecore.DialSSH(context.Background(), r.dial, cfg)
		if err != nil {
			return nil, err
		}
		r.mu.Lock()
		if r.closed {
			r.mu.Unlock()
			_ = conn.Close()
			return nil, errors.New("ssh runtime closed")
		}
		r.nextSSHID++
		id := r.nextSSHID
		r.sshConns[id] = conn
		r.mu.Unlock()

		return map[string]any{
			"connId":             id,
			"hostKeyType":        conn.HostKeyType,
			"hostKeyFingerprint": conn.HostKeyFingerprint,
		}, nil
	})
}

func (r *sshRuntime) jsSSHExec(args []js.Value) js.Value {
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
		conn, err := r.getSSHConn(connID)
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

func (r *sshRuntime) jsSSHPing(args []js.Value) js.Value {
	if len(args) < 1 {
		return makePromise(func() (any, error) { return nil, errors.New("sshPing expects (connId, timeoutMs?)") })
	}
	connID := args[0].Int()
	timeoutMs := 10_000
	if len(args) >= 2 && args[1].Type() == js.TypeNumber && args[1].Int() > 0 {
		timeoutMs = args[1].Int()
	}
	return makePromise(func() (any, error) {
		conn, err := r.getSSHConn(connID)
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

func (r *sshRuntime) jsSSHClose(args []js.Value) any {
	if len(args) < 1 {
		return nil
	}
	connID := args[0].Int()
	r.mu.Lock()
	conn := r.sshConns[connID]
	delete(r.sshConns, connID)
	r.mu.Unlock()
	if conn != nil {
		go func() {
			_ = conn.Close()
		}()
	}
	return nil
}

func (r *sshRuntime) close() {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.closed = true
	conns := make([]*remotecore.SSHConn, 0, len(r.sshConns))
	for _, c := range r.sshConns {
		conns = append(conns, c)
	}
	clear(r.sshConns)
	r.mu.Unlock()

	for _, c := range conns {
		_ = c.Close()
	}
	r.funcs.releaseAll()
}

type terminalOutput struct{ callback js.Value }

func (out terminalOutput) Write(data []byte) (int, error) {
	out.callback.Invoke(bytesToJS(data))
	return len(data), nil
}

func (r *sshRuntime) terminal(args []js.Value) js.Value {
	return makePromise(func() (any, error) {
		conn, err := r.getSSHConn(args[0].Int())
		if err != nil {
			return nil, err
		}
		pty, stdin, err := conn.Terminal(args[1].String(), args[2].Int(), args[3].Int(), terminalOutput{args[4]})
		if err != nil {
			return nil, err
		}
		go func() {
			err := pty.Wait()
			_ = pty.Close()
			message := ""
			if err != nil {
				message = err.Error()
			}
			args[5].Invoke(message)
		}()
		return map[string]any{
			"write": r.funcs.add(func(_ js.Value, values []js.Value) any {
				data := bytesFromJS(values[0])
				return makePromise(func() (any, error) { _, err := stdin.Write(data); return nil, err })
			}),
			"resize": r.funcs.add(func(_ js.Value, values []js.Value) any {
				go pty.WindowChange(values[1].Int(), values[0].Int())
				return nil
			}),
		}, nil
	})
}
