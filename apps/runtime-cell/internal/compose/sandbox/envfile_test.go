package sandbox

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func applyEnvFile(t *testing.T, content string) error {
	t.Helper()
	dir := checkout(t)
	if err := os.WriteFile(filepath.Join(dir, "app.env"), []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
	o := opts(dir)
	o.HostEnv = []string{"DOCKER_HOST", "OPERATOR_TOKEN"}
	_, err := Apply([]byte("services:\n  app:\n    image: alpine\n    env_file: ./app.env\n"), o)
	return err
}

// The cell reads "export NAME" as docker compose does, whatever blank
// follows export: each of these lines makes compose (v5.6.1, `docker compose
// config`) fill NAME from its own environment.
func TestEnvFileReadsExportBeforeEveryBlankComposeAccepts(t *testing.T) {
	for name, line := range map[string]string{
		"space":                  "export OPERATOR_TOKEN",
		"tab":                    "export\tOPERATOR_TOKEN",
		"form feed":              "export\fOPERATOR_TOKEN",
		"carriage return":        "export\rOPERATOR_TOKEN",
		"line feed":              "export\nOPERATOR_TOKEN",
		"two form feeds":         "export\f\fOPERATOR_TOKEN",
		"form feed, then space":  "export\f OPERATOR_TOKEN",
		"space, then tabulation": "export \vOPERATOR_TOKEN",
		"space, then no-break":   "export " + "\u00a0" + "OPERATOR_TOKEN",
		"space, then next line":  "export " + "\u0085" + "OPERATOR_TOKEN",
		"form feed, blanks":      " \fexport\fOPERATOR_TOKEN\f ",
		"form feed, PATH":        "export\fPATH",
		"form feed, a prefix":    "export\fDOCKER_CONFIG",
	} {
		t.Run(name, func(t *testing.T) {
			var re *RefusedError
			if err := applyEnvFile(t, "A=1\n"+line+"\nB=2\n"); !errors.As(err, &re) {
				t.Fatalf("taken: %v", err)
			}
		})
	}
}

// compose starts a statement again right after a quoted value on the same
// line, so a name alone there is filled from its environment too.
func TestEnvFileReadsANameAfterAQuotedValue(t *testing.T) {
	for name, line := range map[string]string{
		"double quotes":         `A="1" OPERATOR_TOKEN`,
		"single quotes":         `A='1' OPERATOR_TOKEN`,
		"no blank":              `A="1"OPERATOR_TOKEN`,
		"form feed":             "A=\"1\"\fOPERATOR_TOKEN",
		"exported":              `A="1" export HOME`,
		"exported, form feed":   "A='1' export\fDOCKER_HOST",
		"after a second value":  `A="1" B='2' PATH`,
		"an escaped quote":      `A="1\"" OPERATOR_TOKEN`,
		"yaml style, then name": `A: "1" OPERATOR_TOKEN`,
	} {
		t.Run(name, func(t *testing.T) {
			var re *RefusedError
			if err := applyEnvFile(t, line+"\nB=2\n"); !errors.As(err, &re) {
				t.Fatalf("taken: %v", err)
			}
		})
	}
}

// An env file of its own values is taken as before, quotes, blanks and
// words that only look like export or a host name included.
func TestEnvFileOfItsOwnValuesIsTaken(t *testing.T) {
	for name, content := range map[string]string{
		"export with a value":       "export PORT=3000\nexport\tNAME=x\nexport\fOTHER=y\n",
		"words starting as export":  "exporter\nexported=1\nexport\nexportPATH\n",
		"a container's name":        "NODE_ENV\nexport APP_MODE\nexport\fAPP_MODE\n",
		"a host name with a value":  "HOME=/srv\nexport PATH=/app/bin\nDOCKER_HOST=tcp://dind:2375\nDOCKER_HOST: tcp://dind:2375\n",
		"quoted words":              "MSG=\"go HOME\"\nQ='a \"PATH\" b'\nR=\"DOCKER_ images\"\nS='HOME'\nT=\"PATH\"\n",
		"two values on a line":      "A=\"1\" B=2\nC='x' D: y\n",
		"an apostrophe in a value":  "MSG=it's HOME time\nN=don't PATH me\n",
		"quoted, then a comment":    "A=\"1\" # HOME is the container's\n",
		"quoted, then its own name": "A=\"1\" APP_MODE\n",
		"windows line ends":         "A=\"1\"\r\nB=2\r\n",
	} {
		t.Run(name, func(t *testing.T) {
			if err := applyEnvFile(t, content); err != nil {
				t.Fatalf("refused: %v", err)
			}
		})
	}
}

func TestEnvFileCommentLinesAreNotRead(t *testing.T) {
	for name, content := range map[string]string{
		"a comment naming host variables": "# uses $HOME and ${PATH}, $DOCKER_HOST, $COMPOSE_FILE, $XDG_RUNTIME_DIR\nPORT=3000\n",
		"an indented comment":             "PORT=3000\n  \t# set $HOME first\n",
		"a comment after quoted values":   "A=\"1\"\nB='2'\n# $HOME\n",
	} {
		t.Run(name, func(t *testing.T) {
			if err := applyEnvFile(t, content); err != nil {
				t.Fatalf("refused: %v", err)
			}
		})
	}
}

func TestEnvFileStatementsNamingHostVariablesAreStillRefused(t *testing.T) {
	for name, content := range map[string]string{
		"a statement after a comment":         "# comment\nDIR=$HOME/app\n",
		"a value naming one":                  "P=${PATH}\n",
		"a # line inside a multi-line value":  "A=\"first\n# $HOME\n\"\n",
		"a bare host name after a comment":    "# comment\nexport DOCKER_HOST\n",
		"a single-quoted value then a # line": "A='x\n#${XDG_RUNTIME_DIR}\n'\n",
	} {
		t.Run(name, func(t *testing.T) {
			if err := applyEnvFile(t, content); err == nil {
				t.Fatal("taken")
			}
		})
	}
}
