package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"net"
	"os"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/injector"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tlsutil"
)

// errBindingsUnconfigured is a cell without RUNTIME_OPENBAO_ADDR: it reads no
// environment bindings and does not advertise the feature.
var errBindingsUnconfigured = errors.New("environment bindings: RUNTIME_OPENBAO_ADDR is not set")

// environmentBindingReader reads an environment credential with the token the
// hub granted the claim, from the OpenBao the operator names in
// RUNTIME_OPENBAO_*, or returns errBindingsUnconfigured. To an OpenBao that
// requires a client certificate it presents the cell's identity (certFile,
// keyFile: -cert and -key, re-read after each renewal), or
// RUNTIME_OPENBAO_CLIENT_CERT_FILE and RUNTIME_OPENBAO_CLIENT_KEY_FILE when
// both are set. With RUNTIME_OPENBAO_VIA_HUB (wss://hub) it reaches OpenBao
// through the hub's vault relay, the hub verified against hubCA (-ca). A fleet
// host has none of them set: the vault its bootstrap named (vault_file.go) is
// read, always through the hub it registered with (hubURL). viaHub says which.
func environmentBindingReader(certFile, keyFile, hubCA, hubURL string) (reader agent.BindingReader, viaHub bool, err error) {
	address, relay := os.Getenv("RUNTIME_OPENBAO_ADDR"), os.Getenv("RUNTIME_OPENBAO_VIA_HUB")
	var recorded *vaultFile
	if address == "" {
		if recorded, err = readVaultFile(certFile); err != nil {
			return nil, false, err
		}
		if recorded == nil {
			return nil, false, errBindingsUnconfigured
		}
		address = recorded.Address
		if relay, err = relayOrigin(hubURL); err != nil {
			return nil, false, err
		}
	}
	reader, err = bindingReaderAt(address, relay, recorded, certFile, keyFile, hubCA)
	return reader, relay != "", err
}

func bindingReaderAt(address, relay string, recorded *vaultFile, certFile, keyFile, hubCA string) (agent.BindingReader, error) {
	mount := os.Getenv("RUNTIME_OPENBAO_MOUNT")
	if mount == "" {
		mount = "runtime-kv"
	}
	var roots *x509.CertPool
	if recorded != nil {
		roots = x509.NewCertPool()
		if !roots.AppendCertsFromPEM([]byte(recorded.CA)) {
			return nil, errors.New("invalid OpenBao CA")
		}
	} else if file := os.Getenv("RUNTIME_OPENBAO_CA_FILE"); file != "" {
		ca, err := os.ReadFile(file) //nolint:gosec // G304: file is the operator's RUNTIME_OPENBAO_CA_FILE
		if err != nil {
			return nil, err
		}
		roots = x509.NewCertPool()
		if !roots.AppendCertsFromPEM(ca) {
			return nil, errors.New("invalid OpenBao CA")
		}
	}
	envCert, envKey := os.Getenv("RUNTIME_OPENBAO_CLIENT_CERT_FILE"), os.Getenv("RUNTIME_OPENBAO_CLIENT_KEY_FILE")
	if (envCert == "") != (envKey == "") {
		return nil, errors.New("RUNTIME_OPENBAO_CLIENT_CERT_FILE and RUNTIME_OPENBAO_CLIENT_KEY_FILE go together")
	}
	if envCert != "" {
		certFile, keyFile = envCert, envKey
	}
	clientCert, err := tlsutil.ReloadingCertificate(certFile, keyFile)
	if err != nil {
		return nil, errors.New("the OpenBao client certificate does not load")
	}
	var dial func(context.Context, string, string) (net.Conn, error)
	if relay != "" {
		hubRoots, err := tlsutil.Pool(hubCA)
		if err != nil {
			return nil, errors.New("the hub CA does not load")
		}
		if dial, err = injector.HubRelayDialer(relay, &tls.Config{RootCAs: hubRoots, GetClientCertificate: clientCert, MinVersion: tls.VersionTLS13}); err != nil {
			return nil, errors.New("RUNTIME_OPENBAO_VIA_HUB must be wss://host[:port]")
		}
	}
	return func(ctx context.Context, org, env, id, token string) (string, error) {
		scope := injector.SecretScope{OrganizationID: org, EnvironmentID: env}
		reader, err := injector.NewOpenBaoReader(injector.OpenBaoReaderConfig{Address: address, Mount: mount, Roots: roots, ClientCertificate: clientCert, Dial: dial, Scope: scope, Token: func(context.Context) (string, error) { return token, nil }})
		if err != nil {
			return "", err
		}
		defer reader.CloseIdleConnections()
		secret, err := reader.ReadVersion(ctx, injector.SecretVersionRef{Scope: scope, ID: id, Version: 1})
		return secret.Value, err
	}, nil
}
