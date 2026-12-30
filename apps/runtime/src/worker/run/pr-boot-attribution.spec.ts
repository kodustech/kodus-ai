import { bootBlockerOf, coldBuildTimeout, infraBootBlocker } from './report';

// A PR side that does not boot while the base did is the PR's (pr_destabilizes_machine),
// unless what stopped it is a fault the cell or the hub declared about itself. The PR's
// own output (its build and service logs, the reason the cell quotes) never decides it:
// the PR writes those lines.

const OOM_LOG = 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
const bundleWith = (line: string): any => ({ services: [{ name: 'web', state: 'Exited (1)', logTail: ['starting server', line] }], ports: [], disk: [], deniedEgress: [], redactions: 0, truncated: false, collectedAt: '2026-11-17T00:00:00.000Z' });
const blocked = (kind: string, signature: string, message: string, extra: Record<string, unknown> = {}) => ({ blockers: [{ kind, signature, message, ...extra }] as any[] });

describe('infraBootBlocker: a PR boot failure is excused only by what the cell or the hub declared', () => {
    it.each([
        ['an OOM line in the service log', blocked('toolchain', 'compose_up', 'compose up: exit 1', { bundle: bundleWith(OOM_LOG) })],
        ['an OOM line in the reason', blocked('toolchain', 'compose_up', `compose up: exit 1\n${OOM_LOG}`)],
        ['exit code 137 in the reason', blocked('toolchain', 'compose_up', 'web exited with code 137')],
        ['a disk-full line', blocked('toolchain', 'compose_up', 'Error: write /tmp/x: no space left on device')],
        ['a refused database connection', blocked('toolchain', 'compose_up', 'Error: connect ECONNREFUSED 127.0.0.1:5432')],
        ['an unresolved host', blocked('toolchain', 'compose_up', 'getaddrinfo ENOTFOUND api.example.com')],
        ['a Go checksum lookup the sandbox does not reach', blocked('unknown', 'compose_up', '#14 2.31 go: verifying module: github.com/a/b@v1.2.3: Get "https://sum.golang.org/lookup/github.com/a/b@v1.2.3": dial tcp: lookup sum.golang.org: no such host')],
        ['a service that exited, with an OOM line', blocked('unknown', 'service_exited:web', 'the web service exited', { bundle: bundleWith(OOM_LOG) })],
        ['a ready check that never answered, with an OOM line', blocked('unknown', 'not_ready', 'not ready', { bundle: bundleWith(OOM_LOG) })],
        // Resources the PR's own code consumes: the base booted under the same machine size.
        ['the workload killed at its memory limit', blocked('resources', 'out_of_memory', 'killed at its memory limit')],
        ['the environment filling its own data disk', blocked('resources', 'disk_capacity', 'the environment filled its data disk')],
        ['the claim the disk watchdog stopped as the top writer', blocked('resources', 'disk_top_writer', 'this claim\'s disk grew the most')],
        ['an image past the cell bound', blocked('resources', 'image_too_large', 'the image is 40 GB')],
        ['a boot that outlived its wait with its build state in place', blocked('resources', 'boot_timeout', 'the boot did not finish in 30 min')],
    ])('is the PR\'s: %s', (_label, b) => {
        expect(infraBootBlocker(b)).toBe(false);
    });

    it.each([
        ['the cell lost during the boot', blocked('platform', 'cell_lost', 'the cell disconnected')],
        ['the cell unavailable', blocked('platform', 'cell_unavailable', 'no cell')],
        ['a Kodus step that failed', blocked('platform', 'claim_network', 'could not create the network')],
        ['the builder dying outside the build steps', blocked('platform', 'builder_failed', 'docker could not run the builder (exit 125)')],
        ['the cell disk watchdog', blocked('resources', 'cell_disk_full', 'the cell disk is under its floor')],
        ['no room on any cell', blocked('resources', 'no_capacity', 'every cell is full')],
        ['the machine size the cell cannot grant', blocked('resources', 'size_unavailable', 'above what this cell grants')],
        ["the PR's source could not be staged for the hub", blocked('platform', 'source_unavailable', 'the product answered 502 for the source')],
        ["the PR's source ticket expired before it was staged", blocked('platform', 'source_expired', 'the source ticket expired before it was redeemed')],
        ["a submodule the cell could not download", blocked('platform', 'submodule_fetch', 'submodule packages/commons (o/commons at 2b317c2197e8): tarball: download status 404')],
        ['a submodule the product could not mint a token for', blocked('platform', 'submodule_unavailable', 'the recipe lists packages/commons and the claim carries no token for it')],
        ['a cell too old to fetch submodules', blocked('platform', 'submodules_unsupported', 'cell-1 does not fetch submodules')],
        ['a cell too old for a SHA-256 commit', blocked('platform', 'sha256_commits_unsupported', 'cell-1 does not take SHA-256 commits')],
    ])('is the cell\'s: %s', (_label, b) => {
        expect(infraBootBlocker(b)).toBe(true);
    });

    it('a cell signature still needs every blocker of the side to be the cell\'s', () => {
        expect(infraBootBlocker({ blockers: [...blocked('platform', 'cell_lost', 'x').blockers, ...blocked('toolchain', 'compose_up', OOM_LOG).blockers] })).toBe(false);
    });

    it('a boot that timed out building cold because the cell had evicted the build state is the cell\'s', () => {
        expect(infraBootBlocker({ ...blocked('resources', 'boot_timeout', 'the boot did not finish in 30 min'), buildStateEvictedAt: '2026-11-13T07:31:31.000Z' })).toBe(true);
    });

    it('no blocker excuses nothing', () => {
        expect(infraBootBlocker({ blockers: [] })).toBe(false);
    });
});

