package browser

import (
	"regexp"
	"slices"
	"sort"
	"strconv"
)

// A page under test reaches every service of its own environment as it does on a developer's machine: its API by the
// compose service's name (http://api:8080) or by 127.0.0.1 at the port the compose file publishes. In the claim each
// service has its own address; the runner container is on the claim network and can reach all of them. What it needs
// is a closed map of which names mean which service, and one name per service it can resolve (ServiceHost, written to
// its /etc/hosts by the driver). The runner's guard (browser-runner/service-routes.mjs) checks the same rules again.

// ServiceSuffix is what a service's name takes in the runner: <service>.svc.kody.internal.
const ServiceSuffix = "svc.kody.internal"

// The bounds the runner checks as well.
const (
	MaxServices = 64
	MaxLoopback = 64
)

var serviceName = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{0,62}$`)

// ServiceHost is the name the runner reaches a service by.
func ServiceHost(service string) string { return service + "." + ServiceSuffix }

// ServicePort is a service and a port of it.
type ServicePort struct {
	Service string
	Port    int
}

// ClaimServices is what a driver knows of a claim's services: the compose services that are up, and the host ports
// the checkout's compose file publishes (host port to the service and container port it reaches).
type ClaimServices struct {
	Names     []string
	Published map[int]ServicePort
}

// ServiceLister knows the claim's services. It is given to Capture and Explorer as their Services field, never found
// by asserting the Runner (internal/archrules); nil leaves the page with the target service alone, as before.
type ServiceLister interface {
	Services(spec RunSpec) (ClaimServices, bool)
}

// LoopbackRoute is where a loopback port is answered: a service and the port it listens on.
type LoopbackRoute struct {
	Service string `json:"service"`
	Port    int    `json:"port"`
}

// Network is the job's closed map of the claim's services (runner: service-routes.mjs checkNetwork).
type Network struct {
	Services map[string]string        `json:"services"`
	Loopback map[string]LoopbackRoute `json:"loopback"`
}

// PickServices are the service names the runner can reach: valid lowercase names (the runner's rule), the target
// first, the rest sorted, at most MaxServices. The driver names the same ones in the runner's /etc/hosts. The target
// is only listed when it is one of names: a service that is not up is not invented.
func PickServices(names []string, target string) []string {
	valid := make([]string, 0, len(names))
	for _, n := range names {
		if serviceName.MatchString(n) && !slices.Contains(valid, n) {
			valid = append(valid, n)
		}
	}
	sort.Strings(valid)
	if i := slices.Index(valid, target); i > 0 {
		valid = slices.Insert(slices.Delete(valid, i, i+1), 0, target)
	}
	if len(valid) > MaxServices {
		valid = valid[:MaxServices]
	}
	return valid
}

func validPort(p int) bool { return p >= 1 && p <= 65535 }

// NetworkFor is the job's network for a probe on spec's target service, or nil when the driver knows no service. The
// page's loopback port P means, in this order:
//
//  1. the service whose compose `ports:` publishes host port P (the container port it maps to), the one place the
//     checkout says which service a developer's localhost:P is;
//  2. the one exposed http service of the claim that listens on P, when nothing publishes it;
//  3. otherwise nothing is listed: the runner sends P to the target service at P (what it always did).
//
// A route to the target at its own port is the same as the fallback and is not repeated. A port two exposed services
// share is ambiguous and not routed. Only services that are up are routed; ports are 1-65535; the map holds at most
// MaxLoopback routes, lowest ports first.
func NetworkFor(spec RunSpec, known ClaimServices) *Network {
	names := PickServices(known.Names, spec.Service)
	if len(names) == 0 {
		return nil
	}
	n := &Network{Services: make(map[string]string, len(names)), Loopback: map[string]LoopbackRoute{}}
	for _, name := range names {
		n.Services[name] = ServiceHost(name)
	}
	up := func(s string) bool { _, ok := n.Services[s]; return ok }
	redundant := func(host int, to ServicePort) bool { return to.Service == spec.Service && to.Port == host }
	routes := map[int]ServicePort{}
	for host, to := range known.Published {
		if validPort(host) && validPort(to.Port) && up(to.Service) && !redundant(host, to) {
			routes[host] = to
		}
	}
	exposed := map[int][]string{}
	for _, e := range spec.Exposed {
		if validPort(e.Port) && up(e.Service) && !slices.Contains(exposed[e.Port], e.Service) {
			exposed[e.Port] = append(exposed[e.Port], e.Service)
		}
	}
	for port, services := range exposed {
		if _, published := known.Published[port]; published || len(services) != 1 {
			continue
		}
		if to := (ServicePort{services[0], port}); !redundant(port, to) {
			routes[port] = to
		}
	}
	ports := make([]int, 0, len(routes))
	for p := range routes {
		ports = append(ports, p)
	}
	sort.Ints(ports)
	if len(ports) > MaxLoopback {
		ports = ports[:MaxLoopback]
	}
	for _, p := range ports {
		n.Loopback[strconv.Itoa(p)] = LoopbackRoute{Service: routes[p].Service, Port: routes[p].Port}
	}
	return n
}

// claimNetwork asks the lister for the claim's services, when there is one and it knows them.
func claimNetwork(l ServiceLister, spec RunSpec) *Network {
	if l == nil {
		return nil
	}
	known, ok := l.Services(spec)
	if !ok {
		return nil
	}
	return NetworkFor(spec, known)
}
