//go:build js && wasm

package main

import (
	"runtime/debug"
	"testing"
)

func TestWorkerGCTargets(t *testing.T) {
	if limit := debug.SetMemoryLimit(-1); limit != 48<<20 {
		t.Errorf("unexpected memory limit %d", limit)
	}
	percent := debug.SetGCPercent(50)
	defer debug.SetGCPercent(percent)
	if percent != 50 {
		t.Errorf("unexpected GC percentage %d", percent)
	}
}
