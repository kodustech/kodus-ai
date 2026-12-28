package commitsha

import (
	"strings"
	"testing"
)

func TestACommitIsAWholeSHA1OrSHA256ID(t *testing.T) {
	for s, want := range map[string]bool{
		strings.Repeat("a", 40):        true,
		strings.Repeat("0", 64):        true,
		strings.Repeat("a", 39):        false,
		strings.Repeat("a", 41):        false,
		strings.Repeat("a", 63):        false,
		strings.Repeat("a", 65):        false,
		strings.Repeat("A", 40):        false,
		strings.Repeat("g", 64):        false,
		strings.Repeat("a", 40) + "\n": false,
		"HEAD":                         false,
		"":                             false,
	} {
		if got := Valid(s); got != want {
			t.Errorf("Valid(%q) = %v", s, got)
		}
	}
}

func TestOnlyASixtyFourCharacterCommitIsSHA256(t *testing.T) {
	if !IsSHA256(strings.Repeat("a", 64)) || IsSHA256(strings.Repeat("a", 40)) || IsSHA256(strings.Repeat("g", 64)) {
		t.Fatal("the object format of a commit was misread")
	}
}
