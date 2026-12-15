package dockergvisor

import (
	"bytes"
	"log/slog"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/buildprogress"
	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/driver"
)

// An import that failed says why in build.cache.report, redacted and bounded.
func TestACacheReportOfAFailedImportLogsWhy(t *testing.T) {
	var logs bytes.Buffer
	d := &Driver{}
	d.cfg.Log = slog.New(slog.NewJSONHandler(&logs, nil))
	secret := "kodus_" + "a1B2c3D4e5F6g7H8i9J0k1L2"
	why := "error: failed to configure registry cache importer: 401 unauthorized token " + secret + " " + strings.Repeat("x", 2000)
	d.logCacheReport(driver.MachineRef{MachineID: "m-1"}, "app", &buildprogress.CacheReport{Input: "state_overlay", Imported: cacheImportError, Exported: "off"}, why)
	out := logs.String()
	if !strings.Contains(out, `"import_err":"error: failed to configure registry cache importer: 401 unauthorized`) {
		t.Fatalf("no reason: %s", out)
	}
	if strings.Contains(out, secret) {
		t.Fatalf("secret logged: %s", out)
	}
	if len(out) > 1200 {
		t.Fatalf("not bounded: %d", len(out))
	}
	logs.Reset()
	d.logCacheReport(driver.MachineRef{MachineID: "m-1"}, "app", &buildprogress.CacheReport{Input: "state_overlay", Imported: cacheImportHit, Exported: "off"}, "")
	if strings.Contains(logs.String(), "import_err") {
		t.Fatalf("a hit has no reason: %s", logs.String())
	}
}
