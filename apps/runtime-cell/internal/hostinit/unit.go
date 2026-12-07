package hostinit

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Kinds of unit this package runs.
const (
	KindService = "service"
	KindTarget  = "target"
	KindTimer   = "timer"
)

// Unit is a unit file with its drop-ins (<name>.d/*.conf, in name order), as
// far as this package implements one.
type Unit struct {
	Name        string
	Description string

	Requires, BindsTo, After, Wants, PartOf, WantedBy []string
	ConditionPathExists, AssertPathExists             []string
	StartLimitBurst                                   int
	StartLimitInterval                                time.Duration

	Type             string // simple or oneshot
	RemainAfterExit  bool
	EnvironmentFiles []string
	ExecStartPre     []string
	ExecStart        []string
	ExecStartPost    []string
	ExecStop         []string
	Restart          string // no, on-failure or always
	RestartDelay     time.Duration
	TimeoutStart     time.Duration // 0: none
	TimeoutStop      time.Duration // 0: none
	UMask            string
	LimitNOFILE      string
	Nice             int
	KillMode         string // control-group, mixed or process

	OnBoot             time.Duration
	OnUnitActive       time.Duration
	OnCalendarMinutely bool

	// SystemdOnly are the directives read and not enforced here (Slice= and
	// the seccomp and exec restrictions of the cell units), as Key=value.
	SystemdOnly []string
}

// Kind is the unit's type, from its name.
func (u *Unit) Kind() string { return kindOf(u.Name) }

var unitName = regexp.MustCompile(`^[A-Za-z0-9@_.:-]{1,200}\.(service|target|timer)$`)

// ValidName reports whether name is a service, target or timer unit name.
func ValidName(name string) bool { return unitName.MatchString(name) }

func kindOf(name string) string { return name[strings.LastIndexByte(name, '.')+1:] }

// LoadUnit reads dir/name and its drop-ins. A directive or section this
// package does not implement is an error, never skipped.
func LoadUnit(dir, name string) (*Unit, error) {
	if !ValidName(name) {
		return nil, fmt.Errorf("%q is not a service, target or timer unit name", name)
	}
	u := &Unit{
		Name: name, Type: "simple", Restart: "no", RestartDelay: 100 * time.Millisecond,
		TimeoutStart: 90 * time.Second, TimeoutStop: 90 * time.Second, KillMode: "control-group",
		StartLimitBurst: 5, StartLimitInterval: 10 * time.Second,
	}
	files := []string{filepath.Join(dir, name)}
	drops, err := filepath.Glob(filepath.Join(dir, name+".d", "*.conf"))
	if err != nil {
		return nil, err
	}
	slices.Sort(drops)
	files = append(files, drops...)
	for i, f := range files {
		data, err := os.ReadFile(f) //nolint:gosec // G304: the unit files are the installer's, under root's units directory
		if err != nil {
			if i == 0 && errors.Is(err, os.ErrNotExist) {
				return nil, fmt.Errorf("unit %s not found", name)
			}
			return nil, err
		}
		if err := u.parse(f, string(data)); err != nil {
			return nil, err
		}
	}
	if u.Kind() == KindService {
		switch {
		case len(u.ExecStart) == 0:
			return nil, fmt.Errorf("%s: no ExecStart=", name)
		case u.Type == "simple" && len(u.ExecStart) != 1:
			return nil, fmt.Errorf("%s: a simple service has one ExecStart=, not %d", name, len(u.ExecStart))
		}
	}
	return u, nil
}

// VerifyUnits loads every unit file in dir: what a base build checks before
// its snapshot, so a unit this package cannot run fails the build, not a boot.
// It returns the units it read and the errors of those it could not.
func VerifyUnits(dir string) ([]string, error) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return nil, err
	}
	var ok []string
	var errs []error
	for _, e := range entries {
		if e.IsDir() || !ValidName(e.Name()) {
			continue
		}
		if _, err := LoadUnit(dir, e.Name()); err != nil {
			errs = append(errs, err)
			continue
		}
		ok = append(ok, e.Name())
	}
	return ok, errors.Join(errs...)
}

