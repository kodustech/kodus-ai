package dockergvisor

import (
	"context"
	"slices"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

type fakeDiskRecorder struct{ calls []string }

func (f *fakeDiskRecorder) Record(context.Context) { f.calls = append(f.calls, "record") }
func (f *fakeDiskRecorder) Save()                  { f.calls = append(f.calls, "save") }

// Only the setup a template is saved from records its boot, and the seal
// leaves the list: a pull request's boot records nothing, so nothing of it
// decides what another host reads.
func TestOnlyASetupsBootIsRecorded(t *testing.T) {
	d, _, _ := statefulDriver(t)
	rec := &fakeDiskRecorder{}
	d.cfg.DiskRecorder = rec
	step := func(ref driver.MachineRef, sp *spareState) {
		t.Helper()
		b := &projectBoot{d: d, ctx: context.Background(), ref: ref, sp: sp}
		if err := b.recordDisk(); err != nil {
			t.Fatal(err)
		}
	}
	step(machine("claim-pr", bakeEnv), nil)
	setup := machine("claim-setup", bakeEnv)
	asSetup(d, setup, true)
	step(setup, &spareState{})
	if len(rec.calls) != 0 {
		t.Fatalf("recorded a boot that is not the template's: %v", rec.calls)
	}
	step(setup, nil)
	if _, err := d.KeepBakeImages(context.Background()); err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(rec.calls, []string{"record", "save"}) {
		t.Fatalf("calls %v", rec.calls)
	}
}
