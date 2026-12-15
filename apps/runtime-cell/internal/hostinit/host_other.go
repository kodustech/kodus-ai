//go:build !linux

package hostinit

import "errors"

// BootID is "" off Linux: no record of a process group is ever this boot's.
func BootID() string { return "" }

// ReloadDockerd needs /proc: Linux only.
func ReloadDockerd() error { return errors.New("reload docker: Linux only") }

// RaiseDockerNofile needs /proc: Linux only.
func RaiseDockerNofile() error { return errors.New("docker open-file limit: Linux only") }
