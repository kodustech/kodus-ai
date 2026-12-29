// Package protocol is the Go side of @kodus/runtime-protocol: the envelope,
// the message bodies (generated from the TS JSON Schema) and a decoder that
// refuses what the TS decoder refuses, with the same error codes.
package protocol

//go:generate go run ./gen -in schema/protocol.schema.json -out types_gen.go

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"sync"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/commitsha"
)

//go:embed schema/protocol.schema.json
var schemaDoc []byte

type DecodeErrorCode string

const (
	CodeFrameTooLarge      DecodeErrorCode = "frame_too_large"
	CodeInvalidJSON        DecodeErrorCode = "invalid_json"
	CodeDuplicateKey       DecodeErrorCode = "duplicate_key"
	CodeTooDeep            DecodeErrorCode = "too_deep"
	CodeInvalidEnvelope    DecodeErrorCode = "invalid_envelope"
	CodeUnsupportedVersion DecodeErrorCode = "unsupported_version"
	CodeInvalidBody        DecodeErrorCode = "invalid_body"
)

// DecodeError is what the receiver turns into a nack (S-30).
type DecodeError struct {
	Code    DecodeErrorCode
	Message string
}

// ErrRefusedToSend marks a frame the cell's own encoder refused (it would
// not pass the schema): sending it again cannot succeed.
var ErrRefusedToSend = errors.New("protocol: refusing to send")

func (e *DecodeError) Error() string { return string(e.Code) + ": " + e.Message }

// SupportedVersions is the current version and the one before it (ADR-026).
func SupportedVersions() []int64 {
	if ProtocolVersion > 1 {
		return []int64{ProtocolVersion - 1, ProtocolVersion}
	}
	return []int64{ProtocolVersion}
}

var (
	compileOnce sync.Once
	compiled    map[string]*node
	compileErr  error
)

func schemas() (map[string]*node, error) {
	compileOnce.Do(func() {
		var doc struct {
			Schemas map[string]json.RawMessage `json:"schemas"`
		}
		if compileErr = json.Unmarshal(schemaDoc, &doc); compileErr != nil {
			return
		}
		compiled = map[string]*node{}
		for k, raw := range doc.Schemas {
			n, err := compileSchema(raw)
			if err != nil {
				compileErr = fmt.Errorf("schema %s: %w", k, err)
				return
			}
			compiled[k] = n
		}
	})
	return compiled, compileErr
}

// Message is a decoded frame: the envelope and a pointer to the typed body
// (*ClaimAcquireBody, *ProbeRunBody, ...).
type Message struct {
	Envelope Envelope
	Body     any
}

// Decode validates one WebSocket frame. Every error is a *DecodeError.
func Decode(frame []byte) (*Message, error) {
	if len(frame) > MaxFrameBytes {
		return nil, &DecodeError{CodeFrameTooLarge, fmt.Sprintf("%d bytes", len(frame))}
	}
	tree, err := parseStrict(string(frame), MaxDepth)
	if err != nil {
		return nil, err
	}
	all, err := schemas()
	if err != nil {
		return nil, err
	}
	if err := all["envelope"].validate(tree, ""); err != nil {
		return nil, &DecodeError{CodeInvalidEnvelope, err.Error()}
	}
	obj, ok := tree.(map[string]any)
	if !ok {
		return nil, &DecodeError{CodeInvalidEnvelope, "envelope is not an object"}
	}

	var env Envelope
	if err := json.Unmarshal(frame, &env); err != nil {
		return nil, &DecodeError{CodeInvalidEnvelope, err.Error()}
	}
	// A hello is decoded whatever its version, as in envelope.ts decodeFrame:
	// it is how two versions meet, so a refusal can say why.
	supported := env.Type == MessageTypeHello
	for _, v := range SupportedVersions() {
		if env.V == v {
			supported = true
		}
	}
	if !supported {
		return nil, &DecodeError{CodeUnsupportedVersion, fmt.Sprintf("v%d", env.V)}
	}

	bodySchema, ok := all[string(env.Type)]
	if !ok {
		return nil, &DecodeError{CodeInvalidEnvelope, "unknown type " + string(env.Type)}
	}
	if env.Traceparent != nil && !ValidTraceparent(*env.Traceparent) {
		return nil, &DecodeError{CodeInvalidEnvelope, "traceparent: an all-zero trace or parent id is invalid"}
	}
	if missing := missingEnvelopeField(env); missing != "" {
		return nil, &DecodeError{CodeInvalidEnvelope, fmt.Sprintf("%s needs %s", env.Type, missing)}
	}
	if err := bodySchema.validate(obj["body"], "body"); err != nil {
		return nil, &DecodeError{CodeInvalidBody, err.Error()}
	}
	body, _ := newBody(env.Type)
	if err := json.Unmarshal(env.Body, body); err != nil {
		return nil, &DecodeError{CodeInvalidBody, err.Error()}
	}
	if err := refine(body); err != nil {
		return nil, &DecodeError{CodeInvalidBody, err.Error()}
	}
	return &Message{Envelope: env, Body: body}, nil
}

