package dockercli

import (
	"context"
	"errors"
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

func TestHostLayerDiffIDsErrorsEmptyAndNull(t *testing.T) {
	run := func(f func(args []string) ([]byte, error)) CLI {
		return CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) { return f(args) }}
	}
	ctx := context.Background()
	if _, err := run(func([]string) ([]byte, error) { return nil, errors.New("boom") }).HostLayerDiffIDs(ctx); err == nil {
		t.Fatal("ls error swallowed")
	}
	if _, err := run(func(a []string) ([]byte, error) {
		if a[1] == "ls" {
			return []byte("sha256:i1\n"), nil
		}
		return nil, errors.New("gone")
	}).HostLayerDiffIDs(ctx); err == nil {
		t.Fatal("inspect error swallowed")
	}
	if set, err := run(func([]string) ([]byte, error) { return nil, nil }).HostLayerDiffIDs(ctx); err != nil || len(set) != 0 {
		t.Fatalf("empty: %v %v", set, err)
	}
	set, err := run(func(a []string) ([]byte, error) {
		if a[1] == "ls" {
			return []byte("sha256:i1\nsha256:i1\nsha256:i2\n"), nil
		}
		if strings.Count(strings.Join(a, " "), "sha256:i1") != 1 {
			t.Errorf("ids not deduplicated: %v", a)
		}
		return []byte("null\n[\"sha256:aa\"]\n"), nil
	}).HostLayerDiffIDs(ctx)
	if err != nil || len(set) != 1 {
		t.Fatalf("null: %v %v", set, err)
	}
}
