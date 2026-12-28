// Package buildmirror is what an image build gets from the cell's read-only
// mirror, whichever driver runs the build (G1): the build args that send each
// package manager to the mirror, under the names the shared list gives
// (netguard.MirrorBuildArgNames), and BuildKit's registry configuration that
// pulls docker.io images through it. docker-gvisor hands both to its builder
// container; microvm writes them into the environment VM's compose file and
// its BuildKit configuration.
package buildmirror

import (
	"fmt"
	"maps"
	"net"
	"net/url"
	"regexp"
	"strings"
)

// Mirror is the cell's mirror as a build reaches it. An empty field is a
// mirror the cell does not serve.
type Mirror struct {
	// GoProxy is the GOPROXY every build gets ("…/go,off").
	GoProxy string
	// NPM and PyPI are the npm registry ("…/npm/") and the PyPI simple
	// index ("…/pypi/simple/").
	NPM, PyPI string
	// Artifacts is the root of the known read-only artifacts ("…/artifacts/").
	Artifacts string
	// Registry is the registry mirror (host:port) BuildKit pulls docker.io
	// images through.
	Registry string
}

// At is the mirror served at base, the URL the machines name it by
// (http://mirror.cell.internal:8080): its Go proxy, npm registry, PyPI index
// and registry under the paths cmd/egress serves them at. Empty base: no
// mirror.
func At(base string) (Mirror, error) {
	if base == "" {
		return Mirror{}, nil
	}
	u, err := url.Parse(base)
	if err != nil || u.Scheme != "http" || u.Host == "" || (u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" || u.User != nil {
		return Mirror{}, fmt.Errorf("buildmirror: %q is not http://<host>:<port>", base)
	}
	if _, port, err := net.SplitHostPort(u.Host); err != nil || port == "" {
		return Mirror{}, fmt.Errorf("buildmirror: %q names no port", base)
	}
	root := "http://" + u.Host
	m := Mirror{GoProxy: root + "/go,off", NPM: root + "/npm/", PyPI: root + "/pypi/simple/", Artifacts: root + "/artifacts/", Registry: u.Host}
	if !hostPort.MatchString(m.Registry) {
		return Mirror{}, fmt.Errorf("buildmirror: registry %q is not host:port", m.Registry)
	}
	return m, nil
}

// Args are a build's args with the mirror's addresses added (GOPROXY; npm,
// pnpm and Yarn Berry's registry; pip and uv's index, with HTTP allowed for
// the mirror's host): a Dockerfile that declares the ARG reaches its
// registry only through the read-only mirror. The project's own value of
// each wins, and an index it set itself keeps its own trusted host. Every
// build gets CI=true, so the args are never nil.
func (m Mirror) Args(project map[string]string) map[string]string {
	args := maps.Clone(project)
	set := func(k, v string) {
		if v == "" {
			return
		}
		if args == nil {
			args = map[string]string{}
		}
		if _, ok := args[k]; !ok {
			args[k] = v
		}
	}
	// The Runtime builds like CI: GitHub Actions always sets CI=true, and
	// tools change behavior on it. Whatever the mirror serves, and the
	// project's own value wins.
	set("CI", "true")
	set("GOPROXY", m.GoProxy)
	if m.NPM != "" {
		host := hostOf(m.NPM)
		_, own := args["YARN_NPM_REGISTRY_SERVER"]
		set("npm_config_registry", m.NPM)
		set("pnpm_config_registry", m.NPM)
		set("YARN_NPM_REGISTRY_SERVER", strings.TrimSuffix(m.NPM, "/"))
		if !own {
			set("YARN_UNSAFE_HTTP_WHITELIST", host)
		}
	}
	if m.PyPI != "" {
		host := hostOf(m.PyPI)
		_, ownPip := args["PIP_INDEX_URL"]
		_, ownUV := args["UV_DEFAULT_INDEX"]
		set("PIP_INDEX_URL", m.PyPI)
		set("UV_DEFAULT_INDEX", m.PyPI)
		if !ownPip {
			set("PIP_TRUSTED_HOST", host)
		}
		if !ownUV {
			set("UV_INSECURE_HOST", host)
		}
	}
	if m.Artifacts != "" {
		// Prisma appends /all_commits/<engine>/<platform>/<file> to its
		// mirror, mongodb-memory-server /linux/<file>: the entries of
		// mirror.DefaultArtifacts. A project's own value wins.
		set("PRISMA_ENGINES_MIRROR", m.Artifacts+"prisma")
		set("MONGOMS_DOWNLOAD_MIRROR", m.Artifacts+"mongodb")
		// mongodb-memory-server builds its URL with https unless told otherwise,
		// whatever the mirror's scheme; the cell's mirror is plain HTTP.
		set("MONGOMS_USE_HTTP", "1")
		// firebase-tools has no download-URL override: a Dockerfile fetches
		// the emulators it names from here (the mirror's firebase-emulators
		// entry) into the cache firebase-tools reads (docs/runtime/egress-allowlist.md §17).
		set("FIREBASE_EMULATORS_MIRROR", m.Artifacts+"firebase-emulators")
		// The Cypress app: its install asks download.cypress.io with a query
		// (?platform=&arch=), which the mirror never serves; the path template
		// names the CDN object itself (mirror.DefaultArtifacts' cypress entry).
		set("CYPRESS_DOWNLOAD_MIRROR", m.Artifacts+"cypress")
		set("CYPRESS_DOWNLOAD_PATH_TEMPLATE", CypressPathTemplate)
	}
	return args
}

