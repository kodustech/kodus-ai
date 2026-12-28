package preflight

import "strings"

// allowedRunscArgs are the only runtimeArgs the cell's runsc registration may
// carry: the two the cell itself requires with -gvisor-claim-limits (see
// ociSeccomp, systemdCgroup and dockergvisor/claim_limits.go). Anything else
// changes what the sandbox isolates, so it is refused rather than guessed at.
var allowedRunscArgs = map[string]bool{
	// Puts the sandbox in the systemd slice the claim limits account against.
	"--systemd-cgroup":      true,
	"--systemd-cgroup=true": true,
	// Applies the container's seccomp profile inside the sandbox; without it runsc ignores it.
	"--oci-seccomp":      true,
	"--oci-seccomp=true": true,
}

// weakeningRunscFlags are flags known to open the sandbox to the host or to
// the network. They are refused with their own explanation; the allowlist
// above would refuse them anyway.
var weakeningRunscFlags = map[string]string{
	"network":                     "can give the sandbox the host's network stack",
	"net-raw":                     "allows raw sockets, which bypass egress filtering",
	"file-access":                 "can share the host filesystem with the sandbox",
	"file-access-mounts":          "can share the host filesystem with the sandbox",
	"overlay2":                    "can write the container's rootfs to the host",
	"host-uds":                    "exposes host unix sockets to the sandbox",
	"host-fifo":                   "exposes host FIFOs to the sandbox",
	"directfs":                    "changes how the sandbox reaches host files",
	"nvproxy":                     "passes GPU device access to the sandbox",
	"tpuproxy":                    "passes TPU device access to the sandbox",
	"ignore-cgroups":              "disables the cgroup limits the claim limits rely on",
	"platform":                    "changes the sandbox's isolation mechanism",
	"allow-rootfs-tar-annotation": "lets a container pick a host tar to restore; it belongs to a separate runtime only",
}

// weakeningRunscPrefixes: whole families of flags.
var weakeningRunscPrefixes = []string{"allow-", "unsafe-", "TESTONLY-", "testonly-"}

// RunscArgsFinding returns "" when every runtime arg is on the allowlist, and
// otherwise one sentence naming the first offending flag (its name only,
// never its value or any other part of the daemon configuration).
func RunscArgsFinding(runtime string, args []string) string {
	for _, a := range args {
		if allowedRunscArgs[a] {
			continue
		}
		if !strings.HasPrefix(a, "-") {
			return runtime + " has a runtimeArgs entry that is not a flag (a split \"--flag value\" pair); write each flag as --name=value"
		}
		name := strings.TrimLeft(a, "-")
		if i := strings.IndexByte(name, '='); i >= 0 {
			name = name[:i]
		}
		flag := "--" + name
		if why, bad := weakeningRunscFlags[name]; bad {
			return runtime + " runs with " + flag + ", which weakens the sandbox: it " + why
		}
		for _, p := range weakeningRunscPrefixes {
			if strings.HasPrefix(name, p) {
				return runtime + " runs with " + flag + ", which weakens the sandbox (the " + p + "* flags disable a protection)"
			}
		}
		return runtime + " runs with " + flag + ", which this cell does not set; only --systemd-cgroup and --oci-seccomp are accepted"
	}
	return ""
}
