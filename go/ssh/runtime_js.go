//go:build js && wasm

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/netip"
	"sync"
	"syscall/js"
	"time"

	"github.com/gorilla/websocket"

	remotecore "dsh-browser/remote-core"
)

type sshRuntime struct {
	dial remotecore.DialFunc

	mu           sync.Mutex
	closed       bool
	sshConns     map[int]*remotecore.SSHConn
	nextSSHID    int
	httpSessions map[int]*remotecore.HTTPSession
	nextHTTPID   int
	funcs        funcPool
}

func createSSHRuntime(bridge js.Value) *sshRuntime {
	return &sshRuntime{
		dial:         makeJSDialer(bridge),
		sshConns:     make(map[int]*remotecore.SSHConn),
		httpSessions: make(map[int]*remotecore.HTTPSession),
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
		"sshOpenHttpSession": r.funcs.add(func(_ js.Value, args []js.Value) any {
			return r.jsSSHOpenHTTPSession(args)
		}),
		"sshClose": r.funcs.add(func(_ js.Value, args []js.Value) any {
			return r.jsSSHClose(args)
		}),
		"fetch": r.funcs.add(func(_ js.Value, args []js.Value) any {
			return r.jsFetch(args)
		}),
		"openWebSocket": r.funcs.add(func(_ js.Value, args []js.Value) any {
			return r.jsOpenWebSocket(args)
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

func (r *sshRuntime) getHTTPSession(id int) (*remotecore.HTTPSession, error) {
	r.mu.Lock()
	s := r.httpSessions[id]
	r.mu.Unlock()
	if s == nil {
		return nil, fmt.Errorf("unknown http session %d", id)
	}
	return s, nil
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

func (r *sshRuntime) jsSSHOpenHTTPSession(args []js.Value) js.Value {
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
		conn, err := r.getSSHConn(connID)
		if err != nil {
			return nil, err
		}
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		sess, err := remotecore.NewPinnedLoopbackHTTPSession(ctx, conn.DialContext, remotePort, token)
		if err != nil {
			return nil, err
		}
		conn.TrackSession(sess)

		r.mu.Lock()
		if r.closed {
			r.mu.Unlock()
			sess.Close()
			return nil, errors.New("ssh runtime closed")
		}
		r.nextHTTPID++
		id := r.nextHTTPID
		r.httpSessions[id] = sess
		r.mu.Unlock()

		return map[string]any{"sessionId": id}, nil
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

func (r *sshRuntime) jsFetch(args []js.Value) any {
	if len(args) != 3 {
		return jsError(errors.New("fetch expects (sessionId, req, callbacks)"))
	}
	sessionID := args[0].Int()
	reqObj := args[1]
	callbacks := args[2]

	method := jsStringProp(reqObj, "method", "GET")
	rawURL := jsStringProp(reqObj, "url", "")
	redirect := jsStringProp(reqObj, "redirect", "follow")
	headers := parseJSHeaders(reqObj.Get("headers"))
	bodyBytes := bytesFromJS(reqObj.Get("body"))

	ctx, cancel := context.WithCancel(context.Background())

	var once sync.Once
	var abortFn js.Func
	cleanup := func() {
		once.Do(func() {
			cancel()
			abortFn.Release()
		})
	}
	abortFn = js.FuncOf(func(_ js.Value, _ []js.Value) any {
		cancel()
		return nil
	})

	go func() {
		defer cleanup()
		session, err := r.getHTTPSession(sessionID)
		if err != nil {
			invokeError(callbacks, err)
			return
		}

		var bodyReader io.Reader
		if len(bodyBytes) > 0 {
			bodyReader = bytes.NewReader(bodyBytes)
		}
		resp, err := session.DoFetch(ctx, remotecore.FetchRequest{
			Method:   method,
			URL:      rawURL,
			Headers:  headers,
			Body:     bodyReader,
			Redirect: redirect,
		})
		if err != nil {
			invokeError(callbacks, err)
			return
		}
		defer resp.Body.Close()

		if onHeaders := callbacks.Get("onHeaders"); onHeaders.Type() == js.TypeFunction {
			jsHeaders := js.Global().Get("Array").New(len(resp.Headers))
			for i, kv := range resp.Headers {
				pair := js.Global().Get("Array").New(2)
				pair.SetIndex(0, kv[0])
				pair.SetIndex(1, kv[1])
				jsHeaders.SetIndex(i, pair)
			}
			onHeaders.Invoke(map[string]any{
				"status":     resp.Status,
				"statusText": resp.StatusText,
				"url":        resp.URL,
				"headers":    jsHeaders,
			})
		}

		onChunk := callbacks.Get("onChunk")
		buf := make([]byte, 32*1024)
		for {
			nr, rerr := resp.Body.Read(buf)
			if nr > 0 && onChunk.Type() == js.TypeFunction {
				onChunk.Invoke(bytesToJS(buf[:nr]))
			}
			if rerr == io.EOF {
				if onDone := callbacks.Get("onDone"); onDone.Type() == js.TypeFunction {
					onDone.Invoke()
				}
				return
			}
			if rerr != nil {
				invokeError(callbacks, rerr)
				return
			}
		}
	}()

	return map[string]any{
		"abort": abortFn,
	}
}

func (r *sshRuntime) jsOpenWebSocket(args []js.Value) any {
	if len(args) != 3 {
		return jsError(errors.New("openWebSocket expects (sessionId, req, callbacks)"))
	}
	sessionID := args[0].Int()
	reqObj := args[1]
	callbacks := args[2]

	rawURL := jsStringProp(reqObj, "url", "")
	headers := parseJSHeaders(reqObj.Get("headers"))
	var subprotocols []string
	if jsProtos := reqObj.Get("protocols"); jsProtos.Type() == js.TypeObject && !jsProtos.IsNull() {
		for i := 0; i < jsProtos.Length(); i++ {
			subprotocols = append(subprotocols, jsProtos.Index(i).String())
		}
	}

	ctx, cancel := context.WithCancel(context.Background())

	var (
		mu      sync.Mutex
		wsConn  *remotecore.WSConn
		wsID    int
		session *remotecore.HTTPSession
		closed  bool
		pool    funcPool
	)

	finish := func() {
		mu.Lock()
		if closed {
			mu.Unlock()
			return
		}
		closed = true
		c := wsConn
		s := session
		id := wsID
		mu.Unlock()

		cancel()
		if c != nil {
			_ = c.Close()
		}
		if s != nil && id != 0 {
			s.ForgetWebSocket(id)
		}
		pool.releaseAll()
	}

	// Single FIFO writer goroutine inside remotecore.WSConn preserves exact frame order.
	sendFn := pool.add(func(_ js.Value, fargs []js.Value) any {
		if len(fargs) < 1 {
			return nil
		}
		var msgType int
		var payload []byte
		if fargs[0].Type() == js.TypeString {
			msgType = websocket.TextMessage
			payload = []byte(fargs[0].String())
		} else {
			msgType = websocket.BinaryMessage
			payload = bytesFromJS(fargs[0])
		}
		mu.Lock()
		c := wsConn
		mu.Unlock()
		if c == nil {
			return nil
		}
		if err := c.Send(msgType, payload); err != nil {
			invokeError(callbacks, err)
		}
		return nil
	})

	closeFn := pool.add(func(_ js.Value, fargs []js.Value) any {
		code := websocket.CloseNormalClosure
		reason := ""
		if len(fargs) >= 1 && fargs[0].Type() == js.TypeNumber {
			code = fargs[0].Int()
		}
		if len(fargs) >= 2 && fargs[1].Type() == js.TypeString {
			reason = fargs[1].String()
		}
		mu.Lock()
		c := wsConn
		mu.Unlock()
		if c != nil {
			c.CloseWithCode(code, reason)
		} else {
			finish()
		}
		return nil
	})

	go func() {
		defer finish()
		s, err := r.getHTTPSession(sessionID)
		if err != nil {
			invokeError(callbacks, err)
			invokeWSClose(callbacks, websocket.CloseAbnormalClosure, err.Error())
			return
		}
		id, c, err := s.OpenWebSocket(ctx, rawURL, subprotocols, headers, func(werr error) {
			invokeError(callbacks, werr)
		})
		if err != nil {
			invokeError(callbacks, err)
			invokeWSClose(callbacks, websocket.CloseAbnormalClosure, err.Error())
			return
		}
		mu.Lock()
		if closed {
			mu.Unlock()
			_ = c.Close()
			s.ForgetWebSocket(id)
			return
		}
		wsConn = c
		wsID = id
		session = s
		mu.Unlock()

		if onOpen := callbacks.Get("onOpen"); onOpen.Type() == js.TypeFunction {
			onOpen.Invoke()
		}

		onMessage := callbacks.Get("onMessage")
		for {
			msgType, data, rerr := c.ReadMessage()
			if rerr != nil {
				code := websocket.CloseAbnormalClosure
				reason := rerr.Error()
				var closeErr *websocket.CloseError
				if errors.As(rerr, &closeErr) {
					code = closeErr.Code
					reason = closeErr.Text
				}
				invokeWSClose(callbacks, code, reason)
				return
			}
			if onMessage.Type() == js.TypeFunction {
				if msgType == websocket.BinaryMessage {
					onMessage.Invoke(bytesToJS(data), true)
				} else {
					onMessage.Invoke(string(data), false)
				}
			}
		}
	}()

	return map[string]any{
		"send":  sendFn,
		"close": closeFn,
	}
}

func (r *sshRuntime) close() {
	r.mu.Lock()
	if r.closed {
		r.mu.Unlock()
		return
	}
	r.closed = true
	sessions := make([]*remotecore.HTTPSession, 0, len(r.httpSessions))
	for _, s := range r.httpSessions {
		sessions = append(sessions, s)
	}
	clear(r.httpSessions)
	conns := make([]*remotecore.SSHConn, 0, len(r.sshConns))
	for _, c := range r.sshConns {
		conns = append(conns, c)
	}
	clear(r.sshConns)
	r.mu.Unlock()

	for _, s := range sessions {
		s.Close()
	}
	for _, c := range conns {
		_ = c.Close()
	}
	r.funcs.releaseAll()
}

func parseJSHeaders(v js.Value) [][2]string {
	if v.IsUndefined() || v.IsNull() || v.Type() != js.TypeObject {
		return nil
	}
	n := v.Length()
	out := make([][2]string, 0, n)
	for i := 0; i < n; i++ {
		pair := v.Index(i)
		if pair.Type() == js.TypeObject && pair.Length() >= 2 {
			out = append(out, [2]string{pair.Index(0).String(), pair.Index(1).String()})
		}
	}
	return out
}

func invokeError(callbacks js.Value, err error) {
	if fn := callbacks.Get("onError"); fn.Type() == js.TypeFunction {
		fn.Invoke(fmt.Sprint(err))
	}
}

func invokeWSClose(callbacks js.Value, code int, reason string) {
	if fn := callbacks.Get("onClose"); fn.Type() == js.TypeFunction {
		fn.Invoke(code, reason)
	}
}