// ClaimScopedTypes act on one claim: the envelope must name it (claimId).
// Built from ClaimScopedTypeNames, generated from CLAIM_SCOPED_TYPES.
var ClaimScopedTypes = typeSet(ClaimScopedTypeNames)

// ReplyTypes answer another message: the envelope must name it (re).
// Built from ReplyTypeNames, generated from REPLY_TYPES.
var ReplyTypes = typeSet(ReplyTypeNames)

func typeSet(names []string) map[MessageType]bool {
	out := make(map[MessageType]bool, len(names))
	for _, n := range names {
		out[MessageType(n)] = true
	}
	return out
}

// missingEnvelopeField is the envelope field a type requires beyond the
// schema ("" when none is missing), as missingEnvelopeField in envelope.ts.
func missingEnvelopeField(env Envelope) string {
	if ClaimScopedTypes[env.Type] && (env.ClaimID == nil || *env.ClaimID == "") {
		return "claimId"
	}
	if ReplyTypes[env.Type] && (env.Re == nil || *env.Re == "") {
		return "re"
	}
	// blocked answers a request (re), or reports on one claim unsolicited (claimId).
	if env.Type == MessageTypeBlocked && (env.Re == nil || *env.Re == "") && (env.ClaimID == nil || *env.ClaimID == "") {
		return "claimId"
	}
	return ""
}

// zod refinements do not survive toJSONSchema; these mirror the .refine and
// .superRefine calls of probe.schema.ts and messages.ts.
var (
	// ASCII whitespace spelled out, as SqlProbeSchema writes it: the two decoders read a query alike.
	readOnlySQL  = regexp.MustCompile(`(?i)^[ \t\n\f\r]*(select|with|explain|show)\b`)
	multiStmtSQL = regexp.MustCompile(`;[ \t\n\f\r]*[^ \t\n\f\r]`)
	// SecurityViolationSignature mirrors SECURITY_VIOLATION_SIGNATURE (libs/runtime/contracts/enums.ts).
	SecurityViolationSignature = regexp.MustCompile(SecurityViolationSignaturePattern)
)

