package protocol

import (
	"encoding/json"
	"testing"
)

// A string schema with format uri (what z.url() emits) takes only values that
// open with a scheme, as `new URL` requires; other formats keep relying on
// their pattern and add nothing here.
func TestFormatURIRequiresAScheme(t *testing.T) {
	uri, err := compileSchema(json.RawMessage(`{"type":"string","format":"uri"}`))
	if err != nil {
		t.Fatal(err)
	}
	for _, ok := range []string{"https://registry.example/v2", "http://10.0.0.1:5000", "oci+https://x"} {
		if err := uri.validate(ok, "endpoint"); err != nil {
			t.Errorf("%q refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"", "registry.example/v2", "/v2", "//registry.example", "1http://x", ":x"} {
		if err := uri.validate(bad, "endpoint"); err == nil {
			t.Errorf("%q accepted as a URL", bad)
		}
	}

	other, err := compileSchema(json.RawMessage(`{"type":"string","format":"date-time"}`))
	if err != nil {
		t.Fatal(err)
	}
	if err := other.validate("anything", "at"); err != nil {
		t.Errorf("a format other than uri added a check: %v", err)
	}
}
