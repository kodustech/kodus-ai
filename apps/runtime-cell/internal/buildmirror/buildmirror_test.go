package buildmirror

import (
	"maps"
	"strings"
	"testing"

	"github.com/kodustech/kodus-ai/apps/runtime-cell/internal/netguard"
)

func TestEveryBuildGetsTheMirrorsAndTheProjectsOwnValueWins(t *testing.T) {
	m := Mirror{GoProxy: "http://mirror.cell.internal:8080/go,off", NPM: "http://mirror.cell.internal:8080/npm/", PyPI: "http://mirror.cell.internal:8080/pypi/simple/", Artifacts: "http://mirror.cell.internal:8080/artifacts/"}
	got := m.Args(map[string]string{"NODE_ENV": "production"})
	want := map[string]string{
		"NODE_ENV": "production", "CI": "true", "FIREBASE_EMULATORS_MIRROR": "http://mirror.cell.internal:8080/artifacts/firebase-emulators", "GOPROXY": m.GoProxy, "npm_config_registry": m.NPM, "pnpm_config_registry": m.NPM,
		"YARN_NPM_REGISTRY_SERVER": "http://mirror.cell.internal:8080/npm", "YARN_UNSAFE_HTTP_WHITELIST": "mirror.cell.internal",
		"PIP_INDEX_URL": m.PyPI, "PIP_TRUSTED_HOST": "mirror.cell.internal",
		"UV_DEFAULT_INDEX": m.PyPI, "UV_INSECURE_HOST": "mirror.cell.internal",
		"PRISMA_ENGINES_MIRROR": "http://mirror.cell.internal:8080/artifacts/prisma", "MONGOMS_DOWNLOAD_MIRROR": "http://mirror.cell.internal:8080/artifacts/mongodb", "MONGOMS_USE_HTTP": "1",
		"CYPRESS_DOWNLOAD_MIRROR": "http://mirror.cell.internal:8080/artifacts/cypress", "CYPRESS_DOWNLOAD_PATH_TEMPLATE": "${endpoint}/${platform}-${arch}/cypress.zip",
	}
	if !maps.Equal(got, want) {
		t.Fatalf("%v", got)
	}
	own := map[string]string{"npm_config_registry": "https://npm.corp.example/", "PIP_INDEX_URL": "https://pypi.corp.example/simple/"}
	got = m.Args(own)
	if got["npm_config_registry"] != own["npm_config_registry"] || got["PIP_INDEX_URL"] != own["PIP_INDEX_URL"] {
		t.Fatalf("the project's registry was replaced: %v", got)
	}
	if _, set := got["PIP_TRUSTED_HOST"]; set {
		t.Fatal("the mirror is trusted for an index the project chose")
	}
	got = m.Args(map[string]string{"CI": "false", "FIREBASE_EMULATORS_MIRROR": "https://emulators.corp.example"})
	if got["CI"] != "false" || got["FIREBASE_EMULATORS_MIRROR"] != "https://emulators.corp.example" {
		t.Fatalf("the project's own CI or emulator mirror was replaced: %v", got)
	}
}

// The Runtime builds like CI (GitHub Actions always sets CI=true): every build
// gets it, with a mirror or without one, and a project's own value wins.
func TestEveryBuildGetsCITrueEvenWithNoMirror(t *testing.T) {
	if got := (Mirror{}).Args(nil); !maps.Equal(got, map[string]string{"CI": "true"}) {
		t.Fatalf("no mirror, args %v", got)
	}
	if got := (Mirror{}).Args(map[string]string{"CI": ""}); got["CI"] != "" {
		t.Fatalf("the project's own CI was replaced: %v", got)
	}
}

// Every name the cell passes is one the shared list gives, the list Kody's
// recipe author declares in the Dockerfiles it writes.
func TestTheBuildArgsAreTheSharedListsNames(t *testing.T) {
	m := Mirror{GoProxy: "http://m:8080/go,off", NPM: "http://m:8080/npm/", PyPI: "http://m:8080/pypi/simple/", Artifacts: "http://m:8080/artifacts/"}
	npm, pypi, goproxy := netguard.MirrorBuildArgNames()
	want := map[string]bool{}
	for _, n := range append(append(append(append(append(npm, pypi...), goproxy...), netguard.MirrorArtifactBuildArgNames()...), netguard.CIBuildArgNames()...), netguard.FirebaseBuildArgNames()...) {
		want[n] = true
	}
	got := m.Args(nil)
	for k := range got {
		if !want[k] {
			t.Errorf("%s is passed but not in the shared list", k)
		}
	}
	for k := range want {
		if _, ok := got[k]; !ok {
			t.Errorf("%s is in the shared list but not passed", k)
		}
	}
}

