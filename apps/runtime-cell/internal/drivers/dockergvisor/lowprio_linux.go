//go:build linux

package dockergvisor

import (
	"runtime"
	"syscall"
)

// niceThread runs fn on an OS thread of its own whose nice value is 19: on
// Linux a nice value belongs to the thread, so the work of fn (reading,
// decompressing and scanning an image) yields the CPU to a running app. The
// thread is never handed back to the Go scheduler (the goroutine ends locked
// to it, which ends the thread), so no other work inherits the priority.
func niceThread(fn func() error) error {
	done := make(chan error, 1)
	go func() {
		runtime.LockOSThread()
		// Best effort: a failure leaves the work at normal priority.
		_ = syscall.Setpriority(syscall.PRIO_PROCESS, syscall.Gettid(), 19)
		done <- recovered(fn)
	}()
	return <-done
}
