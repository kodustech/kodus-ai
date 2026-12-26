package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

// vaultFile is where a fleet host finds the installation's OpenBao: its
// address and the CA of its certificate, both public. The host dials the hub's
// vault relay, never this address, and holds no credential: the hub mints a
// token per claim. runtime-fleet hands it over in the bootstrap, so a cell base
// carries nothing of the installation it runs for.
type vaultFile struct {
	Address string `json:"address"`
	CA      string `json:"ca"`
}

func (v *vaultFile) check() error {
	u, err := url.Parse(v.Address)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || strings.Trim(u.Path, "/") != "" || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("vault address must be an https origin")
	}
	if !strings.Contains(v.CA, "BEGIN CERTIFICATE") {
		return errors.New("vault needs the CA of its certificate")
	}
	return nil
}

func vaultFilePath(certFile string) string {
	return filepath.Join(filepath.Dir(certFile), "vault.json")
}

// writeVaultFile records what the registration's bootstrap said; nil removes the file.
func writeVaultFile(certFile string, v *vaultFile) error {
	path := vaultFilePath(certFile)
	if v == nil {
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return os.WriteFile(path, raw, 0o644) //nolint:gosec // G306: an address and a public CA, no secret
}

// readVaultFile is the recorded file; nil when the bootstrap named no vault.
func readVaultFile(certFile string) (*vaultFile, error) {
	raw, err := os.ReadFile(vaultFilePath(certFile))
	if os.IsNotExist(err) {
		return nil, nil //nolint:nilnil // no file is no vault, not an error
	}
	if err != nil {
		return nil, err
	}
	var v vaultFile
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, fmt.Errorf("vault file: %w", err)
	}
	if err := v.check(); err != nil {
		return nil, fmt.Errorf("vault file: %w", err)
	}
	return &v, nil
}

// relayOrigin is the hub's wss origin of the cell's hub URL (which names the cell gateway's path).
func relayOrigin(hubURL string) (string, error) {
	u, err := url.Parse(hubURL)
	if err != nil || u.Host == "" || (u.Scheme != "wss" && u.Scheme != "https") {
		return "", errors.New("the hub URL is not a wss URL")
	}
	return "wss://" + u.Host, nil
}
