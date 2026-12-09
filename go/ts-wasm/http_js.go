//go:build js && wasm

package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"syscall/js"
)

// jsFetch(reqObj, callbacks) -> { abort() }
// Executes a direct stateless HTTP/HTTPS request over the Tailscale dialer (no shared CookieJar).
// callbacks: { onHeaders({status, statusText, url, headers}), onChunk(Uint8Array), onDone(), onError(msg) }
func (n *tsNode) jsFetch(args []js.Value) any {
	if len(args) != 2 {
		return jsError(errors.New("fetch expects (req, callbacks)"))
	}
	reqObj := args[0]
	callbacks := args[1]

	method := jsStringProp(reqObj, "method", http.MethodGet)
	rawURL := jsStringProp(reqObj, "url", "")
	redirectMode := jsStringProp(reqObj, "redirect", "follow")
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

		n.mu.Lock()
		closed := n.closed
		n.mu.Unlock()
		if closed {
			invokeError(callbacks, errors.New("tailscale node closed"))
			return
		}

		u, err := url.Parse(rawURL)
		if err != nil {
			invokeError(callbacks, err)
			return
		}
		if u.Scheme != "http" && u.Scheme != "https" {
			invokeError(callbacks, fmt.Errorf("unsupported scheme %q", u.Scheme))
			return
		}

		var bodyReader io.Reader
		if len(bodyBytes) > 0 {
			bodyReader = bytes.NewReader(bodyBytes)
		}
		req, err := http.NewRequestWithContext(ctx, method, u.String(), bodyReader)
		if err != nil {
			invokeError(callbacks, err)
			return
		}
		for _, kv := range headers {
			k, v := kv[0], kv[1]
			lk := strings.ToLower(strings.TrimSpace(k))
			if lk == "" {
				continue
			}
			if lk == "host" {
				req.Host = v
				continue
			}
			req.Header.Add(k, v)
		}

		client := &http.Client{
			Transport: n.httpTransport,
			CheckRedirect: func(_ *http.Request, via []*http.Request) error {
				switch redirectMode {
				case "manual":
					return http.ErrUseLastResponse
				case "error":
					return errors.New("redirects are disallowed (redirect=error)")
				default:
					if len(via) >= 20 {
						return errors.New("stopped after 20 redirects")
					}
					return nil
				}
			},
		}

		resp, err := client.Do(req)
		if err != nil {
			invokeError(callbacks, err)
			return
		}
		defer resp.Body.Close()

		if onHeaders := callbacks.Get("onHeaders"); onHeaders.Type() == js.TypeFunction {
			respHeaders := make([][2]string, 0, len(resp.Header))
			for k, vals := range resp.Header {
				for _, v := range vals {
					respHeaders = append(respHeaders, [2]string{k, v})
				}
			}
			jsHeaders := js.Global().Get("Array").New(len(respHeaders))
			for i, kv := range respHeaders {
				pair := js.Global().Get("Array").New(2)
				pair.SetIndex(0, kv[0])
				pair.SetIndex(1, kv[1])
				jsHeaders.SetIndex(i, pair)
			}
			statusText := strings.TrimPrefix(resp.Status, strconv.Itoa(resp.StatusCode)+" ")
			finalURL := u.String()
			if resp.Request != nil && resp.Request.URL != nil {
				finalURL = resp.Request.URL.String()
			}
			onHeaders.Invoke(map[string]any{
				"status":     resp.StatusCode,
				"statusText": statusText,
				"url":        finalURL,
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