func refine(body any) error {
	switch b := body.(type) {
	case *BrowserExploreBody:
		return refineBrowserExploreRequest(b.Request)
	case *SessionOpenBody:
		return refineSessionOpen(b)
	case *ProbeRunBody:
		if b.Probe.Spec.SQL != nil {
			return CheckReadOnlySQL(b.Probe.Spec.SQL.Query)
		}
	case *ClaimAcquireBody:
		if (b.BindingToken != nil) != (len(b.EnvironmentBindings) > 0) || (len(b.EnvironmentBindings) > 0 && b.Consumer == ConsumerSetup) {
			return fmt.Errorf("environmentBindings: invalid claim authority")
		}
		logins := 0
		for _, eb := range b.EnvironmentBindings {
			if err := refineLoginBinding(eb); err != nil {
				return err
			}
			if eb.Consumer == ClaimAcquireBodyEnvironmentBindingsItemConsumerLogin {
				logins++
			}
		}
		if logins > MaxLoginBindings {
			return fmt.Errorf("environmentBindings: a claim carries at most %d login bindings", MaxLoginBindings)
		}
		if b.DiagnosticHold != nil && *b.DiagnosticHold && b.Consumer != ConsumerSetup {
			return fmt.Errorf("diagnosticHold: only a setup claim may ask for a diagnostic hold")
		}
		if b.SeedsCache != nil && *b.SeedsCache && (b.Consumer != ConsumerSetup || b.Side == SidePr) {
			return fmt.Errorf("seedsCache: only a setup claim that is not a PR may seed the build cache")
		}
		if b.SkipBake != nil && *b.SkipBake && (b.Consumer == ConsumerSetup || b.Side != SideBase) {
			return fmt.Errorf("skipBake: only a base claim that is not a setup may skip the bake")
		}
		if (b.RepoToken == nil) == (b.RepoSource == nil) {
			return fmt.Errorf("repoToken: a claim has a download token or the hub source, exactly one")
		}
		if !hubDigestMatches(b.RepoSource, b.RepoSourceSha256, b.RepoSourceSize) {
			return fmt.Errorf("repoSourceSha256: the hub source comes with its SHA-256 and size, and only with it")
		}
		if !linkURLMatches(b.RepoSource, b.RepoSourceURL, b.Sha) {
			return fmt.Errorf("repoSourceUrl: the link source comes with its URL, pinned to the commit, and only with it")
		}
		if err := refineRepos(b.Repos); err != nil {
			return err
		}
		if err := refineSecrets(b.Secrets); err != nil {
			return err
		}
		if err := refineSecretsToken(b.SecretsToken, len(b.Secrets)); err != nil {
			return err
		}
		return refineRecipe(b.Recipe)
	case *SandboxAcquireBody:
		if err := refineSecrets(b.Secrets); err != nil {
			return err
		}
		if err := refineSecretsToken(b.SecretsToken, len(b.Secrets)); err != nil {
			return err
		}
		if err := refineSandboxSnapshot(b); err != nil {
			return err
		}
		return refineSandboxToolLayers(b)
	case *ClaimSourceBody:
		return checkClaimSource(b.Source)
	case *StepResultBody:
		return checkStepResult(b)
	case *EgressPolicyBody:
		// A sealed policy allows nothing (the egress.policy refine in messages.ts).
		if b.Sealed != nil && *b.Sealed && (len(b.Allow) > 0 || len(b.Inspect) > 0) {
			return fmt.Errorf("sealed: a sealed egress policy allows nothing: allow and inspect are empty")
		}
	case *SandboxOpBody:
		return CheckSandboxOp(b.Op)
	case *BlockedBody:
		if b.Kind == BlockerKindSecurityViolation && !SecurityViolationSignature.MatchString(b.Signature) {
			return fmt.Errorf("signature: a security_violation signature is the alert kind (lower snake case, at most 64 characters)")
		}
	}
	return nil
}

// refineRepos: each repository of a claim has its own alias, the directory
// it is fetched into (claimReposError).
func refineRepos(repos []ClaimAcquireBodyReposItem) error {
	seen := map[string]bool{}
	for _, r := range repos {
		// A repository has a download token or the hub source, exactly one (ClaimRepoSchema).
		if (r.RepoToken == nil) == (r.RepoSource == nil) {
			return fmt.Errorf("repos: %s has a download token or the hub source, exactly one", r.Alias)
		}
		if !hubDigestMatches(r.RepoSource, r.RepoSourceSha256, r.RepoSourceSize) {
			return fmt.Errorf("repos: %s: the hub source comes with its SHA-256 and size, and only with it", r.Alias)
		}
		if !linkURLMatches(r.RepoSource, r.RepoSourceURL, r.Sha) {
			return fmt.Errorf("repos: %s: the link source comes with its URL, pinned to the commit, and only with it", r.Alias)
		}
		if seen[r.Alias] {
			return fmt.Errorf("repos: alias %s twice", r.Alias)
		}
		seen[r.Alias] = true
	}
	return nil
}

