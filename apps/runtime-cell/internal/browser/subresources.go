package browser

import "slices"

// Subresources counts the app's subresource requests the runner aborted without ending the round
// (browser-runner/network-guard.mjs): by outcome (failed, timed_out, pending_at_fence), then by resource type. Only those
// closed keys and bounded counts are kept: never a URL, header or body. The round's top-level document failing still ends
// the round (upstream_failed); a subresource does not, and the probe's own steps decide.
type Subresources map[string]map[string]int64

var (
	subresourceOutcomes = []string{"failed", "timed_out", "pending_at_fence"}
	subresourceTypes    = []string{"document", "xhr", "fetch", "eventsource", "websocket", "script", "stylesheet", "image", "font", "other"}
)

// maxSubresourceCount bounds one count: a page cannot issue more requests than this in a round.
const maxSubresourceCount = 100_000

// checkSubresources keeps the closed keys with a count in 1..maxSubresourceCount; nil when none is left.
func checkSubresources(raw map[string]map[string]int64) Subresources {
	var out Subresources
	for _, outcome := range subresourceOutcomes {
		for _, kind := range subresourceTypes {
			n := raw[outcome][kind]
			if n < 1 || n > maxSubresourceCount {
				continue
			}
			if out == nil {
				out = Subresources{}
			}
			if out[outcome] == nil {
				out[outcome] = map[string]int64{}
			}
			out[outcome][kind] = n
		}
	}
	return out
}

// LogAttrs is the round's one log line: "<outcome>.<type>" counts in a fixed order, then the total.
func (s Subresources) LogAttrs() []any {
	var attrs []any
	var total int64
	for _, outcome := range subresourceOutcomes {
		for _, kind := range subresourceTypes {
			if n := s[outcome][kind]; n > 0 {
				attrs = append(attrs, outcome+"."+kind, n)
				total += n
			}
		}
	}
	return slices.Concat(attrs, []any{"total", total})
}
