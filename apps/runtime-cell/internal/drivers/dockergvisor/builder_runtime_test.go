package dockergvisor

import (
	"context"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
)

// A build section runs under the machines' runtime unless the cell gave the
// builder its own (a template host's runc); the machines never change runtime.
func TestBuilderRuntimeIsTheMachinesUnlessTheCellGaveOne(t *testing.T) {
	d := &Driver{cfg: Config{Runtime: "runsc"}}
	if got := d.builderRuntime(); got != "runsc" {
		t.Fatalf("no builder runtime: %q", got)
	}
	d.cfg.BuilderRuntime = "runc"
	if got := d.builderRuntime(); got != "runc" {
		t.Fatalf("a template host's builder: %q", got)
	}
	if d.cfg.Runtime != "runsc" {
		t.Fatalf("the machines' runtime moved to %q", d.cfg.Runtime)
	}
}

// The threat: the builder runs with seccomp (and, under runc, AppArmor) unconfined and BuildKit's process sandbox
// off, which only gVisor makes safe. A template host's runc builder, or a bound host's (buildSectionRuntime), ran a
// pull request's build too: only the hub kept PR claims off those hosts. Now only a setup machine (MachineSpec.Setup:
// a setup that runs no PR code) builds under runc; any other build runs under the machines' gVisor runtime, and a cell
// with no gVisor runtime to give it refuses the build.
func TestAPullRequestBuildNeverRunsInARuncBuilder(t *testing.T) {
	d, docker := bakeDriver(t)
	d.cfg.BuilderRuntime = "runc"
	setup := machine("claim-template", bakeEnv)
	asSetup(d, setup, true)
	boot(t, d, setup, sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"})
	if got := docker.builds[len(docker.builds)-1].Runtime; got != "runc" {
		t.Fatalf("a setup's build on a template host: %q", got)
	}
	pr := machine("claim-pr-runc", bakeEnv)
	boot(t, d, pr, sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"})
	if got := docker.builds[len(docker.builds)-1].Runtime; got == "runc" || got != d.cfg.Runtime {
		t.Fatalf("a PR build ran under %q (machines %q)", got, d.cfg.Runtime)
	}
	d.cfg.Runtime = "runc"
	n := len(docker.builds)
	if _, _, err := d.build(context.Background(), machine("claim-pr-runc-2", bakeEnv), []sandbox.Build{{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}}, "net", "resolv", bakeSubnet, nil, nil); err == nil || len(docker.builds) != n {
		t.Fatalf("a PR build with no gVisor runtime: err %v, builds %d -> %d", err, n, len(docker.builds))
	}
}

// The goal: on a fleet host bound to one org (BakeAdoptOrg: the VM serves that org alone, its workload already runs
// under runc), a pull request's build runs in the runc builder the host gave, rootless with BuildKit's process sandbox
// on, instead of under gVisor, which cost it 4 to 9 minutes (dev 2026-12-10). A host bound to no org keeps the rule
// above.
func TestAPullRequestBuildRunsInTheRuncBuilderOfAHostBoundToOneOrg(t *testing.T) {
	d, docker := bakeDriver(t)
	d.cfg.BuilderRuntime = "runc"
	d.cfg.BakeAdoptOrg = "org-1"
	boot(t, d, machine("claim-pr-bound", bakeEnv), sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"})
	if got := docker.builds[len(docker.builds)-1].Runtime; got != "runc" {
		t.Fatalf("a PR build on a host bound to one org ran under %q", got)
	}
	d.cfg.BakeAdoptOrg = ""
	boot(t, d, machine("claim-pr-unbound", bakeEnv), sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"})
	if got := docker.builds[len(docker.builds)-1].Runtime; got != d.cfg.Runtime {
		t.Fatalf("a PR build on a host bound to no org ran under %q (machines %q)", got, d.cfg.Runtime)
	}
}
