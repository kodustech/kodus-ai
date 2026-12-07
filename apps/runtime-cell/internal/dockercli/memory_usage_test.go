package dockercli

import (
	"context"
	"slices"
	"testing"
)

// The cell subtracts its own claims' memory from what the host uses at start:
// docker stats' MemUsage is summed over the ids, in every unit docker prints.
func TestMemoryUsageBytesSumsDockerStats(t *testing.T) {
	var got []string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		got = args
		return []byte("1.5GiB / 7.6GiB\n512MiB / 7.6GiB\n0B / 0B\n"), nil
	}}
	n, err := c.MemoryUsageBytes(context.Background(), "a", "b", "c")
	if err != nil || n != 1536<<20+512<<20 {
		t.Fatalf("got %d, %v", n, err)
	}
	if !slices.Equal(got, []string{"stats", "--no-stream", "--format", "{{.MemUsage}}", "a", "b", "c"}) {
		t.Fatalf("args %v", got)
	}
	for in, want := range map[string]int64{"12kB": 12000, "3.5MB": 3500000, "1KiB": 1024, "--": 0} {
		if v, err := parseByteSize(in); err != nil || v != want {
			t.Fatalf("%s: %d, %v", in, v, err)
		}
	}
	if _, err := parseByteSize("lots"); err == nil {
		t.Fatal("lots parsed")
	}
}
