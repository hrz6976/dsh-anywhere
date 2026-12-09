//go:build js && wasm

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"sync"
	"syscall/js"

	"github.com/gorilla/websocket"
)

// jsFetch(sessionId, reqObj, callbacks) -> { abort() }
// callbacks: { onHeaders({status, statusText, url, headers}), onChunk(Uint8Array), onDone(), onError(msg) }
func (n *tsNode) jsFetch(args []js.Value) any {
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
		session, err := n.getHTTPSession(sessionID)
		if err != nil {
			invokeError(callbacks, err)
			return
		}

		var bodyReader io.Reader
		if len(bodyBytes) > 0 {
			bodyReader = bytes.NewReader(bodyBytes)
		}
		resp, err := session.DoFetch(ctx, FetchRequest{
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

// jsOpenWebSocket(sessionId, reqObj, callbacks) -> { send(data), close(code?, reason?) }
// callbacks: { onOpen(), onMessage(data, isBinary), onClose(code, reason), onError(msg) }
func (n *tsNode) jsOpenWebSocket(args []js.Value) any {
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
		mu       sync.Mutex
		conn     *websocket.Conn
		wsID     int
		session  *HTTPSession
		closed   bool
		pool     funcPool
		writeMu  sync.Mutex
	)

	finish := func() {
		mu.Lock()
		if closed {
			mu.Unlock()
			return
		}
		closed = true
		c := conn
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
		go func() {
			mu.Lock()
			c := conn
			mu.Unlock()
			if c == nil {
				return
			}
			writeMu.Lock()
			err := c.WriteMessage(msgType, payload)
			writeMu.Unlock()
			if err != nil {
				invokeError(callbacks, err)
			}
		}()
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
		go func() {
			mu.Lock()
			c := conn
			mu.Unlock()
			if c != nil {
				writeMu.Lock()
				_ = c.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason))
				writeMu.Unlock()
			}
			finish()
		}()
		return nil
	})

	go func() {
		defer finish()
		s, err := n.getHTTPSession(sessionID)
		if err != nil {
			invokeError(callbacks, err)
			invokeWSClose(callbacks, websocket.CloseAbnormalClosure, err.Error())
			return
		}
		id, c, err := s.OpenWebSocket(ctx, rawURL, subprotocols, headers)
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
		conn = c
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
