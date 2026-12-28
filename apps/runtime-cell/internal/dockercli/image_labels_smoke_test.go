//go:build dockersmoke

package dockercli

import (
	"context"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"testing"
	"time"
)

// An image whose config carries no labels (most public service images, pgvector/pgvector:pg16 among them) is read as
// "no labels" by a real Docker CLI. A field the typed inspect result does not have (`.Id`) sends the CLI to its raw
// JSON fallback, which refuses any missing key, and Docker 29 leaves Labels out of an image that has none: every
// compose project with such a service failed to boot (dev 2026-12-09, cell base revision 14, `compose_up`).
//
// Opt in, never part of `go test`:
//
//	KGR_DOCKER_SMOKE=1 go test -tags dockersmoke -run TestSmokeImagesLabelsOfAnImageWithNoLabels -v ./internal/dockercli/
func TestSmokeImagesLabelsOfAnImageWithNoLabels(t *testing.T) {
	if os.Getenv("KGR_DOCKER_SMOKE") != "1" {
		t.Skip("KGR_DOCKER_SMOKE=1 not set")
	}
	if _, err := exec.LookPath("docker"); err != nil {
		t.Skip("no docker")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
	defer cancel()
	ref := "kgr-no-labels:" + strconv.FormatInt(time.Now().UnixNano(), 36)
	// An empty filesystem imported as an image: no pull, and a config with no Labels key.
	imp := exec.CommandContext(ctx, "docker", "import", "-", ref)
	imp.Stdin = strings.NewReader(strings.Repeat("\x00", 1024))
	if out, err := imp.CombinedOutput(); err != nil {
		t.Fatalf("docker import: %v\n%s", err, out)
	}
	t.Cleanup(func() { _ = exec.Command("docker", "image", "rm", "-f", ref).Run() })

	got, err := CLI{}.ImagesLabels(ctx, ref)
	if err != nil {
		t.Fatalf("an image with no labels was not read: %v", err)
	}
	if len(got) != 1 || len(got[0].Labels) != 0 || !imageIDRE.MatchString(got[0].ID) {
		t.Fatalf("got %+v", got)
	}
	labels, err := CLI{}.ImageLabels(ctx, ref)
	if err != nil || len(labels) != 0 {
		t.Fatalf("labels %v, err %v", labels, err)
	}
}
