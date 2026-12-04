# Proposal: let boat hold more of the Run boundary

Status: approved by the owner 2026-12-02. Items 1 and 2 are built, off by default (`boat.network`, `perRun.ownHostPerSide`; `knobs.md`), and both are on in the boat dev pool since 2026-12-02: its Run hosts are born with `inbound: boat-only` and an `allow` list, and the fleet's key holds `network.write`. Of item 3, the template host's builds may leave gVisor (`-gvisor-template-build-runtime`, approved for the boat dev pool); Run hosts wait for the second number.
Evidence: `host-providers.md` 13.1 (spikes of 2026-12-02).

## What a Run host holds today

One boat VM per Run (or one per side when the pair does not fit one host), one org. Inside it:

| Thing | Who could misuse it if PR code got out of gVisor | Already narrowed by |
| --- | --- | --- |
| The image store grant | PR code | `planGrant` (`libs/runtime/fleet/image-store.ts:116`): the PR side pushes only its own sha's repository; `main` and `cache` are pull-only (S-52). Cache poisoning from a Run is already closed |
| The cell's hub identity for the claim | PR code, to send the hub evidence it made up | Nothing but gVisor |
| The base side, when both sides share the host | PR code, to make base look like PR | Nothing but gVisor |
| Egress | PR code, to send data out | The cell's egress control, inside the same VM |

## Proposal

1. **boat network policy as a second egress fence on every boat Run host.** The fleet creates the host with
   `allow` = hub, image store, the git host; when the hub binds a claim, the fleet replaces it with that list plus the
   claim's `egressAllow` (`network set`, applied in about 1 s). Inbound `boat-only`. The cell's own egress stays: two
   fences, one of them out of the VM's reach. Needs `network.write` on the fleet's key.
2. **Base and PR on separate boat hosts, always.** Today they share one when the pair fits (`hub-environment-runtime.ts:527`).
   Costs one more host per Run ($0.072/h).
3. **Then decide gVisor on boat pools**, from two numbers: what gVisor costs a build (spike running) and which verdict
   signals only exist inside the VM (spike to do). If the cost is large and the verdict can rest on what the hub or a
   host of ours measures from outside, gVisor becomes a pool knob that boat pools may turn off. Shared and self-hosted
   cells keep gVisor or Firecracker: there, the VM is not one org's.
   Decided 2026-12-02 for the workload on the boat dev pool: its claims' containers may run under runc (`-gvisor-workload-runtime runc`, refused off a fleet host bound to one org), because Node services loaded 13 to 17 times slower under gVisor (about 60 to 80 s per functions codebase against about 5 s).
   First number, measured 2026-12-02: gVisor costs a build 1.8x to 3.2x, and 4x to 7x on layer-heavy steps (COPY,
   export). A template host builds main's code of one org on that org's host, with no PR code: its builds may run under
   runc (rootless BuildKit, Docker's AppArmor profile off; the only flag rootlesskit needs, measured on boat).

## What the dev pool's list holds, and what it leaves open

The class list covers what a host needs before any claim: the hub, the image store, the git host's API, the registry
mirror, and the artifact upstreams of the cell's mirror (`apps/runtime-cell/internal/mirror/artifacts.go`). Measured on a
probe host with the list applied: a name off the list gets REFUSED from boat's DNS on any server, an IP off the list gets
its TLS cut, any port other than 80/443 is refused.

- A boat domain entry opens the whole domain on 80 and 443. `storage.googleapis.com` is one of the mirror's upstreams (the
  Firebase emulator bundles), so on these hosts any bucket under it is reachable, not only the two the mirror reads. The
  cell's own egress control still names the two; boat's fence does not. A narrower entry needs boat to take a path, or
  the mirror to fetch the bundles from a host of ours.

## Not adopted, with the measurement

- Hosts that come back "with services up" through boat `resume`: kept the running machine 1 time in 4.
- Reset between rounds by boat `fork`: always a cold boot (about 22 s to a database answering), no faster than our reset.
- A running environment restored from memory stays a Firecracker feature (restore 10 to 32 ms), with a CPU template.

## Open

- How the IPv6-only path between sandboxes fits a host of ours that measures from outside (item 3).
