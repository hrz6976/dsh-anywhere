//go:build js && wasm && meshprobe

// Standalone transport probe, built only by tests/mesh-http-probe.mjs.
// Link the existing JS socket bridge without shipping the SSH runtime or Tailscale.
package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net/http"
	"syscall/js"
	"time"

	_ "golang.org/x/crypto/x509roots/fallback"
)

func main() {
	js.Global().Set("meshProbe", js.FuncOf(func(_ js.Value, args []js.Value) any {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		abort := js.FuncOf(func(_ js.Value, _ []js.Value) any {
			cancel()
			return nil
		})
		done := makePromise(func() (any, error) {
			defer cancel()
			defer abort.Release()
			roots, err := x509.SystemCertPool()
			if err != nil {
				return nil, err
			}
			if roots.Equal(x509.NewCertPool()) {
				return nil, errors.New("missing fallback roots")
			}
			if ca := args[2].String(); ca != "" && !roots.AppendCertsFromPEM([]byte(ca)) {
				return nil, errors.New("invalid test CA")
			}
			tr := &http.Transport{
				DialContext:       makeJSDialer(args[0]),
				DisableKeepAlives: true,
				TLSClientConfig:   &tls.Config{RootCAs: roots},
			}
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, args[1].String(), nil)
			if err != nil {
				return nil, err
			}
			req.Header.Set("X-Probe", "mesh")
			resp, err := tr.RoundTrip(req)
			if err != nil {
				return nil, err
			}
			defer resp.Body.Close()
			buf := make([]byte, 32*1024)
			for {
				n, err := resp.Body.Read(buf)
				if n > 0 {
					args[3].Invoke(string(buf[:n]))
				}
				if err == io.EOF {
					return nil, nil
				}
				if err != nil {
					return nil, err
				}
			}
		})
		return map[string]any{"abort": abort, "done": done}
	}))
	select {}
}
