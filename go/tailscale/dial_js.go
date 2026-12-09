//go:build js && wasm

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"strconv"
	"sync"
	"syscall/js"
	"time"
)

const maxTCPWriteQueueBytes = 2 << 20 // 2 MiB per guest TCP stream

// jsLookup(name) -> Promise<string[]> (IPv4 dotted quads)
func (n *tsNode) jsLookup(args []js.Value) js.Value {
	if len(args) < 1 {
		return makePromise(func() (any, error) { return nil, errors.New("lookup expects hostname") })
	}
	name := args[0].String()
	return makePromise(func() (any, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		ipp, _, err := n.dialer.UserDialPlan(ctx, "tcp4", net.JoinHostPort(name, "0"))
		if err != nil {
			return nil, err
		}
		addr := ipp.Addr()
		if !addr.Is4() {
			return nil, fmt.Errorf("ENOTFOUND: no IPv4 address for %s", name)
		}
		out := js.Global().Get("Array").New(1)
		out.SetIndex(0, addr.String())
		return out, nil
	})
}

// jsDialTCP(host, port, callbacks) -> { write(Uint8Array), end(), destroy() }
// callbacks: { onConnect(), onData(Uint8Array), onEnd(), onDrain(buffered), onClose(errMsg|null) }
func (n *tsNode) jsDialTCP(args []js.Value) any {
	if len(args) != 3 {
		return jsError(errors.New("dialTcp expects (host, port, callbacks)"))
	}
	host := args[0].String()
	port := args[1].Int()
	callbacks := args[2]

	ctx, cancel := context.WithCancel(context.Background())

	var (
		mu          sync.Mutex
		conn        net.Conn
		queue       [][]byte
		buffered    int
		wantHalfCls bool
		closed      bool
		wakeWrite   = make(chan struct{}, 1)
		pool        funcPool
	)

	signalWrite := func() {
		select {
		case wakeWrite <- struct{}{}:
		default:
		}
	}

	cleanup := func(closeErr error, notify bool) {
		mu.Lock()
		if closed {
			mu.Unlock()
			return
		}
		closed = true
		c := conn
		conn = nil
		queue = nil
		buffered = 0
		mu.Unlock()

		cancel()
		signalWrite()
		if c != nil {
			_ = c.Close()
		}
		if notify {
			if fn := callbacks.Get("onClose"); fn.Type() == js.TypeFunction {
				if closeErr != nil {
					fn.Invoke(closeErr.Error())
				} else {
					fn.Invoke(js.Null())
				}
			}
		}
		pool.releaseAll()
	}

	writeFn := pool.add(func(_ js.Value, fargs []js.Value) any {
		if len(fargs) < 1 {
			return 0
		}
		data := bytesFromJS(fargs[0])
		if len(data) == 0 {
			return 0
		}
		mu.Lock()
		if closed || wantHalfCls {
			mu.Unlock()
			return 0
		}
		if buffered+len(data) > maxTCPWriteQueueBytes {
			mu.Unlock()
			go cleanup(errors.New("tcp write buffer overflow"), true)
			return 0
		}
		queue = append(queue, data)
		buffered += len(data)
		b := buffered
		mu.Unlock()
		signalWrite()
		return b
	})

	endFn := pool.add(func(_ js.Value, _ []js.Value) any {
		mu.Lock()
		wantHalfCls = true
		mu.Unlock()
		signalWrite()
		return nil
	})

	destroyFn := pool.add(func(_ js.Value, _ []js.Value) any {
		go cleanup(nil, false)
		return nil
	})

	go func() {
		dialCtx, dialCancel := context.WithTimeout(ctx, 20*time.Second)
		c, err := n.dialer.UserDial(dialCtx, "tcp4", net.JoinHostPort(host, strconv.Itoa(port)))
		dialCancel()
		if err != nil {
			cleanup(err, true)
			return
		}

		mu.Lock()
		if closed {
			mu.Unlock()
			_ = c.Close()
			return
		}
		conn = c
		mu.Unlock()

		if fn := callbacks.Get("onConnect"); fn.Type() == js.TypeFunction {
			fn.Invoke()
		}

		// Writer goroutine draining queued guest TCP bytes with backpressure notifications.
		go func() {
			for {
				mu.Lock()
				for len(queue) == 0 && !wantHalfCls && !closed {
					mu.Unlock()
					<-wakeWrite
					mu.Lock()
				}
				if closed {
					mu.Unlock()
					return
				}
				if len(queue) > 0 {
					chunk := queue[0]
					queue = queue[1:]
					buffered -= len(chunk)
					rem := buffered
					mu.Unlock()
					if _, werr := c.Write(chunk); werr != nil {
						cleanup(werr, true)
						return
					}
					if fn := callbacks.Get("onDrain"); fn.Type() == js.TypeFunction {
						fn.Invoke(rem)
					}
					continue
				}
				if wantHalfCls {
					mu.Unlock()
					if cw, ok := c.(interface{ CloseWrite() error }); ok {
						_ = cw.CloseWrite()
					}
					return
				}
				mu.Unlock()
			}
		}()

		// Reader loop streaming remote bytes back to guest NetStack.
		onData := callbacks.Get("onData")
		buf := make([]byte, 32*1024)
		for {
			nr, rerr := c.Read(buf)
			if nr > 0 && onData.Type() == js.TypeFunction {
				onData.Invoke(bytesToJS(buf[:nr]))
			}
			if rerr == io.EOF {
				if fn := callbacks.Get("onEnd"); fn.Type() == js.TypeFunction {
					fn.Invoke()
				}
				cleanup(nil, true)
				return
			}
			if rerr != nil {
				cleanup(rerr, true)
				return
			}
		}
	}()

	return map[string]any{
		"write":   writeFn,
		"end":     endFn,
		"destroy": destroyFn,
	}
}

