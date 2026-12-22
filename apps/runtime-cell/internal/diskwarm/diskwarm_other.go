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

// Record does nothing off Linux.
func (r *Recorder) Record(context.Context) {}

// Save does nothing off Linux.
func (r *Recorder) Save() {}
