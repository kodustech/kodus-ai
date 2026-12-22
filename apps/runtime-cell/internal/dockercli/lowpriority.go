package dockercli

import (
	"context"
	"errors"
	"log/slog"
	"os/exec"
	"slices"
	"strings"
	"sync"
)

type lowPriorityKey struct{}

// WithLowPriority marks the commands run under ctx as background work: they
// run under nice (lowest CPU priority) and the idle I/O class, so a long
// docker save never takes the CPU or the disk from an app that is booting.
func WithLowPriority(ctx context.Context) context.Context {
	return context.WithValue(ctx, lowPriorityKey{}, true)
}

// LowPriority is whether WithLowPriority marked ctx.
func LowPriority(ctx context.Context) bool {
	v, _ := ctx.Value(lowPriorityKey{}).(bool)
	return v
}

// lookPath finds the launchers on the host (a test replaces it).
var lookPath = exec.LookPath

var warnMissing sync.Once

// lowPriorityArgv is the command behind the launchers the host has: nice
// then ionice (class 3, idle). A host without ionice runs under nice alone,
// and one with neither runs the command as it is; either is logged once.
func lowPriorityArgv(name string, args []string, idleIO bool) (string, []string) {
	_, errNice := lookPath("nice")
	_, errIonice := lookPath("ionice")
	if !idleIO {
		errIonice = errors.New("ionice failed to set the class")
	}
	if (errNice != nil || errIonice != nil) && idleIO {
		warnMissing.Do(func() {
			slog.Warn("dockercli.low_priority.degraded", "nice", errNice == nil, "ionice", errIonice == nil)
		})
	}
	argv := append([]string{name}, args...)
	if errIonice == nil {
		argv = append([]string{"ionice", "-c3"}, argv...)
	}
	if errNice == nil {
		argv = append([]string{"-n", "19"}, argv...)
		return "nice", argv
	}
	return argv[0], argv[1:]
}

// runLowPriority runs the command under the launchers. When ionice itself
// fails (the host blocks ioprio_set) it runs the command again under nice
// alone, logged: a background save is never lost to a missing privilege.
func runLowPriority(ctx context.Context, r CommandRunner, stdin []byte, bin string, args []string) ([]byte, error) {
	name, argv := lowPriorityArgv(bin, args, true)
	out, err := r(ctx, stdin, name, argv...)
	var exit *ExitError
	if err != nil && errors.As(err, &exit) && strings.Contains(exit.Stderr, "ioprio_set") && slices.Contains(argv, "ionice") {
		slog.Warn("dockercli.low_priority.ionice_failed", "err", err)
		name, argv = lowPriorityArgv(bin, args, false)
		return r(ctx, stdin, name, argv...)
	}
	return out, err
}