// CypressPathTemplate is the Cypress install's URL template (its own
// placeholders, which it fills): <mirror>/desktop/<version>/<platform>-<arch>/cypress.zip.
// A compose file interpolates "$": where it goes into one, write it with "$$".
const CypressPathTemplate = "${endpoint}/${platform}-${arch}/cypress.zip"

var hostPort = regexp.MustCompile(`^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?:[0-9]{1,5}$`)

// RegistryConfig is buildkitd.toml's part that pulls docker.io through the
// registry mirror at hostPort, which serves plain HTTP on the claim's
// network.
func RegistryConfig(hostPort string) ([]byte, error) {
	if !validHostPort(hostPort) {
		return nil, fmt.Errorf("buildmirror: registry mirror %q is not host:port", hostPort)
	}
	return []byte(fmt.Sprintf("[registry.\"docker.io\"]\n  mirrors = [%q]\n\n[registry.%q]\n  http = true\n", hostPort, hostPort)), nil
}

func validHostPort(s string) bool { return hostPort.MatchString(s) }

func hostOf(raw string) string {
	if u, err := url.Parse(raw); err == nil {
		return u.Hostname()
	}
	return ""
}

// DeclareArgs is a Dockerfile with ARG name declared in each stage, right
// after its FROM (and the FROM's continuation lines), for every name the
// stage does not declare yet. A build arg reaches a RUN only when its stage
// declares it, and a team's own Dockerfile does not declare the mirror's: so
// its prisma generate, mongodb-memory-server or Cypress install went to the
// publisher and was refused. An ARG with no value declares nothing else: it
// takes the value the cell passes. The text is otherwise unchanged.
func DeclareArgs(dockerfile []byte, names []string) []byte {
	if len(names) == 0 {
		return dockerfile
	}
	lines := strings.Split(string(dockerfile), "\n")
	starts := instructionStarts(lines)
	isFrom := func(i int) bool {
		f := strings.Fields(lines[i])
		return starts[i] && len(f) > 0 && strings.EqualFold(f[0], "FROM")
	}
	declared := func(from, to int) map[string]bool {
		out := map[string]bool{}
		for i := from; i < to; i++ {
			f := strings.Fields(lines[i])
			if !starts[i] || len(f) < 2 || !strings.EqualFold(f[0], "ARG") {
				continue
			}
			for _, a := range f[1:] {
				out[strings.SplitN(a, "=", 2)[0]] = true
			}
		}
		return out
	}
	var out []string
	for i := 0; i < len(lines); i++ {
		out = append(out, lines[i])
		if !isFrom(i) {
			continue
		}
		for continues(lines[i]) && i+1 < len(lines) {
			i++
			out = append(out, lines[i])
		}
		end := i + 1
		for end < len(lines) && !isFrom(end) {
			end++
		}
		have := declared(i+1, end)
		for _, n := range names {
			if !have[n] {
				out = append(out, "ARG "+n)
			}
		}
	}
	return []byte(strings.Join(out, "\n"))
}

func continues(line string) bool {
	return strings.HasSuffix(strings.TrimRight(line, " \t\r"), "\\")
}

// instructionStarts says which lines start an instruction. A line that
// continues the one before it, or is in the body of a heredoc (RUN, COPY and
// ADD take them), may be any text: a SQL script with "FROM orders" on a line
// of its own is not a stage.
func instructionStarts(lines []string) []bool {
	starts := make([]bool, len(lines))
	var instruction strings.Builder
	open := false // the instruction goes on in the next line
	for i := 0; i < len(lines); i++ {
		text := strings.TrimSpace(lines[i])
		if text == "" || strings.HasPrefix(text, "#") {
			continue // also between the lines of an instruction
		}
		if !open {
			starts[i] = true
			instruction.Reset()
		}
		open = continues(lines[i])
		instruction.WriteString(strings.TrimSuffix(text, "\\") + " ")
		if open {
			continue
		}
		for _, h := range heredocs(instruction.String()) {
			if end := h.end(lines, i+1); end > 0 {
				i = end
			}
		}
	}
	return starts
}

// heredoc is one "<<NAME" of an instruction; tabs: "<<-NAME", whose lines may
// start with tabs.
type heredoc struct {
	name string
	tabs bool
}

// heredocWord is a whole word of the instruction, as BuildKit reads it:
// "$((1<<2))" and "<<<" are not heredocs.
var heredocWord = regexp.MustCompile(`^[0-9]*<<(-?)([^<]+)$`)

func heredocs(instruction string) []heredoc {
	f := strings.Fields(instruction)
	if len(f) > 0 && strings.EqualFold(f[0], "ONBUILD") {
		f = f[1:]
	}
	if len(f) == 0 || !strings.EqualFold(f[0], "RUN") && !strings.EqualFold(f[0], "COPY") && !strings.EqualFold(f[0], "ADD") {
		return nil
	}
	var out []heredoc
	for _, w := range f[1:] {
		if m := heredocWord.FindStringSubmatch(w); m != nil {
			if name := strings.Trim(m[2], `"'`); name != "" {
				out = append(out, heredoc{name: name, tabs: m[1] != ""})
			}
		}
	}
	return out
}

// end is the line that closes the heredoc, or 0: a word that only looks like
// one closes nowhere, and the lines after it are read as before.
func (h heredoc) end(lines []string, from int) int {
	for i := from; i < len(lines); i++ {
		l := strings.TrimSuffix(lines[i], "\r")
		if h.tabs {
			l = strings.TrimLeft(l, "\t")
		}
		if l == h.name {
			return i
		}
	}
	return 0
}
