//go:build linux

package hostinit

import (
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"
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
	pids, err := pidsNamed("dockerd")
	if err != nil {
		return err
	}
	for _, pid := range pids {
		if err := syscall.Kill(pid, syscall.SIGHUP); err != nil {
			return fmt.Errorf("reload docker: SIGHUP to dockerd %d: %w", pid, err)
		}
	}
	if len(pids) == 0 {
		return errors.New("reload docker: no dockerd is running")
	}
	return nil
}

// RaiseDockerNofile is a Config.RaiseDockerNofile: every running dockerd and
// containerd gets fs.nr_open as its open-file limit, soft and hard (what
// systemd gives LimitNOFILE=infinity). Only ever raised; what they start from
// now on inherits it.
func RaiseDockerNofile() error {
	b, err := os.ReadFile("/proc/sys/fs/nr_open")
	if err != nil {
		return err
	}
	n, err := strconv.ParseUint(strings.TrimSpace(string(b)), 10, 64)
	if err != nil {
		return fmt.Errorf("fs.nr_open: %w", err)
	}
	pids, err := pidsNamed("dockerd", "containerd")
	if err != nil {
		return err
	}
	var errs []error
	for _, pid := range pids {
		var cur unix.Rlimit
		if err := unix.Prlimit(pid, unix.RLIMIT_NOFILE, nil, &cur); err != nil {
			errs = append(errs, fmt.Errorf("pid %d: %w", pid, err))
			continue
		}
		if cur.Cur >= n && cur.Max >= n {
			continue
		}
		want := unix.Rlimit{Cur: max(cur.Cur, n), Max: max(cur.Max, n)}
		if err := unix.Prlimit(pid, unix.RLIMIT_NOFILE, &want, nil); err != nil {
			errs = append(errs, fmt.Errorf("pid %d: %w", pid, err))
		}
	}
	return errors.Join(errs...)
}

// pidsNamed lists the processes (never pid 1) whose comm is one of names.
func pidsNamed(names ...string) ([]int, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, err
	}
	var pids []int
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 1 {
			continue
		}
		comm, err := os.ReadFile("/proc/" + e.Name() + "/comm")
		if err == nil && slices.Contains(names, strings.TrimSpace(string(comm))) {
			pids = append(pids, pid)
		}
	}
	return pids, nil
}
