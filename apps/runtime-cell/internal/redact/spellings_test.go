package redact

import (
	"bytes"
	"strings"
	"testing"
)

// The ways a host ordinarily writes a value back are masked like the value
// itself: each is written here by hand, as the encoder named would give it.
func TestOrdinarySpellingsOfAValueAreMasked(t *testing.T) {
	const ascii = "Ab3/xY+z9 Q=k!w"   // synthetic
	const wide = "pä/ss<w&rd-0123"    // synthetic, one character outside ASCII
	const punct = "k~1*(a)'b/c d-9_." // synthetic, every byte the encoders disagree on
	for _, c := range []struct{ name, secret, shown string }{
		{"JSON with the slash escaped", ascii, `Ab3\/xY+z9 Q=k!w`},
		{"form encoding", ascii, "Ab3%2FxY%2Bz9+Q%3Dk%21w"},
		{"form encoding, lower hex", ascii, "Ab3%2fxY%2bz9+Q%3dk%21w"},
		{"encodeURIComponent with + for a space", ascii, "Ab3%2FxY%2Bz9+Q%3Dk!w"},
		{"RFC 3986 percent-encoding", ascii, "Ab3%2FxY%2Bz9%20Q%3Dk%21w"},
		{"RFC 3986 percent-encoding, lower hex", ascii, "Ab3%2fxY%2bz9%20Q%3dk%21w"},
		{"percent-encoding that keeps the slash", ascii, "Ab3/xY%2Bz9%20Q%3Dk%21w"},
		{"form encoding that keeps the slash", ascii, "Ab3/xY%2Bz9+Q%3Dk%21w"},
		{"RFC 3986, every reserved mark", punct, "k~1%2A%28a%29%27b%2Fc%20d-9_."},
		{"URL standard form serializer", punct, "k%7E1*%28a%29%27b%2Fc+d-9_."},
		{"PHP urlencode", punct, "k%7E1%2A%28a%29%27b%2Fc+d-9_."},
		{"JSON in ASCII", wide, `p` + "\\" + `u00e4/ss<w&rd-0123`},
		{"JSON in ASCII with the slash escaped", wide, `p` + "\\" + `u00e4\/ss<w&rd-0123`},
		{"JSON with < and & escaped", wide, `pä/ss` + "\\" + `u003cw` + "\\" + `u0026rd-0123`},
	} {
		t.Run(c.name, func(t *testing.T) {
			secrets := []string{c.secret}
			text := `{"echo":"` + c.shown + `","n":1}`
			const want = `{"echo":"***","n":1}`
			if got := Mask(text, secrets, "***"); got != want {
				t.Fatalf("Mask gave %q", got)
			}
			if !Contains([]byte(text), secrets) {
				t.Fatal("Contains did not see it")
			}
			if found, err := ReaderContains(strings.NewReader(text), secrets); err != nil || !found {
				t.Fatalf("ReaderContains: %v %v", found, err)
			}
			// The stream gives the same answer wherever the chunks end.
			for chunk := 1; chunk <= len(text); chunk++ {
				var out bytes.Buffer
				w := NewMaskingWriter(&out, secrets, "***")
				for i := 0; i < len(text); i += chunk {
					_, _ = w.Write([]byte(text[i:min(i+chunk, len(text))]))
				}
				_ = w.Close()
				if out.String() != want {
					t.Fatalf("chunk %d: the stream gave %q", chunk, out.String())
				}
			}
		})
	}
}

// The stream keeps back enough for the longest spelling: a spelling longer
// than any Variants gives, cut at every position, is still masked whole.
func TestTheStreamHoldsBackEnoughForTheLongestSpelling(t *testing.T) {
	secret := strings.Repeat("!*()", 8) // each byte is three in RFC 3986 percent-encoding
	longest := spellings([]string{secret})[0]
	for _, v := range Variants(secret) {
		if len(v) >= len(longest) {
			t.Fatalf("no spelling is longer than the variant of %d bytes", len(v))
		}
	}
	text := "a " + longest + " b"
	for cutAt := 1; cutAt < len(text); cutAt++ {
		var out bytes.Buffer
		w := NewMaskingWriter(&out, []string{secret}, "***")
		_, _ = w.Write([]byte(text[:cutAt]))
		_, _ = w.Write([]byte(text[cutAt:]))
		_ = w.Close()
		if out.String() != "a *** b" {
			t.Fatalf("cut at %d: %q", cutAt, out.String())
		}
	}
}

// The number of spellings is bounded for any value, and a value of letters,
// digits, - and _ has none beyond its variants and its two cases.
func TestTheNumberOfSpellingsIsBounded(t *testing.T) {
	const maxSpellings = 64
	for _, secret := range []string{
		"k~1*(a)'b/c d-9_.<&>\"\\ä \U0001F511",
		strings.Repeat("/ +=!~*'()<>&\"\\ä", 40),
		"Ab3/xY+z9 Q=k!w",
	} {
		if n := len(spellings([]string{secret})); n > maxSpellings {
			t.Errorf("%d spellings for %q", n, secret)
		}
	}
	plain := "Kodus-Test_AbCdEf0123456789"
	want := map[string]bool{strings.ToLower(plain): true, strings.ToUpper(plain): true}
	for _, v := range Variants(plain) {
		want[v] = true
	}
	if got := spellings([]string{plain}); len(got) != len(want) {
		t.Errorf("%d spellings for a plain token, %d variants and cases", len(got), len(want))
	}
}

// Text that only resembles a value is left alone.
func TestOtherTextKeepsItsContent(t *testing.T) {
	secret := "Ab3/xY+z9 Q=k!w"
	for _, text := range []string{
		"Ab3 xY z9 Q k w",
		`{"path":"\/v1\/items","q":"a+b%20c%2Fd"}`,
		"Ab3%2FxY%2Bz9",
	} {
		if got := Mask(text, []string{secret}, "***"); got != text {
			t.Errorf("Mask(%q) = %q", text, got)
		}
	}
}
