package redact

import (
	"fmt"
	"strings"
	"unicode/utf16"
)

// percentKept is the punctuation each common percent-encoder leaves as it
// is, beside letters and digits: ECMAScript's encodeURIComponent, RFC 3986
// unreserved (PHP rawurlencode, Python quote with no safe set, Go
// PathEscape for these bytes), the form serializer of the URL standard
// (URLSearchParams, Java URLEncoder) and PHP urlencode.
var percentKept = [...]string{"-_.!~*'()", "-_.~", "-_.*", "-_."}

// moreSpellings is the ordinary ways a host writes a value back that
// Variants (the port of the TS original) does not know:
//
//   - percent-encoding by each encoder of percentKept, with a space as %20
//     or as + (form encoding), with / encoded or kept (a path-safe quote),
//     in either hex case;
//   - a JSON string with / written \/ (PHP json_encode), with every
//     character outside ASCII \u-escaped (Python json.dumps, PHP), with
//     both, and with < > & \u-escaped (Go encoding/json).
//
// The count is bounded whatever the value: at most 4 x 2 x 2 x 2 percent
// forms and 4 JSON forms, and a form equal to one already known adds
// nothing, so a value of letters, digits, - and _ adds none.
//
// Not covered: HTML entities (named, decimal and hex forms multiply),
// arbitrary mixed case, \u escapes in upper-case hex, and an encoder that
// keeps other reserved characters (: @ , ; = and the like).
func moreSpellings(secret string) []string {
	var out []string
	for _, kept := range percentKept {
		for _, slash := range []string{"", "/"} {
			for _, plus := range []bool{false, true} {
				p := percentForm(secret, kept+slash, plus)
				out = append(out, p, lowerPercent(p))
			}
		}
	}
	return append(out,
		jsonForm(secret, true, false, false),
		jsonForm(secret, false, true, false),
		jsonForm(secret, true, true, false),
		jsonForm(secret, false, false, true),
	)
}

// percentForm is s with every byte %XX (upper case) except letters, digits
// and the bytes of kept; plus writes a space as +.
func percentForm(s, kept string, plus bool) string {
	var out strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || strings.IndexByte(kept, c) >= 0:
			out.WriteByte(c)
		case c == ' ' && plus:
			out.WriteByte('+')
		default:
			fmt.Fprintf(&out, "%%%02X", c)
		}
	}
	return out.String()
}

// jsonForm is the body of s as a JSON string, as jsonStringBody writes it,
// with / as \/ (slash), every character past U+007F as \uXXXX per UTF-16
// code unit (ascii), and < > & U+2028 U+2029 as \uXXXX (html).
func jsonForm(s string, slash, ascii, html bool) string {
	var out strings.Builder
	for _, r := range s {
		switch {
		case r == '/' && slash:
			out.WriteString(`\/`)
		case ascii && r > 0xFFFF:
			hi, lo := utf16.EncodeRune(r)
			fmt.Fprintf(&out, `\u%04x\u%04x`, hi, lo)
		case ascii && r > 0x7f, html && (r == '<' || r == '>' || r == '&' || r == 0x2028 || r == 0x2029):
			fmt.Fprintf(&out, `\u%04x`, r)
		default:
			out.WriteString(jsonStringBody(string(r)))
		}
	}
	return out.String()
}
