package main

import (
	"crypto/x509"
	"flag"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/injector"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/tlsutil"
)

// secretStoreOptions select the org secret store (OpenBao) the placeholder
// secrets read from. All empty: no store, and a host with a placeholder
// secret is refused. The address alone (the shared store): the injector holds
// no OpenBao identity and reads each claim's secrets with the token the hub
// minted for that claim (docs/runtime/sandbox.md "Secrets: OpenBao"). A
// static AppRole (both files) is for a dedicated cell, narrowed to its org;
// one file alone, or files with no address: the injector does not start.
type secretStoreOptions struct{ address, mount, caFile, roleIDFile, secretIDFile string }

func registerSecretStoreOptions(fs *flag.FlagSet) *secretStoreOptions {
	o := &secretStoreOptions{}
	fs.StringVar(&o.address, "openbao-addr", "", "OpenBao origin (https://host:8200) holding the org secrets")
	fs.StringVar(&o.mount, "openbao-mount", "runtime-kv", "KV v2 mount of the org secrets")
	fs.StringVar(&o.caFile, "openbao-ca", "", "CA that signs OpenBao's certificate; empty: the system roots")
	fs.StringVar(&o.roleIDFile, "openbao-role-id-file", "", "a dedicated cell's static AppRole role id (0600), narrowed to its org; empty on the shared store")
	fs.StringVar(&o.secretIDFile, "openbao-secret-id-file", "", "a dedicated cell's static AppRole secret id (0600); empty on the shared store")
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
	cfg := injector.OpenBaoSecretsConfig{Address: o.address, Mount: o.mount, Roots: roots}
	if o.roleIDFile != "" {
		cfg.Token = (&injector.AppRoleToken{Address: o.address, Roots: roots, RoleIDFile: o.roleIDFile, SecretIDFile: o.secretIDFile}).Token
	}
	return injector.NewOpenBaoSecrets(cfg)
}
