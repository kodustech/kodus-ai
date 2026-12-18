package recipe

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"go.yaml.in/yaml/v3"
)

// The suite block (docs/runtime/e2e-suites.md section 3) is the repository's
// own e2e suite, which the worker runs, not the cell: the cell reads it only
// to hold the same verdicts as the worker (libs/runtime/protocol/recipe.ts
// suiteRules, the recipe contract fixtures) and does not list it as unapplied.
const (
	maxSuiteCommandBytes = 1024
	maxSuiteEnv          = 16
	maxSuiteArtifacts    = 8
	maxSuiteIgnore       = 32
	maxSuiteUnskippable  = 32
	maxSuiteFullRunFiles = 10000
	maxSuiteShards       = 24
	maxSuiteTimeout      = 2 * time.Hour
	// suite.batch (libs/runtime/protocol/recipe.ts SUITE_LIMITS batchSpecs,
	// batchTargetMinSeconds, batchTargetMaxSeconds).
	maxSuiteBatchSpecs  = 50
	minSuiteBatchTarget = 30 * time.Second
	maxSuiteBatchTarget = 30 * time.Minute
	// suite.pr_selection (libs/runtime/protocol/recipe.ts SUITE_LIMITS, SUITE_TAG_PATTERN).
	maxSuiteHeaderLines = 200
)

