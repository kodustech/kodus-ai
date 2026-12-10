package hostinit

import (
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

func writeFile(t *testing.T, path, body string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

// The installer's egress unit, as cell-host.sh writes it, with its fleet drop-in.
func TestLoadUnitReadsTheInstallersUnitWithItsDropIn(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "kodus-cell-egress.service"), `[Unit]
Description=Kody Runtime cell egress proxy and resolver
After=docker.service network-online.target kodus-cell-injector.service
Wants=network-online.target
Requires=docker.service
PartOf=kodus-cell.target
[Service]
EnvironmentFile=/etc/kodus/cell/cell.env
ExecStartPre=-/usr/bin/docker rm -f kodus-cell-egress
ExecStartPre=/usr/bin/docker create --rm --name kodus-cell-egress \
  -p 127.0.0.1:9443:9443 \
  ${HOLDER_IMAGE} /usr/local/bin/kodus-egress -agent-cn ${CELL_ID} $EGRESS_ARGS
ExecStart=/usr/bin/docker start -a kodus-cell-egress
ExecStop=/usr/bin/docker stop -t 10 kodus-cell-egress
Restart=on-failure
RestartSec=5
[Install]
WantedBy=kodus-cell.target
`)
	writeFile(t, filepath.Join(dir, "kodus-cell-egress.service.d", "10-fleet-enroll.conf"), `[Unit]
Requires=kodus-cell-enroll.service
After=kodus-cell-enroll.service
AssertPathExists=/etc/kodus/cell/identity/cert.pem
`)
	u, err := LoadUnit(dir, "kodus-cell-egress.service")
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"docker.service", "kodus-cell-enroll.service"}; !reflect.DeepEqual(u.Requires, want) {
		t.Errorf("Requires = %v, want %v", u.Requires, want)
	}
	if len(u.ExecStartPre) != 2 || !strings.Contains(u.ExecStartPre[1], "-p 127.0.0.1:9443:9443 ${HOLDER_IMAGE}") {
		t.Errorf("a continued line is one line: %q", u.ExecStartPre)
	}
	if u.Restart != "on-failure" || u.RestartDelay != 5*time.Second || u.Type != "simple" || u.KillMode != "control-group" {
		t.Errorf("service settings: %+v", u)
	}
	if !reflect.DeepEqual(u.WantedBy, []string{"kodus-cell.target"}) || !reflect.DeepEqual(u.AssertPathExists, []string{"/etc/kodus/cell/identity/cert.pem"}) {
		t.Errorf("install and drop-in: %+v", u)
	}
}

func TestLoadUnitRefusesWhatItDoesNotImplement(t *testing.T) {
	for name, body := range map[string]string{
		"directive": "[Service]\nExecStart=/bin/true\nUser=nobody\n",
		"section":   "[Socket]\nListenStream=80\n",
		"calendar":  "[Timer]\nOnCalendar=daily\n",
		"two mains": "[Service]\nExecStart=/bin/true\nExecStart=/bin/false\n",
		"no main":   "[Service]\nType=oneshot\n",
	} {
		t.Run(name, func(t *testing.T) {
			dir := t.TempDir()
			unit := "x.service"
			if name == "calendar" {
				unit = "x.timer"
			}
			writeFile(t, filepath.Join(dir, unit), body)
			if _, err := LoadUnit(dir, unit); err == nil {
				t.Fatal("loaded; want an error")
			}
		})
	}
}

func TestVerifyUnitsNamesEveryUnitItCannotRun(t *testing.T) {
	dir := t.TempDir()
	writeFile(t, filepath.Join(dir, "good.service"), "[Service]\nExecStart=/bin/true\n")
	writeFile(t, filepath.Join(dir, "bad.service"), "[Service]\nExecStart=/bin/true\nProtectSystem=strict\n")
	writeFile(t, filepath.Join(dir, "x.target"), "[Unit]\nWants=good.service\n")
	writeFile(t, filepath.Join(dir, "multi-user.target.wants", "good.service"), "")
	ok, err := VerifyUnits(dir)
	if !reflect.DeepEqual(ok, []string{"good.service", "x.target"}) {
		t.Errorf("read %v", ok)
	}
	if err == nil || !strings.Contains(err.Error(), "ProtectSystem= in [Service] is not implemented here") {
		t.Errorf("err = %v", err)
	}
}

func TestParseExec(t *testing.T) {
	env := map[string]string{"CELL_ID": "c1", "ARGS": "-a 1  -b", "EMPTY": "", "SPACED": "x y"}
	for _, tc := range []struct {
		line   string
		want   []string
		ignore bool
	}{
		{"/usr/bin/cell -config /etc/c.yaml $ARGS", []string{"/usr/bin/cell", "-config", "/etc/c.yaml", "-a", "1", "-b"}, false},
		{"-/usr/bin/docker rm -f x", []string{"/usr/bin/docker", "rm", "-f", "x"}, true},
		{"/bin/e -agent-cn ${CELL_ID} $EMPTY -k=${SPACED}", []string{"/bin/e", "-agent-cn", "c1", "-k=x y"}, false},
		{`/bin/sh -c 'echo "$@" $c; exit 0' sh`, []string{"/bin/sh", "-c", `echo "$@" $c; exit 0`, "sh"}, false},
		{`/bin/echo "a b" c\ d $$HOME 100%%`, []string{"/bin/echo", "a b", "c d", "$HOME", "100%"}, false},
	} {
		c, err := ParseExec(tc.line, env)
		if err != nil {
			t.Errorf("%s: %v", tc.line, err)
			continue
		}
		if !reflect.DeepEqual(c.Argv, tc.want) || c.IgnoreFailure != tc.ignore {
			t.Errorf("%s:\n got %q %v\nwant %q %v", tc.line, c.Argv, c.IgnoreFailure, tc.want, tc.ignore)
		}
	}
	for _, bad := range []string{"docker ps", "+/bin/true", "/bin/echo %n", "/bin/echo 'open", "/bin/echo ${BAD-NAME}", ""} {
		if _, err := ParseExec(bad, env); err == nil {
			t.Errorf("%q parsed; want an error", bad)
		}
	}
}

func TestParseEnvFileReadsWhatTheInstallerWrites(t *testing.T) {
	vars, order, err := ParseEnvFile("# cell\nCELL_ID=\nINJECTOR_ARGS=\"-x \\\"q\\\" \\$y\"\nHOLDER_IMAGE=alpine:3.20\n; c\nS='a b'\n")
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]string{"CELL_ID": "", "INJECTOR_ARGS": `-x "q" $y`, "HOLDER_IMAGE": "alpine:3.20", "S": "a b"}
	if !reflect.DeepEqual(vars, want) || len(order) != 4 {
		t.Fatalf("got %q %v", vars, order)
	}
	for _, bad := range []string{"1A=x", "A=\"open", "A=\"x\" y", "export A=1"} {
		if _, _, err := ParseEnvFile(bad); err == nil {
			t.Errorf("%q parsed; want an error", bad)
		}
	}
}

func TestParseSpan(t *testing.T) {
	for in, want := range map[string]time.Duration{"5": 5 * time.Second, "100ms": 100 * time.Millisecond, "1min 30s": 90 * time.Second, "1h": time.Hour, "5min": 5 * time.Minute, "infinity": 0} {
		if got, err := ParseSpan(in); err != nil || got != want {
			t.Errorf("%q = %v, %v; want %v", in, got, err, want)
		}
	}
	if _, err := ParseSpan("soon"); err == nil {
		t.Error("parsed soon")
	}
}
