package dockercli

import (
	"context"
	"slices"
	"strings"
	"testing"
)

// A compose file names its services, and a name may start with a dash. logs
// and port used to put the name where docker reads flags: a service named
// "--follow" turned the cell's log read into a follow, and one named "-f"
// was refused as an unknown flag. Both now end the flags before the name.
func TestComposeLogsAndPortNameTheServiceAfterTheFlags(t *testing.T) {
	var ran [][]string
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		ran = append(ran, slices.Clone(args))
		return []byte("127.0.0.1:55001\n"), nil
	}}
	if _, err := c.ComposeLogs(context.Background(), "p", "--follow", 20); err != nil {
		t.Fatal(err)
	}
	if _, err := c.ComposePort(context.Background(), "p", "-f", 8080); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"compose -p p logs --no-color --no-log-prefix --tail 20 -- --follow",
		"compose -p p port -- -f 8080",
	}
	for i, argv := range ran {
		if got := strings.Join(argv, " "); got != want[i] {
			t.Fatalf("ran  %q\nwant %q", got, want[i])
		}
	}
	if len(ran) != len(want) {
		t.Fatalf("ran %d commands, want %d", len(ran), len(want))
	}
}
