package main

import (
	"errors"
	"io"
	"net"
	"os"
	"sync"
	"time"
)

const (
	streamHighWater = 256 * 1024
	streamLowWater  = 64 * 1024
)

// BridgeHandle is the outbound half of a JS NetConnection.
type BridgeHandle interface {
	Write(p []byte)
	End()
	Destroy()
	Pause()
	Resume()
}

type bridgeAddr struct {
	network string
	addr    string
}

func (a bridgeAddr) Network() string { return a.network }
func (a bridgeAddr) String() string  { return a.addr }

// StreamConn adapts a callback-driven duplex byte stream (JS NetConnection)
// to Go's net.Conn with read/write deadlines and pause/resume backpressure.
type StreamConn struct {
	handle     BridgeHandle
	remoteAddr string
	onRelease  func()

	mu            sync.Mutex
	chunks        [][]byte
	buffered      int
	paused        bool
	eof           bool
	closed        bool
	closeErr      error
	readDeadline  time.Time
	writeDeadline time.Time
	readTimer     *time.Timer
	wakeCh        chan struct{}
}

// NewStreamConn creates a StreamConn wrapping handle.
func NewStreamConn(handle BridgeHandle, remoteAddr string, onRelease func()) *StreamConn {
	return &StreamConn{
		handle:     handle,
		remoteAddr: remoteAddr,
		onRelease:  onRelease,
		wakeCh:     make(chan struct{}, 1),
	}
}

func (c *StreamConn) wakeLocked() {
	select {
	case c.wakeCh <- struct{}{}:
	default:
	}
}

// OnData appends incoming bytes from the transport and pauses if above highWater.
func (c *StreamConn) OnData(chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	cp := make([]byte, len(chunk))
	copy(cp, chunk)

	var shouldPause bool
	c.mu.Lock()
	if c.closed || c.eof {
		c.mu.Unlock()
		return
	}
	c.chunks = append(c.chunks, cp)
	c.buffered += len(cp)
	if !c.paused && c.buffered >= streamHighWater {
		c.paused = true
		shouldPause = true
	}
	c.wakeLocked()
	c.mu.Unlock()

	if shouldPause {
		c.handle.Pause()
	}
}

// OnEnd marks a clean remote half-close (EOF).
func (c *StreamConn) OnEnd() {
	c.mu.Lock()
	c.eof = true
	c.wakeLocked()
	c.mu.Unlock()
}

// OnClose marks the underlying transport as closed (with optional error).
func (c *StreamConn) OnClose(err error) {
	var release func()
	c.mu.Lock()
	if !c.closed {
		c.closed = true
		if err != nil && c.closeErr == nil {
			c.closeErr = err
		}
		if c.readTimer != nil {
			c.readTimer.Stop()
			c.readTimer = nil
		}
		release = c.onRelease
		c.onRelease = nil
		c.wakeLocked()
	}
	c.mu.Unlock()
	if release != nil {
		release()
	}
}

func (c *StreamConn) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for {
		c.mu.Lock()
		if len(c.chunks) > 0 {
			head := c.chunks[0]
			n := copy(p, head)
			if n == len(head) {
				c.chunks = c.chunks[1:]
				if len(c.chunks) == 0 {
					c.chunks = nil
				}
			} else {
				c.chunks[0] = head[n:]
			}
			c.buffered -= n
			var shouldResume bool
			if c.paused && c.buffered <= streamLowWater && !c.closed {
				c.paused = false
				shouldResume = true
			}
			c.mu.Unlock()
			if shouldResume {
				c.handle.Resume()
			}
			return n, nil
		}
		if c.eof {
			c.mu.Unlock()
			return 0, io.EOF
		}
		if c.closed {
			err := c.closeErr
			c.mu.Unlock()
			if err != nil {
				return 0, err
			}
			return 0, io.EOF
		}
		if !c.readDeadline.IsZero() && !time.Now().Before(c.readDeadline) {
			c.mu.Unlock()
			return 0, os.ErrDeadlineExceeded
		}
		wake := c.wakeCh
		c.mu.Unlock()

		<-wake
	}
}

func (c *StreamConn) Write(p []byte) (int, error) {
	c.mu.Lock()
	if c.closed {
		err := c.closeErr
		c.mu.Unlock()
		if err != nil {
			return 0, err
		}
		return 0, net.ErrClosed
	}
	if !c.writeDeadline.IsZero() && !time.Now().Before(c.writeDeadline) {
		c.mu.Unlock()
		return 0, os.ErrDeadlineExceeded
	}
	c.mu.Unlock()

	if len(p) == 0 {
		return 0, nil
	}
	c.handle.Write(p)
	return len(p), nil
}

func (c *StreamConn) Close() error {
	var release func()
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return nil
	}
	c.closed = true
	if c.closeErr == nil {
		c.closeErr = net.ErrClosed
	}
	if c.readTimer != nil {
		c.readTimer.Stop()
		c.readTimer = nil
	}
	release = c.onRelease
	c.onRelease = nil
	c.wakeLocked()
	c.mu.Unlock()

	c.handle.Destroy()
	if release != nil {
		release()
	}
	return nil
}

func (c *StreamConn) LocalAddr() net.Addr {
	return bridgeAddr{network: "tcp", addr: "0.0.0.0:0"}
}

func (c *StreamConn) RemoteAddr() net.Addr {
	return bridgeAddr{network: "tcp", addr: c.remoteAddr}
}

func (c *StreamConn) SetDeadline(t time.Time) error {
	_ = c.SetReadDeadline(t)
	_ = c.SetWriteDeadline(t)
	return nil
}

func (c *StreamConn) SetReadDeadline(t time.Time) error {
	c.mu.Lock()
	c.readDeadline = t
	if c.readTimer != nil {
		c.readTimer.Stop()
		c.readTimer = nil
	}
	if !t.IsZero() && !c.closed {
		d := time.Until(t)
		if d <= 0 {
			c.wakeLocked()
		} else {
			c.readTimer = time.AfterFunc(d, func() {
				c.mu.Lock()
				c.wakeLocked()
				c.mu.Unlock()
			})
		}
	}
	c.mu.Unlock()
	return nil
}

func (c *StreamConn) SetWriteDeadline(t time.Time) error {
	c.mu.Lock()
	c.writeDeadline = t
	c.mu.Unlock()
	return nil
}

// isDeadlineExceeded checks whether err is a timeout error.
var _ = errors.Is
