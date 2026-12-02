package dockergvisor

import "testing"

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
