package browser

import "github.com/kodustech/kodus-ai/apps/runtime-cell/internal/protocol"

// Why a browser round could not play, as the cell tells the hub (step.result browserRefusal, feature browserRefusal): a
// closed category, never the page's URL, query, header or body, which are the app's data. The runner says which network
// rule the page broke by its exit status; the driver turns the status into these errors.

// NetworkDenialExitBase is the runner's exit status for the first network denial category; the others follow in the order
// of networkDenials (browser-runner/network-guard.mjs NETWORK_DENIAL_CATEGORIES, whose order a test keeps equal).
const NetworkDenialExitBase = 20

// networkDenials is the runner's NETWORK_DENIAL_CATEGORIES, in its order.
var networkDenials = []protocol.StepResultBodyBrowserRefusal{
	protocol.StepResultBodyBrowserRefusalForeignHost,
	protocol.StepResultBodyBrowserRefusalServiceHttps,
	protocol.StepResultBodyBrowserRefusalCredentialedURL,
	protocol.StepResultBodyBrowserRefusalForeignPage,
	protocol.StepResultBodyBrowserRefusalWebsocket,
	protocol.StepResultBodyBrowserRefusalRedirect,
	protocol.StepResultBodyBrowserRefusalOversized,
	protocol.StepResultBodyBrowserRefusalUpstreamFailed,
	protocol.StepResultBodyBrowserRefusalLateRequest,
	protocol.StepResultBodyBrowserRefusalLoginRedirect,
	protocol.StepResultBodyBrowserRefusalNetworkOther,
}

// NetworkDenialFromExit is the category a runner exit status names, false for any other status.
func NetworkDenialFromExit(code int) (protocol.StepResultBodyBrowserRefusal, bool) {
	i := code - NetworkDenialExitBase
	if i < 0 || i >= len(networkDenials) {
		return "", false
	}
	return networkDenials[i], true
}

// NetworkRefusedError is a round the runner ended because the page broke the network policy (a host that is not a service
// of the claim, https, a redirect, a socket to another origin...). It is a refusal of the job (errors.Is ErrJobRefused),
// as the exit 2 it refines was; its text is the category alone.
type NetworkRefusedError struct {
	Category protocol.StepResultBodyBrowserRefusal
}

func (e *NetworkRefusedError) Error() string {
	return "browser: the runner refused the page's network (" + string(e.Category) + ")"
}

// Is makes a network denial a refusal of the job, for the callers that only ask that (the explorer).
func (e *NetworkRefusedError) Is(target error) bool { return target == ErrJobRefused }

// RunnerKind is why the runner ended without a result and without refusing.
type RunnerKind string

const (
	// RunnerUnavailable: it did not start (docker could not create or run the container, or the host has no such service).
	RunnerUnavailable RunnerKind = "unavailable"
	// RunnerCrashed: it started and died (a crash, a kill, an error of its own).
	RunnerCrashed RunnerKind = "crashed"
	// RunnerDeadline: it ran into its own process deadline.
	RunnerDeadline RunnerKind = "deadline"
)

// RunnerError is a runner that ended without a result. Err is the underlying error, for the cell's log only.
type RunnerError struct {
	Kind RunnerKind
	Err  error
}

func (e *RunnerError) Error() string {
	if e.Err == nil {
		return "browser: runner " + string(e.Kind)
	}
	return "browser: runner " + string(e.Kind) + ": " + e.Err.Error()
}
func (e *RunnerError) Unwrap() error { return e.Err }
