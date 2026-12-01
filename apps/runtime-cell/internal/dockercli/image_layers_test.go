package dockercli

import (
	"context"
	"strings"
	"testing"
)

// The host's layer set is every diff id of every image the daemon lists, read without pulling.
func TestHostLayerDiffIDsAreEveryLayerOfEveryLocalImage(t *testing.T) {
	var calls [][]string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		calls = append(calls, args)
		if args[1] == "ls" {
			return []byte("sha256:i1\nsha256:i2\n"), nil
		}
		return []byte(`["sha256:aa","sha256:bb"]` + "\n" + `["sha256:bb","sha256:cc"]` + "\n"), nil
	}}
	set, err := c.HostLayerDiffIDs(context.Background())
	if err != nil || len(set) != 3 {
		t.Fatalf("set %v err %v", set, err)
	}
	if got := strings.Join(calls[1], " "); !strings.Contains(got, "sha256:i1 sha256:i2") || strings.Contains(got, "pull") {
		t.Fatalf("inspect args %q", got)
	}
}
