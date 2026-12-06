package hostinit

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
)

// Command is an Exec line made argv.
type Command struct {
	Argv []string
	// IgnoreFailure is the line's "-" prefix: a failure is recorded, not acted on.
	IgnoreFailure bool
}

var envName = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

// ParseExec turns an Exec line into argv as systemd does, with no shell:
// words split on blanks, "double" and 'single' quotes and backslash escapes
// unquoted; a word that is exactly $NAME (unquoted) becomes the value's
// blank-separated words (none when it is empty), ${NAME} anywhere becomes the
// value as is, $$ a dollar, %% a percent; a $NAME inside a longer word stays
// as written. The executable is an absolute path. A prefix other than "-" or
// a specifier (%n) is refused rather than read some other way.
func ParseExec(line string, env map[string]string) (Command, error) {
	var c Command
	s := strings.TrimSpace(line)
	for s != "" && strings.ContainsRune("-@+!:", rune(s[0])) {
		if s[0] != '-' {
			return c, fmt.Errorf("exec prefix %q is not implemented here", s[0])
		}
		c.IgnoreFailure = true
		s = s[1:]
	}
	ws, err := splitWords(s)
	if err != nil {
		return c, err
	}
	for _, w := range ws {
		if !w.quoted && strings.HasPrefix(w.text, "$") && envName.MatchString(w.text[1:]) {
			c.Argv = append(c.Argv, strings.Fields(env[w.text[1:]])...)
			continue
		}
		v, err := expand(w.text, env)
		if err != nil {
			return c, err
		}
		c.Argv = append(c.Argv, v)
	}
	if len(c.Argv) == 0 {
		return c, errors.New("empty Exec line")
	}
	if !filepath.IsAbs(c.Argv[0]) {
		return c, fmt.Errorf("%q: the executable must be an absolute path", c.Argv[0])
	}
	return c, nil
}

type word struct {
	text   string
	quoted bool
}

func splitWords(s string) ([]word, error) {
	var out []word
	var b strings.Builder
	in, quoted, inWord := byte(0), false, false
	flush := func() {
		if inWord {
			out = append(out, word{text: b.String(), quoted: quoted})
		}
		b.Reset()
		quoted, inWord = false, false
	}
	for i := 0; i < len(s); i++ {
		ch := s[i]
		switch {
		case in == 0 && (ch == ' ' || ch == '\t'):
			flush()
		case in == 0 && (ch == '"' || ch == '\''):
			in, quoted, inWord = ch, true, true
		case in != 0 && ch == in:
			in = 0
		case ch == '\\' && in != '\'':
			if i+1 >= len(s) {
				return nil, errors.New("an Exec line ends in a backslash")
			}
			i++
			e, ok := map[byte]byte{'\\': '\\', '"': '"', '\'': '\'', 'n': '\n', 't': '\t', ' ': ' ', '$': '$'}[s[i]]
			if !ok {
				return nil, fmt.Errorf(`escape \%c is not implemented here`, s[i])
			}
			if e == '$' {
				b.WriteString("$$") // a literal dollar, through expand
			} else {
				b.WriteByte(e)
			}
			inWord = true
		default:
			b.WriteByte(ch)
			inWord = true
		}
	}
	if in != 0 {
		return nil, fmt.Errorf("unterminated %c quote", in)
	}
	flush()
	return out, nil
}

// expand substitutes ${NAME}, $$ and %% in one word.
func expand(w string, env map[string]string) (string, error) {
	var b strings.Builder
	for i := 0; i < len(w); i++ {
		switch ch := w[i]; {
		case ch == '%':
			if i+1 < len(w) && w[i+1] == '%' {
				b.WriteByte('%')
				i++
				continue
			}
			return "", fmt.Errorf("%q: specifiers (%%x) are not implemented here", w)
		case ch == '$' && i+1 < len(w) && w[i+1] == '$':
			b.WriteByte('$')
			i++
		case ch == '$' && i+1 < len(w) && w[i+1] == '{':
			end := strings.IndexByte(w[i:], '}')
			if end < 0 || !envName.MatchString(w[i+2:i+end]) {
				return "", fmt.Errorf("%q: bad ${NAME}", w)
			}
			b.WriteString(env[w[i+2:i+end]])
			i += end
		default: // a $NAME inside a longer word stays as written, as in systemd (a sh -c script's own $c)
			b.WriteByte(ch)
		}
	}
	return b.String(), nil
}

// ParseEnvFile reads an EnvironmentFile as systemd does for what the
// installer writes: KEY=VALUE lines, a value in "double" (with \" \\ \$
// escapes) or 'single' quotes, blank lines and # or ; comments.
func ParseEnvFile(data string) (map[string]string, []string, error) {
	vars := map[string]string{}
	var order []string
	for n, line := range strings.Split(strings.ReplaceAll(data, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || line[0] == '#' || line[0] == ';' {
			continue
		}
		key, val, ok := strings.Cut(line, "=")
		key = strings.TrimSpace(key)
		if !ok || !envName.MatchString(key) {
			return nil, nil, fmt.Errorf("line %d: not a NAME=value line", n+1)
		}
		v, err := envValue(strings.TrimSpace(val))
		if err != nil {
			return nil, nil, fmt.Errorf("line %d (%s): %w", n+1, key, err)
		}
		if _, seen := vars[key]; !seen {
			order = append(order, key)
		}
		vars[key] = v
	}
	return vars, order, nil
}

func envValue(v string) (string, error) {
	if v == "" || (v[0] != '"' && v[0] != '\'') {
		return v, nil
	}
	q := v[0]
	var b strings.Builder
	for i := 1; i < len(v); i++ {
		switch {
		case v[i] == q:
			if strings.TrimSpace(v[i+1:]) != "" {
				return "", errors.New("text after the closing quote")
			}
			return b.String(), nil
		case q == '"' && v[i] == '\\' && i+1 < len(v) && strings.ContainsRune(`"\$`+"`", rune(v[i+1])):
			i++
			b.WriteByte(v[i])
		default:
			b.WriteByte(v[i])
		}
	}
	return "", errors.New("unterminated quote")
}

// environment is what a unit's processes run with: the base, then the
// environment files' values in order (a later file wins).
type environment struct {
	vars map[string]string
	list []string
}

func loadEnvironment(base, files []string) (environment, error) {
	env := environment{vars: map[string]string{}, list: append([]string(nil), base...)}
	for _, f := range files {
		optional := strings.HasPrefix(f, "-")
		f = strings.TrimPrefix(f, "-")
		data, err := os.ReadFile(f) //nolint:gosec // G304: the unit's EnvironmentFile, root's, named by the installer
		if err != nil {
			if optional && errors.Is(err, os.ErrNotExist) {
				continue
			}
			return env, fmt.Errorf("EnvironmentFile %s: %w", f, err)
		}
		vars, order, err := ParseEnvFile(string(data))
		if err != nil {
			return env, fmt.Errorf("EnvironmentFile %s: %w", f, err)
		}
		for _, k := range order {
			env.vars[k] = vars[k]
			env.list = append(env.list, k+"="+vars[k])
		}
	}
	return env, nil
}
