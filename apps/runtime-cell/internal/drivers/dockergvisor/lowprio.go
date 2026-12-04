package dockergvisor

import "fmt"

// recovered runs fn and returns a panic in it as an error, so work on a
// goroutine of its own never takes the cell down.
func recovered(fn func() error) (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("dockergvisor: panic in image work: %v", r)
		}
	}()
	return fn()
}
