package sandbox

import (
	"encoding/json"
	"errors"
	"net/netip"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

const aliased = `
services:
  app:
    image: node:22
    hostname: app-local
    networks: [front]
  rabbitmq:
    image: rabbitmq:4
    hostname: rabbitmq-local
    networks:
      back:
        aliases: [rabbitmq-local, Broker.Local, broker.local]
  cache:
    image: redis:7
    networks:
      back:
        aliases: [app, shared, localhost, 10.0.0.9, "bad_name"]
  worker:
    image: node:22
    networks:
      back:
        aliases: [shared]
networks:
  front: {}
  back: {}
`

// A service's hostname and network aliases used to resolve nowhere on the
// cell: only the service names went in extra_hosts, and an app that named
// its broker by its alias failed with EAI_AGAIN.
func TestHostnamesAndAliasesResolveToTheirService(t *testing.T) {
	dir := checkout(t)
	o := opts(dir)
	o.Subnet = claimSubnet
	out, err := Apply([]byte(aliased), o)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := yaml.Unmarshal(out, &doc); err != nil {
		t.Fatal(err)
	}
	services := doc["services"].(map[string]any)
	addrs, _ := ServiceAddresses(sortedKeys(services), claimSubnet)
	want := map[string]netip.Addr{
		"app": addrs["app"], "cache": addrs["cache"], "rabbitmq": addrs["rabbitmq"], "worker": addrs["worker"],
		"app-local":      addrs["app"],
		"rabbitmq-local": addrs["rabbitmq"],
		"broker.local":   addrs["rabbitmq"],
		// Left out: "app" stays the app's, "shared" is two services', and
		// localhost, an address or a name that is not a host name are no
		// service's.
	}
	for name, s := range services {
		svc := s.(map[string]any)
		if !sameHosts(svc["extra_hosts"], want) {
			t.Errorf("%s: extra_hosts %v, want %v", name, svc["extra_hosts"], want)
		}
	}
	at := services["rabbitmq"].(map[string]any)["networks"].(map[string]any)[ClaimNetworkKey].(map[string]any)
	if got, _ := at["aliases"].([]any); len(got) != 2 || got[0] != "broker.local" || got[1] != "rabbitmq-local" {
		t.Errorf("rabbitmq's claim network aliases %v", got)
	}
}

// A name under .internal is the cell's (the claim's app, the mirror): a
// service that takes one as hostname or alias is refused before it boots,
// never written where it would shadow the cell's name.
func TestACellNameIsRefusedAsHostnameOrAlias(t *testing.T) {
	dir := checkout(t)
	for name, svc := range map[string]string{
		"alias":    "networks: {back: {aliases: [mirror.cell.internal]}}",
		"hostname": "hostname: app.kody.internal",
		"docker":   "networks: {back: {aliases: [host.docker.internal]}}",
	} {
		file := "services:\n  web:\n    image: node:22\n    " + svc + "\nnetworks:\n  back: {}\n"
		o := opts(dir)
		o.Subnet = claimSubnet
		_, err := Apply([]byte(file), o)
		var refused *RefusedError
		if !errors.As(err, &refused) || !strings.Contains(err.Error(), "names under .internal are the cell's") {
			t.Errorf("%s: %v", name, err)
		}
	}
}

// The cell's own check reads the aliases back from the claim network and
// holds extra_hosts to exactly them: a name pointing anywhere else, or a
// cell name, is refused even in a file that claims to be canonical.
func TestVerifyCanonicalHoldsTheAliases(t *testing.T) {
	dir := checkout(t)
	o := opts(dir)
	o.Subnet = claimSubnet
	applied, err := Apply([]byte(aliased), o)
	if err != nil {
		t.Fatal(err)
	}
	// compose config hands VerifyCanonical JSON.
	var doc map[string]any
	if err := yaml.Unmarshal(applied, &doc); err != nil {
		t.Fatal(err)
	}
	out, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	if err := VerifyCanonical(out, o); err != nil {
		t.Fatalf("the cell's own file refused: %v", err)
	}
	s := string(out)
	bad := map[string]string{
		"an alias at another address": strings.Replace(s, `"broker.local:10.213.7.12"`, `"broker.local:10.213.7.99"`, 1),
		"an alias not on the network": strings.Replace(s, `"aliases":["broker.local","rabbitmq-local"]`, `"aliases":["rabbitmq-local"]`, 1),
		"a cell name":                 strings.Replace(s, "broker.local", "mirror.cell.internal", -1),
	}
	for name, cfg := range bad {
		if cfg == s {
			t.Fatalf("%s: the replacement changed nothing", name)
		}
		if err := VerifyCanonical([]byte(cfg), o); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
}
