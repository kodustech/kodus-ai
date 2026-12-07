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
	answer := "{\"kodus.machine\":\"x\"}\nnull\n"
	c := CLI{Run: func(_ context.Context, _ []byte, _ string, args ...string) ([]byte, error) {
		calls++
		if strings.Join(args[:4], " ") != "image inspect --format {{json .Config.Labels}}" {
			t.Fatalf("args %v", args)
		}
		return []byte(answer), nil
	}}
	got, err := c.ImagesLabels(context.Background(), "a", "b")
	if err != nil || calls != 1 || len(got) != 2 || got[0]["kodus.machine"] != "x" || got[1] != nil {
		t.Fatalf("%v %v after %d calls", got, err, calls)
	}
	answer = "null\n"
	if _, err := c.ImagesLabels(context.Background(), "a", "b"); err == nil {
		t.Fatal("an answer for one of two images was taken")
	}
}
