package redact

import (
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"
)

func frames(n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = fmt.Sprintf("    at Object.<anonymous> (/app/node_modules/webpack/lib/x%d.js:1:1)", i)
	}
	return out
}

func TestFirstExceptionFindsEachLanguagesLine(t *testing.T) {
	for _, line := range []string{
		"Error: Cannot find module ./config",
		"TypeError: Cannot read properties of undefined",
		"Uncaught ReferenceError: window is not defined",
		`Module not found: Error: Can't resolve "./x"`,
		"java.lang.IllegalStateException: no bean",
		"panic: runtime error: index out of range",
		"fatal error: all goroutines are asleep - deadlock!",
		"thread 'main' panicked at src/main.rs:3:5",
		"api-1  | Error [ERR_MODULE_NOT_FOUND]: Cannot find package",
	} {
		if got := FirstException(append([]string{"starting", line}, frames(3)...)); got != 1 {
			t.Errorf("%q: index %d", line, got)
		}
	}
}

func TestFirstExceptionTakesAPythonTracebacksExceptionLine(t *testing.T) {
	lines := []string{"boot", "Traceback (most recent call last):", `  File "/app/main.py", line 3, in <module>`, "    import nope", "ModuleNotFoundError: No module named nope", "exit"}
	if got := FirstException(lines); got != 4 {
		t.Fatalf("index %d", got)
	}
	custom := []string{"Traceback (most recent call last):", `  File "/app/x.py", line 1`, "django.core.exceptions.ImproperlyConfigured: SECRET_KEY must not be empty"}
	if got := FirstException(custom); got != 2 {
		t.Fatalf("index %d", got)
	}
	if got := FirstException([]string{"npm error code 1", "ERROR: failed to solve", "no errors: 0 found"}); got != -1 {
		t.Fatalf("ordinary output read as an exception at %d", got)
	}
}

// A log of tracebacks that never reach their exception line is read once, not once per traceback.
// Many open tracebacks are read once, not once each: the work is counted in lines read, never in wall time (a bound
// in seconds does not hold under -race on a shared runner).
func TestFirstExceptionReadsManyOpenTracebacksOnce(t *testing.T) {
	lines := make([]string, 0, 4000)
	for i := 0; i < 2000; i++ {
		lines = append(lines, "  Traceback (most recent call last):", "  frame")
	}
	reads := 0
	if got := firstException(lines, func() { reads++ }); got != -1 {
		t.Fatalf("index %d", got)
	}
	if reads > 2*len(lines) {
		t.Fatalf("%d lines read for %d lines", reads, len(lines))
	}
}

func TestTailKeepingExceptionPutsTheLineBeforeTheTail(t *testing.T) {
	lines := append([]string{"> webpack", "Error: Cannot find module ./config"}, frames(60)...)
	out := TailKeepingException(lines, 20)
	if len(out) != 20 || out[0] != "Error: Cannot find module ./config" || out[19] != lines[len(lines)-1] {
		t.Fatalf("out %q", out)
	}
	late := append(frames(30), "Error: late")
	if got := TailKeepingException(late, 5); strings.Join(got, "|") != strings.Join(late[len(late)-5:], "|") {
		t.Fatalf("got %q", got)
	}
}

func TestClipMiddleKeepingExceptionStaysWithinTheLimit(t *testing.T) {
	s := "service app exited\n" + strings.Repeat("noise line é\n", 300) + "Error: Cannot find module ./config\n" + strings.Join(frames(300), "\n")
	out, cut := ClipMiddleKeepingException(s, 4096)
	if !cut || len(out) > 4096 || !utf8.ValidString(out) {
		t.Fatalf("cut %v, %d bytes, valid %v", cut, len(out), utf8.ValidString(out))
	}
	if !strings.HasPrefix(out, "service app exited") || !strings.Contains(out, "Error: Cannot find module ./config") || !strings.HasSuffix(out, "x299.js:1:1)") {
		t.Fatalf("out %q", out)
	}
	// No exception line, or one the plain cut keeps: the plain cut.
	plain := strings.Repeat("a", 5000)
	if a, _ := ClipMiddleKeepingException(plain, 4096); a != func() string { b, _ := ClipMiddle(plain, 4096); return b }() {
		t.Fatal("not the plain cut")
	}
}
