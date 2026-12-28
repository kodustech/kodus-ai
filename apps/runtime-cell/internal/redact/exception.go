package redact

import (
	"regexp"
	"strings"
	"unicode/utf8"
)

// The line that says why an app crashed is its first exception line, not the
// end of its stack: a webpack or Node crash prints `Error: Cannot find module`
// once, then forty frames (dev 2026-12-16: the blocker showed only the frames,
// and every repair failed same_failure). Every cut of a log for a blocker
// keeps that line beside a bounded tail. The product does the same on its side
// (libs/runtime/blockers/exception-line.ts); both read the same patterns.

// exceptionLine is a JavaScript, Java, Python or .NET exception (`Error:`,
// `TypeError:`, `Uncaught ReferenceError`, `java.lang.IllegalStateException:`,
// `ModuleNotFoundError:`), Go's `panic:` and `fatal error:`, Rust's
// `panicked at`.
var exceptionLine = regexp.MustCompile(`(?:^|[\s|:>\]])(?:Uncaught\s+)?(?:[a-z_$][\w$]*\.)*(?:[A-Z][\w$]*)?(?:Error|Exception)(?:\s*\[[^\]]*\])?:\s|(?:^|[\s|>\]])Uncaught\s|(?:^|[\s|>\]])panic:\s|(?:^|[\s|>\]])fatal error:\s|\bpanicked at\b`)

// traceback opens a Python traceback: its exception is the first line after
// it that is not indented.
var traceback = regexp.MustCompile(`Traceback \(most recent call last\):`)

// linePrefix is the service prefix compose writes before each line
// (`api-1  | `) and a leading timestamp.
var linePrefix = regexp.MustCompile(`^(?:[\w.-]+\s+\|\s?)?(?:\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?\s+)?`)

// FirstException is the index of the first exception line in lines, -1 when
// there is none. A Python traceback counts by its exception line.
func FirstException(lines []string) int { return firstException(lines, nil) }

// firstException is FirstException; read, when set, is called for every line it reads (a test counts them).
func firstException(lines []string, read func()) int {
	// A traceback whose scan reached the end found no line that is not
	// indented after it, nor will any later one: scanned once.
	tracebacksDone := false
	for i := 0; i < len(lines); i++ {
		if read != nil {
			read()
		}
		if traceback.MatchString(lines[i]) {
			if tracebacksDone {
				continue
			}
			tracebacksDone = true
			for j := i + 1; j < len(lines); j++ {
				if read != nil {
					read()
				}
				body := linePrefix.ReplaceAllString(lines[j], "")
				if strings.TrimSpace(body) != "" && body[0] != ' ' && body[0] != '\t' {
					return j
				}
			}
			continue
		}
		if exceptionLine.MatchString(lines[i]) {
			return i
		}
	}
	return -1
}

// TailKeepingException is the last n lines, with the first exception line
// first when it scrolled out of them. The lines are not changed.
func TailKeepingException(lines []string, n int) []string {
	if n <= 0 {
		return nil
	}
	if len(lines) <= n {
		return lines
	}
	at := FirstException(lines)
	if at < 0 || at >= len(lines)-n {
		return lines[len(lines)-n:]
	}
	out := make([]string, 0, n)
	out = append(out, lines[at])
	return append(out, lines[len(lines)-n+1:]...)
}

// ClipMiddleKeepingException is ClipMiddle that keeps the first exception
// line of s when the cut would drop it: the start, that line, then the end,
// within limit bytes.
func ClipMiddleKeepingException(s string, limit int) (string, bool) {
	if len(s) <= limit {
		return s, false
	}
	lines := strings.Split(s, "\n")
	at := FirstException(lines)
	if at < 0 {
		return ClipMiddle(s, limit)
	}
	exc, _ := Clip(lines[at], limit/4)
	const sep = " … "
	start := strings.Index(s, lines[at])
	head, _ := Clip(s, limit/4)
	// Already in the part ClipMiddle keeps: the plain cut holds it.
	if start >= 0 && (start+len(lines[at]) <= len(head) || start >= len(s)-(limit-len(head)-len(sep))) {
		return ClipMiddle(s, limit)
	}
	head, _ = Clip(s, limit/8)
	tail, _ := clipEnd(s, limit-len(head)-len(exc)-2*len(sep)-2)
	return head + sep + "\n" + exc + "\n" + sep + tail, true
}

// clipEnd keeps the last limit bytes of s on a rune boundary.
func clipEnd(s string, limit int) (string, bool) {
	if limit <= 0 {
		return "", len(s) > 0
	}
	if len(s) <= limit {
		return s, false
	}
	start := len(s) - limit
	for start < len(s) && !utf8.RuneStart(s[start]) {
		start++
	}
	return s[start:], true
}