// hubDigestMatches: a hub source comes with its SHA-256 and size, and a
// token's download with neither (the repoSourceSha256 refine in messages.ts).
func hubDigestMatches(source *ClaimAcquireBodyRepoSource, sha256 *string, size *int64) bool {
	return (source != nil && *source == ClaimAcquireBodyRepoSourceHub) == (sha256 != nil && size != nil)
}

// linkURLMatches: a link source comes with its URL, whose tarball path ends
// in the claim's commit, and no other source does (the repoSourceUrl refine
// in messages.ts; the schema's pattern already pinned the host and shape).
func linkURLMatches(source *ClaimAcquireBodyRepoSource, url *string, sha string) bool {
	link := source != nil && *source == ClaimAcquireBodyRepoSourceLink
	if link != (url != nil) {
		return false
	}
	return url == nil || SourceLinkCommit(*url) == sha
}

// SourceLinkCommit is the commit a link source URL's tarball path names
// (sourceLinkCommit in messages.ts), "" when it names none.
func SourceLinkCommit(raw string) string {
	path := raw
	if i := strings.IndexByte(path, '?'); i >= 0 {
		path = path[:i]
	}
	const marker = "/legacy.tar.gz/"
	i := strings.LastIndex(path, marker)
	if i < 0 {
		return ""
	}
	sha := path[i+len(marker):]
	if !commitsha.Valid(sha) {
		return ""
	}
	return sha
}

// refineSecrets: each secret once, its id the lower case of its name
// (claimSecretsError).
// refineSecretsToken: a secrets token goes with secrets (the refine in
// messages.ts).
func refineSecretsToken(token *string, secrets int) error {
	if token != nil && secrets == 0 {
		return fmt.Errorf("secretsToken: a secrets token goes with secrets")
	}
	return nil
}

func refineSecrets(secrets []ClaimAcquireBodySecretsItem) error {
	seen := map[string]bool{}
	for _, s := range secrets {
		// The schema keeps the id lower case and the name upper case, so
		// this is "the id is the name in lower case".
		if !strings.EqualFold(s.Name, s.ID) {
			return fmt.Errorf("secrets: %s is not the lower case of %s", s.ID, s.Name)
		}
		if seen[s.ID] {
			return fmt.Errorf("secrets: %s twice", s.ID)
		}
		seen[s.ID] = true
	}
	return nil
}

// refineSandboxSnapshot mirrors sandboxSnapshotError: a sandbox that
// prepares a template names its key and is handed no secret; one that
// resumes a session neither prepares nor names a template.
func refineSandboxSnapshot(b *SandboxAcquireBody) error {
	prepares := b.Prepares != nil && *b.Prepares
	switch {
	case prepares && b.TemplateKey == nil:
		return fmt.Errorf("prepares: a sandbox that prepares a template names its templateKey")
	case prepares && len(b.Secrets) > 0:
		return fmt.Errorf("prepares: a sandbox that prepares a template is handed no secret")
	case b.ResumeFrom != nil && (prepares || b.TemplateKey != nil):
		return fmt.Errorf("prepares: a sandbox resumes a session or starts from a template, not both")
	}
	return nil
}

// refineSandboxToolLayers mirrors sandboxToolLayerError: a layer builder is
// handed no secret, template, session or layer, and a layer id is named once
// (it is the mount path).
func refineSandboxToolLayers(b *SandboxAcquireBody) error {
	if b.LayerBuild != nil {
		switch {
		case len(b.Secrets) > 0:
			return fmt.Errorf("layerBuild: a layer builder is handed no secret")
		case b.TemplateKey != nil || b.ResumeFrom != nil || (b.Prepares != nil && *b.Prepares):
			return fmt.Errorf("layerBuild: a layer builder neither prepares, starts from a template nor resumes a session")
		case len(b.ToolLayers) > 0:
			return fmt.Errorf("layerBuild: a layer builder mounts no layer")
		}
	}
	seen := map[string]bool{}
	for _, l := range b.ToolLayers {
		if seen[l.ID] {
			return fmt.Errorf("toolLayers: layer id %s twice", l.ID)
		}
		seen[l.ID] = true
	}
	return nil
}

