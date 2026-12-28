package redact

import "testing"

// A tail starts at a whole word, within its limit, and never cuts a character.
func TestTailStartsAtAWholeWord(t *testing.T) {
	for _, tc := range []struct {
		s     string
		limit int
		want  string
	}{
		{"short", 10, "short"},
		{"first value-01 last", 7, "last"},
		{"first last", 4, "last"},
		{"first\nlast", 7, "last"},
		{"oneword-longer-than-the-limit", 5, "limit"},
		{"cut-here \n", 5, "ere \n"},
		{"ééé", 3, "é"},
	} {
		if got := Tail(tc.s, tc.limit); got != tc.want {
			t.Errorf("Tail(%q, %d) = %q, want %q", tc.s, tc.limit, got, tc.want)
		}
	}
}
