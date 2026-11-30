package dockercli

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
)

type launched struct {
	name string
	args []string
}

func recordingCLI(out *[]launched) CLI {
	return CLI{Bin: "docker", Run: func(_ context.Context, _ []byte, name string, args ...string) ([]byte, error) {
		*out = append(*out, launched{name, args})
		return nil, nil
	}}
}

func hostWith(t *testing.T, have ...string) {
	t.Helper()
	old := lookPath
	lookPath = func(name string) (string, error) {
		if slices.Contains(have, name) {
			return "/usr/bin/" + name, nil
		}
		return "", errors.New("not found")
	}
	t.Cleanup(func() { lookPath = old })
}

// A command run under a low-priority context goes through nice and the idle
// I/O class, so a docker save never competes with a running app.
func TestALowPriorityCommandRunsUnderNiceAndIdleIO(t *testing.T) {
	hostWith(t, "nice", "ionice")
	var got []launched
	if err := recordingCLI(&got).SaveImage(WithLowPriority(context.Background()), "img:tag", "/w/x.tar"); err != nil {
		t.Fatal(err)
	}
	want := "nice -n 19 ionice -c3 docker save -o /w/x.tar img:tag"
	if len(got) != 1 || got[0].name+" "+strings.Join(got[0].args, " ") != want {
		t.Fatalf("ran %+v, want %q", got, want)
	}
}

// A host without ionice still runs the command, under nice alone.
func TestALowPriorityCommandWithoutIonicRunsUnderNiceAlone(t *testing.T) {
	hostWith(t, "nice")
	var got []launched
	if err := recordingCLI(&got).SaveImage(WithLowPriority(context.Background()), "img:tag", "/w/x.tar"); err != nil {
		t.Fatal(err)
	}
	if got[0].name != "nice" || slices.Contains(got[0].args, "ionice") {
		t.Fatalf("ran %+v", got)
	}
}

// A host with neither runs docker as it is.
func TestALowPriorityCommandOnAHostWithNeitherRunsNormally(t *testing.T) {
	hostWith(t)
	var got []launched
	if err := recordingCLI(&got).SaveImage(WithLowPriority(context.Background()), "img:tag", "/w/x.tar"); err != nil {
		t.Fatal(err)
	}
	if got[0].name != "docker" || got[0].args[0] != "save" {
		t.Fatalf("ran %+v", got)
	}
}

// A command without the marker is never wrapped.
func TestACommandWithoutTheMarkerIsNotWrapped(t *testing.T) {
	hostWith(t, "nice", "ionice")
	var got []launched
	if err := recordingCLI(&got).SaveImage(context.Background(), "img:tag", "/w/x.tar"); err != nil {
		t.Fatal(err)
	}
	if got[0].name != "docker" {
		t.Fatalf("ran %+v", got)
	}
}

// ionice that cannot set the class (ioprio_set blocked) does not fail the
// command: it runs again under nice alone.
func TestAnIoniceThatFailsRunsTheCommandAgainUnderNiceAlone(t *testing.T) {
	hostWith(t, "nice", "ionice")
	var got []launched
	c := CLI{Bin: "docker", Run: func(_ context.Context, _ []byte, name string, args ...string) ([]byte, error) {
		got = append(got, launched{name, args})
		if slices.Contains(args, "ionice") {
			return nil, &ExitError{Command: name, Code: 1, Stderr: "ionice: ioprio_set failed: Operation not permitted"}
		}
		return nil, nil
	}}
	if err := c.SaveImage(WithLowPriority(context.Background()), "img:tag", "/w/x.tar"); err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || strings.Join(got[1].args, " ") != "-n 19 docker save -o /w/x.tar img:tag" {
		t.Fatalf("ran %+v", got)
	}
}

// A failure of docker itself is not retried.
func TestADockerFailureUnderLowPriorityIsNotRetried(t *testing.T) {
	hostWith(t, "nice", "ionice")
	calls := 0
	c := CLI{Bin: "docker", Run: func(context.Context, []byte, string, ...string) ([]byte, error) {
		calls++
		return nil, &ExitError{Command: "docker", Code: 1, Stderr: "no space left"}
	}}
	if err := c.SaveImage(WithLowPriority(context.Background()), "i", "/w/x.tar"); err == nil || calls != 1 {
		t.Fatalf("err %v after %d calls", err, calls)
	}
}
