//go:build js && wasm

package main

import (
	"fmt"
	"runtime/debug"
	"syscall/js"
)

// Collect earlier because Go cannot shrink a grown WebAssembly memory.
func init() {
	debug.SetGCPercent(50)
	debug.SetMemoryLimit(24 << 20)
}

func main() {
	createFn := js.FuncOf(func(_ js.Value, args []js.Value) any {
		if len(args) != 1 || args[0].IsUndefined() || args[0].IsNull() {
			return jsError(fmt.Errorf("__sshWasmCreateRuntime expects 1 dial bridge argument"))
		}
		return createSSHRuntime(args[0]).jsObject()
	})
	js.Global().Set("__sshWasmCreateRuntime", createFn)

	<-make(chan struct{})
}
