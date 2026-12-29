package compose

import (
	"regexp"
	"strconv"
	"strings"
)

// HostBinding is the service and container port that a host port of the checkout's compose file reaches.
type HostBinding struct {
	Service string
	Port    int
}

const (
	// MaxHostBindings bounds what one project can publish into a browser job.
	MaxHostBindings = 256
	// maxRange is the longest "8000-8010:3000-3010" range that is expanded.
	maxRange = 16
)

// envDefault is ${NAME:-value} or ${NAME-value}. The cell passes a compose file no environment (a ${NAME} reads the
// cell's, which docker-gvisor never hands over), so a default is the value the Up used.
var envDefault = regexp.MustCompile(`\$\{[A-Za-z_][A-Za-z0-9_]*:?-([^}]*)\}`)

// HostBindings are the host ports the checkout's compose file publishes on the developer's machine, with the service
// and the container port each reaches: what a page that calls 127.0.0.1:<port> there means. It is read from the file as
// the checkout wrote it, before PublishOnLoopback and the sandbox drop the bindings (a Run publishes none of them).
//
// Only what is certain is returned: a tcp binding whose host port and container port are numbers (an interpolated
// ${NAME:-8080} takes its default), and a range only when both sides line up. A host port that two services publish is
// ambiguous on any machine and is dropped; so are an unset variable, a udp binding, a port outside 1-65535 and a file
// that publishes more than MaxHostBindings.
func (p *Project) HostBindings() map[int]HostBinding {
	found := map[int]HostBinding{}
	ambiguous := map[int]bool{}
	add := func(service string, host, container int) {
		if ambiguous[host] {
			return
		}
		if prior, ok := found[host]; ok && prior != (HostBinding{Service: service, Port: container}) {
			delete(found, host)
			ambiguous[host] = true
			return
		}
		found[host] = HostBinding{Service: service, Port: container}
	}
	for _, name := range p.ServiceNames() {
		svc := p.Service(name)
		ports, _ := svc["ports"].([]any)
		for _, entry := range ports {
			switch v := entry.(type) {
			case string:
				hosts, containers, ok := parseShortPort(v)
				if ok {
					for i := range hosts {
						add(name, hosts[i], containers[i])
					}
				}
			case map[string]any:
				if proto, set := v["protocol"].(string); set && proto != "tcp" {
					continue
				}
				container, ok1 := portNumber(v["target"])
				host, ok2 := portNumber(v["published"])
				if ok1 && ok2 {
					add(name, host, container)
				}
			}
		}
	}
	if len(found) > MaxHostBindings {
		return map[int]HostBinding{}
	}
	return found
}

// portNumber is a port given as a YAML number or a decimal string.
func portNumber(v any) (int, bool) {
	var n int
	switch x := v.(type) {
	case int:
		n = x
	case int64:
		n = int(x)
	case uint64:
		if x > 65535 {
			return 0, false
		}
		n = int(x)
	case float64:
		if x != float64(int(x)) {
			return 0, false
		}
		n = int(x)
	case string:
		if x == "" || x[0] == '+' || x[0] == '-' {
			return 0, false
		}
		parsed, err := strconv.Atoi(x)
		if err != nil {
			return 0, false
		}
		n = parsed
	default:
		return 0, false
	}
	return n, n >= 1 && n <= 65535
}

// parseRange is "8000" or "8000-8002" as the ports it names.
func parseRange(s string) ([]int, bool) {
	lo, hi, isRange := strings.Cut(s, "-")
	first, ok := portNumber(lo)
	if !ok {
		return nil, false
	}
	if !isRange {
		return []int{first}, true
	}
	last, ok := portNumber(hi)
	if !ok || last < first || last-first+1 > maxRange {
		return nil, false
	}
	out := make([]int, 0, last-first+1)
	for p := first; p <= last; p++ {
		out = append(out, p)
	}
	return out, true
}

// parseShortPort reads "[ip:]host:container[/tcp]". A binding without a host port (the engine picks one) names
// nothing a page could call.
func parseShortPort(s string) (hosts, containers []int, ok bool) {
	s = envDefault.ReplaceAllString(s, "$1")
	if rest, proto, has := strings.Cut(s, "/"); has {
		if proto != "tcp" {
			return nil, nil, false
		}
		s = rest
	}
	if strings.HasPrefix(s, "[") {
		end := strings.Index(s, "]:")
		if end < 0 {
			return nil, nil, false
		}
		s = s[end+2:]
	}
	parts := strings.Split(s, ":")
	switch len(parts) {
	case 2:
	case 3:
		parts = parts[1:]
	default:
		return nil, nil, false
	}
	hosts, ok1 := parseRange(parts[0])
	containers, ok2 := parseRange(parts[1])
	if !ok1 || !ok2 || len(hosts) != len(containers) {
		return nil, nil, false
	}
	return hosts, containers, true
}