// parse reads one file into u. A line ending in a backslash goes on in the
// next one, as in systemd.
func (u *Unit) parse(file, data string) error {
	section := ""
	lines := strings.Split(strings.ReplaceAll(data, "\r\n", "\n"), "\n")
	for i := 0; i < len(lines); i++ {
		n := i + 1
		line := strings.TrimSpace(lines[i])
		for strings.HasSuffix(line, `\`) && i+1 < len(lines) {
			i++
			line = strings.TrimSpace(strings.TrimSuffix(line, `\`)) + " " + strings.TrimSpace(lines[i])
		}
		if line == "" || line[0] == '#' || line[0] == ';' {
			continue
		}
		if line[0] == '[' {
			if !strings.HasSuffix(line, "]") {
				return fmt.Errorf("%s:%d: bad section header", file, n)
			}
			section = line[1 : len(line)-1]
			switch section {
			case "Unit", "Service", "Timer", "Install":
			default:
				return fmt.Errorf("%s:%d: section [%s] is not implemented here", file, n, section)
			}
			continue
		}
		key, val, ok := strings.Cut(line, "=")
		if !ok {
			return fmt.Errorf("%s:%d: not a Key=value line", file, n)
		}
		if err := u.set(section, strings.TrimSpace(key), strings.TrimSpace(val)); err != nil {
			return fmt.Errorf("%s:%d: %w", file, n, err)
		}
	}
	return nil
}

var (
	umaskValue  = regexp.MustCompile(`^[0-7]{3,4}$`)
	nofileValue = regexp.MustCompile(`^([0-9]{1,10}|infinity)$`)
)

func (u *Unit) set(section, key, val string) error {
	var err error
	switch section + "." + key {
	// Text, and what the units this one names state on their side: the
	// installer's units say Before=X as After= on X (or need no order).
	case "Unit.Description":
		u.Description = val
	case "Unit.Documentation", "Unit.Before", "Timer.AccuracySec":
	// What only systemd enforces: the cell's slice (its memory, CPU and
	// tasks bounds) and the seccomp and exec restrictions the cell units
	// carry for a shared host (deploy/docker-gvisor). A host hostinit runs is
	// a fleet VM the cell has to itself, the VM its boundary: these are
	// recorded as read and not enforced, a deliberate exception to the rule
	// that an unknown directive fails the unit. Anything else stays refused.
	case "Service.Slice", "Service.NoNewPrivileges", "Service.RestrictRealtime",
		"Service.LockPersonality", "Service.SystemCallArchitectures":
		u.SystemdOnly = append(u.SystemdOnly, key+"="+val)
	case "Unit.Requires":
		u.Requires = words(u.Requires, val)
	case "Unit.BindsTo":
		u.BindsTo = words(u.BindsTo, val)
	case "Unit.After":
		u.After = words(u.After, val)
	case "Unit.Wants":
		u.Wants = words(u.Wants, val)
	case "Unit.PartOf":
		u.PartOf = words(u.PartOf, val)
	case "Install.WantedBy":
		u.WantedBy = words(u.WantedBy, val)
	case "Unit.ConditionPathExists":
		u.ConditionPathExists = paths(u.ConditionPathExists, val)
	case "Unit.AssertPathExists":
		u.AssertPathExists = paths(u.AssertPathExists, val)
	case "Unit.StartLimitIntervalSec":
		u.StartLimitInterval, err = ParseSpan(val)
	case "Unit.StartLimitBurst":
		u.StartLimitBurst, err = strconv.Atoi(val)
	case "Service.Type":
		u.Type, err = oneOf(val, "simple", "oneshot")
	case "Service.RemainAfterExit":
		u.RemainAfterExit, err = parseBool(val)
	case "Service.EnvironmentFile":
		u.EnvironmentFiles = lines(u.EnvironmentFiles, val)
	case "Service.ExecStartPre":
		u.ExecStartPre = lines(u.ExecStartPre, val)
	case "Service.ExecStart":
		u.ExecStart = lines(u.ExecStart, val)
	case "Service.ExecStartPost":
		u.ExecStartPost = lines(u.ExecStartPost, val)
	case "Service.ExecStop":
		u.ExecStop = lines(u.ExecStop, val)
	case "Service.Restart":
		u.Restart, err = oneOf(val, "no", "on-failure", "always")
	case "Service.RestartSec":
		u.RestartDelay, err = ParseSpan(val)
	case "Service.TimeoutStartSec":
		u.TimeoutStart, err = ParseSpan(val)
	case "Service.TimeoutStopSec":
		u.TimeoutStop, err = ParseSpan(val)
	case "Service.UMask":
		if !umaskValue.MatchString(val) {
			return fmt.Errorf("UMask=%q: an octal mask", val)
		}
		u.UMask = val
	case "Service.LimitNOFILE":
		if !nofileValue.MatchString(val) {
			return fmt.Errorf("LimitNOFILE=%q: a number or infinity", val)
		}
		u.LimitNOFILE = val
	case "Service.Nice":
		u.Nice, err = strconv.Atoi(val)
		if err == nil && (u.Nice < -20 || u.Nice > 19) {
			err = errors.New("between -20 and 19")
		}
	case "Service.KillMode":
		u.KillMode, err = oneOf(val, "control-group", "mixed", "process")
	case "Timer.OnBootSec":
		u.OnBoot, err = ParseSpan(val)
	case "Timer.OnUnitActiveSec":
		u.OnUnitActive, err = ParseSpan(val)
	case "Timer.OnCalendar":
		if val != "minutely" {
			return fmt.Errorf("OnCalendar=%q: only minutely is implemented here", val)
		}
		u.OnCalendarMinutely = true
	default:
		return fmt.Errorf("%s= in [%s] is not implemented here", key, section)
	}
	if err != nil {
		return fmt.Errorf("%s=%q: %w", key, val, err)
	}
	return nil
}

// words appends a list value's names; an empty value resets the list, as in systemd.
func words(list []string, val string) []string {
	if val == "" {
		return nil
	}
	return append(list, strings.Fields(val)...)
}

// lines appends one whole value (an Exec line, a file); an empty value resets the list.
func lines(list []string, val string) []string {
	if val == "" {
		return nil
	}
	return append(list, val)
}

func paths(list []string, val string) []string {
	if val == "" {
		return nil
	}
	return append(list, val)
}

func oneOf(val string, allowed ...string) (string, error) {
	if slices.Contains(allowed, val) {
		return val, nil
	}
	return "", fmt.Errorf("one of %s", strings.Join(allowed, ", "))
}

func parseBool(val string) (bool, error) {
	switch strings.ToLower(val) {
	case "yes", "true", "on", "1":
		return true, nil
	case "no", "false", "off", "0":
		return false, nil
	}
	return false, errors.New("yes or no")
}

var spanPart = regexp.MustCompile(`^([0-9]+)\s*(us|ms|sec|s|min|m|hr|h|d)?`)

// ParseSpan reads a systemd time span ("5", "100ms", "1min 30s", "1h");
// "infinity" is 0, which this package reads as no limit.
func ParseSpan(val string) (time.Duration, error) {
	s := strings.TrimSpace(val)
	if s == "infinity" {
		return 0, nil
	}
	if s == "" {
		return 0, errors.New("empty time span")
	}
	var d time.Duration
	for s != "" {
		m := spanPart.FindStringSubmatch(s)
		if m == nil {
			return 0, fmt.Errorf("bad time span %q", val)
		}
		n, err := strconv.ParseInt(m[1], 10, 64)
		if err != nil {
			return 0, err
		}
		unit := map[string]time.Duration{
			"": time.Second, "s": time.Second, "sec": time.Second, "us": time.Microsecond, "ms": time.Millisecond,
			"m": time.Minute, "min": time.Minute, "h": time.Hour, "hr": time.Hour, "d": 24 * time.Hour,
		}[m[2]]
		d += time.Duration(n) * unit
		s = strings.TrimSpace(s[len(m[0]):])
	}
	return d, nil
}

// unmet is the first path condition that does not hold ("!" negates).
func unmet(conds []string) (string, bool) {
	for _, c := range conds {
		p, negate := strings.CutPrefix(c, "!")
		_, err := os.Stat(p)
		if exists := err == nil; exists == negate {
			return c, false
		}
	}
	return "", true
}
