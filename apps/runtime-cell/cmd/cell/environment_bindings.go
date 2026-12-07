package main

import (
	"context"
	"crypto/x509"
	"errors"
	"os"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/agent"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/injector"
)

// errBindingsUnconfigured is a cell without RUNTIME_OPENBAO_ADDR: it reads no
// environment bindings and does not advertise the feature.
var errBindingsUnconfigured = errors.New("environment bindings: RUNTIME_OPENBAO_ADDR is not set")

// environmentBindingReader reads environment bindings from the OpenBao the
// operator names in RUNTIME_OPENBAO_*, or returns errBindingsUnconfigured.
func environmentBindingReader() (agent.BindingReader, error) {
	address := os.Getenv("RUNTIME_OPENBAO_ADDR")
	if address == "" {
		return nil, errBindingsUnconfigured
	}
	mount := os.Getenv("RUNTIME_OPENBAO_MOUNT")
	if mount == "" {
		mount = "runtime-kv"
	}
	var roots *x509.CertPool
	if file := os.Getenv("RUNTIME_OPENBAO_CA_FILE"); file != "" {
		ca, err := os.ReadFile(file) //nolint:gosec // G304: file is the operator's RUNTIME_OPENBAO_CA_FILE
		if err != nil {
			return nil, err
		}
		roots = x509.NewCertPool()
		if !roots.AppendCertsFromPEM(ca) {
			return nil, errors.New("invalid OpenBao CA")
		}
	}
	return func(ctx context.Context, org, env, id, token string) (string, error) {
		scope := injector.SecretScope{OrganizationID: org, EnvironmentID: env}
		reader, err := injector.NewOpenBaoReader(injector.OpenBaoReaderConfig{Address: address, Mount: mount, Roots: roots, Scope: scope, Token: func(context.Context) (string, error) { return token, nil }})
		if err != nil {
			return "", err
		}
		defer reader.CloseIdleConnections()
		secret, err := reader.ReadVersion(ctx, injector.SecretVersionRef{Scope: scope, ID: id, Version: 1})
		return secret.Value, err
	}, nil
}
