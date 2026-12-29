package browser

import (
	"archive/tar"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"time"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"
)

// LoginGrace is how long past the script's own timeout the runner container may live.
const LoginGrace = 10 * time.Second

const maxSessionJSON = 1 << 20

// SecretFill marks a fill step whose value is a swapped credential: the runner checks the element first.
type SecretFill struct {
	Step  int    `json:"step"`
	Field string `json:"field"`
}

// LoginOutcome is what the runner's session.json says. StorageState is the raw Playwright storage state.
type LoginOutcome struct {
	OK            bool            `json:"ok"`
	Code          string          `json:"code,omitempty"`
	Step          *int            `json:"step,omitempty"`
	StorageState  json.RawMessage `json:"storageState,omitempty"`
	Authorization string          `json:"authorization,omitempty"`
}

// ErrLoginFailed is a sign-in the runner played and refused or did not complete: LoginFailure carries the closed code.
var ErrLoginFailed = errors.New("browser: sign-in failed")

// LoginFailure is the closed code (a protocol.SessionFailureCode) and the failing step of a sign-in.
type LoginFailure struct {
	Code string
	Step *int
}

func (f *LoginFailure) Error() string { return "browser: sign-in failed: " + f.Code }
func (f *LoginFailure) Unwrap() error { return ErrLoginFailed }

// RunLogin plays a script whose placeholders the caller already swapped, in the runner's login mode, and returns the
// session. session.json is read here and nowhere else: it never reaches a step result, evidence or a log.
func RunLogin(ctx context.Context, r Runner, spec RunSpec, services ServiceLister, req protocol.SessionOpenRequest, swapped []protocol.LoginStep, fills []SecretFill) (*LoginOutcome, error) {
	if r == nil || spec.Port < 1 || spec.Port > 65535 {
		return nil, errors.New("browser: login unavailable")
	}
	origin := "http://" + AppHost
	if spec.Port != 80 {
		origin += ":" + strconv.Itoa(spec.Port)
	}
	if fills == nil {
		fills = []SecretFill{}
	}
	body, err := json.Marshal(struct {
		Mode        string       `json:"mode"`
		Origin      string       `json:"origin"`
		Network     *Network     `json:"network,omitempty"`
		Script      any          `json:"script"`
		SecretFills []SecretFill `json:"secretFills"`
		Viewport    any          `json:"viewport"`
		TimeoutMs   int64        `json:"timeoutMs"`
	}{"login", origin, claimNetwork(services, spec), map[string]any{"steps": swapped, "signedIn": req.Script.SignedIn}, fills, req.Viewport, req.TimeoutMs})
	if err != nil {
		return nil, err
	}
	spec.Deadline = time.Duration(req.TimeoutMs)*time.Millisecond + LoginGrace
	ctx, cancel := context.WithTimeout(ctx, spec.Deadline)
	defer cancel()
	var stream bytes.Buffer
	if err := r.Run(ctx, spec, body, &limitWriter{w: &stream, left: maxSessionJSON + 4096}); err != nil {
		return nil, err
	}
	reader := tar.NewReader(bytes.NewReader(stream.Bytes()))
	h, err := reader.Next()
	if err != nil || h.Name != "session.json" || h.Typeflag != tar.TypeReg || h.Size < 1 || h.Size > maxSessionJSON {
		return nil, errors.New("browser: invalid session entry")
	}
	raw, ok, err := limited(reader, maxSessionJSON)
	if err != nil || !ok {
		return nil, errors.New("browser: session exceeds bound")
	}
	if _, err := reader.Next(); !errors.Is(err, io.EOF) {
		return nil, errors.New("browser: session carries extra entries")
	}
	var out LoginOutcome
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, errors.New("browser: invalid session")
	}
	if !out.OK {
		return nil, &LoginFailure{Code: out.Code, Step: out.Step}
	}
	return &out, nil
}

// Step64 is the failing step as the protocol carries it.
func (f *LoginFailure) Step64() *int64 {
	if f.Step == nil {
		return nil
	}
	v := int64(*f.Step)
	return &v
}
