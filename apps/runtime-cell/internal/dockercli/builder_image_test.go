package dockercli

import (
	"os"
	"strings"
	"testing"
)

// rootlesskit maps the builder's user namespace through newuidmap and
// newgidmap. Their file capabilities do not survive every copy of a host's
// image store (a base disk image drops xattrs, and newuidmap then fails with
// "Could not set caps"), so the image must also make them setuid.
func TestTheBuilderImageMakesNewuidmapSetuid(t *testing.T) {
	b, err := os.ReadFile("../../builder-image/Dockerfile")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b), "chmod u+s /usr/bin/newuidmap /usr/bin/newgidmap") {
		t.Fatal("the builder image does not make newuidmap and newgidmap setuid")
	}
}