func TestAMirrorBaseGivesEveryEcosystemUnderTheEgressPaths(t *testing.T) {
	m, err := At("http://mirror.cell.internal:8080")
	if err != nil {
		t.Fatal(err)
	}
	want := Mirror{GoProxy: "http://mirror.cell.internal:8080/go,off", NPM: "http://mirror.cell.internal:8080/npm/", PyPI: "http://mirror.cell.internal:8080/pypi/simple/", Artifacts: "http://mirror.cell.internal:8080/artifacts/", Registry: "mirror.cell.internal:8080"}
	if m != want {
		t.Fatalf("%+v", m)
	}
	if m, err := At(""); err != nil || m != (Mirror{}) {
		t.Fatalf("no base: %+v %v", m, err)
	}
	for _, bad := range []string{"https://mirror.cell.internal:8080", "http://mirror.cell.internal", "http://mirror.cell.internal:8080/npm/", "http://u:p@mirror.cell.internal:8080", "mirror.cell.internal:8080"} {
		if _, err := At(bad); err == nil {
			t.Errorf("%q was taken", bad)
		}
	}
}

func TestTheRegistryConfigPullsDockerHubThroughTheMirrorOverHTTP(t *testing.T) {
	conf, err := RegistryConfig("mirror.cell.internal:8080")
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`[registry."docker.io"]`, `mirrors = ["mirror.cell.internal:8080"]`, `[registry."mirror.cell.internal:8080"]`, "http = true"} {
		if !strings.Contains(string(conf), want) {
			t.Fatalf("missing %q in\n%s", want, conf)
		}
	}
	if _, err := RegistryConfig("mirror\"]\n[x]"); err == nil {
		t.Fatal("a value that breaks out of the TOML string was taken")
	}
}

// A team's own Dockerfile declares none of the mirror's args, so its prisma generate went to binaries.prisma.sh and was
// refused (a synthetic monorepo on dev, 24/11): every stage gets the ones it lacks, after its FROM, and nothing else moves.
func TestDeclareArgsAddsTheMissingMirrorArgsToEveryStage(t *testing.T) {
	in := "# syntax=docker/dockerfile:1\nFROM node:22 AS deps\nARG CI\nRUN npm ci\n\nFROM node:22-slim \\\n    AS run\nCOPY --from=deps /app /app\n"
	got := string(DeclareArgs([]byte(in), []string{"CI", "PRISMA_ENGINES_MIRROR"}))
	want := "# syntax=docker/dockerfile:1\nFROM node:22 AS deps\nARG PRISMA_ENGINES_MIRROR\nARG CI\nRUN npm ci\n\nFROM node:22-slim \\\n    AS run\nARG CI\nARG PRISMA_ENGINES_MIRROR\nCOPY --from=deps /app /app\n"
	if got != want {
		t.Fatalf("got\n%s\nwant\n%s", got, want)
	}
	if string(DeclareArgs([]byte(in), nil)) != in {
		t.Fatal("no names changed the file")
	}
	if got := string(DeclareArgs([]byte("FROM scratch\nARG PRISMA_ENGINES_MIRROR=x\n"), []string{"PRISMA_ENGINES_MIRROR"})); got != "FROM scratch\nARG PRISMA_ENGINES_MIRROR=x\n" {
		t.Fatalf("a stage's own declaration was doubled: %q", got)
	}
}

// Seen on a real environment: a seed script written with a heredoc had a SQL
// "FROM" at the start of a line, and the args went into the middle of the SQL.
func TestDeclareArgsLeavesTheTextOfAnInstructionAlone(t *testing.T) {
	for name, body := range map[string]string{
		"heredoc":           "COPY <<'EOF' /seed.mjs\nawait db.run(`SELECT *\n  FROM orders\nARG CI\n`);\nEOF\n",
		"heredoc with tabs": "RUN <<-SQL psql\n\tSELECT 1\n\tFROM orders;\n\tSQL\n",
		"two heredocs":      "COPY <<A <<\"B\" /x/\nFROM a\nA\nFROM b\nB\n",
		"continued line":    "RUN psql -c 'SELECT * \\\n# a comment\n\n  FROM orders'\n",
	} {
		t.Run(name, func(t *testing.T) {
			in := "FROM node:22 AS app\n" + body + "FROM app\nRUN npm ci\n"
			want := "FROM node:22 AS app\nARG CI\n" + body + "FROM app\nARG CI\nRUN npm ci\n"
			if got := string(DeclareArgs([]byte(in), []string{"CI"})); got != want {
				t.Fatalf("got\n%s\nwant\n%s", got, want)
			}
		})
	}
	// A shift and a here-string open no heredoc, nor does a word nothing closes: the next stage still gets its args.
	in := "FROM node:22\nRUN echo $((1<<2)) && cat <<<x && echo <<EOF\nFROM scratch\n"
	want := "FROM node:22\nARG CI\nRUN echo $((1<<2)) && cat <<<x && echo <<EOF\nFROM scratch\nARG CI\n"
	if got := string(DeclareArgs([]byte(in), []string{"CI"})); got != want {
		t.Fatalf("got\n%s\nwant\n%s", got, want)
	}
}
