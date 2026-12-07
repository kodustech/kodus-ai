package dockercli

import (
	"context"
	"strings"
	"testing"
)

// The labels of several images come back in one inspect, one map per image in order, and an answer that does not
// cover every image is refused rather than read as "no labels" (an image the check would then never see).
func TestImagesLabelsReadsEveryImageInOneCall(t *testing.T) {
	calls := 0
	idA, idB := "sha256:"+strings.Repeat("a", 64), "sha256:"+strings.Repeat("b", 64)
	answer := `{"id":"` + idA + `","labels":{"kodus.machine":"x"}}` + "\n" + `{"id":"` + idB + `","labels":null}` + "\n"
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		calls++
		if strings.Join(args[:4], " ") != `image inspect --format {"id":{{json .Id}},"labels":{{json .Config.Labels}}}` {
			t.Fatalf("args %v", args)
		}
		return []byte(answer), nil
	}}
	got, err := c.ImagesLabels(context.Background(), "a", "b")
	if err != nil || calls != 1 || len(got) != 2 || got[0].Labels["kodus.machine"] != "x" || got[0].ID != idA || got[1].Labels != nil || got[1].ID != idB {
		t.Fatalf("%v %v after %d calls", got, err, calls)
	}
	answer = `{"id":"` + idA + `","labels":null}` + "\n"
	if _, err := c.ImagesLabels(context.Background(), "a", "b"); err == nil {
		t.Fatal("an answer for one of two images was taken")
	}
	answer = `{"id":"","labels":null}` + "\n" + `{"id":"` + idB + `","labels":null}` + "\n"
	if _, err := c.ImagesLabels(context.Background(), "a", "b"); err == nil {
		t.Fatal("an image with no content id was taken: nothing could pin what runs to it")
	}
}
