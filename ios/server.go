// The app owns the loopback listener for its lifetime. Only the signed bundle
// is served here. User workspaces are in WKWebView's private storage.
package main

import "C"
import (
	"crypto/subtle"
	"net"
	"net/http"
	"time"
)

const relayPath = "/_relay/wisp/"

//export StartDSH
func StartDSH(root, address, secret *C.char) C.int {
	addr := C.GoString(address)
	listener, err := net.Listen("tcp4", addr)
	if err != nil {
		return 0
	}
	server := &http.Server{
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       30 * time.Second,
		MaxHeaderBytes:    32 << 10,
		Handler:           appHandler(C.GoString(root), addr, C.GoString(secret), dialPublic),
	}
	go server.Serve(listener)
	return 1
}

func appHandler(root, addr, secret string, dial dialFunc) http.Handler {
	files := http.FileServer(http.Dir(root))
	relay := newRelay(dial)
	valid := func(value string) bool {
		return secret != "" && subtle.ConstantTimeCompare([]byte(value), []byte(secret)) == 1
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != addr || (r.Method != "GET" && r.Method != "HEAD") {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
		w.Header().Set("X-Frame-Options", "DENY")
		if r.URL.Path == relayPath {
			// Another app on the phone can forge Origin, but not the session cookie.
			cookie, err := r.Cookie("DSHRelay")
			if err != nil || !valid(cookie.Value) || r.Header.Get("Origin") != "http://"+addr {
				http.Error(w, "Forbidden", http.StatusForbidden)
				return
			}
			relay.ServeHTTP(w, r)
			return
		}
		// The document and its nested workers need isolation to share Wasm memory.
		w.Header().Set("Cross-Origin-Opener-Policy", "same-origin")
		w.Header().Set("Cross-Origin-Embedder-Policy", "require-corp")
		if r.URL.Path == "/" && valid(r.Header.Get("X-DSH-Launch")) {
			http.SetCookie(w, &http.Cookie{
				Name: "DSHRelay", Value: secret, Path: relayPath,
				HttpOnly: true, SameSite: http.SameSiteStrictMode,
			})
		}
		files.ServeHTTP(w, r)
	})
}

func main() {}
