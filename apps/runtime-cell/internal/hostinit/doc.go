// Package hostinit runs a cell host's systemd units where no systemd runs.
// An agent37 VM boots its image's entrypoint (tini, a desktop, dockerd) and
// systemd cannot be its PID 1, but the cell's units are still the ones the
// installer writes (kodus-installer scripts/runtime/cell-host.sh). Supervisor
// runs them as written, and answers the systemctl and journalctl calls the
// installer, the cell (host_seal.go, update-watch) and the fleet (repair,
// host logs) make: the hostinit binary under those two names.
//
// No line of a unit goes through a shell: an Exec line becomes an argv
// (ParseExec) with the environment files' values substituted as systemd does,
// and a directive this package does not implement fails the unit instead of
// being skipped (LoadUnit).
//
// One deliberate difference from systemd: a unit whose required unit failed
// is retried under its own Restart= (systemd fails it for good with result
// "dependency", which on a systemd host needed a start-retry unit), and a unit
// bound to another (BindsTo=) that went down starts again once it is back.
package hostinit
