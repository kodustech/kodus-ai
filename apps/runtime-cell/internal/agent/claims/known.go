package claims

import "strings"

// KnownOf lists the values remembered under label (RememberKnown), for the browser runner's privacy mask: the open
// session's account email is hidden in every recorded page. The list is never logged.
func (c *Claim) KnownOf(label string) []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []string
	for k, v := range c.knownValues {
		if strings.HasPrefix(k, label+"\x00") {
			out = append(out, v)
		}
	}
	return out
}