var (
	suiteTag      = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_-]{0,31}$`)
	suiteTagValue = regexp.MustCompile(`^\S{1,128}$`)
)

// suiteBlock is the decoded block. Unknown keys are refused before the decode
// (checkSuite), so the struct only has to hold the known ones.
type suiteBlock struct {
	Runner  string   `yaml:"runner"`
	Command string   `yaml:"command"`
	Cwd     string   `yaml:"cwd"`
	Specs   string   `yaml:"specs"`
	Shards  *int     `yaml:"shards"`
	Service string   `yaml:"service"`
	Image   string   `yaml:"image"`
	Ignore  []string `yaml:"ignore"`
	// Unskippable are spec globs or @tags that always run; FullRunFiles is
	// the changed-file count above which a run is the whole suite. The
	// worker acts on both (libs/runtime/suite/select.ts).
	Unskippable  []string            `yaml:"unskippable"`
	FullRunFiles *int                `yaml:"full_run_files"`
	Gate         string              `yaml:"gate"`
	Env          map[string]string   `yaml:"-"`
	Timeout      map[string]Duration `yaml:"-"`
	Results      struct {
		Junit     string   `yaml:"junit"`
		Artifacts []string `yaml:"artifacts"`
	} `yaml:"-"`
}

// cloudFlag finds a flag that needs Cypress Cloud, whose secret a shard is never given.
func cloudFlag(runner, command string) (string, bool) {
	if runner == "custom" {
		return "", false
	}
	flags := []string{"--record", "--parallel"}
	if runner == "cypress" {
		flags = append(flags, "--key", "--ci-build-id")
	}
	for _, f := range flags {
		if regexp.MustCompile(`(^|\s)` + regexp.QuoteMeta(f) + `([=\s]|$)`).MatchString(command) {
			return f, true
		}
	}
	return "", false
}

func checkSuite(r *Recipe) error {
	if r.Suite.IsZero() {
		return nil
	}
	n := &r.Suite
	f, err := fields(n, "runner", "command", "cwd", "specs", "shards", "service", "image", "timeout", "env", "results", "baseline", "ignore", "retries", "gate", "ci_result", "unskippable", "full_run_files", "pr_selection", "fail_fast", "batch")
	if err != nil {
		return fmt.Errorf("suite: %w", err)
	}
	for _, k := range []string{"runner", "command", "specs"} {
		if f[k] == nil {
			return fmt.Errorf("suite.%s: required", k)
		}
	}
	var s suiteBlock
	for _, k := range []string{"runner", "command", "cwd", "specs", "service", "image", "gate", "ci_result"} {
		if f[k] == nil {
			continue
		}
		var v string
		if f[k].Kind != yaml.ScalarNode || f[k].Tag != "!!str" {
			return fmt.Errorf("suite.%s: must be a string", k)
		}
		v = f[k].Value
		switch k {
		case "runner":
			s.Runner = v
		case "command":
			s.Command = v
		case "cwd":
			s.Cwd = v
		case "specs":
			s.Specs = v
		case "service":
			s.Service = v
		case "image":
			s.Image = v
		case "ci_result":
			if v != "tests" && v != "classified" {
				return fmt.Errorf("suite.ci_result: expected tests or classified")
			}
		case "gate":
			s.Gate = v
		}
	}
	if s.Runner != "cypress" && s.Runner != "playwright" && s.Runner != "custom" {
		return fmt.Errorf("suite.runner: %q is not cypress, playwright or custom", s.Runner)
	}
	if f["shards"] != nil {
		var v int
		if f["shards"].Decode(&v) != nil || v < 1 || v > maxSuiteShards {
			return fmt.Errorf("suite.shards: use 1 to %d", maxSuiteShards)
		}
	}
	for _, k := range []string{"baseline", "fail_fast"} {
		if f[k] == nil {
			continue
		}
		var v bool
		if f[k].Kind != yaml.ScalarNode || f[k].Decode(&v) != nil {
			return fmt.Errorf("suite.%s: must be true or false", k)
		}
	}
	if f["batch"] != nil {
		if err := checkSuiteBatch(f["batch"]); err != nil {
			return err
		}
	}
	if s.Gate != "" && s.Gate != "default" && s.Gate != "strict" {
		return fmt.Errorf("suite.gate: %q is not default or strict", s.Gate)
	}
	if f["ignore"] != nil {
		if f["ignore"].Decode(&s.Ignore) != nil || len(s.Ignore) > maxSuiteIgnore {
			return fmt.Errorf("suite.ignore: a list of at most %d globs", maxSuiteIgnore)
		}
	}
	if f["unskippable"] != nil {
		if f["unskippable"].Decode(&s.Unskippable) != nil || len(s.Unskippable) > maxSuiteUnskippable {
			return fmt.Errorf("suite.unskippable: a list of at most %d globs or @tags", maxSuiteUnskippable)
		}
		for _, u := range s.Unskippable {
			if u == "" || u == "@" || len(u) > 512 {
				return fmt.Errorf("suite.unskippable: bad entry %q", u)
			}
		}
	}
	if f["full_run_files"] != nil {
		if f["full_run_files"].Decode(&s.FullRunFiles) != nil || s.FullRunFiles == nil || *s.FullRunFiles < 1 || *s.FullRunFiles > maxSuiteFullRunFiles {
			return fmt.Errorf("suite.full_run_files: use 1 to %d", maxSuiteFullRunFiles)
		}
	}
	if f["pr_selection"] != nil {
		if err := checkPrSelection(f["pr_selection"]); err != nil {
			return err
		}
	}
	if f["retries"] != nil {
		rf, err := fields(f["retries"], "main")
		if err != nil {
			return fmt.Errorf("suite.retries: %w", err)
		}
		if m := rf["main"]; m != nil {
			var v int
			if m.Decode(&v) != nil || v < 1 || v > 2 {
				return errors.New("suite.retries.main: use 1 or 2")
			}
		}
	}
	if f["env"] != nil {
		if f["env"].Kind != yaml.MappingNode || f["env"].Decode(&s.Env) != nil {
			return errors.New("suite.env: must be a mapping of plain values")
		}
	}
	if f["timeout"] != nil {
		tf, err := fields(f["timeout"], "shard", "spec", "total")
		if err != nil {
			return fmt.Errorf("suite.timeout: %w", err)
		}
		s.Timeout = map[string]Duration{}
		for k, v := range tf {
			var d Duration
			if v.Decode(&d) != nil {
				return fmt.Errorf("suite.timeout.%s: bad duration %q", k, v.Value)
			}
			s.Timeout[k] = d
		}
	}
	if f["results"] != nil {
		rf, err := fields(f["results"], "junit", "artifacts")
		if err != nil {
			return fmt.Errorf("suite.results: %w", err)
		}
		if v := rf["junit"]; v != nil {
			if v.Kind != yaml.ScalarNode || v.Tag != "!!str" {
				return errors.New("suite.results.junit: must be a string")
			}
			s.Results.Junit = v.Value
		}
		if v := rf["artifacts"]; v != nil {
			if v.Decode(&s.Results.Artifacts) != nil {
				return errors.New("suite.results.artifacts: must be a list of paths")
			}
		}
	}
	return s.validate()
}

// checkSuiteBatch holds suite.batch to the worker's rules. The cell never
// acts on it: the worker sizes the runner commands from it (e2e-suites.md 6.2).
func checkSuiteBatch(n *yaml.Node) error {
	f, err := fields(n, "specs", "target")
	if err != nil {
		return fmt.Errorf("suite.batch: %w", err)
	}
	if v := f["specs"]; v != nil {
		var specs int
		if v.Kind != yaml.ScalarNode || v.Decode(&specs) != nil || specs < 1 || specs > maxSuiteBatchSpecs {
			return fmt.Errorf("suite.batch.specs: use 1 to %d", maxSuiteBatchSpecs)
		}
	}
	if v := f["target"]; v != nil {
		var d Duration
		if v.Decode(&d) != nil || time.Duration(d) < minSuiteBatchTarget || time.Duration(d) > maxSuiteBatchTarget {
			return errors.New("suite.batch.target: use a duration from 30s to 30m")
		}
	}
	return nil
}

// checkPrSelection holds suite.pr_selection to the worker's rules. The cell
// never acts on it: the product selects a pull request's specs from it.
func checkPrSelection(n *yaml.Node) error {
	f, err := fields(n, "header_lines", "always", "areas")
	if err != nil {
		return fmt.Errorf("suite.pr_selection: %w", err)
	}
	if v := f["header_lines"]; v != nil {
		var lines int
		if v.Decode(&lines) != nil || lines < 1 || lines > maxSuiteHeaderLines {
			return fmt.Errorf("suite.pr_selection.header_lines: use 1 to %d", maxSuiteHeaderLines)
		}
	}
	tagEquals := func(field string, n *yaml.Node) error {
		tf, err := fields(n, "tag", "value")
		if err != nil {
			return fmt.Errorf("%s: %w", field, err)
		}
		if err := scalarMatching(field+".tag", tf["tag"], suiteTag); err != nil {
			return err
		}
		return scalarMatching(field+".value", tf["value"], suiteTagValue)
	}
	if v := f["always"]; v != nil {
		if err := tagEquals("suite.pr_selection.always", v); err != nil {
			return err
		}
	}
	if v := f["areas"]; v != nil {
		af, err := fields(v, "file", "tag", "when", "root")
		if err != nil {
			return fmt.Errorf("suite.pr_selection.areas: %w", err)
		}
		file := af["file"]
		if file == nil || file.Kind != yaml.ScalarNode || file.Tag != "!!str" || len(file.Value) > 512 {
			return errors.New("suite.pr_selection.areas.file: a path of at most 512 characters")
		}
		if err := insideRepo("suite.pr_selection.areas.file", file.Value); err != nil {
			return err
		}
		if root := af["root"]; root != nil {
			if root.Kind != yaml.ScalarNode || root.Tag != "!!str" || root.Value == "" || len(root.Value) > 512 {
				return errors.New("suite.pr_selection.areas.root: a path of at most 512 characters")
			}
			if err := insideRepo("suite.pr_selection.areas.root", root.Value); err != nil {
				return err
			}
		}
		if err := scalarMatching("suite.pr_selection.areas.tag", af["tag"], suiteTag); err != nil {
			return err
		}
		if w := af["when"]; w != nil {
			if err := tagEquals("suite.pr_selection.areas.when", w); err != nil {
				return err
			}
		}
	}
	if f["always"] == nil && f["areas"] == nil {
		return errors.New("suite.pr_selection: name always, areas or both")
	}
	return nil
}

func scalarMatching(field string, n *yaml.Node, re *regexp.Regexp) error {
	if n == nil || n.Kind != yaml.ScalarNode || n.Tag != "!!str" || !re.MatchString(n.Value) {
		return fmt.Errorf("%s: one word of letters, digits, \"_\" and \"-\"", field)
	}
	return nil
}

func (s *suiteBlock) validate() error {
	if len(s.Command) > maxSuiteCommandBytes {
		return fmt.Errorf("suite.command: at most %d bytes", maxSuiteCommandBytes)
	}
	if flag, bad := cloudFlag(s.Runner, s.Command); bad {
		return fmt.Errorf("suite.command: %s needs Cypress Cloud; a shard is given no record key", flag)
	}
	if s.Runner == "custom" && s.Results.Junit == "" {
		return errors.New("suite.results.junit: required for a custom runner")
	}
	if s.Runner == "custom" && !containsSpecs(s.Command) {
		return errors.New("suite.command: a custom command needs {specs}")
	}
	if s.Runner == "cypress" && !containsSpecs(s.Command) {
		return errors.New("suite.command: a cypress command needs {specs}")
	}
	if len(s.Env) > maxSuiteEnv {
		return fmt.Errorf("suite.env: at most %d entries", maxSuiteEnv)
	}
	if err := validateEnvironment(s.Env, "suite.env"); err != nil {
		return err
	}
	if _, set := s.Env["CYPRESS_RECORD_KEY"]; set {
		return errors.New("suite.env.CYPRESS_RECORD_KEY needs Cypress Cloud; a shard is given no record key")
	}
	if s.Cwd != "" {
		if err := insideRepo("suite.cwd", s.Cwd); err != nil {
			return err
		}
	}
	if err := insideRepo("suite.specs", s.Specs); err != nil {
		return err
	}
	if s.Service != "" && !serviceName.MatchString(s.Service) {
		return fmt.Errorf("suite.service: bad service %q", s.Service)
	}
	if s.Service != "" && s.Image != "" {
		return errors.New("suite: service and image together; use one")
	}
	// An image is not turned into a service by the engine: the environment's compose file holds the services (docs/runtime/e2e-suites.md section 4).
	if s.Image != "" {
		return errors.New("suite.image: not supported yet; add the image as a service of the environment's compose file and name it with suite.service")
	}
	for _, k := range []string{"shard", "spec", "total"} {
		if d, set := s.Timeout[k]; set && (d <= 0 || time.Duration(d) > maxSuiteTimeout) {
			return fmt.Errorf("suite.timeout.%s: use a duration from 1s to 2h", k)
		}
	}
	if s.Results.Junit != "" {
		if err := insideRepo("suite.results.junit", s.Results.Junit); err != nil {
			return err
		}
	}
	if len(s.Results.Artifacts) > maxSuiteArtifacts {
		return fmt.Errorf("suite.results.artifacts: at most %d paths", maxSuiteArtifacts)
	}
	for _, a := range s.Results.Artifacts {
		if err := insideRepo("suite.results.artifacts", a); err != nil {
			return err
		}
	}
	return nil
}

func containsSpecs(command string) bool { return strings.Contains(command, "{specs}") }
