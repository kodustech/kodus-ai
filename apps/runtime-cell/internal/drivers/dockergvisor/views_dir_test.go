package dockergvisor

import "testing"

func TestUseViewsDirNeverOverridesAReflinkClone(t *testing.T) {
	cases := []struct {
		viewsDir, picked string
		want             bool
	}{
		{"/root/kodus-cell/views", "clone", false},
		{"/root/kodus-cell/views", "overlay", true},
		{"", "overlay", false},
		{"", "clone", false},
	}
	for _, c := range cases {
		if got := useViewsDir(c.viewsDir, c.picked); got != c.want {
			t.Errorf("useViewsDir(%q, %q) = %v, want %v", c.viewsDir, c.picked, got, c.want)
		}
	}
}
