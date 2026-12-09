package main

import (
	"bytes"
	"errors"
	"io"
	"net"
	"os"
	"sync"
	"testing"
	"time"
)

type fakeBridgeHandle struct {
	mu        sync.Mutex
	written   bytes.Buffer
	ended     bool
	destroyed bool
	pauses    int
	resumes   int
}

func (f *fakeBridgeHandle) Write(p []byte) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.written.Write(p)
}
func (f *fakeBridgeHandle) End()     { f.mu.Lock(); f.ended = true; f.mu.Unlock() }
func (f *fakeBridgeHandle) Destroy() { f.mu.Lock(); f.destroyed = true; f.mu.Unlock() }
func (f *fakeBridgeHandle) Pause()   { f.mu.Lock(); f.pauses++; f.mu.Unlock() }
func (f *fakeBridgeHandle) Resume()  { f.mu.Lock(); f.resumes++; f.mu.Unlock() }

func TestStreamConn_ReadWriteEOFAndBackpressure(t *testing.T) {
	h := &fakeBridgeHandle{}
	released := 0
	conn := NewStreamConn(h, "100.64.0.10:22", func() { released++ })

	if conn.RemoteAddr().String() != "100.64.0.10:22" {
		t.Fatalf("unexpected remote addr: %s", conn.RemoteAddr())
	}

	if n, err := conn.Write([]byte("hello")); err != nil || n != 5 {
		t.Fatalf("Write: n=%d err=%v", n, err)
	}
	if h.written.String() != "hello" {
		t.Fatalf("expected written 'hello', got %q", h.written.String())
	}

	// Push more than streamHighWater to trigger Pause.
	big := bytes.Repeat([]byte("A"), streamHighWater+1024)
	conn.OnData(big)
	h.mu.Lock()
	pauses := h.pauses
	h.mu.Unlock()
	if pauses != 1 {
		t.Fatalf("expected 1 pause, got %d", pauses)
	}

	// Drain until below streamLowWater to trigger Resume.
	buf := make([]byte, len(big))
	if _, err := io.ReadFull(conn, buf); err != nil {
		t.Fatalf("ReadFull: %v", err)
	}
	if !bytes.Equal(buf, big) {
		t.Fatal("read bytes mismatch")
	}
	h.mu.Lock()
	resumes := h.resumes
	h.mu.Unlock()
	if resumes != 1 {
		t.Fatalf("expected 1 resume, got %d", resumes)
	}

	conn.OnEnd()
	if _, err := conn.Read(make([]byte, 8)); !errors.Is(err, io.EOF) {
		t.Fatalf("expected EOF, got %v", err)
	}

	if err := conn.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	if released != 1 {
		t.Fatalf("expected release once, got %d", released)
	}
}

func TestStreamConn_ReadDeadlineAndCloseUnblocks(t *testing.T) {
	h := &fakeBridgeHandle{}
	conn := NewStreamConn(h, "example.com:22", nil)

	_ = conn.SetReadDeadline(time.Now().Add(30 * time.Millisecond))
	start := time.Now()
	_, err := conn.Read(make([]byte, 16))
	if !errors.Is(err, os.ErrDeadlineExceeded) {
		t.Fatalf("expected ErrDeadlineExceeded, got %v", err)
	}
	if time.Since(start) < 20*time.Millisecond {
		t.Fatal("deadline returned too early")
	}

	// Clear deadline and ensure Close unblocks a concurrent Read.
	_ = conn.SetReadDeadline(time.Time{})
	errCh := make(chan error, 1)
	go func() {
		_, rerr := conn.Read(make([]byte, 16))
		errCh <- rerr
	}()
	time.Sleep(15 * time.Millisecond)
	_ = conn.Close()

	select {
	case rerr := <-errCh:
		if !errors.Is(rerr, net.ErrClosed) {
			t.Fatalf("expected net.ErrClosed, got %v", rerr)
		}
	case <-time.After(time.Second):
		t.Fatal("Close did not unblock Read")
	}
}
