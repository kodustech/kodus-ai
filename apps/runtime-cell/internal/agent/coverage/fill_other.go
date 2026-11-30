//go:build !linux

package coverage

// fill: a host that caps nothing (Tmpfs) has no fill to read.
func fill(string) (Fill, bool) { return Fill{}, false }
