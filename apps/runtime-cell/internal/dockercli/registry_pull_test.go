package dockercli

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const pullToken = "short-lived-claim-token"

// The token reaches dockerd through a config directory that exists only for the pull: the docker
// CLI reads it as the registry token and sends it with the pull request, the daemon keeps nothing.
// It is not in the argv, and the directory is gone when the pull ends, whether it worked or not.
func TestPullRegistryImageHandsTheTokenInAThrowawayConfig(t *testing.T) {
	for name, runErr := range map[string]error{"ok": nil, "failed": errors.New("pull failed")} {
		t.Run(name, func(t *testing.T) {
			parent := t.TempDir()
			var cfgDir, cfgBody string
			var argv []string
			cli := CLI{Run: func(_ context.Context, _ []byte, _ string, a ...string) ([]byte, error) {
				argv = a
				i := slices.Index(a, "--config")
				if i < 0 {
					t.Fatalf("no --config in %v", a)
				}
				cfgDir = a[i+1]
				b, err := os.ReadFile(filepath.Join(cfgDir, "config.json"))
				if err != nil {
					t.Fatal(err)
				}
				cfgBody = string(b)
				if info, err := os.Stat(cfgDir); err != nil || info.Mode().Perm() != 0o700 {
					t.Fatalf("config dir mode: %v %v", info, err)
				}
				return []byte("3f26bc2dec0b: Pulling fs layer\n3f26bc2dec0b: Download complete\n3f26bc2dec0b: Pull complete\nDigest: sha256:x\n"), runErr
			}}
			rep, err := cli.PullRegistryImage(context.Background(), RegistryPull{
				Ref: "store.test:5000/kodus-ci/o-a/pr@sha256:" + strings.Repeat("a", 64), Host: "store.test:5000",
				Token: pullToken, Endpoint: "unix:///var/run/docker.sock", TempDir: parent,
			})
			if (err != nil) != (runErr != nil) {
				t.Fatalf("err %v", err)
			}
			if !strings.Contains(cfgBody, `"registrytoken":"`+pullToken+`"`) || !strings.Contains(cfgBody, `"store.test:5000"`) {
				t.Fatalf("config.json %q", cfgBody)
			}
			if strings.Contains(strings.Join(argv, " "), pullToken) {
				t.Fatalf("the token is in the argv: %v", argv)
			}
			if !slices.Equal(argv[:2], []string{"-H", "unix:///var/run/docker.sock"}) || !slices.Contains(argv, "pull") || argv[len(argv)-1] != "store.test:5000/kodus-ci/o-a/pr@sha256:"+strings.Repeat("a", 64) {
				t.Fatalf("argv %v", argv)
			}
			if _, err := os.Stat(cfgDir); !os.IsNotExist(err) {
				t.Fatalf("the config directory outlived the pull: %v", err)
			}
			if entries, _ := os.ReadDir(parent); len(entries) != 0 {
				t.Fatalf("leftovers in %s: %v", parent, entries)
			}
			if runErr == nil && !rep.Downloaded["3f26bc2dec0b"] {
				t.Fatalf("report %+v", rep)
			}
		})
	}
}

// An error the pull returns never carries the token, even if the daemon echoed it.
func TestPullRegistryImageErrorsDoNotCarryTheToken(t *testing.T) {
	cli := CLI{Run: func(context.Context, []byte, string, ...string) ([]byte, error) {
		return nil, errors.New("denied for registrytoken " + pullToken)
	}}
	_, err := cli.PullRegistryImage(context.Background(), RegistryPull{Ref: "h/r@sha256:" + strings.Repeat("b", 64), Host: "h", Token: pullToken, Endpoint: "unix:///x", TempDir: t.TempDir()})
	if err == nil || strings.Contains(err.Error(), pullToken) {
		t.Fatalf("err %v", err)
	}
}

// The pull's inputs are refused when they are not what the cell builds: a ref that is not by digest,
// a host with a scheme or a path, an empty token.
func TestPullRegistryImageRefusesOddInputs(t *testing.T) {
	ran := false
	cli := CLI{Run: func(context.Context, []byte, string, ...string) ([]byte, error) { ran = true; return nil, nil }}
	good := RegistryPull{Ref: "h:1/r@sha256:" + strings.Repeat("c", 64), Host: "h:1", Token: pullToken, Endpoint: "unix:///x", TempDir: t.TempDir()}
	for name, mut := range map[string]func(*RegistryPull){
		"by tag":        func(p *RegistryPull) { p.Ref = "h:1/r:latest" },
		"scheme":        func(p *RegistryPull) { p.Host = "https://h:1" },
		"path in host":  func(p *RegistryPull) { p.Host = "h:1/x" },
		"empty token":   func(p *RegistryPull) { p.Token = "" },
		"quote in host": func(p *RegistryPull) { p.Host = `h"1` },
		"other host":    func(p *RegistryPull) { p.Ref = "elsewhere/r@sha256:" + strings.Repeat("c", 64) },
	} {
		p := good
		mut(&p)
		if _, err := cli.PullRegistryImage(context.Background(), p); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if ran {
		t.Fatal("docker ran for a refused pull")
	}
}

// The pull's report lists the layers the daemon downloaded: a layer it already had prints nothing.
func TestParsePullOutputListsOnlyDownloadedLayers(t *testing.T) {
	out := "x@sha256:aa: Pulling from y\n" +
		"aaaaaaaaaaaa: Already exists\n" +
		"bbbbbbbbbbbb: Pulling fs layer\n" +
		"bbbbbbbbbbbb: Downloading [===>   ]  1MB/2MB\n" +
		"cccccccccccc: Download complete\n" +
		"dddddddddddd: Pull complete\n" +
		"Digest: sha256:1\nStatus: Downloaded newer image\n"
	got := parsePullOutput([]byte(out))
	for _, id := range []string{"bbbbbbbbbbbb", "cccccccccccc", "dddddddddddd"} {
		if !got[id] {
			t.Errorf("%s not reported", id)
		}
	}
	if got["aaaaaaaaaaaa"] || len(got) != 3 {
		t.Errorf("got %v", got)
	}
}
