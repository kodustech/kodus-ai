# apps/runtime-cell/internal/agent/coverage

The answer to `claim.exercised` (feature `exercisedLines`): which of a PR's changed lines a Run claim's Node services ran during the probes. A stateless part of the agent, in the cell process; it sees a claim only as `coverage.Claim` (logger, workload, instrumented services, coverage directory, checkout), built by the agent's `exercised.go`.

## Owns
- `coverage.go` `Prepare`: the claim's coverage directory (`claim/coverage`, writable by any uid of its services), capped through a `Capper`, and the flush preload (`claim/coverage-preload.cjs`, `compose.PreloadSource`), beside the checkout and removed with the claim; `Release` takes the cap off first.
- `cap.go` `Capper`, `DirBytes` (128 MiB: room between two sweeps, charged to the claim's cgroup, so not more), `DirFiles` (1280), `FakeCap` for tests. `tmpfs_linux.go` `Tmpfs`: a tmpfs with `size`, `nr_inodes`, `mode=1777`, `nosuid,nodev,noexec` mounted over the directory, refused unless the cell shares the init process's mount namespace (Docker resolves bind sources there); `Recover` unmounts what a stopped cell left under `<workdir>/claims`. Other hosts cap nothing.
- `compact.go` `Compact`: folds the coverage files of finished processes (their pid has a start marker) into one `coverage-<pid>-merged.json`: per script URL and length, the characters that ran in any file as blocks, with the source map cache entry; the reader's union, so the count is the same. Scripts the reader never reads (a URL with a scheme other than `file:` and no source map, such as Node's own `node:internal/...`, which never list a top-level function) are left out. A process's later flush (a script without its top-level function, so its widest range is only a bound) folds after the whole files, into a script of the same URL and map at least that long, and keeps that length; each flush of a built app carries its whole source map cache (11.7 MB on kodus-ai's API), so later flushes left as written pass the reader's 64 MiB in a few counts. A file it cannot fold (half written, no marker, another length or map under one URL, coverage no V8 writes, or a later flush with no whole script to take its length from, since the merge would write a wrong one and the reader would refuse it) stays for the reader to judge. Written to a temp name and renamed in, without HTML escaping and with each source map cache entry compacted the way it is compared, so a merged file's entry still matches the next later flush's; start markers stay. `sweep.go` `Counter.Sweep` (the agent calls it every `SweepEvery`, 2 s, for each instrumented claim): compacts at `SweepFiles` files or a quarter full (never waiting for a count that holds the lock, off the agent's housekeeping loop), and says once each `claim.coverage.nearly_full` (75%) and `claim.coverage.full` (under 1 MiB or 16 inodes free, alarm); a file left half written or with no start marker (ENOSPC between two sweeps) is `claim.coverage.write_failed` (alarm) and lost too, but only once a sweep has seen the mount at 75% or fuller (or out of bytes/inodes), since a write only fails for lack of space; on a quiet mount such a file (a child process that inherited `NODE_V8_COVERAGE` without the preload has no marker) is left for the reader, which skips it, with a debug log and no alarm. Folded files are named `coverage-<pid>-merged[-n].json`, never over a merged file it did not fold. A full mount means lost writes: `Count` answers `coverage_too_large` for that claim (`claim.exercised.lost`). `Forget` drops the state at release.
- `Counter.Count`: the flush through `driver.CoverageFlusher`, the wait on `clock.Clock` until the coverage files stop growing (at most `MaxWait`, 3 s), a `Compact` of what is there, `exercised.Answer` over the checkout (`checkoutfs.Read`, 16 MiB a file), and the step result's `exercised`. One mapping at a time on the cell (`Counter`'s slot), for at most `MaxMeasure` (30 s): a count whose step ends waiting, or that runs past it, answers `coverage_too_large`. Coverage no V8 writes (`exercised.ErrUntrusted`) answers every JS file measured with 0 run and logs `claim.exercised.untrusted` with an alarm.

## Does not own
- Which claims are instrumented and the frame's admission: the agent (`exercised.go`, `collectsCoverage`, `admitStep`). The env the services get: `compose.AddNodeCoverage`; the mounts: `compose/sandbox` (`Options.Coverage`), set by the driver from `driver.UpRequest.Coverage`.
- Reading V8 coverage and source maps, and the bounds on what is read: `internal/exercised`.

## Rules and limits
- A directory that cannot be capped is never handed to the services: `Prepare` returns `ErrUncapped` and the agent boots the claim uninstrumented. The services write it as a bind, outside their `storage_opt` cap.
- `Count` never fails: no flusher is `unsupported_driver`, a failed flush, no instrumented service or a panic leave every file unknown. Logs carry counts only, never a path, a service name or a command's output.
- Only counts leave the claim; the coverage files stay in its directory.

## Tests
- `go test ./internal/agent/coverage`; the agent's `exercised_test.go` covers the frame end to end on `newHarness`.

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (8, tests apart): `cap.go`, `compact.go`, `coverage.go`, `fill_linux.go`, `fill_other.go`, `sweep.go`, `tmpfs_linux.go`, `tmpfs_other.go`

Imports these Runtime modules:

- [`apps/runtime-cell/internal/checkoutfs`](../../checkoutfs/AGENTS.md)
- [`apps/runtime-cell/internal/clock`](../../clock/AGENTS.md)
- [`apps/runtime-cell/internal/compose`](../../compose/AGENTS.md)
- [`apps/runtime-cell/internal/driver`](../../driver/AGENTS.md)
- [`apps/runtime-cell/internal/exercised`](../../exercised/AGENTS.md)
- [`apps/runtime-cell/internal/protocol`](../../protocol/AGENTS.md)

Imported by:

- [`apps/runtime-cell/internal/agent`](../AGENTS.md)

<!-- module-map:end -->
