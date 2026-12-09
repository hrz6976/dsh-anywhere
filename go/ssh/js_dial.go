//go:build js && wasm

package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strconv"
	"sync"
	"syscall/js"

	remotecore "dsh-browser/remote-core"
)

type jsBridgeHandle struct {
	mu   sync.Mutex
	conn js.Value
}

func (h *jsBridgeHandle) Write(p []byte) {
	h.mu.Lock()
	c := h.conn
	h.mu.Unlock()
	if c.IsUndefined() || c.IsNull() {
		return
	}
	c.Call("write", bytesToJS(p))
}

func (h *jsBridgeHandle) End() {
	h.mu.Lock()
	c := h.conn
	h.mu.Unlock()
	if c.IsUndefined() || c.IsNull() {
		return
	}
	c.Call("end")
}

func (h *jsBridgeHandle) Destroy() {
	h.mu.Lock()
	c := h.conn
	h.conn = js.Undefined()
	h.mu.Unlock()
	if c.IsUndefined() || c.IsNull() {
		return
	}
	c.Call("destroy")
}

func (h *jsBridgeHandle) Pause() {
	h.mu.Lock()
	c := h.conn
	h.mu.Unlock()
	if c.IsUndefined() || c.IsNull() {
		return
	}
	c.Call("pause")
}

func (h *jsBridgeHandle) Resume() {
	h.mu.Lock()
	c := h.conn
	h.mu.Unlock()
	if c.IsUndefined() || c.IsNull() {
		return
	}
	c.Call("resume")
}

// makeJSDialer wraps a JS bridge `{ dial(host, port, callbacks) -> NetConnection }`
// into a remotecore.DialFunc returning a net.Conn.
func makeJSDialer(bridge js.Value) remotecore.DialFunc {
	return func(ctx context.Context, _ string, addr string) (net.Conn, error) {
		host, portStr, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, fmt.Errorf("invalid dial address %q: %w", addr, err)
		}
		port, err := strconv.Atoi(portStr)
		if err != nil || port < 1 || port > 65535 {
			return nil, fmt.Errorf("invalid dial port %q", portStr)
		}

		type connectResult struct {
			remoteAddr string
			err        error
		}
		connectedCh := make(chan connectResult, 1)
		var (
			mu          sync.Mutex
			connected   bool
			streamConn  *StreamConn
			earlyChunks [][]byte
			earlyEOF    bool
			earlyClosed bool
			earlyErr    error
			pool        funcPool
			released    bool
		)
		releaseCallbacks := func() {
			mu.Lock()
			if released {
				mu.Unlock()
				return
			}
			released = true
			mu.Unlock()
			pool.releaseAll()
		}

		handle := &jsBridgeHandle{}

		onConnect := pool.add(func(_ js.Value, args []js.Value) any {
			resolved := addr
			if len(args) >= 1 && args[0].Type() == js.TypeString && args[0].String() != "" {
				resolved = args[0].String()
			}
			mu.Lock()
			if connected {
				mu.Unlock()
				return nil
			}
			connected = true
			mu.Unlock()
			connectedCh <- connectResult{remoteAddr: resolved}
			return nil
		})

		onData := pool.add(func(_ js.Value, args []js.Value) any {
			if len(args) < 1 {
				return nil
			}
			data := bytesFromJS(args[0])
			if len(data) == 0 {
				return nil
			}
			mu.Lock()
			sc := streamConn
			if sc == nil {
				earlyChunks = append(earlyChunks, data)
				mu.Unlock()
				return nil
			}
			mu.Unlock()
			sc.OnData(data)
			return nil
		})

		onEnd := pool.add(func(_ js.Value, _ []js.Value) any {
			mu.Lock()
			sc := streamConn
			if sc == nil {
				earlyEOF = true
				mu.Unlock()
				return nil
			}
			mu.Unlock()
			sc.OnEnd()
			return nil
		})

		onClose := pool.add(func(_ js.Value, args []js.Value) any {
			var cerr error
			if len(args) >= 1 && args[0].Type() == js.TypeString && args[0].String() != "" {
				cerr = errors.New(args[0].String())
			}
			mu.Lock()
			sc := streamConn
			wasConnected := connected
			if !wasConnected {
				connected = true
			}
			if sc == nil {
				earlyClosed = true
				earlyErr = cerr
				mu.Unlock()
				if !wasConnected {
					if cerr == nil {
						cerr = errors.New("connection closed before connect")
					}
					connectedCh <- connectResult{err: cerr}
				}
				return nil
			}
			mu.Unlock()
			sc.OnClose(cerr)
			return nil
		})

		callbacks := map[string]any{
			"onConnect": onConnect,
			"onData":    onData,
			"onEnd":     onEnd,
			"onClose":   onClose,
		}

		jsConn := bridge.Call("dial", host, port, callbacks)
		if jsConn.IsUndefined() || jsConn.IsNull() {
			releaseCallbacks()
			return nil, errors.New("js dial bridge returned null")
		}
		handle.mu.Lock()
		handle.conn = jsConn
		handle.mu.Unlock()

		select {
		case res := <-connectedCh:
			if res.err != nil {
				handle.Destroy()
				releaseCallbacks()
				return nil, res.err
			}
			sc := NewStreamConn(handle, res.remoteAddr, releaseCallbacks)
			mu.Lock()
			streamConn = sc
			chunks := earlyChunks
			earlyChunks = nil
			eof := earlyEOF
			closed := earlyClosed
			cerr := earlyErr
			mu.Unlock()

			for _, ch := range chunks {
				sc.OnData(ch)
			}
			if eof {
				sc.OnEnd()
			}
			if closed {
				sc.OnClose(cerr)
			}
			return sc, nil

		case <-ctx.Done():
			handle.Destroy()
			releaseCallbacks()
			return nil, ctx.Err()
		}
	}
}
