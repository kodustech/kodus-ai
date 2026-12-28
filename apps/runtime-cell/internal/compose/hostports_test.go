package compose

import (
	"reflect"
	"testing"
)

// A page on a developer's machine calls its API at the host port the compose file publishes. The cell drops those
// bindings before the Up (PublishOnLoopback, the sandbox), so it reads them from the file as the checkout wrote it.
func TestHostBindingsReadsTheHostSideOfEveryPublishedPort(t *testing.T) {
	p := mustYAML(t, `
services:
  web:
    ports: ["3000:3000"]
  api:
    ports:
      - "8080:3000"
      - "127.0.0.1:9229:9229/tcp"
      - "[::1]:5555:5000"
      - target: 4000
        published: 4001
      - target: 4100
        published: "4101"
        host_ip: 127.0.0.1
  db:
    ports: ["5432"]
  cache:
    ports: [6379]
  dns:
    ports: ["5353:53/udp"]
  rng:
    ports: ["7000-7002:8000-8002"]
`)
	want := map[int]HostBinding{
		3000: {Service: "web", Port: 3000},
		8080: {Service: "api", Port: 3000},
		9229: {Service: "api", Port: 9229},
		5555: {Service: "api", Port: 5000},
		4001: {Service: "api", Port: 4000},
		4101: {Service: "api", Port: 4100},
		7000: {Service: "rng", Port: 8000},
		7001: {Service: "rng", Port: 8001},
		7002: {Service: "rng", Port: 8002},
	}
	if got := p.HostBindings(); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

// A host port two services publish is ambiguous on any machine: neither is guessed.
func TestHostBindingsDropsAHostPortTwoServicesPublish(t *testing.T) {
	p := mustYAML(t, `
services:
  a:
    ports: ["8080:80", "9000:90"]
  b:
    ports: ["8080:81"]
`)
	want := map[int]HostBinding{9000: {Service: "a", Port: 90}}
	if got := p.HostBindings(); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

// docker-gvisor passes the compose file no environment, so ${NAME:-8080} is its default; a variable without one is
// unknown, and so are ranges that do not line up and ports out of bounds: skipped, never invented.
func TestHostBindingsTakesDefaultsAndSkipsWhatItCannotRead(t *testing.T) {
	p := mustYAML(t, `
services:
  api:
    ports:
      - "${API_PORT:-8080}:3000"
      - "${DEBUG_PORT-9229}:9229"
      - "${NO_DEFAULT}:3001"
      - "${MAYBE:-abc}:3002"
      - "7000-7002:8000-8001"
      - "0:3003"
      - "70000:3004"
      - "8081:70000"
      - "not a port"
      - "1:2:3:4:5"
      - 12
      - null
  worker:
    ports: "8085:85"
  broken:
    ports: [{target: 80}, {published: 81}, {target: 82, published: 83, protocol: udp}, 7]
  plain: {}
`)
	want := map[int]HostBinding{8080: {Service: "api", Port: 3000}, 9229: {Service: "api", Port: 9229}}
	if got := p.HostBindings(); !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v want %v", got, want)
	}
}

func TestHostBindingsOfAProjectWithoutServicesIsEmpty(t *testing.T) {
	if got := mustYAML(t, "name: x\n").HostBindings(); len(got) != 0 {
		t.Fatalf("got %v", got)
	}
}

// Bounded: a file that publishes thousands of ports cannot grow the job.
func TestHostBindingsAreBounded(t *testing.T) {
	p := mustYAML(t, `
services:
  api:
    ports: ["1000-9999:1000-9999"]
`)
	if got := p.HostBindings(); len(got) > MaxHostBindings {
		t.Fatalf("%d bindings", len(got))
	}
}
