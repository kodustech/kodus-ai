# Proposal: let the host provider hold more of the Run boundary

Status: approved by the owner 2026-12-02, written then for the previous provider (boat, removed 2026-12-04) and kept provider-neutral since. Items 1 and 2 are built, off by default (the class's provider network policy, `perRun.ownHostPerSide`; `knobs.md`). Of item 3, the template host's builds may leave gVisor (`-gvisor-template-build-runtime`) and the workload of a host bound to one org may run under runc (`-gvisor-workload-runtime runc`); both are set by the dev cell base (`scripts/runtime/dev-agent37/base-setup.sh`). agent37 is the provider now: hosts are IPv4 only and the class has no inbound setting (item 1 below).
Evidence: `host-providers.md` 13.1 (spikes of 2026-12-02, run on the previous provider).

## What a Run host holds today

One VM per Run (or one per side when the pair does not fit one host), one org. Inside it:

| Thing | Who could misuse it if PR code got out of gVisor | Already narrowed by |
| --- | --- | --- |
| The image store grant | PR code | `planGrant` (`libs/runtime/fleet/image-store.ts:116`): the PR side pushes only its own sha's repository; `main` and `cache` are pull-only (S-52). Cache poisoning from a Run is already closed |
| The cell's hub identity for the claim | PR code, to send the hub evidence it made up | Nothing but gVisor |
| The base side, when both sides share the host | PR code, to make base look like PR | Nothing but gVisor |
| Egress | PR code, to send data out | The cell's egress control, inside the same VM |

## Proposal

1. **The provider's network policy as a second egress fence on every Run host.** The fleet creates the host with
   `allow` = hub, image store, the git host; when the hub binds a claim, the fleet replaces it with that list plus the
   claim's `egressAllow`. The cell's own egress stays: two fences, one of them out of the VM's reach. On agent37 this is
   the class's `agent37.network.allow` (domain, `*.domain`, IPv4 or IPv4 CIDR, 1 to 100 entries, no IPv6). The class has
   no inbound setting: agent37 offers none, so the inbound half of the fence the previous provider gave is not available.
2. **Base and PR on separate hosts, always** (`perRun.ownHostPerSide`). Without it they share one when the pair fits
   (`hub-environment-runtime.ts:527`). Costs one more host per Run.
3. **Then decide gVisor on pools whose hosts are bound to one org**, from two numbers: what gVisor costs a build and which
   verdict signals only exist inside the VM. If the cost is large and the verdict can rest on what the hub or a host of
   ours measures from outside, gVisor becomes a pool knob that such pools may turn off. Shared and self-hosted cells keep
   gVisor or Firecracker: there, the VM is not one org's.
   Decided 2026-12-02 for the workload on the dev pool: its claims' containers may run under runc (`-gvisor-workload-runtime runc`, refused off a fleet host bound to one org), because Node services loaded 13 to 17 times slower under gVisor (about 60 to 80 s per functions codebase against about 5 s).
   First number, measured 2026-12-02: gVisor costs a build 1.8x to 3.2x, and 4x to 7x on layer-heavy steps (COPY,
   export). A template host builds main's code of one org on that org's host, with no PR code: its builds may run under
   runc (rootless BuildKit, Docker's AppArmor profile off; the only flag rootlesskit needs, measured on the previous provider).

## What a provider's domain list holds, and what it leaves open

The class list covers what a host needs before any claim: the hub, the image store, the git host's API, the registry
mirror, and the artifact upstreams of the cell's mirror (`apps/runtime-cell/internal/mirror/artifacts.go`). Measured on a
probe host of the previous provider with the list applied: a name off the list got REFUSED from its DNS on any server, an
IP off the list got its TLS cut, any port other than 80/443 was refused. Not measured on agent37.

- A domain entry opens the whole domain on 80 and 443 (as it did on the previous provider; not re-measured on agent37).
  `storage.googleapis.com` is one of the mirror's upstreams (the Firebase emulator bundles), so on these hosts any bucket
  under it is reachable, not only the two the mirror reads. The cell's own egress control still names the two; the
  provider's fence does not. A narrower entry needs the provider to take a path, or the mirror to fetch the bundles from a
  host of ours.

## Not adopted, with the measurement

Measured on the previous provider (2026-12-02); no agent37 equivalent was measured.

- Hosts that come back "with services up" through the provider's `resume`: kept the running machine 1 time in 4.
- Reset between rounds by the provider's `fork`: always a cold boot (about 22 s to a database answering), no faster than our reset.
- A running environment restored from memory stays a Firecracker feature (restore 10 to 32 ms), with a CPU template.

## Open

- How the IPv6-only path between sandboxes of the previous provider fit a host of ours that measures from outside (item 3). agent37 hosts are IPv4 only, so the question may not apply; not checked.