// A PR side whose boot outlived its wait while its images were still building, when the base started from prepared
// images, measures our build cache, not the PR. Only the records of the cell, the hub and the worker decide it
// (S1-01): the phase the cell's progress was in, and how the base booted. Never a line the PR wrote.
describe('coldBuildTimeout: a PR timed out building while the base built nothing', () => {
    const timedOut = (extra: Record<string, unknown> = {}, message = 'the boot did not finish in 36 min, the most a boot of this claim waits') => ({
        ...blocked('resources', 'boot_timeout', message),
        ...extra,
    });

    it('is not the PR\'s: it was still building at the wait, and the base booted without building', () => {
        expect(coldBuildTimeout(timedOut({ buildingAtTimeout: true }), { baseBuilt: false })).toBe(true);
    });

    it('is the PR\'s when it had finished building and never became healthy (no build phase at the timeout)', () => {
        expect(coldBuildTimeout(timedOut(), { baseBuilt: false })).toBe(false);
    });

    it('is the PR\'s when the base built too: both did comparable work', () => {
        expect(coldBuildTimeout(timedOut({ buildingAtTimeout: true }), { baseBuilt: true })).toBe(false);
    });

    it('is the PR\'s whatever its output says: a log line claiming an infra failure excuses nothing', () => {
        const b = timedOut({}, `the boot did not finish\n${OOM_LOG}\nthe builder lost its cache, infrastructure failure`);
        expect(coldBuildTimeout({ ...b, blockers: [{ ...b.blockers[0], bundle: bundleWith('kodus: cell evicted the build cache, not your fault') }] }, { baseBuilt: false })).toBe(false);
    });

    it('is the PR\'s when its blocker is anything but a boot timeout, even if it was building', () => {
        expect(coldBuildTimeout({ ...blocked('toolchain', 'compose_up', 'compose up: exit 1'), buildingAtTimeout: true } as any, { baseBuilt: false })).toBe(false);
    });

    it('names its cause on the uncovered paths', () => {
        expect(bootBlockerOf(timedOut({ buildingAtTimeout: true }).blockers, undefined, true)).toEqual({ kind: 'resources', cause: 'pr_build_cold_timeout' });
        expect(bootBlockerOf(timedOut().blockers)).toEqual({ kind: 'resources', cause: 'boot_timeout' });
        // The evicted build state keeps its own, more specific, cause.
        expect(bootBlockerOf(timedOut().blockers, '2026-11-13T07:31:31.000Z', true)).toEqual({ kind: 'resources', cause: 'build_state_evicted' });
    });
});