// checkClaimSource: what each operation of claim.source needs (ClaimSourceRequestSchema's superRefine).
func checkClaimSource(r ClaimSourceBodySource) error {
	switch {
	case r.Op == ClaimSourceBodySourceOpFiles && (len(r.Paths) == 0 || r.MaxBytes == nil):
		return fmt.Errorf("source: files names paths and maxBytes")
	case r.Op == ClaimSourceBodySourceOpGrep && r.Text == nil:
		return fmt.Errorf("source: grep names a text")
	}
	return nil
}

// checkStepResult: a probe result comes from the observer, an exec result
// from the VM, never both.
func checkStepResult(b *StepResultBody) error {
	if b.Session != nil && b.Source == nil {
		if b.Exec != nil || b.Probe != nil || b.BrowserExploration != nil || b.Sandbox != nil || b.Snapshot != nil || b.Exercised != nil || b.Executor != ExecutorObserver {
			return fmt.Errorf("session: a session result is an exclusive observer result")
		}
		return refineSessionResult(*b.Session)
	}
	if b.Source != nil && (b.Exec != nil || b.Probe != nil || b.BrowserExploration != nil || b.Sandbox != nil || b.Snapshot != nil || b.Exercised != nil || b.Session != nil || b.BrowserRefusal != nil || b.Executor != ExecutorVM) {
		return fmt.Errorf("source: a source result is an exclusive vm result")
	}
	if b.Exercised != nil && (b.Exec != nil || b.Probe != nil || b.BrowserExploration != nil || b.Sandbox != nil || b.Snapshot != nil || b.Executor != ExecutorVM) {
		return fmt.Errorf("exercised: an exercised result is an exclusive vm result")
	}
	if b.Snapshot != nil && (b.Exec != nil || b.Probe != nil || b.BrowserExploration != nil || b.Sandbox != nil || b.Executor != ExecutorVM) {
		return fmt.Errorf("snapshot: a snapshot result is an exclusive vm result")
	}
	if b.Sandbox != nil && (b.Exec != nil || b.Probe != nil || b.BrowserExploration != nil || b.Executor != ExecutorVM) {
		return fmt.Errorf("sandbox: a sandbox result is an exclusive vm result")
	}
	if b.Held != nil && b.Probe == nil {
		return errors.New("held values come with a probe result")
	}
	if b.BrowserRefusal != nil && (b.Exec != nil || b.Probe != nil || b.BrowserExploration != nil || b.Executor != ExecutorObserver) {
		return fmt.Errorf("browserRefusal: a browser refusal is an exclusive observer result")
	}
	if b.BrowserExploration != nil {
		if b.Exec != nil || b.Probe != nil || b.Executor != ExecutorObserver {
			return fmt.Errorf("browserExploration: exploration is an exclusive observer result")
		}
		return refineBrowserExploreResult(*b.BrowserExploration)
	}
	switch {
	case b.Probe != nil && b.Exec != nil:
		return fmt.Errorf("exec: a step result carries a probe or an exec result, not both")
	case b.Probe != nil && b.Executor != ExecutorObserver:
		return fmt.Errorf("executor: a probe result comes from the observer")
	case b.Exec != nil && b.Executor != ExecutorVM:
		return fmt.Errorf("executor: an exec result comes from the VM")
	}
	return nil
}

// BrowserSelectorProblem mirrors browserSelectorProblem in browser-exploration.ts.
// Parsing valid CSS is additionally required in the browser before native use.
func BrowserSelectorProblem(value string) bool {
	value = strings.TrimSpace(value)
	return ephemeralBrowserRef.MatchString(value) || strings.Contains(value, ">>") || browserSelectorEngine.MatchString(value)
}

var (
	ephemeralBrowserRef   = regexp.MustCompile(`^@e[0-9]+$`)
	browserSelectorEngine = regexp.MustCompile(`(?i)^(?:internal:|[A-Za-z_][A-Za-z0-9_-]*\s*=|//|\.//|\(\s*//)`)
)

