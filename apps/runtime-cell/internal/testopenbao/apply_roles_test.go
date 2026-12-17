package testopenbao

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// initializeData is the data of one request block of initialize.hcl, each
// value as the JSON scripts/runtime/openbao-apply-roles.sh sends it.
func initializeData(t *testing.T, hcl, request string) map[string]string {
	t.Helper()
	start := strings.Index(hcl, `request "`+request+`"`)
	if start < 0 {
		t.Fatalf("initialize.hcl has no request %q", request)
	}
	block := hcl[start:]
	block = block[strings.Index(block, "data = {")+len("data = {"):]
	end := strings.Index(block, "}")
	if end < 0 {
		t.Fatalf("no closing brace after data = { in the role HCL")
	}
	block = block[:end]
	out := map[string]string{}
	line := regexp.MustCompile(`^\s*([a-z_]+)\s*=\s*(.+?)\s*$`)
	for _, l := range strings.Split(block, "\n") {
		if m := line.FindStringSubmatch(l); m != nil {
			out[m[1]] = strings.ReplaceAll(m[2], `", "`, `","`)
		}
	}
	if len(out) == 0 {
		t.Fatalf("request %q has no data", request)
	}
	return out
}

// A new store gets its roles from initialize.hcl; an existing one from the
// script. Both must set the same values, or an upgraded store drifts from a new
// one (the script once allowed runtime-org-* alone, and binding tokens failed).
func TestApplyRolesMatchesInitialize(t *testing.T) {
	root := RepoRoot()
	hcl, err := os.ReadFile(filepath.Join(root, "docker", "openbao", "config", "initialize.hcl"))
	if err != nil {
		t.Fatal(err)
	}
	script, err := os.ReadFile(filepath.Join(root, "scripts", "runtime", "openbao-apply-roles.sh"))
	if err != nil {
		t.Fatal(err)
	}
	for request, path := range map[string]string{
		"token-role-claim": "auth/token/roles/runtime-claim",
		"role-api":         "auth/approle/role/kodus-runtime-api",
		"role-hub":         "auth/approle/role/kodus-runtime-hub",
		"role-deep-scan":   "auth/approle/role/kodus-deep-scan",
	} {
		var body string
		for _, l := range strings.Split(string(script), "\n") {
			if strings.Contains(l, "call POST "+path+" '") {
				body = l
			}
		}
		if body == "" {
			t.Errorf("the script does not write %s", path)
			continue
		}
		data := initializeData(t, string(hcl), request)
		for key, value := range data {
			if !strings.Contains(body, `"`+key+`":`+value) {
				t.Errorf("%s: initialize.hcl sets %s = %s, the script does not", path, key, value)
			}
		}
		if got, want := strings.Count(body, `":`), len(data); got != want {
			t.Errorf("%s: the script sets %d fields, initialize.hcl %d", path, got, want)
		}
	}
}
