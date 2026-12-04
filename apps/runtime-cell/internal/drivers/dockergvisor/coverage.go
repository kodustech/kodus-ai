package dockergvisor

import (
	"context"
	"fmt"
	"regexp"
	"slices"
	"strings"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// coverageFlushSignal is what the coverage preload listens for
// (compose.PreloadSource).
const coverageFlushSignal = "SIGUSR2"

// composeServiceName is a compose service name as compose accepts one.
var composeServiceName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)

// coverageFlushScript signals, inside one container, every Node process
// that loaded the coverage preload ($1, the preload's container path, in its
// environment) and prints how many it signalled. Only those: a Node process
// without the preload's handler (one started with its own environment) ends
// on SIGUSR2.
const coverageFlushScript = `n=0
for d in /proc/[0-9]*; do
  exe=$(readlink "$d/exe" 2>/dev/null) || continue
  case "${exe##*/}" in node|node[0-9]*) ;; *) continue ;; esac
  grep -qaF -- "$1" "$d/environ" 2>/dev/null || continue
  kill -USR2 "${d#/proc/}" 2>/dev/null && n=$((n+1))
done
echo "$n"`

// FlushCoverage has the instrumented services of a workload's project write
// what they ran so far into the claim's coverage directory and run on: in
// each service's container it signals the Node processes that loaded the
// coverage preload. The container's main process alone is not enough: an
// app started by a shell script (PID 1 bash, which ignores the signal as
// init) or by npm (whose app is a child) has its Node processes below it,
// and they never wrote what a round ran until they exited. A container with
// no shell to run the script gets the signal on its main process, as before.
func (d *Driver) FlushCoverage(ctx context.Context, ref driver.MachineRef, services []string) error {
	if driver.Role(ref.Tags[driver.TagRole]) != driver.RoleWorkload {
		return fmt.Errorf("dockergvisor: %s is not a workload", ref.MachineID)
	}
	if len(services) == 0 {
		return nil
	}
	for _, s := range services {
		if !composeServiceName.MatchString(s) {
			return fmt.Errorf("dockergvisor: %q is not a service name", s)
		}
	}
	if _, err := d.owned(ctx, ref.MachineID); err != nil {
		return err
	}
	targets := d.peek(ref.MachineID).targets
	var whole []string
	for _, s := range services {
		t, ok := targets[s]
		if !ok || t.container == "" {
			whole = append(whole, s)
			continue
		}
		out, err := d.d.ExecInput(ctx, t.container, nil, "/bin/sh", "-c", coverageFlushScript, "kodus-coverage-flush", sandbox.CoveragePreloadTarget)
		if err != nil {
			whole = append(whole, s)
			continue
		}
		d.log().Debug("coverage.flush", "machine", ref.MachineID, "service", s, "signalled", strings.TrimSpace(string(out)))
	}
	if len(whole) == 0 {
		return nil
	}
	project, _ := d.projectOf(ref.MachineID)
	if err := d.d.ComposeKill(ctx, project, coverageFlushSignal, whole...); err != nil {
		return fmt.Errorf("dockergvisor: flush coverage: %w", err)
	}
	return nil
}

// CoverageServices are the services the machine's last Up instrumented.
func (d *Driver) CoverageServices(ref driver.MachineRef) []string {
	return slices.Clone(d.peek(ref.MachineID).coverage)
}

var _ driver.CoverageFlusher = (*Driver)(nil)
