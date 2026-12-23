//go:build !linux

package diskwarm

import (
	"context"
	"log/slog"
)

// Read reads nothing ahead off Linux.
func Read(context.Context, *slog.Logger, string, string) {}

// Recorder records nothing off Linux.
type Recorder struct{}

// NewRecorder is a Recorder that records nothing.
func NewRecorder(*slog.Logger, string, string) *Recorder { return &Recorder{} }

// Build does nothing off Linux.
func (r *Recorder) Build() {}

// Pause does nothing off Linux.
func (r *Recorder) Pause(bool) {}

// Record does nothing off Linux.
func (r *Recorder) Record(context.Context) {}

// ReadBuild reads nothing ahead off Linux.
func (r *Recorder) ReadBuild(context.Context) {}

// Save does nothing off Linux.
func (r *Recorder) Save() {}