func refineBrowserExploreRequest(r BrowserExploreRequest) error {
	if len(r.Steps) == 0 || r.Steps[0].Goto == nil {
		return fmt.Errorf("steps: exploration starts with goto")
	}
	for _, step := range r.Steps {
		var selector *string
		switch {
		case step.Click != nil:
			selector = step.Click
		case len(step.Fill) > 0:
			selector = &step.Fill[0]
		case len(step.Select) > 0:
			selector = &step.Select[0]
		case step.WaitFor != nil:
			selector = step.WaitFor
		}
		if selector != nil && BrowserSelectorProblem(*selector) {
			return fmt.Errorf("steps: exploration requires a stable CSS selector")
		}
	}
	return nil
}

func refineBrowserExploreResult(r BrowserExploreResult) error {
	for _, candidate := range r.Candidates {
		if BrowserSelectorProblem(candidate.Selector) {
			return fmt.Errorf("candidates: exploration requires a stable CSS selector")
		}
	}
	return nil
}

// validateExploreValue also checks the generated schema when a runner result
// did not arrive through Decode. Neither a local process nor a typed Go value
// may bypass the wire's bounds.
func validateExploreValue(message, property string, value any) error {
	all, err := schemas()
	if err != nil {
		return err
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return err
	}
	tree, err := parseStrict(string(raw), MaxDepth)
	if err != nil {
		return err
	}
	return all[message].Properties[property].validate(tree, property)
}

// CheckBrowserExploreRequest holds a local request to the wire schema and refinements.
func CheckBrowserExploreRequest(r BrowserExploreRequest) error {
	if err := validateExploreValue("browser.explore", "request", r); err != nil {
		return err
	}
	return refineBrowserExploreRequest(r)
}

// CheckBrowserExploreResult holds a local runner result to the wire's bounds.
func CheckBrowserExploreResult(r BrowserExploreResult) error {
	if err := validateExploreValue("step.result", "browserExploration", r); err != nil {
		return err
	}
	return refineBrowserExploreResult(r)
}

// CheckReadOnlySQL is the same rule as SqlProbeSchema's refinements.
func CheckReadOnlySQL(q string) error {
	if !readOnlySQL.MatchString(q) {
		return fmt.Errorf("probe.spec.query: sql probes are read-only: SELECT, WITH, EXPLAIN or SHOW")
	}
	if multiStmtSQL.MatchString(q) {
		return fmt.Errorf("probe.spec.query: sql probes run a single statement")
	}
	return nil
}

// Header is the part of the envelope the sender chooses.
type Header struct {
	ID      string
	Re      string
	CellID  string
	ClaimID string
	// Traceparent is W3C trace context; empty sends none.
	Traceparent string
}

// traceparentShape mirrors TRACEPARENT_SHAPE (libs/runtime/contracts/trace-context.ts);
// ValidTraceparent adds the all-zero rule the TS refinement keeps.
var traceparentShape = regexp.MustCompile(TraceparentShapePattern)

// ValidTraceparent reports whether s is a W3C traceparent of version 00 with
// a non-zero trace id and parent id.
func ValidTraceparent(s string) bool {
	return traceparentShape.MatchString(s) && s[3:35] != strings.Repeat("0", 32) && s[36:52] != strings.Repeat("0", 16)
}

// Encode builds a frame and runs it back through Decode, so the cell never
// sends a frame the hub would refuse.
func Encode(h Header, body any) ([]byte, error) {
	t, ok := bodyType(body)
	if !ok {
		return nil, fmt.Errorf("protocol: %T is not a message body", body)
	}
	rawBody, err := json.Marshal(body)
	if err != nil {
		return nil, err
	}
	env := Envelope{V: ProtocolVersion, ID: h.ID, CellID: h.CellID, Type: t, Body: rawBody}
	if h.Re != "" {
		env.Re = &h.Re
	}
	if h.ClaimID != "" {
		env.ClaimID = &h.ClaimID
	}
	if h.Traceparent != "" {
		env.Traceparent = &h.Traceparent
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(env); err != nil {
		return nil, err
	}
	frame := bytes.TrimRight(buf.Bytes(), "\n")
	if _, err := Decode(frame); err != nil {
		return nil, fmt.Errorf("%w %s: %w", ErrRefusedToSend, t, err)
	}
	return frame, nil
}
