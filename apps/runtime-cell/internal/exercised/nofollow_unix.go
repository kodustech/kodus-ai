//go:build unix

package exercised

import "syscall"

// noFollow opens a coverage file with no link followed and without waiting for a writer (a FIFO).
const noFollow = syscall.O_NOFOLLOW | syscall.O_NONBLOCK
