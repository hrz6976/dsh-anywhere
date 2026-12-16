//go:build js && wasm

package main

import (
	"fmt"
	"runtime/debug"
	"syscall/js"

	// Embed Mozilla/NSS WebPKI fallback root CAs. On GOOS=js Go's
	// crypto/x509.loadSystemRoots returns an empty pool, so without this
	// every https:// fetch through Go net/http fails with unknown authority.
	_ "golang.org/x/crypto/x509roots/fallback"
)

// Collect earlier because Go cannot shrink a grown WebAssembly memory.
func init() {
	debug.SetGCPercent(50)
	debug.SetMemoryLimit(48 << 20)
}

func main() {
	createFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) != 1 {
			return jsError(fmt.Errorf("__tsWasmCreateNode expects 1 config argument"))
		}
		node, err := createTSNode(args[0])
		if err != nil {
			return jsError(err)
		}
		return node.jsObject()
	})
	js.Global().Set("__tsWasmCreateNode", createFn)

	// Keep the Go WASM runtime alive for the lifetime of the Worker.
	<-make(chan struct{})
}
