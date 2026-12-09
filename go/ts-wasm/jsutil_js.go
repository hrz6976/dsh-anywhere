//go:build js && wasm

package main

import (
	"fmt"
	"syscall/js"
)

// funcPool tracks long-lived js.Func handles owned by an object so close() releases all of them.
type funcPool struct {
	funcs []js.Func
}

func (p *funcPool) add(fn func(this js.Value, args []js.Value) any) js.Func {
	f := js.FuncOf(fn)
	p.funcs = append(p.funcs, f)
	return f
}

func (p *funcPool) releaseAll() {
	for _, f := range p.funcs {
		f.Release()
	}
	p.funcs = nil
}

// makePromise runs fn in a goroutine and resolves/rejects a JS Promise,
// releasing the Promise executor js.Func immediately after the Promise constructor returns.
func makePromise(fn func() (any, error)) js.Value {
	var handler js.Func
	handler = js.FuncOf(func(_ js.Value, args []js.Value) any {
		resolve := args[0]
		reject := args[1]
		go func() {
			defer func() {
				if r := recover(); r != nil {
					reject.Invoke(jsError(fmt.Errorf("wasm panic: %v", r)))
				}
			}()
			res, err := fn()
			if err != nil {
				reject.Invoke(jsError(err))
				return
			}
			resolve.Invoke(res)
		}()
		return nil
	})
	promise := js.Global().Get("Promise").New(handler)
	handler.Release()
	return promise
}

func jsError(err error) js.Value {
	return js.Global().Get("Error").New(err.Error())
}

func bytesToJS(b []byte) js.Value {
	arr := js.Global().Get("Uint8Array").New(len(b))
	if len(b) > 0 {
		js.CopyBytesToJS(arr, b)
	}
	return arr
}

func bytesFromJS(v js.Value) []byte {
	if v.IsUndefined() || v.IsNull() {
		return nil
	}
	n := v.Get("byteLength").Int()
	if n == 0 {
		return nil
	}
	buf := make([]byte, n)
	js.CopyBytesToGo(buf, v)
	return buf
}

func jsStringProp(obj js.Value, key, fallback string) string {
	if obj.IsUndefined() || obj.IsNull() {
		return fallback
	}
	v := obj.Get(key)
	if v.Type() == js.TypeString {
		return v.String()
	}
	return fallback
}

func jsIntProp(obj js.Value, key string, fallback int) int {
	if obj.IsUndefined() || obj.IsNull() {
		return fallback
	}
	v := obj.Get(key)
	if v.Type() == js.TypeNumber {
		return v.Int()
	}
	return fallback
}

func jsBoolProp(obj js.Value, key string, fallback bool) bool {
	if obj.IsUndefined() || obj.IsNull() {
		return fallback
	}
	v := obj.Get(key)
	if v.Type() == js.TypeBoolean {
		return v.Bool()
	}
	return fallback
}

func awaitJSPromise(p js.Value) (js.Value, error) {
	type res struct {
		val js.Value
		err error
	}
	ch := make(chan res, 1)
	var onFulfilled, onRejected js.Func
	onFulfilled = js.FuncOf(func(_ js.Value, args []js.Value) any {
		var v js.Value
		if len(args) > 0 {
			v = args[0]
		}
		ch <- res{val: v}
		onFulfilled.Release()
		onRejected.Release()
		return nil
	})
	onRejected = js.FuncOf(func(_ js.Value, args []js.Value) any {
		msg := "promise rejected"
		if len(args) > 0 {
			if args[0].Type() == js.TypeObject && !args[0].Get("message").IsUndefined() {
				msg = args[0].Get("message").String()
			} else {
				msg = args[0].String()
			}
		}
		ch <- res{err: fmt.Errorf("%s", msg)}
		onFulfilled.Release()
		onRejected.Release()
		return nil
	})
	p.Call("then", onFulfilled, onRejected)
	r := <-ch
	return r.val, r.err
}
