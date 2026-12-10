package main

import (
	"crypto/tls"
	"crypto/x509"
	"errors"
	"flag"
	"io/fs"
	"os"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/injector"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tlsutil"
)

// The identity `cell register` writes on a host (cmd/cell register -out, the
// fleet hosts' /etc/kodus/cell/identity). The renewer replaces both files.
const (
	defaultOpenBaoClientCert = "/etc/kodus/cell/identity/cert.pem"
	defaultOpenBaoClientKey  = "/etc/kodus/cell/identity/key.pem"
	defaultOpenBaoHubCA      = "/etc/kodus/cell/identity/ca.pem"
)

// secretStoreOptions select the org secret store (OpenBao) the placeholder
// secrets read from. All empty: no store, and a host with a placeholder
// secret is refused. The address alone (the shared store): the injector holds
// no OpenBao identity and reads each claim's secrets with the token the hub
// minted for that claim (docs/runtime/sandbox.md "Secrets: OpenBao"). A
// static AppRole (both files) is for a dedicated cell, narrowed to its org;
// one file alone, or files with no address: the injector does not start.
//
// An OpenBao that requires a client certificate (Cloud, behind a public load
// balancer) gets the cell's identity, read again after each renewal.
type secretStoreOptions struct {
	address, mount, caFile, roleIDFile, secretIDFile string
	clientCert, clientKey                            string
	viaHub, hubCA                                    string
	flags                                            *flag.FlagSet
}

func registerSecretStoreOptions(fs *flag.FlagSet) *secretStoreOptions {
	o := &secretStoreOptions{flags: fs}
	fs.StringVar(&o.address, "openbao-addr", "", "OpenBao origin (https://host:8200) holding the org secrets")
	fs.StringVar(&o.mount, "openbao-mount", "runtime-kv", "KV v2 mount of the org secrets")
	fs.StringVar(&o.caFile, "openbao-ca", "", "CA that signs OpenBao's certificate; empty: the system roots")
	fs.StringVar(&o.roleIDFile, "openbao-role-id-file", "", "a dedicated cell's static AppRole role id (0600), narrowed to its org; empty on the shared store")
	fs.StringVar(&o.secretIDFile, "openbao-secret-id-file", "", "a dedicated cell's static AppRole secret id (0600); empty on the shared store")
	fs.StringVar(&o.clientCert, "openbao-client-cert", defaultOpenBaoClientCert, "client certificate presented to OpenBao (an OpenBao that requires one: Cloud); default the cell's identity, re-read after each renewal. At the default, a host with no identity there presents none; named, it must load")
	fs.StringVar(&o.clientKey, "openbao-client-key", defaultOpenBaoClientKey, "the key of -openbao-client-cert")
	fs.StringVar(&o.viaHub, "openbao-via-hub", "", "the hub (wss://host:port) to reach OpenBao through, when OpenBao is not reachable from the cell (Cloud): each connection is a WebSocket on /cells/vault the hub pipes to its configured OpenBao, opened with the cell identity (-openbao-client-cert); the TLS to OpenBao runs inside. Empty: dial -openbao-addr directly")
	fs.StringVar(&o.hubCA, "openbao-hub-ca", defaultOpenBaoHubCA, "with -openbao-via-hub: the CA that signs the hub's certificate (cell register's ca.pem)")
	return o
}

func (o *secretStoreOptions) open() (injector.SecretStore, error) {
	if o.address == "" && o.roleIDFile == "" && o.secretIDFile == "" {
		return nil, nil //nolint:nilnil // no store configured is a valid mode: placeholder hosts are refused
	}
	if o.address == "" || (o.roleIDFile == "") != (o.secretIDFile == "") {
		return nil, injector.ErrVaultConfig
	}
	var roots *x509.CertPool
	if o.caFile != "" {
		var err error
		if roots, err = tlsutil.Pool(o.caFile); err != nil {
			return nil, injector.ErrVaultConfig
		}
	}
	clientCert, err := o.clientCertificate()
	if err != nil {
		return nil, injector.ErrVaultConfig
	}
	cfg := injector.OpenBaoSecretsConfig{Address: o.address, Mount: o.mount, Roots: roots, ClientCertificate: clientCert}
	if o.viaHub != "" {
		// The hub admits the stream on the cell identity: without one there is no way through.
		if clientCert == nil {
			return nil, injector.ErrVaultConfig
		}
		hubRoots, err := tlsutil.Pool(o.hubCA)
		if err != nil {
			return nil, injector.ErrVaultConfig
		}
		if cfg.Dial, err = injector.HubRelayDialer(o.viaHub, &tls.Config{RootCAs: hubRoots, GetClientCertificate: clientCert, MinVersion: tls.VersionTLS13}); err != nil {
			return nil, err
		}
	}
	if o.roleIDFile != "" {
		cfg.Token = (&injector.AppRoleToken{Address: o.address, Roots: roots, ClientCertificate: clientCert, Dial: cfg.Dial, RoleIDFile: o.roleIDFile, SecretIDFile: o.secretIDFile}).Token
	}
	return injector.NewOpenBaoSecrets(cfg)
}

// clientCertificate is the pair to present, or nil: both flags at their
// defaults and neither file there (a host with no identity, a dev injector).
func (o *secretStoreOptions) clientCertificate() (func(*tls.CertificateRequestInfo) (*tls.Certificate, error), error) {
	named := false
	if o.flags != nil {
		o.flags.Visit(func(f *flag.Flag) {
			if f.Name == "openbao-client-cert" || f.Name == "openbao-client-key" {
				named = true
			}
		})
	}
	if o.clientCert == "" && o.clientKey == "" {
		return nil, nil //nolint:nilnil // no pair is no client certificate, not a failure
	}
	if !named && absent(o.clientCert) && absent(o.clientKey) {
		return nil, nil //nolint:nilnil // the default paths, absent: no client certificate, not a failure
	}
	if o.clientCert == "" || o.clientKey == "" {
		return nil, injector.ErrVaultConfig
	}
	return tlsutil.ReloadingCertificate(o.clientCert, o.clientKey)
}

func absent(path string) bool {
	_, err := os.Stat(path)
	return errors.Is(err, fs.ErrNotExist)
}
