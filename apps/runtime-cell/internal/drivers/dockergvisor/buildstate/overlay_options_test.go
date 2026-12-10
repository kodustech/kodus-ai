package buildstate

import "testing"

func TestOverlayOptionsAddVolatileOnlyWhenAsked(t *testing.T) {
	if got := overlayOptions("/l", "/u", "/w", false); got != "lowerdir=/l,upperdir=/u,workdir=/w" {
		t.Fatalf("plain view: %q", got)
	}
	if got := overlayOptions("/l", "/u", "/w", true); got != "lowerdir=/l,upperdir=/u,workdir=/w,volatile" {
		t.Fatalf("volatile view: %q", got)
	}
}
