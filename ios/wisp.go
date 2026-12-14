// TCP subset of https://github.com/MercuryWorkshop/wisp-protocol/blob/v1/protocol.md.
// TLS stays in the caller (Epoxy, Linux or SSH). This server only moves bytes.
package main

import (
	"context"
	"encoding/binary"
	"errors"
	"io"
	"net/http"
	"sync"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/coder/websocket"
)

const (
	connect  = 1
	data     = 2
	resume   = 3
	closeID  = 4
	window   = 8
	maxFrame = 64 << 10 // unkernel's largest coalesced TCP segment
)

type stream struct {
	queue  chan []byte
	cancel context.CancelFunc
}

func newRelay(dial dialFunc) http.Handler {
	// Global to this app, including all concurrent Epoxy connections.
	sessions := make(chan struct{}, 24)
	sockets := make(chan struct{}, 64)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case sessions <- struct{}{}:
			defer func() { <-sessions }()
		default:
			http.Error(w, "Too many connections", http.StatusTooManyRequests)
			return
		}
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer ws.CloseNow()
		ws.SetReadLimit(maxFrame + 5)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		if !credit(ws, 0) {
			return
		}
		var streams sync.Map // uint32 -> *stream, removed by the owning TCP goroutine
		for {
			kind, frame, err := ws.Read(ctx)
			if err != nil || kind != websocket.MessageBinary || len(frame) < 5 {
				return
			}
			id := binary.LittleEndian.Uint32(frame[1:5])
			body := frame[5:]
			if id == 0 {
				return
			}
			entry, _ := streams.Load(id)
			s, _ := entry.(*stream)
			switch frame[0] {
			case connect:
				if s != nil {
					return // duplicate ID would mix unrelated TCP streams
				}
				if len(body) < 4 || len(body) > 257 || !utf8.Valid(body[3:]) {
					sendClose(ws, id, 0x41)
					continue
				}
				if body[0] != 1 { // no UDP
					sendClose(ws, id, 0x48)
					continue
				}
				select {
				case sockets <- struct{}{}:
				default:
					sendClose(ws, id, 0x49)
					continue
				}
				host, port := string(body[3:]), binary.LittleEndian.Uint16(body[1:3])
				lifetime, stop := context.WithCancel(ctx)
				s = &stream{queue: make(chan []byte, window), cancel: stop}
				streams.Store(id, s)
				go func() {
					defer func() { <-sockets }()
					defer stop()
					reason := forward(lifetime, ws, id, s.queue, dial, host, port)
					if streams.CompareAndDelete(id, s) && lifetime.Err() == nil {
						sendClose(ws, id, reason)
					}
				}()
			case data:
				if s == nil {
					continue // crossed CLOSE
				}
				select {
				case s.queue <- body:
				default:
					if streams.CompareAndDelete(id, s) {
						s.cancel()
						sendClose(ws, id, 0x49)
					}
				}
			case closeID:
				if s != nil && streams.CompareAndDelete(id, s) {
					s.cancel()
				}
			default:
				return
			}
		}
	})
}

// Each stream dials independently. DATA can arrive while DNS is in flight.
// Send credit in complete windows so that outstanding frames are never counted twice.
func forward(ctx context.Context, ws *websocket.Conn, id uint32, queue <-chan []byte, dial dialFunc, host string, port uint16) byte {
	conn, err := dial(ctx, host, port)
	if err != nil {
		switch {
		case errors.Is(err, errBlocked):
			return 0x48
		case errors.Is(err, syscall.ECONNREFUSED):
			return 0x44
		case errors.Is(err, context.DeadlineExceeded):
			return 0x43
		default:
			return 0x42
		}
	}
	defer conn.Close()
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	stop := context.AfterFunc(ctx, func() { conn.Close() })
	defer stop()
	go func() {
		defer cancel()
		remaining := window
		for {
			select {
			case <-ctx.Done():
				return
			case payload := <-queue:
				conn.SetWriteDeadline(time.Now().Add(30 * time.Second))
				if _, err := conn.Write(payload); err != nil {
					return
				}
				remaining--
				if remaining == 0 {
					if !credit(ws, id) {
						return
					}
					remaining = window
				}
			}
		}
	}()
	frame := packet(data, id, 32<<10)
	for {
		n, err := conn.Read(frame[5:])
		if n > 0 && !send(ws, frame[:5+n]) {
			return 0x03
		}
		if errors.Is(err, io.EOF) {
			return 0x02
		}
		if err != nil {
			return 0x03
		}
	}
}

func packet(kind byte, id uint32, size int) []byte {
	p := make([]byte, 5+size)
	p[0] = kind
	binary.LittleEndian.PutUint32(p[1:], id)
	return p
}

func credit(ws *websocket.Conn, id uint32) bool {
	p := packet(resume, id, 4)
	binary.LittleEndian.PutUint32(p[5:], window)
	return send(ws, p)
}

func sendClose(ws *websocket.Conn, id uint32, reason byte) {
	p := packet(closeID, id, 1)
	p[5] = reason
	send(ws, p)
}

// coder/websocket serializes concurrent writes. Cancelling a single stream's
// context must not cancel a WebSocket write and close all the other streams.
func send(ws *websocket.Conn, p []byte) bool {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	return ws.Write(ctx, websocket.MessageBinary, p) == nil
}
