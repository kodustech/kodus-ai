package dockercli

import "testing"

func TestExitErrorLabelNamesTheContainerNotTheArgv(t *testing.T) {
	e := &ExitError{Command: "docker run --rm --name kodus-build-x-1 -v /host/claims/c1:/ctx:ro img", Code: 125}
	if got := e.Label(); got != "docker run kodus-build-x-1" {
		t.Fatalf("label: %q", got)
	}
}
