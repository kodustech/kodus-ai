//go:build linux

package hostinit

import (
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"syscall"
)

// BootID is this boot's id (/proc/sys/kernel/random/boot_id); "" when unreadable.
func BootID() string {
	b, err := os.ReadFile("/proc/sys/kernel/random/boot_id")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// ReloadDockerd is `systemctl reload docker`: a SIGHUP to every dockerd, which
// reads daemon.json again (a runtime registered since) with its containers up.
func ReloadDockerd() error {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return err
	}
	n := 0
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 1 {
			continue
		}
		comm, err := os.ReadFile("/proc/" + e.Name() + "/comm")
		if err != nil || strings.TrimSpace(string(comm)) != "dockerd" {
			continue
		}
		if err := syscall.Kill(pid, syscall.SIGHUP); err != nil {
			return fmt.Errorf("reload docker: SIGHUP to dockerd %d: %w", pid, err)
		}
		n++
	}
	if n == 0 {
		return errors.New("reload docker: no dockerd is running")
	}
	return nil
}
