//go:build !linux

package dockergvisor

// niceThread runs fn as it is: only Linux lowers one thread's priority.
func niceThread(fn func() error) error { return recovered(fn) }
