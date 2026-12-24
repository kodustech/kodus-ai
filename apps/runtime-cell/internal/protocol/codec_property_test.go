package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"testing"
)

// acceptedFrames are the frames of every shared fixture the decoder accepts
// (the fixtures the TS side also accepts), and refusedFrames the others.
func fixtureFrames(t testing.TB) (accepted, refused [][]byte) {
	t.Helper()
	files, err := filepath.Glob(filepath.Join(fixturesDir, "*.json"))
	if err != nil || len(files) < 20 {
		t.Fatalf("fixtures: %v (%d files)", err, len(files))
	}
	sort.Strings(files)
	for _, file := range files {
		raw, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		var f fixture
		if err := json.Unmarshal(raw, &f); err != nil {
			t.Fatalf("%s: %v", file, err)
		}
		frame := []byte(f.Message)
		if f.Frame != nil {
			frame = []byte(*f.Frame)
		}
		if f.Expect.OK {
			accepted = append(accepted, frame)
		} else {
			refused = append(refused, frame)
		}
	}
	return accepted, refused
}

func headerOf(env Envelope) Header {
	h := Header{ID: env.ID, CellID: env.CellID}
	if env.Re != nil {
		h.Re = *env.Re
	}
	if env.ClaimID != nil {
		h.ClaimID = *env.ClaimID
	}
	if env.Traceparent != nil {
		h.Traceparent = *env.Traceparent
	}
	return h
}

// decode(encode(x)) == x: for every accepted fixture, the typed body encoded
// into a frame and decoded again is the same body under the same envelope,
// and encoding that again gives the same bytes.
func TestAcceptedFixturesSurviveEncodeThenDecode(t *testing.T) {
	accepted, _ := fixtureFrames(t)
	for i, frame := range accepted {
		m, err := Decode(frame)
		if err != nil {
			t.Fatalf("fixture %d no longer decodes: %v", i, err)
		}
		h := headerOf(m.Envelope)
		out, err := Encode(h, m.Body)
		if err != nil {
			t.Fatalf("fixture %d (%s): encode refused a body decode accepted: %v\nframe: %.300s", i, m.Envelope.Type, err, frame)
		}
		m2, err := Decode(out)
		if err != nil {
			t.Fatalf("fixture %d (%s): own frame does not decode: %v", i, m.Envelope.Type, err)
		}
		e1, e2 := m.Envelope, m2.Envelope
		e1.Body, e2.Body, e1.V, e2.V = nil, nil, 0, 0
		if !reflect.DeepEqual(e1, e2) {
			t.Fatalf("fixture %d (%s): envelope changed\n%+v\n%+v", i, m.Envelope.Type, e1, e2)
		}
		if !sameBody(t, m.Body, m2.Body) {
			t.Fatalf("fixture %d (%s): body changed\n%+v\n%+v", i, m.Envelope.Type, m.Body, m2.Body)
		}
		again, err := Encode(headerOf(m2.Envelope), m2.Body)
		if err != nil || !bytes.Equal(out, again) {
			t.Fatalf("fixture %d (%s): encoding is not stable (err %v)", i, m.Envelope.Type, err)
		}
	}
}

// Every refused fixture is refused with a *DecodeError, never another error.
func TestRefusedFixturesAreDecodeErrors(t *testing.T) {
	_, refused := fixtureFrames(t)
	for i, frame := range refused {
		_, err := Decode(frame)
		var de *DecodeError
		if !errors.As(err, &de) {
			t.Fatalf("refused fixture %d: error %v is not a *DecodeError", i, err)
		}
	}
}

func fuzzSeeds(f *testing.F) {
	accepted, refused := fixtureFrames(f)
	for _, fr := range append(accepted, refused...) {
		f.Add(fr)
	}
	for _, s := range []string{``, `{}`, `[]`, `null`, `{"v":1}`, `{"__proto__":{}}`, `{"a":1,"a":2}`, "\xff\xfe", `{"v":1,"id":"x","cellId":"c","type":"hello","body":{}}`} {
		f.Add([]byte(s))
	}
}

// The decoder takes bytes off the wire: whatever they are it returns a
// message or a *DecodeError, never panics.
func FuzzDecodeFrame(f *testing.F) {
	fuzzSeeds(f)
	f.Fuzz(func(t *testing.T, frame []byte) {
		m, err := Decode(frame)
		if err != nil {
			var de *DecodeError
			if !errors.As(err, &de) {
				t.Fatalf("not a *DecodeError: %T %v", err, err)
			}
			if m != nil {
				t.Fatal("a message and an error")
			}
			return
		}
		if m == nil || m.Body == nil {
			t.Fatal("accepted without a body")
		}
	})
}

// Whatever frame the decoder accepts, the cell can send that body back: the
// encoder (which decodes its own frame) must not refuse what the decoder took.
func FuzzAcceptedFrameCanBeEncodedAgain(f *testing.F) {
	fuzzSeeds(f)
	f.Fuzz(func(t *testing.T, frame []byte) {
		m, err := Decode(frame)
		if err != nil {
			return
		}
		out, err := Encode(headerOf(m.Envelope), m.Body)
		if err != nil {
			t.Fatalf("decode accepted a %s body that encode refuses: %v", m.Envelope.Type, err)
		}
		m2, err := Decode(out)
		if err != nil {
			t.Fatalf("own frame refused: %v", err)
		}
		if !sameBody(t, m.Body, m2.Body) {
			t.Fatalf("body changed across encode/decode\n%+v\n%+v", m.Body, m2.Body)
		}
	})
}

// sameBody compares two bodies as the wire sees them. reflect.DeepEqual would
// call an empty map and an absent one different ("env":{} is dropped by
// omitempty and reads back as nil), which the protocol does not.
func sameBody(t testing.TB, a, b any) bool {
	t.Helper()
	ja, err1 := json.Marshal(a)
	jb, err2 := json.Marshal(b)
	if err1 != nil || err2 != nil {
		t.Fatalf("marshal: %v %v", err1, err2)
	}
	var ga, gb any
	_ = json.Unmarshal(ja, &ga)
	_ = json.Unmarshal(jb, &gb)
	return reflect.DeepEqual(ga, gb)
}
