//go:build linux

package coverage

import "syscall"

// fill is statfs(2) of the coverage directory: its bytes and inodes, used
// and free to the services (a tmpfs of the cell's making: Tmpfs).
func fill(dir string) (Fill, bool) {
	var st syscall.Statfs_t
	if syscall.Statfs(dir, &st) != nil || st.Blocks == 0 {
		return Fill{}, false
	}
	bsize := uint64(st.Bsize) //nolint:gosec // G115: the block size is positive
	total := uint64(st.Blocks) * bsize
	free := uint64(st.Bavail) * bsize
	return Fill{Used: total - min(free, total), Total: total, FreeInodes: uint64(st.Ffree)}, true
}