// jsDialUDP(host, port, callbacks) -> { send(Uint8Array), close() }
// callbacks: { onMessage(Uint8Array), onClose(errMsg|null) }
func (n *tsNode) jsDialUDP(args []js.Value) any {
	if len(args) != 3 {
		return jsError(errors.New("dialUdp expects (host, port, callbacks)"))
	}
	host := args[0].String()
	port := args[1].Int()
	callbacks := args[2]

	ctx, cancel := context.WithCancel(context.Background())

	var (
		mu     sync.Mutex
		conn   net.Conn
		queue  [][]byte
		closed bool
		wake   = make(chan struct{}, 1)
		pool   funcPool
	)

	signal := func() {
		select {
		case wake <- struct{}{}:
		default:
		}
	}

	cleanup := func(closeErr error, notify bool) {
		mu.Lock()
		if closed {
			mu.Unlock()
			return
		}
		closed = true
		c := conn
		conn = nil
		queue = nil
		mu.Unlock()

		cancel()
		signal()
		if c != nil {
			_ = c.Close()
		}
		if notify {
			if fn := callbacks.Get("onClose"); fn.Type() == js.TypeFunction {
				if closeErr != nil {
					fn.Invoke(closeErr.Error())
				} else {
					fn.Invoke(js.Null())
				}
			}
		}
		pool.releaseAll()
	}

	sendFn := pool.add(func(_ js.Value, fargs []js.Value) any {
		if len(fargs) < 1 {
			return nil
		}
		data := bytesFromJS(fargs[0])
		if len(data) == 0 {
			return nil
		}
		mu.Lock()
		if closed || len(queue) >= 64 {
			mu.Unlock()
			return nil
		}
		queue = append(queue, data)
		mu.Unlock()
		signal()
		return nil
	})

	closeFn := pool.add(func(_ js.Value, _ []js.Value) any {
		go cleanup(nil, false)
		return nil
	})

	go func() {
		dialCtx, dialCancel := context.WithTimeout(ctx, 10*time.Second)
		c, err := n.dialer.UserDial(dialCtx, "udp4", net.JoinHostPort(host, strconv.Itoa(port)))
		dialCancel()
		if err != nil {
			cleanup(err, true)
			return
		}
		mu.Lock()
		if closed {
			mu.Unlock()
			_ = c.Close()
			return
		}
		conn = c
		mu.Unlock()

		go func() {
			for {
				mu.Lock()
				for len(queue) == 0 && !closed {
					mu.Unlock()
					<-wake
					mu.Lock()
				}
				if closed {
					mu.Unlock()
					return
				}
				pkt := queue[0]
				queue = queue[1:]
				mu.Unlock()
				if _, werr := c.Write(pkt); werr != nil {
					cleanup(werr, true)
					return
				}
			}
		}()

		onMessage := callbacks.Get("onMessage")
		buf := make([]byte, 65535)
		for {
			nr, rerr := c.Read(buf)
			if nr > 0 && onMessage.Type() == js.TypeFunction {
				onMessage.Invoke(bytesToJS(buf[:nr]))
			}
			if rerr != nil {
				cleanup(rerr, true)
				return
			}
		}
	}()

	return map[string]any{
		"send":  sendFn,
		"close": closeFn,
	}
}
