package dockergvisor

import "testing"

// A panic in the niced work comes back as an error, never down the cell.
func TestAPanicInNicedWorkIsAnError(t *testing.T) {
	if err := niceThread(func() error { panic("boom") }); err == nil {
		t.Fatal("no error from a panic")
	}
}
