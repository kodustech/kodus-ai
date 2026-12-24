package dockergvisor

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/compose/sandbox"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

type fakeDiskRecorder struct {
	calls []string
	read  chan struct{}
	// ended, when set, makes a read last until its context ends, and closes then.
	ended chan struct{}
}

func (f *fakeDiskRecorder) Record(context.Context) { f.calls = append(f.calls, "record") }
func (f *fakeDiskRecorder) Build()                 { f.calls = append(f.calls, "build") }
func (f *fakeDiskRecorder) Pause(on bool)          { f.calls = append(f.calls, fmt.Sprint("pause ", on)) }

func (f *fakeDiskRecorder) ReadBuild(ctx context.Context) {
	f.read <- struct{}{}
	if f.ended != nil {
		<-ctx.Done()
		close(f.ended)
	}
}
func (f *fakeDiskRecorder) Save() { f.calls = append(f.calls, "save") }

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

// A setup's builds are recorded up to their export, which reads every layer
// whole; a pull request's build touches no recording, and reads ahead what the
// setup's needed.
func TestASetupsBuildIsRecordedUpToItsExport(t *testing.T) {
	d, docker, _ := statefulDriver(t)
	rec := &fakeDiskRecorder{read: make(chan struct{}, 2)}
	d.cfg.DiskRecorder = rec
	docker.buildOutput = []string{"#6 [2/2] RUN npm ci", "#6 DONE 1.0s", "#7 exporting to image", "#7 exporting layers"}
	build := sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}
	setup := machine("claim-setup", bakeEnv)
	asSetup(d, setup, true)
	boot(t, d, setup, build)
	if !slices.Equal(rec.calls, []string{"pause false", "pause true"}) {
		t.Fatalf("calls %v", rec.calls)
	}
	rec.calls = nil
	boot(t, d, machine("claim-pr", bakeEnv), sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"})
	if len(rec.calls) != 0 {
		t.Fatalf("a pull request's build: %v", rec.calls)
	}
	select {
	case <-rec.read:
	case <-time.After(5 * time.Second):
		t.Fatal("a pull request's build read nothing ahead")
	}
	if len(rec.read) != 0 {
		t.Fatal("the setup's build read ahead too")
	}
}

// A build that ends before its list is read ends the reading: the app starts
// next, on the same disk, while the claim's own context lives on.
func TestTheReadAheadEndsWithTheBuild(t *testing.T) {
	d, _, _ := statefulDriver(t)
	rec := &fakeDiskRecorder{read: make(chan struct{}, 1), ended: make(chan struct{})}
	d.cfg.DiskRecorder = rec
	build := sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}
	if _, _, err := d.runBuild(context.Background(), machine("claim-pr", bakeEnv), build, "tag", "net", "resolv", bakeSubnet, nil); err != nil {
		t.Fatal(err)
	}
	select {
	case <-rec.ended:
	case <-time.After(5 * time.Second):
		t.Fatal("still reading after the build")
	}
}

// The build state learns that more builds follow only when the project has more
// than one image to build.
func TestOnlyAProjectOfSeveralImagesBuildsSeveral(t *testing.T) {
	d, _, _ := statefulDriver(t)
	states := &goneStates{}
	d.states = states
	one := sandbox.Build{Service: "api", Context: project(t), Dockerfile: "Dockerfile"}
	boot(t, d, machine("claim-one", bakeEnv), one)
	if len(states.several) != 0 {
		t.Fatalf("one image: %v", states.several)
	}
	ref := machine("claim-two", bakeEnv)
	boot(t, d, ref, one, sandbox.Build{Service: "worker", Context: project(t), Dockerfile: "Dockerfile.worker"})
	if !slices.Equal(states.several, []string{ref.MachineID}) {
		t.Fatalf("two images: %v", states.several)
	}
}
